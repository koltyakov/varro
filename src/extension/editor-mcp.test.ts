/* oxlint-disable anti-slop/no-module-mocking -- The extension host, native lock and VS Code providers are external boundaries. */
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorMcp } from './editor-mcp';
import { editorResult } from './editor-tools';

const host = vi.hoisted(() => ({
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: { scheme: 'file', fsPath: '' } }],
    getConfiguration: () => ({
      get: (key: string) => key === 'vscodeMcp.enableIntegration' && host.enabled,
    }),
  },
  enabled: true,
  execute: vi.fn(),
  diagnostics: vi.fn(),
  release: vi.fn(async () => {}),
}));
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('vscode', () => ({
  workspace: host.workspace,
  commands: { executeCommand: host.execute },
  languages: { getDiagnostics: host.diagnostics },
  Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
  Position: class {
    constructor(
      readonly line: number,
      readonly character: number
    ) {}
  },
  DiagnosticSeverity: { Error: 0, Warning: 1 },
}));
vi.mock('./file-lock', () => ({ acquireFileLock: async () => host.release }));
vi.mock('./varro-state-paths', () => ({ getVarroStateDirectory: () => '/test' }));

let temp: string;
let root: string;
const range = { start: { line: 1, character: 2 } };
const location = (path: string) => ({ uri: { scheme: 'file', fsPath: join(root, path) }, range });
const position = { path: 'file.ts', line: 3, character: 4 };
const sockets: Socket[] = [];
class Socket extends EventTarget {
  readonly OPEN = 1;
  readyState = 1;
  replies: string[] = [];
  constructor(readonly url: URL) {
    super();
    sockets.push(this);
    queueMicrotask(() => this.receive('tools/list', {}));
  }
  receive<T>(method: string, params: T) {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    );
  }
  send(data: string) {
    this.replies.push(data);
  }
  close() {
    if (this.readyState === 1) {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'varro-editor-'));
  root = join(temp, 'workspace');
  await mkdir(root);
  await writeFile(join(root, 'file.ts'), 'const x = 1;\n\n// example');
  await writeFile(join(temp, 'other.ts'), '');
  host.workspace.workspaceFolders[0]!.uri.fsPath = root;
  host.workspace.isTrusted = true;
  host.enabled = true;
  vi.stubGlobal('WebSocket', Socket);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
  sockets.length = 0;
  await rm(temp, { recursive: true, force: true });
});

describe('VS Code providers', () => {
  const signal = new AbortController().signal;
  it('filters provider URIs, uses one-based UTF-16 locations and accepts definition links', async () => {
    const local = location('file.ts'),
      foreign = location('../other.ts');
    host.execute.mockResolvedValueOnce([foreign, local]);
    expect(await editorResult(root, 'find_references', position, signal)).toBe('file.ts:2:3');
    expect(host.execute).toHaveBeenCalledWith(
      'vscode.executeReferenceProvider',
      local.uri,
      expect.objectContaining({ line: 2, character: 3 })
    );
    host.execute.mockResolvedValueOnce([{ targetUri: local.uri, targetRange: range }]);
    expect(await editorResult(root, 'definition', position, signal)).toBe('file.ts:2:3');
    host.execute.mockResolvedValueOnce([
      { name: 'X', location: local },
      { name: 'Y', location: foreign },
    ]);
    expect(await editorResult(root, 'workspace_symbols', { query: 'X' }, signal)).toBe(
      'file.ts:2:3 X'
    );
    host.execute.mockResolvedValueOnce([{ name: 'X', selectionRange: range, children: [] }]);
    expect(await editorResult(root, 'document_symbols', { path: 'file.ts' }, signal)).toBe('2:3 X');
    const problem = { severity: 0, range, message: 'broken' };
    host.diagnostics.mockReturnValue([
      [foreign.uri, [problem]],
      [local.uri, [problem]],
    ]);
    expect(await editorResult(root, 'diagnostics', {}, signal)).toBe('file.ts:2:3 error broken');
    host.execute.mockResolvedValueOnce([
      { contents: Array.from({ length: 100 }, () => ({ value: '文'.repeat(9000) })) },
    ]);
    const hover = await editorResult(root, 'hover', position, signal);
    expect(hover).toContain('truncated');
    expect(Buffer.byteLength(hover)).toBeLessThanOrEqual(32768);
  });
  it('rejects traversal, symlink escapes and invalid positions before calling providers', async () => {
    await symlink(temp, join(root, 'escape'), 'junction');
    for (const args of [
      { ...position, path: '../other.ts' },
      { ...position, path: 'escape/other.ts' },
      { ...position, line: 0 },
      { ...position, character: 1.5 },
    ]) {
      await expect(editorResult(root, 'hover', args, signal)).rejects.toThrow();
    }
    expect(host.execute).not.toHaveBeenCalled();
  });
});

function fixture() {
  let tickets = 0;
  const ask = {
    id: 'per_id',
    sessionID: 'ses_child',
    permission: 'vscode_hover',
    patterns: ['*'],
    metadata: { required: false },
  };
  const server = {
    url: 'http://localhost:1234',
    status: { state: 'running' as const, url: 'http://localhost:1234' },
    supportsEditorMcp: true,
    connectionGeneration: 1,
    editorDirectory: (directory: string) => directory,
    request: vi.fn(async (method: string, path: string) => {
      if (method === 'POST' && path.startsWith('/api/experimental/client-mcp/token?'))
        return { data: { ticket: `ticket-${++tickets}` } };
      if (path === '/permission') return [ask];
      if (path === '/mcp') return {};
      if (path.startsWith('/session/')) {
        const id = path.slice('/session/'.length);
        return {
          id,
          parentID: id === 'ses_child' ? 'ses_root' : undefined,
          directory: id === 'ses_foreign' ? temp : root,
        };
      }
      throw new Error('Unexpected request');
    }),
  };
  const changed = vi.fn();
  return { server, ask, changed, bridge: new EditorMcp(server, changed) };
}

describe('client-hosted editor MCP', () => {
  it('authorizes only prepared chat trees and revokes deleted roots', async () => {
    const { bridge, ask } = fixture();
    const permission = { ...ask, type: ask.permission };
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_other');
      expect(await bridge.verify(permission, root)).toBe(false);
      await bridge.prepare(root, 'ses_root');
      expect(await bridge.verify(permission, root)).toBe(true);
      bridge.forget('ses_root');
      expect(await bridge.verify(permission, root)).toBe(false);
      expect(sockets).toHaveLength(1);
      expect(sockets[0]?.readyState).toBe(1);
    } finally {
      bridge.dispose();
    }
  });
  it('stops reconnecting when the integration is turned off', async () => {
    const { bridge, server } = fixture();
    server.request.mockRejectedValue(new Error('Ticket unavailable'));
    vi.useFakeTimers();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(server.request).toHaveBeenCalledTimes(2));
      host.enabled = false;
      bridge.configurationChanged();
      await vi.advanceTimersByTimeAsync(5000);
      expect(server.request).toHaveBeenCalledTimes(2);
    } finally {
      bridge.dispose();
    }
  });
  it('disconnects and hides the built-in bridge while disabled, preserving configured names', async () => {
    const { bridge, server, ask, changed } = fixture();
    const configured = { vscode: { status: 'connected' } };
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      host.enabled = false;
      changed.mockClear();
      bridge.configurationChanged();
      expect(changed).toHaveBeenCalledOnce();
      expect(sockets[0]?.readyState).toBe(3);
      expect(await bridge.verify({ ...ask, type: ask.permission }, root)).toBe(false);
      await bridge.prepare(root, 'ses_root');
      expect(sockets).toHaveLength(1);
      bridge.inventory(root, configured);
      expect(configured).toEqual({ vscode: { status: 'connected' } });
      host.enabled = true;
      bridge.configurationChanged();
      bridge.inventory(root, configured);
      await bridge.prepare(root, 'ses_root');
      expect(server.request).toHaveBeenLastCalledWith(
        'POST',
        '/api/experimental/client-mcp/token?name=varro-vscode',
        undefined,
        expect.anything()
      );
      expect(await bridge.verify({ ...ask, type: ask.permission }, root)).toBe(false);
      ask.permission = 'varro-vscode_hover';
      expect(await bridge.verify({ ...ask, type: ask.permission }, root)).toBe(true);
      // Another spelling of this folder can have its own server with the same tool names.
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/permission',
        undefined,
        expect.objectContaining({ directory: root, exactDirectory: true })
      );
      expect(sockets).toHaveLength(2);
    } finally {
      bridge.dispose();
    }
  });
  it('requires trust and a managed endpoint and preserves configured names', () => {
    const { server, bridge } = fixture();
    try {
      const statuses = { vscode: { status: 'connected', editorBridge: true } };
      host.workspace.isTrusted = false;
      bridge.inventory(root, statuses);
      expect(statuses).toEqual({ vscode: { status: 'connected' } });
      host.workspace.isTrusted = true;
      server.supportsEditorMcp = false;
      bridge.inventory(root, statuses);
      expect(Object.keys(statuses)).toEqual(['vscode']);
      server.supportsEditorMcp = true;
      bridge.inventory(root, statuses);
      expect(statuses).toMatchObject({ 'varro-vscode': { editorBridge: true } });
    } finally {
      bridge.dispose();
    }
  });
  it('uses the SDK session metadata and drops results revoked during a child lookup', async () => {
    const { ask, bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      await bridge.prepare(root, 'ses_other');
      expect(sockets).toHaveLength(1);
      const socket = sockets[0]!;
      const permission = { ...ask, type: 'vscode_hover' };
      expect(await bridge.verify(permission, root)).toBe(true);
      expect(await bridge.verify({ ...permission, type: 'vscode_hover_write' }, root)).toBe(false);
      ask.metadata.required = true;
      expect(await bridge.verify(permission, root)).toBe(false);
      let resolve!: (value: object[]) => void;
      host.execute.mockReturnValueOnce(
        new Promise<object[]>((done) => {
          resolve = done;
        })
      );
      const lookup = (sessionID?: string) =>
        socket.receive('tools/call', {
          name: 'hover',
          arguments: position,
          _meta: { 'ai.opencode/sessionID': sessionID },
        });
      lookup();
      lookup('ses_foreign');
      lookup('ses_child');
      await vi.waitFor(() => expect(host.execute).toHaveBeenCalledTimes(1));
      bridge.forget('ses_root');
      resolve([{ contents: ['sensitive'] }]);
      await vi.waitFor(() => expect(socket.replies).toHaveLength(4));
      for (const reply of socket.replies.slice(1))
        expect(JSON.parse(reply)).toMatchObject({ result: { isError: true } });
      expect(socket.replies.join('')).not.toContain('sensitive');
      expect(socket.readyState).toBe(1);
      host.execute.mockResolvedValueOnce([{ contents: ['available'] }]);
      lookup('ses_other');
      await vi.waitFor(() => expect(socket.replies.at(-1)).toContain('available'));
    } finally {
      bridge.dispose();
    }
  });
  it('renews single-use tickets on socket loss and closes on endpoint change', async () => {
    const { server, bridge } = fixture();
    try {
      bridge.inventory(root, {});
      await bridge.prepare(root, 'ses_root');
      vi.useFakeTimers();
      sockets[0]!.close();
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      expect(sockets.map((socket) => socket.url.searchParams.get('ticket'))).toEqual([
        'ticket-1',
        'ticket-2',
      ]);
      server.connectionGeneration++;
      bridge.prune();
      expect(sockets[1]!.readyState).toBe(3);
    } finally {
      bridge.dispose();
    }
  });
});
