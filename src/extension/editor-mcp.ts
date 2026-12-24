import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { connectClientMcp, type ClientMcpConnection } from '@opencode/client/mcp';
import * as vscode from 'vscode';
import { EDITOR_MCP_NAMES, editorAction } from '../shared/editor-mcp';
import { isSafePersistedSessionId } from '../shared/protocol';
import { asRecord, getString, isString, type UnknownRecord } from '../shared/type-utils';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { acquireFileLock } from './file-lock';
import { getVarroStateDirectory } from './varro-state-paths';
import { editorTools } from './editor-tools';
import { resolveAgentPermissionEffect } from './native-permission-rules';
import type { OpenCodeServer } from './server';
import { logger } from './logger';

type Server = Pick<
  OpenCodeServer,
  'url' | 'status' | 'supportsEditorMcp' | 'request' | 'editorDirectory' | 'connectionGeneration'
>;

const INITIAL_RETRY_DELAY = 1000;

// A client MCP is directory-wide. Only roots verified by the session route
// and their descendants may use this window's providers.
class EditorConnection {
  private readonly sessions = new Set<string>();
  private readonly endpoint: string;
  private readonly epoch: number;
  private canonicalRoot?: string;
  private socket?: ClientMcpConnection;
  private release?: () => Promise<void>;
  private attempt?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private delay = INITIAL_RETRY_DELAY;
  private stopped = false;
  private ready = false;

  constructor(
    private readonly server: Server,
    private readonly directory: string,
    readonly name: string,
    private readonly available: () => boolean
  ) {
    this.endpoint = server.url;
    this.epoch = server.connectionGeneration;
  }

  get current() {
    return (
      !this.stopped &&
      this.server.url === this.endpoint &&
      this.epoch === this.server.connectionGeneration &&
      this.available()
    );
  }

  get status() {
    return this.ready ? 'connected' : 'disabled';
  }

  prepare(sessionID: string) {
    this.sessions.add(sessionID);
    return this.connect();
  }

  forget(sessionID: string) {
    if (this.sessions.delete(sessionID) && !this.sessions.size) this.close();
  }

  private connect() {
    if (this.attempt) return this.attempt;
    if (!this.current || this.ready || this.retry) return;
    const generation = ++this.generation;
    this.attempt = this.open(generation)
      .catch(() => {
        if (generation === this.generation) this.disconnected();
      })
      .finally(() => {
        if (generation === this.generation) this.attempt = undefined;
      });
    return this.attempt;
  }

  private async open(generation: number) {
    const valid = () => this.current && this.generation === generation;
    const directory = this.server.editorDirectory(this.directory);
    const signal = AbortSignal.timeout(3500);
    if (!this.release) {
      const root = normalizeWorkspaceIdentity(await realpath(this.directory));
      if (!valid()) return;
      if (!root) throw new Error('Unknown VS Code workspace');
      this.canonicalRoot = root;
      const key = createHash('sha256')
        .update(JSON.stringify([this.endpoint, root]))
        .digest('hex');
      const release = await acquireFileLock(
        join(getVarroStateDirectory('servers'), `editor-${key}.lock`),
        AbortSignal.timeout(300)
      );
      if (!valid()) {
        await release();
        return;
      }
      this.release = release;
    }
    if (!valid()) return;
    const ticketResponse = asRecord(
      await this.server.request(
        'POST',
        `/api/experimental/client-mcp/token?name=${encodeURIComponent(this.name)}`,
        undefined,
        { directory, signal, maxResponseBytes: 4096 }
      )
    );
    const ticket = getString(asRecord(ticketResponse?.data)?.ticket);
    if (!ticket || !valid()) throw new Error('Editor MCP ticket unavailable');
    const url = new URL(this.endpoint);
    url.searchParams.set('ticket', ticket);
    signal.throwIfAborted();
    let resolveHandshake!: () => void;
    const initialized = new Promise<void>((resolve) => {
      resolveHandshake = resolve;
    });
    const closed = () => {
      resolveHandshake();
      if (generation !== this.generation) return;
      // Dispose the SDK's fixed-URL reconnect loop. Each upgrade needs fresh
      // admission and a new, single-use ticket.
      this.disconnected();
    };
    class EditorSocket extends WebSocket {
      constructor(endpoint: string | URL) {
        super(endpoint);
        this.addEventListener('close', closed, { once: true });
        this.addEventListener('message', (event) => {
          if (!valid() || !isString(event.data)) return;
          try {
            if (asRecord(JSON.parse(event.data))?.method === 'tools/list') resolveHandshake();
          } catch {
            // The SDK ignores invalid JSON-RPC frames.
          }
        });
      }
    }
    this.socket = connectClientMcp({
      url: url.href,
      name: this.name,
      directory,
      WebSocket: EditorSocket,
      tools: editorTools(
        this.directory,
        async (id, abort, tool) =>
          valid() && (await this.authorized(id, abort, `${this.name}_${tool}`)) && valid()
      ),
    });
    signal.addEventListener('abort', resolveHandshake, { once: true });
    await initialized;
    signal.throwIfAborted();
    if (!valid()) return;
    this.ready = true;
    this.delay = INITIAL_RETRY_DELAY;
  }

  private disconnected() {
    const delay = this.delay;
    this.close();
    if (!this.current || !this.sessions.size) return;
    if (delay === INITIAL_RETRY_DELAY * 2)
      logger.warn('VS Code tools unavailable. Retrying the connection.');
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.connect();
    }, delay);
    this.delay = Math.min(delay * 2, 30000);
  }

  private async authorized(sessionID: string, signal: AbortSignal, action: string) {
    if (
      !this.ready ||
      !this.current ||
      normalizeWorkspaceIdentity(await realpath(this.directory)) !== this.canonicalRoot
    )
      return false;
    let id = sessionID;
    const seen = new Set<string>();
    while (
      this.ready &&
      this.current &&
      isSafePersistedSessionId(id) &&
      /^[a-zA-Z0-9_-]+$/.test(id) &&
      !seen.has(id) &&
      seen.size < 16
    ) {
      seen.add(id);
      signal.throwIfAborted();
      const session = asRecord(
        await this.server.request('GET', `/session/${encodeURIComponent(id)}`, undefined, {
          directory: this.directory,
          signal,
          maxResponseBytes: 1024 * 1024,
        })
      );
      if (
        session?.id !== id ||
        !isSameWorkspacePath(getString(session.directory), this.directory) ||
        asRecord(session.metadata)?.varroInternal
      )
        return false;
      if (session.permissions !== undefined) {
        if (!Array.isArray(session.permissions)) return false;
        const effect = resolveAgentPermissionEffect(session.permissions, action, ['*']);
        if (!effect || effect === 'deny') return false;
      }
      if (session.parentID != null && !getString(session.parentID)) return false;
      const parent = getString(session.parentID);
      if (!parent) return this.current && this.ready && this.sessions.has(id);
      id = parent;
    }
    return false;
  }

  async verify(permission: UnknownRecord) {
    const action = getString(permission.type);
    if (!editorAction(this.name, action) || asRecord(permission.metadata)?.required === true)
      return false;
    const sessionID = getString(permission.sessionID);
    const signal = AbortSignal.timeout(3500);
    const generation = this.generation;
    if (!this.ready || !this.current || !isSafePersistedSessionId(sessionID)) return false;
    const options = { directory: this.directory, signal, maxResponseBytes: 1024 * 1024 };
    const [pending, configured] = await Promise.all([
      // The bridge serves one location. A request from another spelling of this folder can name
      // a different server's tool, so it must not match here.
      this.server.request('GET', '/permission', undefined, {
        ...options,
        directory: this.server.editorDirectory(this.directory),
        exactDirectory: true,
      }),
      this.server.request('GET', '/mcp', undefined, options),
    ]);
    const servers = asRecord(configured);
    if (!servers || Object.hasOwn(servers, this.name) || !Array.isArray(pending)) return false;
    const matched = pending.some((item) => {
      const ask = asRecord(item);
      return (
        ask?.id === permission.id &&
        ask?.sessionID === sessionID &&
        ask.permission === action &&
        (!permission.messageID || asRecord(ask.tool)?.messageID === permission.messageID) &&
        (!permission.callID || asRecord(ask.tool)?.callID === permission.callID) &&
        asRecord(ask.metadata)?.required !== true &&
        Array.isArray(ask.patterns) &&
        ask.patterns.length === 1 &&
        ask.patterns[0] === '*'
      );
    });
    return (
      matched &&
      this.generation === generation &&
      (await this.authorized(sessionID, signal, action)) &&
      this.generation === generation
    );
  }

  private close() {
    this.generation++;
    this.delay = INITIAL_RETRY_DELAY;
    this.attempt = undefined;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.ready = false;
    void this.socket?.close().catch(() => logger.warn('Could not close editor MCP socket'));
    this.socket = undefined;
    void this.release?.().catch(() => logger.warn('Could not release editor MCP lock'));
    this.release = undefined;
  }

  dispose() {
    this.stopped = true;
    this.sessions.clear();
    this.close();
  }
}

export class EditorMcp {
  private readonly connections = new Map<string, EditorConnection>();
  constructor(
    private readonly server: Server,
    private readonly changed: () => void
  ) {}

  private available(directory: string) {
    return (
      this.server.status.state === 'running' &&
      this.server.supportsEditorMcp &&
      vscode.workspace.isTrusted &&
      vscode.workspace
        .getConfiguration('varro')
        .get<boolean>('vscodeMcp.enableIntegration', false) &&
      !!vscode.workspace.workspaceFolders?.some(
        (folder) =>
          folder.uri.scheme === 'file' && isSameWorkspacePath(directory, folder.uri.fsPath)
      )
    );
  }

  inventory(directory: string, servers: UnknownRecord) {
    this.prune();
    // Only the local host can mark a status as the built-in bridge.
    for (const value of Object.values(servers)) {
      const status = asRecord(value);
      if (status) delete status.editorBridge;
    }
    const key = normalizeWorkspaceIdentity(directory);
    if (!key || !this.available(directory)) return;
    const name = EDITOR_MCP_NAMES.find(
      (candidate) =>
        !Object.keys(servers).some((s) => s.replaceAll(/[^a-zA-Z0-9_-]/g, '_') === candidate)
    );
    let entry = this.connections.get(key);
    if (entry && entry.name !== name) {
      entry.dispose();
      this.connections.delete(key);
      entry = undefined;
    }
    if (!name) return;
    if (!entry) {
      entry = new EditorConnection(this.server, directory, name, () => this.available(directory));
      this.connections.set(key, entry);
    }
    // The webview uses this marker only for session preparation and permission checks.
    servers[name] = { editorBridge: true, status: entry.status };
  }

  async prepare(directory: string, id: string) {
    const entry = this.connections.get(normalizeWorkspaceIdentity(directory) ?? '');
    if (entry?.current) await entry.prepare(id);
  }

  async verify(permission: UnknownRecord, directory: string) {
    const entry = this.connections.get(normalizeWorkspaceIdentity(directory) ?? '');
    return entry?.current === true && entry.verify(permission);
  }

  prune() {
    for (const [key, entry] of this.connections)
      if (!entry.current) {
        entry.dispose();
        this.connections.delete(key);
      }
  }

  configurationChanged() {
    this.prune();
    this.changed();
  }

  forget(id: string) {
    for (const entry of this.connections.values()) entry.forget(id);
  }

  dispose() {
    for (const entry of this.connections.values()) entry.dispose();
    this.connections.clear();
  }
}
