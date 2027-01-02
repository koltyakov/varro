/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- HTTP and SSE payloads remain untyped until endpoint-specific consumers validate them. */
/* oxlint-disable anti-slop/no-known-value-widening -- Request headers intentionally use the Fetch API dictionary contract. */
import { realpath } from 'node:fs/promises';
import { parseHealthResponse } from '../shared/health';
import { isNumber, isString } from '../shared/type-utils';
import type { UnknownRecord } from '../shared/type-utils';
import { CURRENT_OPENCODE_ENDPOINTS } from '../shared/opencode-endpoints';
import {
  MAX_SERVER_EVENT_ID_LENGTH,
  parseServerEvent,
  type ServerStatus,
} from '../shared/protocol';
import { normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { logger } from './logger';
import { diagnosticRoute, diagnosticTimeline } from './diagnostics';
import { getOpenCodeDirectoryHeaders, scopeOpenCodeRequest } from './util/opencode-request';
import { OpenCodePathAliases, type SavedDirectory } from './util/opencode-path-aliases';
import { asRecord, findSseChunkBoundary, getString } from './server-utils';
import { OpenCodeV2Adapter } from './opencode/v2/adapter';
import { questionTimingParts } from './question-wait';
import { isV1RulePlaceholderMessage } from './v1-session-rules';
import type { StepFilesBudget } from './session-step-files';
import { OpenCodeV2SessionState } from './opencode/v2/session-state';
import { OpenCodeV2GenerationTiming } from './opencode/v2/generation-timing';
import { projectV2Event } from './opencode/v2/events';
import { openCodeApiVersion, type OpenCodeApiVersion } from './opencode-connection';
import { OpenCodeResponseTooLargeError } from './opencode-response-error';
import { ProcessInspectionTimeoutError } from './process-inspection-error';
import {
  BackgroundProcessJudge,
  type BackgroundJudgeModelResolver,
} from './background-process-judge';
import { sampleBackgroundProcessTree } from './background-process-tree';

export { OpenCodeResponseTooLargeError } from './opencode-response-error';

type EventStreamState = 'healthy' | 'degraded';

function isV2Session(value: unknown): boolean {
  const version = asRecord(value)?.version;
  return isString(version) && openCodeApiVersion(version) === 2;
}

export type OpenCodeResponseMetadata = {
  data: unknown;
  nextCursor?: string;
};

export type OpenCodeRequestOptions = {
  captureNextCursor?: boolean;
  sessionDirectoriesOnly?: boolean;
  sessionProjectID?: string;
  /** Shared across sequential reads, charged before projection. */
  responseBudget?: { bytes: number };
  /** Skip annotation reads outside an explicit history search. The catalog rechecks membership. */
  sessionDirectoryFilter?: (directory: string, projectID: string) => boolean;
  maxResponseBytes?: number;
  maxProjectedResponseBytes?: number;
  stripMessageParts?: boolean;
  /** With `stripMessageParts`, keep tool names and times of messages that asked a question. */
  keepQuestionTimings?: boolean;
  /** Include the recorded model and tokens of completed V2 compactions in usage reads. */
  keepCompactionUsage?: boolean;
  stripSummaryDiffs?: boolean;
  stripToolAttachments?: boolean;
  unscoped?: boolean;
  directory?: string;
  /** Send `directory` as spelled instead of resolving symlinks. See `savedDirectories`. */
  exactDirectory?: boolean;
  /** Send the exact directory this session was saved under, which decides its v2 configuration. */
  sessionLocation?: string;
  signal?: AbortSignal;
  /** V2 calls this at the native admission POST, after session setup and before /wait. */
  admitPrompt?: (post: () => Promise<unknown>) => Promise<unknown>;
  /** Optional work that logs its own outcome. Failures are recorded at info, not warn. */
  quietFailures?: boolean;
  /** Limits the response and is charged for every byte of it that was received. */
  stepFilesBudget?: StepFilesBudget;
};

export type OpenCodeRescopeResult = {
  state: 'connected' | 'degraded' | 'unchanged' | 'inactive' | 'cancelled' | 'superseded';
  directory: string | undefined;
};

// The global stream survives per-workspace instance disposal. Its envelopes retain
// the event directory so Varro can route them to workspace-scoped endpoints.
const EVENT_STREAM_PATH = CURRENT_OPENCODE_ENDPOINTS.eventStream;

const SAVED_DIRECTORIES_CACHE_TTL_MS = 30_000;
// V2 keeps these in memory, separately for each directory spelling. V1 resolves symlinks first.
const PENDING_REQUEST_PATHS = new Set(['/api/permission/request', '/api/form']);
const SHELL_PATH = /^\/api\/shell(?:\/([^/]+)|$)/;
const LOADED_LOCATIONS_PATH = '/api/debug/location';

function responseRows(value: unknown): unknown[] {
  const rows = Array.isArray(value) ? value : asRecord(value)?.data;
  if (!Array.isArray(rows)) throw new Error('Malformed OpenCode list response');
  return rows;
}

/** Joins lists read from several spellings of one directory; the first copy of an ID wins. */
function mergeRows(responses: readonly unknown[]): unknown[] {
  const seen = new Set<unknown>();
  return responses.flatMap(responseRows).filter((row) => {
    const id = asRecord(row)?.id;
    if (id === undefined) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function sessionUpdatedAt(value: unknown): number {
  const time = asRecord(asRecord(value)?.time);
  return isNumber(time?.updated) ? time.updated : isNumber(time?.created) ? time.created : 0;
}

/** OpenCode's own order: newest first, then the highest ID. */
function compareSessions(left: unknown, right: unknown): number {
  return (
    sessionUpdatedAt(right) - sessionUpdatedAt(left) ||
    String(asRecord(right)?.id).localeCompare(String(asRecord(left)?.id), 'en')
  );
}

interface OpenCodeTransportOptions {
  authorizeConnection?: (reconnect?: boolean) => Promise<void | { expiresAt: number }>;
  openExternal?: (url: string) => Promise<boolean>;
  sessionStateDirectory?: string;
  getAuthorization?: () => string | undefined;
  refreshAuthorization?: () => Promise<void>;
  getUrl: () => string;
  getWorkspaceCwd: () => string | undefined;
  /** Attach-only servers must see the editor's exact paths; see docs/docker-server.md. */
  canAliasWorkspacePaths?: () => boolean;
  isWorkspaceFolder?: (directory: string) => boolean;
  /** Reads session directories saved through a symlink from OpenCode's local database. */
  readSymlinkedDirectories?: (apiVersion: OpenCodeApiVersion) => Promise<SavedDirectory[]>;
  getStatus: () => ServerStatus;
  isDisposing: () => boolean;
  updateEventStreamState: (eventStream: EventStreamState) => void;
  emitEvent: (event: unknown) => void;
  /** Picks the background judge model; the owning session model is the fallback. */
  resolveBackgroundJudgeModel?: BackgroundJudgeModelResolver;
}

export class OpenCodeTransport {
  private static readonly HEALTH_TIMEOUT_MS = 2000;
  private static readonly REQUEST_TIMEOUT_MS = 30_000;
  private static readonly ASYNC_REQUEST_TIMEOUT_MS = 35_000;
  /** Session generation is one non-streaming model call over the full transcript. */
  private static readonly SESSION_GENERATE_TIMEOUT_MS = 180_000;
  private static readonly RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
  private static readonly MCP_AUTH_TIMEOUT_MS = 5 * 60_000 + 10_000;
  private static readonly EVENT_CONNECT_TIMEOUT_MS = 10_000;
  private static readonly EVENT_STABILITY_WINDOW_MS = 15_000;
  private static readonly EVENT_IDLE_TIMEOUT_MS = 45_000;
  private static readonly EVENT_MAX_BUFFER_CHARS = 8_000_000;
  private static readonly EVENT_MAX_PAYLOAD_CHARS = 8_000_000;
  private static readonly EVENT_RECONNECT_WARNING_THRESHOLD = 10;
  private static readonly EVENT_PROCESSING_YIELD_MS = 8;
  private static readonly MAX_EVENT_RECONNECT_DELAY_MS = 30_000;
  private readonly options: OpenCodeTransportOptions;
  private readonly testServerUrl = process.env.VARRO_TEST_SERVER_URL;
  private eventController: AbortController | null = null;
  private eventReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private eventReconnectDelay = 1000;
  private eventReconnectCount = 0;
  private eventStreamGeneration = 0;
  private eventStreamServerUrl: string | undefined;
  private lastEventId = '';
  private diagnosticHealth: boolean | undefined;
  private requestWorkspaceDirectory: string | undefined;
  private eventStreamDirectory: string | undefined;
  private readonly requestControllers = new Set<AbortController>();
  private readonly requestSettlementWaiters = new Set<() => void>();
  private readonly pendingAttentionRequests = new Map<string, string>();
  private readonly observedSessionDirectories = new Map<string, string>();
  private apiVersion: OpenCodeApiVersion = 1;
  private apiIdentityUrl: string | undefined;
  private healthPath: string | undefined;
  private healthFailure: string | undefined;
  private healthPid: { url: string; pid: number } | undefined;
  private authorizationRefresh: Promise<void> | null = null;
  private requestAdmissions = new WeakMap<AbortSignal, { url: string; expiresAt: number }>();
  private readonly v2: OpenCodeV2Adapter;
  private symlinkedDirectoriesRead:
    | { apiVersion: OpenCodeApiVersion; expiresAt: number; request: Promise<void> }
    | undefined;
  private symlinkedDirectoriesFailed = false;
  /** The saved spelling whose location owns a background shell. */
  private readonly shellDirectories = new Map<string, string>();
  private readonly pathAliases: OpenCodePathAliases;

  get healthError(): string | undefined {
    return this.healthFailure;
  }

  get serverPid(): number | null {
    return this.healthPid?.url === this.options.getUrl() ? this.healthPid.pid : null;
  }

  get hasGlobalSessionStatus(): boolean {
    return this.apiVersion === 2;
  }

  get version(): OpenCodeApiVersion {
    return this.apiVersion;
  }

  get supportsEditorMcp() {
    return this.apiVersion === 2 && this.v2.supportsEditorMcp;
  }

  /** V1 does not announce every change to its session list, so it has no revision. */
  get sessionListRevision(): number | undefined {
    return this.apiVersion === 2 ? this.v2.sessionListRevision : undefined;
  }

  setStopCheck(isStopped: (sessionID: string) => boolean): void {
    this.v2.isStopped = isStopped;
  }

  editorDirectory(directory: string) {
    return this.pathAliases.toServerDirectory(directory) ?? directory;
  }

  /** Reverses `editorDirectory` for paths read outside API responses. */
  workspaceDirectory(directory: string) {
    return this.pathAliases.fromServerDirectory(directory);
  }

  /**
   * Other spellings of a directory that sessions were saved under, such as `/home/me/app` for
   * `/var/home/me/app`. Also makes responses report those sessions under the workspace spelling.
   */
  async savedDirectories(directory: string): Promise<string[]> {
    const read = this.options.readSymlinkedDirectories;
    if (!this.pathAliases.enabled()) return [];
    if (read) {
      const apiVersion = this.apiVersion;
      let current = this.symlinkedDirectoriesRead;
      if (current?.apiVersion !== apiVersion || current.expiresAt <= Date.now()) {
        const entry = {
          apiVersion,
          expiresAt: Number.POSITIVE_INFINITY,
          request: this.readSymlinkedDirectories(read, apiVersion).finally(() => {
            entry.expiresAt = Date.now() + SAVED_DIRECTORIES_CACHE_TTL_MS;
          }),
        };
        current = entry;
        this.symlinkedDirectoriesRead = entry;
      }
      await current.request;
    }
    return this.pathAliases.savedDirectories(directory);
  }

  private async readSymlinkedDirectories(
    read: NonNullable<OpenCodeTransportOptions['readSymlinkedDirectories']>,
    apiVersion: OpenCodeApiVersion
  ) {
    try {
      const startedAt = this.pathAliases.loadedReadCount;
      this.pathAliases.replaceSavedDirectories(await read(apiVersion), startedAt);
      this.symlinkedDirectoriesFailed = false;
    } catch (error) {
      // Keep the spellings already found. A database that never opens is reported once.
      if (!this.symlinkedDirectoriesFailed)
        logger.warn(
          `Could not look up symlinked session folders: ${error instanceof Error ? error.message : String(error)}`
        );
      this.symlinkedDirectoriesFailed = true;
    }
  }

  constructor(options: OpenCodeTransportOptions) {
    const testServerUrl = this.testServerUrl;
    this.options = {
      ...options,
      getUrl: () => {
        const url = options.getUrl();
        if (testServerUrl && url !== testServerUrl) {
          throw new Error(`AI test transport refused unverified server ${url}`);
        }
        return url;
      },
    };
    this.requestWorkspaceDirectory = options.getWorkspaceCwd();
    this.pathAliases = new OpenCodePathAliases(
      options.canAliasWorkspacePaths,
      options.isWorkspaceFolder
    );
    const annotations = new OpenCodeV2SessionState(options.sessionStateDirectory);
    const backgroundJudge = new BackgroundProcessJudge(
      (method, path, body, requestOptions) => this.request(method, path, body, requestOptions),
      options.resolveBackgroundJudgeModel
    );
    this.v2 = new OpenCodeV2Adapter(
      (method, path, body, requestOptions) => this.requestWire(method, path, body, requestOptions),
      annotations,
      options.openExternal,
      new OpenCodeV2GenerationTiming(annotations),
      (shell, directory, signal, evidence) =>
        backgroundJudge.classify(shell, directory, signal, evidence),
      async (sessionID, directory, status) => {
        const current = status ??
          asRecord(
            asRecord(await this.request('GET', '/session/status', undefined, { directory }))?.[
              sessionID
            ]
          ) ?? { type: 'idle' };
        const context = this.v2.eventContext(sessionID);
        const event = {
          type: 'session.status',
          workspaceDirectory: directory,
          properties: {
            sessionID,
            // The turn's own end event still said busy, so this idle carries its server time.
            // Without it, views and notifications cannot tell this reply from an earlier one.
            timestamp: current.type === 'idle' ? context?.executionEndedAt : undefined,
            status: {
              ...current,
              backgroundServices: context?.backgroundServices ?? 0,
            },
          },
        };
        this.observeServerEvent(event);
        this.options.emitEvent(event);
      },
      // Only a shell that descends from this server's verified local PID is sampled.
      (pid) => sampleBackgroundProcessTree(pid, this.serverPid)
    );
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
    options?: OpenCodeRequestOptions
  ): Promise<unknown> {
    if (
      this.options.authorizeConnection &&
      !(method === 'GET' && path === CURRENT_OPENCODE_ENDPOINTS.health)
    ) {
      const controller = new AbortController();
      this.requestControllers.add(controller);
      const url = this.options.getUrl();
      const signal = options?.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      try {
        scopeOpenCodeRequest(url, path);
        signal.throwIfAborted();
        await this.authorizeRequest(signal);
        signal.throwIfAborted();
        if (url !== this.options.getUrl())
          throw new Error('OpenCode endpoint changed during request admission');
        return await this.requestAdmitted(method, path, body, { ...options, signal });
      } finally {
        this.releaseRequestController(controller);
      }
    }
    return this.requestAdmitted(method, path, body, options);
  }

  private async requestAdmitted(
    method: string,
    path: string,
    body?: unknown,
    options?: OpenCodeRequestOptions
  ): Promise<unknown> {
    if (options?.sessionLocation) {
      const { sessionLocation, ...rest } = options;
      const directory = await this.sessionLocation(sessionLocation, options.signal);
      options = directory ? this.exactOptions(rest, directory) : rest;
    }
    // Cursors belong to one directory, so callers that page with them name each spelling.
    if (
      method === 'GET' &&
      path.split('?')[0] === '/session' &&
      !options?.exactDirectory &&
      !options?.captureNextCursor
    ) {
      const url = new URL(path, 'http://localhost');
      const directory = this.requestedDirectory(method, url, options);
      const saved =
        directory && url.searchParams.get('scope') !== 'project' && !url.searchParams.has('cursor')
          ? await this.savedDirectories(directory)
          : [];
      if (saved.length > 0) {
        const responses = await Promise.all([
          this.requestDirectory(method, path, body, options),
          ...(this.apiVersion === 1
            ? [this.scanV1Sessions(url, directory!, options)]
            : saved.map((spelling) =>
                this.requestDirectory(
                  method,
                  this.pathInDirectory(url, spelling),
                  body,
                  this.exactOptions(options, spelling)
                )
              )),
        ]);
        const limit = Number(url.searchParams.get('limit')) || Number.POSITIVE_INFINITY;
        // Each response holds its newest rows, so the merged page has the newest rows of all.
        return mergeRows(responses).toSorted(compareSessions).slice(0, limit);
      }
    }
    return this.requestDirectory(method, path, body, options);
  }

  /**
   * V1 resolves symlinks in every directory filter, so no filter matches a saved spelling.
   * Read the newest sessions of the whole server until enough belong to this folder.
   */
  private async scanV1Sessions(url: URL, directory: string, options?: OpenCodeRequestOptions) {
    const folder = this.pathAliases.fromServerDirectory(
      this.pathAliases.toServerDirectory(directory)
    );
    const target = new URL(url);
    const limit = Number(url.searchParams.get('limit')) || Number.POSITIVE_INFINITY;
    target.pathname = '/experimental/session';
    target.searchParams.delete('directory');
    // `/session` includes archived sessions; this route hides them unless asked.
    target.searchParams.set('archived', 'true');
    target.searchParams.set('limit', '250');
    const rows: unknown[] = [];
    const seen = new Set<unknown>();
    let cursor: string | undefined;
    do {
      if (cursor) target.searchParams.set('cursor', cursor);
      const known = seen.size;
      const response = asRecord(
        await this.requestDirectory('GET', target.pathname + target.search, undefined, {
          ...options,
          unscoped: true,
          captureNextCursor: true,
        })
      );
      for (const row of responseRows(response)) {
        const session = asRecord(row);
        if (seen.has(session?.id)) continue;
        seen.add(session?.id);
        if (session?.directory === folder && !isV2Session(row)) rows.push(row);
      }
      cursor = getString(response?.nextCursor);
      // The cursor is a time that the next page excludes. Read that millisecond again, because
      // it can hold more sessions, unless the last page was already nothing but repeats.
      if (cursor && seen.size > known) cursor = String(Number(cursor) + 1);
    } while (cursor && rows.length < limit);
    return rows;
  }

  /** The directory text OpenCode stores for a session, before any path mapping. */
  private async sessionLocation(sessionID: string, signal?: AbortSignal) {
    if (this.apiVersion !== 2 || !this.pathAliases.enabled()) return undefined;
    const request: OpenCodeRequestOptions = { unscoped: true, exactDirectory: true };
    if (signal) request.signal = signal;
    const response = asRecord(
      await this.sendRequest(
        'GET',
        `/api/session/${encodeURIComponent(sessionID)}`,
        undefined,
        request,
        true
      )
    );
    const directory = getString(asRecord(asRecord(response?.data)?.location)?.directory);
    if (!directory) throw new Error('OpenCode returned a session without a location');
    return directory;
  }

  private requestedDirectory(method: string, url: URL, options?: OpenCodeRequestOptions) {
    return (
      url.searchParams.get('location[directory]') ??
      url.searchParams.get('directory') ??
      (options?.unscoped
        ? undefined
        : (options?.directory ?? this.getWorkspaceDirectoryForRequest(method, url.pathname)))
    );
  }

  private pathInDirectory(url: URL, directory: string) {
    const target = new URL(url);
    for (const key of ['directory', 'location[directory]'])
      if (target.searchParams.has(key)) target.searchParams.set(key, directory);
    return target.pathname + target.search;
  }

  private exactOptions(options: OpenCodeRequestOptions | undefined, directory: string) {
    return { ...options, directory, exactDirectory: true } satisfies OpenCodeRequestOptions;
  }

  private async requestDirectory(
    method: string,
    path: string,
    body?: unknown,
    options?: OpenCodeRequestOptions
  ): Promise<unknown> {
    // Validate the caller path before any adapter can construct authenticated requests.
    if (this.apiVersion === 2) {
      scopeOpenCodeRequest(this.options.getUrl(), path);
      const directory = options?.unscoped
        ? undefined
        : (options?.directory ?? this.getWorkspaceDirectoryForRequest(method, path));
      const controller = new AbortController();
      this.requestControllers.add(controller);
      const signal = options?.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      const admission = options?.signal && this.requestAdmissions.get(options.signal);
      if (admission) this.requestAdmissions.set(signal, admission);
      try {
        const result =
          method === 'GET' && path === CURRENT_OPENCODE_ENDPOINTS.health
            ? await this.readHealthInfo(signal)
            : await this.v2.request(method, path, body, { ...options, directory, signal });
        signal.throwIfAborted();
        const maxBytes =
          options?.maxProjectedResponseBytes ??
          options?.maxResponseBytes ??
          OpenCodeTransport.RESPONSE_MAX_BYTES;
        if (result !== undefined && Buffer.byteLength(JSON.stringify(result)) > maxBytes)
          throw new OpenCodeResponseTooLargeError(maxBytes);
        return result;
      } finally {
        this.releaseRequestController(controller);
      }
    }
    return this.requestWire(method, path, body, options);
  }

  private async requestWire(
    method: string,
    path: string,
    body?: unknown,
    options?: OpenCodeRequestOptions
  ): Promise<unknown> {
    const route = path.split('?')[0]!;
    const shell = SHELL_PATH.exec(route);
    const pending = method === 'GET' && PENDING_REQUEST_PATHS.has(route);
    if (
      this.apiVersion !== 2 ||
      options?.exactDirectory ||
      !this.pathAliases.enabled() ||
      (!pending && !shell)
    )
      return this.sendRequest(method, path, body, options);
    const url = new URL(path, 'http://localhost');
    const directory = this.requestedDirectory(method, url, options);
    // Shells belong to saved sessions, so the database is enough to rule out other spellings.
    // Pending requests must not depend on it: an omission reads as a resolved prompt.
    if (
      !directory ||
      (shell &&
        !this.shellDirectories.has(decodeURIComponent(shell[1] ?? '')) &&
        (await this.savedDirectories(directory)).length === 0)
    )
      return this.sendRequest(method, path, body, options);
    const send = (spelling: string) =>
      this.sendRequest(
        method,
        this.pathInDirectory(url, spelling),
        body,
        this.exactOptions(options, spelling)
      );
    if (shell?.[1]) {
      const id = decodeURIComponent(shell[1]);
      if (!this.shellDirectories.has(id)) await this.readSavedShells(directory, options?.signal);
      const owner = this.shellDirectories.get(id);
      if (!owner) return this.sendRequest(method, path, body, options);
      const response = await send(owner);
      if (method === 'DELETE') this.shellDirectories.delete(id);
      return response;
    }
    if (method !== 'GET') return this.sendRequest(method, path, body, options);
    if (shell) {
      const [response, saved] = await Promise.all([
        this.sendRequest(method, path, body, options),
        this.readSavedShells(directory, options?.signal),
      ]);
      return { ...asRecord(response), data: mergeRows([response, saved]) };
    }
    const [response, others] = await Promise.all([
      this.sendRequest(method, path, body, options),
      this.loadedSpellings(directory, options?.signal).then((loaded) =>
        Promise.all(loaded.map(send))
      ),
    ]);
    return others.length > 0
      ? { ...asRecord(response), data: mergeRows([response, ...others]) }
      : response;
  }

  /**
   * Other spellings of a directory that v2 has loaded. Pending requests and shells live in
   * memory, so an unloaded spelling has none, and asking would start its plugins and MCP servers.
   */
  private async loadedSpellings(directory: string, signal?: AbortSignal): Promise<string[]> {
    const loaded = await this.learnLoadedDirectories(signal);
    const spellings = new Set(this.pathAliases.savedDirectories(directory));
    return loaded.filter((saved) => spellings.has(saved));
  }

  /**
   * Resolves the locations v2 has loaded, so sessions saved under another spelling are matched
   * to their workspace even when the database lookup is stale or failed.
   */
  async learnLoadedDirectories(signal?: AbortSignal): Promise<string[]> {
    if (this.apiVersion !== 2 || !this.pathAliases.enabled()) return [];
    const request: OpenCodeRequestOptions = { unscoped: true };
    if (signal) request.signal = signal;
    const loaded = responseRows(
      await this.sendRequest('GET', LOADED_LOCATIONS_PATH, undefined, request)
    ).map((location) => {
      const directory = getString(asRecord(location)?.directory);
      if (!directory) throw new Error('OpenCode returned an invalid loaded location list');
      return directory;
    });
    this.pathAliases.replaceLoadedDirectories(
      await Promise.all(
        loaded.map(async (saved) => ({
          saved,
          physical: await realpath(saved).catch(() => null),
        }))
      )
    );
    return loaded;
  }

  private async readSavedShells(directory: string, signal?: AbortSignal): Promise<unknown[]> {
    const shells = await Promise.all(
      (await this.loadedSpellings(directory, signal)).map(async (spelling) => {
        const rows = responseRows(
          await this.sendRequest(
            'GET',
            `/api/shell?${new URLSearchParams({ 'location[directory]': spelling })}`,
            undefined,
            this.exactOptions(signal ? { signal } : undefined, spelling)
          )
        );
        for (const row of rows) {
          const id = getString(asRecord(row)?.id);
          if (id) this.shellDirectories.set(id, spelling);
        }
        return rows;
      })
    );
    return shells.flat();
  }

  private async sendRequest(
    method: string,
    path: string,
    body?: unknown,
    options?: OpenCodeRequestOptions,
    rawPaths = false
  ): Promise<unknown> {
    if (
      this.options.authorizeConnection &&
      !(method === 'GET' && path === CURRENT_OPENCODE_ENDPOINTS.health)
    ) {
      await this.authorizeRequest(options?.signal);
      options?.signal?.throwIfAborted();
    }
    const requestDirectory = options?.unscoped
      ? undefined
      : (options?.directory ?? this.getWorkspaceDirectoryForRequest(method, path));
    const scoped = scopeOpenCodeRequest(
      this.options.getUrl(),
      options?.exactDirectory ? path : this.pathAliases.toServerRequestPath(path),
      options?.exactDirectory
        ? requestDirectory
        : this.pathAliases.toServerDirectory(requestDirectory)
    );
    if (this.apiVersion === 1) {
      const url = new URL(scoped.url);
      const directory = url.searchParams.get('directory');
      // V1 URI-decodes legacy directory queries again after parsing the URL.
      // Protect literal percent escapes from becoming different filesystem paths.
      if (directory?.includes('%') && !url.pathname.startsWith('/api/')) {
        url.searchParams.set('directory', directory.replaceAll('%', '%25'));
        scoped.url = url.toString();
      }
    }
    if (this.testServerUrl && new URL(scoped.url).origin !== this.testServerUrl) {
      throw new Error('AI test transport refused a request outside its verified server');
    }
    const budget = options?.responseBudget ?? options?.stepFilesBudget;
    const maxResponseBytes = Math.min(
      options?.maxResponseBytes ?? OpenCodeTransport.RESPONSE_MAX_BYTES,
      budget?.bytes ?? Infinity
    );
    if (budget && maxResponseBytes <= 0) throw new OpenCodeResponseTooLargeError(0);
    const controller = new AbortController();
    const operationId = diagnosticTimeline.nextId('request');
    let responseStatus: number | undefined;
    const timeoutSignal = AbortSignal.timeout(this.getRequestTimeoutMs(method, path));
    this.requestControllers.add(controller);
    const headers: Record<string, string> = {
      ...this.authorizationHeaders(),
      ...getOpenCodeDirectoryHeaders(scoped.directory),
    };
    if (method === 'POST' && path.startsWith('/api/experimental/client-mcp/token?'))
      headers['x-opencode-ticket'] = '1';
    const init: RequestInit = {
      method,
      redirect: 'error',
      headers,
      signal: options?.signal
        ? AbortSignal.any([controller.signal, timeoutSignal, options.signal])
        : AbortSignal.any([controller.signal, timeoutSignal]),
    };
    try {
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(this.pathAliases.toServer(body));
      }
      const res = await this.fetchAuthenticated(scoped.url, init);
      responseStatus = res.status;
      const text = await readResponseText(
        res,
        maxResponseBytes,
        options?.stripSummaryDiffs === true,
        options?.maxProjectedResponseBytes,
        options?.stripMessageParts === true,
        options?.stripToolAttachments === true,
        (bytes) => {
          if (budget) budget.bytes -= bytes;
        },
        options?.keepQuestionTimings === true
      );
      let data: unknown = text;
      try {
        data = text ? JSON.parse(text) : null;
        // Loaded locations are keyed by OpenCode's spelling; merging two would hide one.
        if (!rawPaths && path.split('?')[0] !== LOADED_LOCATIONS_PATH)
          data = this.pathAliases.fromServer(data);
      } catch {}
      if (!res.ok) {
        const msg = getResponseErrorMessage(data, res.statusText);
        throw new Error(`${res.status} ${msg}`);
      }
      if (
        this.apiVersion === 2 &&
        res.status !== 204 &&
        res.headers.get('content-type')?.includes('text/html')
      ) {
        throw new Error(`OpenCode returned HTML instead of API data: ${path.split('?')[0]}`);
      }
      // V2 writes shared session headers, but v1 cannot read their transcript storage.
      // Filter before wrapping pagination metadata so an empty page retains its cursor.
      if (this.apiVersion === 1 && method === 'GET' && Array.isArray(data)) {
        const pathname = new URL(scoped.url).pathname;
        if (pathname === '/session' || /^\/session\/[^/]+\/children$/.test(pathname)) {
          data = data.filter((session: unknown) => !isV2Session(session));
        }
      }
      if (options?.captureNextCursor) {
        const nextCursor = res.headers.get('x-next-cursor')?.trim();
        const metadata: OpenCodeResponseMetadata = { data };
        if (nextCursor) metadata.nextCursor = nextCursor;
        return metadata;
      }
      return data;
    } catch (err) {
      diagnosticTimeline.record({
        event: 'rest-failure',
        operationId,
        method,
        route: diagnosticRoute(path),
        status: responseStatus,
        state: timeoutSignal.aborted
          ? 'timeout'
          : init.signal?.aborted
            ? 'cancelled'
            : responseStatus
              ? 'response-error'
              : 'network-error',
      });
      const failure = `OpenCode request failed (${operationId}): ${method} ${diagnosticRoute(path)}`;
      if (options?.quietFailures) logger.info(failure);
      else logger.warn(failure);
      if (timeoutSignal.aborted && !controller.signal.aborted) {
        throw new Error(`OpenCode request timed out: ${method} ${path}`, { cause: err });
      }
      throw err;
    } finally {
      this.releaseRequestController(controller);
    }
  }

  private async authorizeRequest(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const url = this.options.getUrl();
    const admission = signal && this.requestAdmissions.get(signal);
    if (admission?.url === url && Date.now() < admission.expiresAt) return;
    let verification;
    try {
      verification = await this.options.authorizeConnection?.();
    } catch (error) {
      this.requestAdmissions = new WeakMap();
      throw error;
    }
    signal?.throwIfAborted();
    if (url !== this.options.getUrl())
      throw new Error('OpenCode endpoint changed during request admission');
    if (signal && verification) {
      // The earlier of account/ownership expiry, not a new one-second window.
      // Only descendants of this admitted request can reuse its verification.
      this.requestAdmissions.set(signal, { url, expiresAt: verification.expiresAt });
    }
  }

  private getRequestTimeoutMs(method: string, path: string): number {
    const normalizedMethod = method.toUpperCase();
    const pathname = new URL(path, 'http://localhost').pathname;
    if (
      normalizedMethod === 'POST' &&
      (/^\/mcp\/[^/]+\/auth\/authenticate$/.test(pathname) ||
        /^\/provider\/[^/]+\/oauth\/callback$/.test(pathname))
    ) {
      return OpenCodeTransport.MCP_AUTH_TIMEOUT_MS;
    }
    if (
      normalizedMethod === 'POST' &&
      /^\/session\/[^/]+\/(?:prompt_async|summarize)$/.test(pathname)
    ) {
      return OpenCodeTransport.ASYNC_REQUEST_TIMEOUT_MS;
    }
    if (normalizedMethod === 'POST' && /^\/api\/session\/[^/]+\/generate$/.test(pathname)) {
      return OpenCodeTransport.SESSION_GENERATE_TIMEOUT_MS;
    }
    return OpenCodeTransport.REQUEST_TIMEOUT_MS;
  }

  private getWorkspaceDirectoryForRequest(method: string, path: string) {
    const normalizedMethod = method.toUpperCase();
    const pathname = new URL(path, 'http://localhost').pathname;
    const useUnscopedSessionReads = process.platform === 'win32';
    // Keep workspace scoping only on writes that create or continue work in the
    // current workspace. Session reads are intentionally unscoped: the webview
    // already filters them by workspace, and re-adding backend scoping has
    // repeatedly regressed Windows reload/delete flows when directory strings
    // differ in separators, casing, or other formatting. Keep this Windows-only
    // so macOS/Linux retain their narrower backend scoping.
    if (normalizedMethod === 'POST' && pathname === '/session') {
      return this.requestWorkspaceDirectory;
    }
    if (normalizedMethod === 'POST' && /^\/session\/[^/]+\/prompt_async$/.test(pathname)) {
      return this.requestWorkspaceDirectory;
    }
    if (
      useUnscopedSessionReads &&
      (pathname === '/session' ||
        pathname === '/session/status' ||
        pathname.startsWith('/session/'))
    ) {
      return undefined;
    }
    if (pathname === '/session') {
      return this.requestWorkspaceDirectory;
    }
    if (
      normalizedMethod === 'GET' &&
      (/^\/session\/[^/]+$/.test(pathname) || /^\/session\/[^/]+\/message$/.test(pathname))
    ) {
      return this.requestWorkspaceDirectory;
    }
    if (pathname === '/session/status' || pathname.startsWith('/session/')) {
      return undefined;
    }
    return this.requestWorkspaceDirectory;
  }

  async readHealthInfo(signal?: AbortSignal): Promise<{ healthy: boolean; version?: string }> {
    let health: { healthy: boolean; version?: string } = { healthy: false };
    this.healthFailure = undefined;
    this.healthPid = undefined;
    try {
      const url = this.options.getUrl();
      if (this.apiIdentityUrl !== url) {
        this.apiVersion = 1;
        this.v2.reset();
        this.apiIdentityUrl = url;
        this.healthPath = undefined;
      }
      const fallbackPaths =
        this.apiVersion === 2
          ? ['/api/info', '/api/status', CURRENT_OPENCODE_ENDPOINTS.health]
          : [CURRENT_OPENCODE_ENDPOINTS.health, '/api/info', '/api/status'];
      const paths = [
        ...new Set(this.healthPath ? [this.healthPath, ...fallbackPaths] : fallbackPaths),
      ];
      for (const path of paths) {
        signal?.throwIfAborted();
        let authenticationRejected = false;
        try {
          const timeout = AbortSignal.timeout(OpenCodeTransport.HEALTH_TIMEOUT_MS);
          const res = await this.fetchAuthenticated(
            `${url}${path}`,
            {
              redirect: 'error',
              headers: this.authorizationHeaders(),
              signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            },
            () => {
              authenticationRejected = true;
            }
          );
          if (res.status === 401 || res.status === 403) {
            this.healthFailure =
              'OpenCode server authentication failed. Supply the server credentials or restart the Varro-managed server.';
            break;
          }
          if (!res.ok) {
            if (res.status !== 404) break;
            continue;
          }
          const contentType = res.headers?.get('content-type');
          if (contentType?.includes('text/html')) continue;
          const data = await res.json();
          signal?.throwIfAborted();
          if (this.options.getUrl() !== url) return { healthy: false };
          if (path === CURRENT_OPENCODE_ENDPOINTS.health)
            health = parseHealthResponse(data) ?? health;
          else {
            const info = asRecord(data);
            if (isString(info?.version) && (isNumber(info.pid) || info.ready === true))
              health = { healthy: true, version: info.version };
            if (isNumber(info?.pid) && Number.isSafeInteger(info.pid) && info.pid > 0)
              this.healthPid = { url, pid: info.pid };
          }
          if (health.healthy) {
            const family = openCodeApiVersion(health.version ?? '');
            if (!family) {
              this.healthFailure = `Unsupported OpenCode server version: ${health.version ?? 'unknown'}`;
              health = { healthy: false };
            } else {
              this.apiVersion = family;
              this.v2.setServerVersion(family === 2 ? health.version : undefined);
              this.healthPath = path;
              this.healthFailure = undefined;
            }
            break;
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (authenticationRejected) {
            this.healthFailure = 'OpenCode server authentication failed during credential refresh.';
            break;
          }
          // One slow/obsolete endpoint must not hide a healthy fallback. Do not
          // fall through on authentication errors or explicit server rejection.
          this.healthFailure = `OpenCode health probe failed (${path}): ${error instanceof Error ? error.message : String(error)}`;
        }
      }
    } catch {
      signal?.throwIfAborted();
      // A failed probe is represented by the unhealthy snapshot below.
    }
    if (this.diagnosticHealth !== health.healthy) {
      diagnosticTimeline.record({
        event: 'health',
        state: health.healthy ? 'healthy' : 'unhealthy',
      });
      this.diagnosticHealth = health.healthy;
    }
    if (!health.healthy) this.healthPid = undefined;
    return health;
  }

  private authorizationHeaders(): Record<string, string> {
    const authorization = this.options.getAuthorization?.();
    return authorization ? { Authorization: authorization } : {};
  }

  private async fetchAuthenticated(
    url: string,
    init: RequestInit,
    onAuthenticationRejected?: () => void
  ): Promise<Response> {
    const serverUrl = this.options.getUrl();
    const response = await fetch(url, init);
    if (response.status === 401 || response.status === 403) onAuthenticationRejected?.();
    if (
      (response.status !== 401 && response.status !== 403) ||
      !this.options.refreshAuthorization ||
      this.options.getUrl() !== serverUrl
    )
      return response;

    init.signal?.throwIfAborted();
    const previousAuthorization = new Headers(init.headers).get('Authorization');
    if ((this.options.getAuthorization?.() ?? null) === previousAuthorization) {
      // Share discovery across simultaneous health, REST, and stream failures.
      this.authorizationRefresh ??= Promise.resolve()
        .then(() => this.options.refreshAuthorization?.())
        .finally(() => {
          this.authorizationRefresh = null;
        });
      const refresh = this.authorizationRefresh;
      const signal = init.signal;
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          void refresh
            .then(resolve, reject)
            .finally(() => signal.removeEventListener('abort', abort));
        });
      } else await refresh;
    }
    init.signal?.throwIfAborted();
    const authorization = this.options.getAuthorization?.();
    if (
      this.options.getUrl() !== serverUrl ||
      !authorization ||
      authorization === previousAuthorization
    )
      return response;

    // Authentication rejected the original request. Retry it once with the new
    // credential, retaining its body, scope, cancellation, and stream cursor.
    await response.body?.cancel();
    init.signal?.throwIfAborted();
    if (this.options.getUrl() !== serverUrl)
      throw new Error('OpenCode server changed during authentication');
    const headers = new Headers(init.headers);
    headers.set('Authorization', authorization);
    return fetch(url, { ...init, headers });
  }

  async checkHealth(): Promise<boolean> {
    const data = await this.readHealthInfo();
    return data.healthy === true;
  }

  async startEventStream(
    eventStreamDirectory = this.requestWorkspaceDirectory,
    promoteDirectoryImmediately = true
  ) {
    this.requestAdmissions = new WeakMap();
    const serverUrl = this.options.getUrl();
    const admissionGeneration = this.eventStreamGeneration;
    try {
      await this.options.authorizeConnection?.(true);
    } catch (error) {
      if (!(error instanceof ProcessInspectionTimeoutError)) throw error;
      if (
        admissionGeneration !== this.eventStreamGeneration ||
        serverUrl !== this.options.getUrl() ||
        this.options.isDisposing()
      )
        return;
      if (this.options.getStatus().state !== 'running') throw error;
      // No new SSE traffic without admission. Keep the transcript and retry
      // inspection with the normal reconnect backoff rather than losing SSE forever.
      logger.warn(`Event stream admission delayed: ${error.message}`);
      this.eventStreamDirectory = eventStreamDirectory;
      this.options.updateEventStreamState('degraded');
      this.scheduleEventStreamReconnect(diagnosticTimeline.nextId('stream'));
      return;
    }
    if (
      admissionGeneration !== this.eventStreamGeneration ||
      serverUrl !== this.options.getUrl() ||
      this.options.isDisposing()
    )
      return;
    if (this.eventStreamServerUrl !== serverUrl) this.lastEventId = '';
    this.eventStreamServerUrl = serverUrl;
    this.resetEventStream();
    this.eventStreamDirectory = eventStreamDirectory;
    // Learn the workspace alias before events report its physical directory.
    this.pathAliases.toServerDirectory(eventStreamDirectory);
    if (promoteDirectoryImmediately) {
      this.requestWorkspaceDirectory = eventStreamDirectory;
    }
    const generation = ++this.eventStreamGeneration;
    const operationId = diagnosticTimeline.nextId('stream');
    diagnosticTimeline.record({
      event: 'stream-connect',
      operationId,
      attempt: this.eventReconnectCount,
    });
    this.eventController = new AbortController();
    const controller = this.eventController;
    let shouldReconnect = false;
    let continuityEstablished = false;
    let connectedAt = 0;
    let reconnectBackoffReset = false;
    const eventStreamRequest = scopeOpenCodeRequest(
      serverUrl,
      this.apiVersion === 2 ? '/api/event' : EVENT_STREAM_PATH,
      undefined
    );
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    const isCurrentStream = () => this.isCurrentEventStream(controller, generation);
    const clearConnectTimer = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    const abortForReconnect = (message: string, reason: string) => {
      if (!isCurrentStream() || controller.signal.aborted) return;
      shouldReconnect = true;
      logger.warn(message);
      controller.abort(new Error(reason));
    };

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        abortForReconnect('Event stream stalled; reconnecting', 'Event stream idle timeout');
      }, OpenCodeTransport.EVENT_IDLE_TIMEOUT_MS);
    };

    connectTimer = setTimeout(() => {
      abortForReconnect(
        'Event stream connection timed out; reconnecting',
        'Event stream connect timeout'
      );
    }, OpenCodeTransport.EVENT_CONNECT_TIMEOUT_MS);

    try {
      const headers: Record<string, string> = {
        ...this.authorizationHeaders(),
        Accept: 'text/event-stream',
        ...getOpenCodeDirectoryHeaders(eventStreamRequest.directory),
      };
      if (this.lastEventId) headers['Last-Event-ID'] = this.lastEventId;
      const res = await this.fetchAuthenticated(eventStreamRequest.url, {
        redirect: 'error',
        signal: controller.signal,
        headers,
      });
      clearConnectTimer();
      if (!isCurrentStream()) return;
      if (!res.ok || !res.body) throw new Error(`Failed to open event stream: ${res.status}`);
      if (this.apiVersion === 2 && !res.headers.get('content-type')?.includes('text/event-stream'))
        throw new Error('OpenCode returned an invalid event stream content type');
      continuityEstablished = true;
      connectedAt = Date.now();
      diagnosticTimeline.record({ event: 'stream-healthy', operationId });
      this.options.updateEventStreamState('healthy');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let cursor = 0;
      let boundarySearchIndex = 0;
      // Buffered reads resolve as microtasks. Carry the budget across chunks so
      // a burst of individually cheap events still yields to timers and host IPC.
      let yieldedAt = Date.now();
      resetIdleTimer();
      while (true) {
        const { value, done } = await reader.read();
        if (!isCurrentStream()) return;
        if (done) {
          buffer += decoder.decode();
          // SSE dispatches only records terminated by a blank line. Replaying an
          // unterminated tail is safer than acknowledging a partially received ID.
          logger.warn('Event stream closed; reconnecting');
          shouldReconnect = true;
          break;
        }
        resetIdleTimer();
        diagnosticTimeline.streamActivity(operationId);
        if (
          !reconnectBackoffReset &&
          Date.now() - connectedAt >= OpenCodeTransport.EVENT_STABILITY_WINDOW_MS
        ) {
          this.eventReconnectDelay = 1000;
          this.eventReconnectCount = 0;
          reconnectBackoffReset = true;
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary: { index: number; length: number } | null;
        while ((boundary = findSseChunkBoundary(buffer, boundarySearchIndex))) {
          this.processSseChunk(buffer.slice(cursor, boundary.index), controller, generation);
          cursor = boundary.index + boundary.length;
          boundarySearchIndex = cursor;
          if (Date.now() - yieldedAt >= OpenCodeTransport.EVENT_PROCESSING_YIELD_MS) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            if (!isCurrentStream()) return;
            yieldedAt = Date.now();
          }
        }
        if (cursor > 0) {
          buffer = buffer.slice(cursor);
          cursor = 0;
        }
        // The longest delimiter is CRLF CRLF. Only its last three characters
        // can overlap the next chunk; the preceding data has already been scanned.
        boundarySearchIndex = Math.max(0, buffer.length - 3);
        if (buffer.length > OpenCodeTransport.EVENT_MAX_BUFFER_CHARS) {
          abortForReconnect(
            'Event stream buffer exceeded safety limit; reconnecting',
            'Event stream buffer overflow'
          );
          break;
        }
      }
    } catch (err: unknown) {
      if (controller.signal.aborted && !shouldReconnect) return;
      const message = err instanceof Error ? err.message : String(err);
      if (!shouldReconnect) {
        logger.warn(`Event stream error: ${message}`);
      }
      shouldReconnect = true;
    } finally {
      clearConnectTimer();
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (
        shouldReconnect &&
        this.isCurrentEventStream(controller, generation) &&
        this.options.getStatus().state === 'running' &&
        !this.options.isDisposing()
      ) {
        if (continuityEstablished) this.clearPendingAttentionRequests();
        this.options.updateEventStreamState('degraded');
        this.scheduleEventStreamReconnect(operationId);
      }
    }
  }

  private scheduleEventStreamReconnect(operationId: string) {
    if (this.eventReconnectTimer) clearTimeout(this.eventReconnectTimer);
    this.eventReconnectCount++;
    if (this.eventReconnectCount === OpenCodeTransport.EVENT_RECONNECT_WARNING_THRESHOLD) {
      logger.warn(
        `Event stream reconnect attempts reached ${OpenCodeTransport.EVENT_RECONNECT_WARNING_THRESHOLD}; continuing background retries while keeping REST requests available`
      );
    }
    const delay = this.getEventReconnectDelay();
    const generation = this.eventStreamGeneration;
    const url = this.options.getUrl();
    diagnosticTimeline.record({
      event: 'stream-retry',
      operationId,
      state: 'degraded',
      attempt: this.eventReconnectCount,
      delayMs: delay,
    });
    this.eventReconnectTimer = setTimeout(() => {
      this.eventReconnectTimer = null;
      if (
        this.options.isDisposing() ||
        this.options.getStatus().state !== 'running' ||
        generation !== this.eventStreamGeneration ||
        url !== this.options.getUrl()
      )
        return;
      void this.startEventStream(this.eventStreamDirectory, false).catch((error: unknown) => {
        logger.warn(
          `Event stream admission failed: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }, delay);
  }

  rescopeEventStream(directory: string | undefined): Promise<OpenCodeRescopeResult> {
    if (this.requestWorkspaceDirectory === directory && this.eventStreamDirectory === directory) {
      return Promise.resolve({ state: 'unchanged', directory });
    }

    this.requestWorkspaceDirectory = directory;
    this.eventStreamDirectory = directory;
    this.pathAliases.toServerDirectory(directory);
    diagnosticTimeline.record({ event: 'workspace-activated', directory });
    return Promise.resolve({ state: 'connected', directory });
  }

  getWorkspaceDirectory() {
    return this.requestWorkspaceDirectory;
  }

  stopEventStream() {
    this.resetEventStream();
    this.eventStreamServerUrl = undefined;
    this.lastEventId = '';
  }

  private resetEventStream() {
    this.eventStreamGeneration += 1;
    if (this.eventReconnectTimer) {
      clearTimeout(this.eventReconnectTimer);
      this.eventReconnectTimer = null;
    }
    if (this.eventController) {
      this.eventController.abort();
      this.eventController = null;
    }
  }

  private releaseRequestController(controller: AbortController) {
    this.requestControllers.delete(controller);
    if (this.requestControllers.size === 0) {
      for (const resolve of this.requestSettlementWaiters) resolve();
      this.requestSettlementWaiters.clear();
    }
  }

  abortRequests() {
    this.requestAdmissions = new WeakMap();
    for (const controller of this.requestControllers) {
      controller.abort();
    }
  }

  waitForRequestsToSettle(): Promise<void> {
    if (this.requestControllers.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.requestSettlementWaiters.add(resolve));
  }

  clearPendingAttentionRequests() {
    this.pendingAttentionRequests.clear();
  }

  hasPendingAttentionRequests(): boolean {
    return this.pendingAttentionRequests.size > 0;
  }

  getPendingAttentionSessionIDs(): string[] {
    return [...new Set(this.pendingAttentionRequests.values())];
  }

  getObservedSessionDirectories(): ReadonlyMap<string, string> {
    return new Map(this.observedSessionDirectories);
  }

  private processSseChunk(chunk: string, controller?: AbortController, generation?: number) {
    let data = '';
    let eventId: string | undefined;
    for (const line of chunk.split(/\r\n|[\r\n]/)) {
      if (line === 'id') {
        eventId = '';
      } else if (line.startsWith('id:')) {
        const value = line.slice(3).replace(/^ /, '');
        if (!value.includes('\0')) {
          eventId = value.length <= MAX_SERVER_EVENT_ID_LENGTH ? value : '';
        }
      } else if (line.startsWith('data:')) {
        const value = line.slice(5).trimStart();
        data = data.length === 0 ? value : `${data}\n${value}`;
      }
    }
    if (data.length === 0) return;
    if (
      controller &&
      generation !== undefined &&
      !this.isCurrentEventStream(controller, generation)
    ) {
      return;
    }
    // Advance before parsing so a malformed poison event is not replayed on every reconnect.
    if (eventId !== undefined) this.lastEventId = eventId;
    if (data.length > OpenCodeTransport.EVENT_MAX_PAYLOAD_CHARS) {
      logger.warn(
        `Ignoring oversized event stream payload (${data.length} chars > ${OpenCodeTransport.EVENT_MAX_PAYLOAD_CHARS})`
      );
      return;
    }
    let parsed: unknown;
    try {
      parsed = this.pathAliases.fromServer(JSON.parse(data));
    } catch (err) {
      logger.warn(
        `Ignoring malformed event stream payload: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }
    const record = asRecord(parsed);
    if (this.apiVersion === 2 && isString(record?.type) && asRecord(record.data)) {
      this.v2.observe(
        record.type,
        asRecord(record.data)!,
        isString(record.id) ? record.id : undefined,
        isString(asRecord(record.location)?.directory)
          ? String(asRecord(record.location)?.directory)
          : undefined,
        record.created,
        asRecord(record.durable)?.seq
      );
    }
    const sessionID = asRecord(record?.data)?.sessionID;
    const events =
      this.apiVersion === 2
        ? projectV2Event(parsed, isString(sessionID) ? this.v2.eventContext(sessionID) : undefined)
        : [parsed];
    for (const event of events) {
      if (this.apiVersion === 1) {
        const parsedEvent = parseServerEvent(event);
        if (
          (parsedEvent?.type === 'session.created' || parsedEvent?.type === 'session.updated') &&
          isV2Session(asRecord(parsedEvent.properties)?.info)
        ) {
          continue;
        }
        if (
          parsedEvent?.type === 'message.updated' &&
          isV1RulePlaceholderMessage(asRecord(parsedEvent.properties)?.info)
        ) {
          continue;
        }
      }
      try {
        this.observeServerEvent(event);
      } catch (err) {
        logger.warn(`Event observation threw: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        this.options.emitEvent(event);
      } catch (err) {
        logger.warn(`Event listener threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private observeServerEvent(event: unknown) {
    const parsed = parseServerEvent(event);
    if (!parsed) return;
    const type = parsed.type;
    const props = asRecord(parsed.properties);
    const requestProps = asRecord(props?.info) || props;
    const eventDirectory = parsed.workspaceDirectory;
    const rememberSessionDirectory = (
      sessionID: string | undefined,
      directory = eventDirectory
    ) => {
      if (sessionID && directory) this.observedSessionDirectories.set(sessionID, directory);
    };

    switch (type) {
      case 'session.created':
      case 'session.updated': {
        const info = asRecord(props?.info);
        rememberSessionDirectory(getString(info?.id), getString(info?.directory) || eventDirectory);
        break;
      }
      case 'session.status':
      case 'session.idle':
        rememberSessionDirectory(getString(props?.sessionID));
        break;
      case 'permission.updated':
      case 'permission.asked':
      case 'permission.v2.asked':
      case 'question.asked':
      case 'question.v2.asked': {
        const requestID =
          getString(requestProps?.id) ||
          getString(requestProps?.permissionID) ||
          getString(requestProps?.requestID);
        const sessionID = getString(requestProps?.sessionID);
        if (requestID && sessionID) {
          this.pendingAttentionRequests.set(requestID, sessionID);
          rememberSessionDirectory(sessionID);
        }
        break;
      }
      case 'permission.replied':
      case 'permission.v2.replied':
      case 'question.replied':
      case 'question.rejected':
      case 'question.v2.replied':
      case 'question.v2.rejected': {
        const requestID =
          getString(requestProps?.id) ||
          getString(requestProps?.permissionID) ||
          getString(requestProps?.requestID);
        if (requestID) {
          this.pendingAttentionRequests.delete(requestID);
        }
        break;
      }
      case 'session.deleted': {
        const sessionID = getString(props?.sessionID) || getString(asRecord(props?.info)?.id);
        if (!sessionID) break;
        for (const [requestID, requestSessionID] of this.pendingAttentionRequests.entries()) {
          if (requestSessionID === sessionID) {
            this.pendingAttentionRequests.delete(requestID);
          }
        }
        this.observedSessionDirectories.delete(sessionID);
        break;
      }
      case 'server.instance.disposed': {
        const disposedIdentity = normalizeWorkspaceIdentity(eventDirectory);
        if (!disposedIdentity) break;
        for (const [sessionID, directory] of this.observedSessionDirectories) {
          if (normalizeWorkspaceIdentity(directory) === disposedIdentity) {
            this.observedSessionDirectories.delete(sessionID);
          }
        }
        break;
      }
      case 'global.disposed': {
        this.observedSessionDirectories.clear();
        break;
      }
    }
  }

  private getEventReconnectDelay() {
    const delay = this.eventReconnectDelay;
    this.eventReconnectDelay = Math.min(delay * 2, OpenCodeTransport.MAX_EVENT_RECONNECT_DELAY_MS);
    const minDelay = Math.round(delay * 0.8);
    const maxDelay = Math.round(
      Math.min(delay * 1.2, OpenCodeTransport.MAX_EVENT_RECONNECT_DELAY_MS)
    );
    const jitterWindow = Math.max(maxDelay - minDelay, 0);
    return minDelay + Math.round(Math.random() * jitterWindow);
  }

  private isCurrentEventStream(controller: AbortController, generation: number) {
    return this.eventController === controller && this.eventStreamGeneration === generation;
  }
}

async function readResponseText(
  response: Response,
  maxBytes?: number,
  stripSummaryDiffs = false,
  maxProjectedBytes = maxBytes,
  stripMessageParts = false,
  stripToolAttachments = false,
  onReceived?: (bytes: number) => void,
  keepQuestionTimings = false
): Promise<string> {
  if (!maxBytes) return response.text();

  const contentLength = Number(response.headers?.get('content-length'));
  if (!stripSummaryDiffs && Number.isFinite(contentLength) && contentLength > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {}
    throw new OpenCodeResponseTooLargeError(maxBytes);
  }
  if (!response.body) {
    const text = await response.text();
    onReceived?.(Buffer.byteLength(text, 'utf8'));
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new OpenCodeResponseTooLargeError(maxBytes);
    }
    const projected =
      stripSummaryDiffs || stripMessageParts || stripToolAttachments
        ? stripLargeArrays(
            text,
            stripSummaryDiffs,
            stripMessageParts,
            stripToolAttachments,
            keepQuestionTimings
          )
        : text;
    if (maxProjectedBytes && Buffer.byteLength(projected, 'utf8') > maxProjectedBytes) {
      throw new OpenCodeResponseTooLargeError(maxProjectedBytes);
    }
    return projected;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const projector =
    stripSummaryDiffs || stripMessageParts || stripToolAttachments
      ? new LargeArrayProjector(
          stripSummaryDiffs,
          stripMessageParts,
          stripToolAttachments,
          keepQuestionTimings
        )
      : null;
  let bytes = 0;
  let projectedBytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      onReceived?.(value.byteLength);
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new OpenCodeResponseTooLargeError(maxBytes);
      }
      const chunk = projector
        ? projector.write(decoder.decode(value, { stream: true }))
        : decoder.decode(value, { stream: true });
      projectedBytes += Buffer.byteLength(chunk, 'utf8');
      if (maxProjectedBytes && projectedBytes > maxProjectedBytes) {
        await reader.cancel();
        throw new OpenCodeResponseTooLargeError(maxProjectedBytes);
      }
      text += chunk;
    }
    const finalChunk = projector
      ? projector.write(decoder.decode()) + projector.finish()
      : decoder.decode();
    projectedBytes += Buffer.byteLength(finalChunk, 'utf8');
    if (maxProjectedBytes && projectedBytes > maxProjectedBytes) {
      throw new OpenCodeResponseTooLargeError(maxProjectedBytes);
    }
    return text + finalChunk;
  } finally {
    reader.releaseLock();
  }
}

function stripLargeArrays(
  text: string,
  stripSummaryDiffs: boolean,
  stripMessageParts: boolean,
  stripToolAttachments: boolean,
  keepQuestionTimings: boolean
): string {
  const projector = new LargeArrayProjector(
    stripSummaryDiffs,
    stripMessageParts,
    stripToolAttachments,
    keepQuestionTimings
  );
  return projector.write(text) + projector.finish();
}

type JsonContainer = { type: 'array' } | { type: 'object'; expectingKey: boolean };
type StrippedArrayKey = 'attachments' | 'diffs' | 'parts';

class LargeArrayProjector {
  private readonly stack: JsonContainer[] = [];
  private inString = false;
  private escaped = false;
  private key = '';
  private collectingKey = false;
  private pendingArrayKey: StrippedArrayKey | null = null;
  private stripNextArrayKey: StrippedArrayKey | null = null;
  private strippedArrayKey: StrippedArrayKey | null = null;
  private stripping = false;
  private stripDepth = 0;
  private stripInString = false;
  private stripEscaped = false;
  private toolTimings: ToolTimingScanner | null = null;

  constructor(
    private readonly stripSummaryDiffs = true,
    private readonly stripMessageParts = false,
    private readonly stripToolAttachments = false,
    private readonly keepQuestionTimings = false
  ) {}

  write(chunk: string): string {
    let output = '';
    let index = 0;
    while (index < chunk.length) {
      if (this.stripping) {
        const nextIndex = this.toolTimings
          ? this.toolTimings.consume(chunk, index)
          : this.consumeStrippedChunk(chunk, index);
        if (nextIndex < 0) return output;
        if (this.toolTimings) {
          output += JSON.stringify(questionTimingParts(this.toolTimings.parts));
          this.toolTimings = null;
          this.stripping = false;
        } else {
          output +=
            this.strippedArrayKey === 'diffs'
              ? '[],"diffsOmitted":true,"diffsTruncated":true'
              : '[]';
        }
        this.strippedArrayKey = null;
        index = nextIndex;
        continue;
      }

      const char = chunk[index]!;
      index += 1;
      if (this.inString) {
        output += char;
        if (this.escaped) {
          this.escaped = false;
          if (this.collectingKey && this.key.length < 32) this.key += char;
          continue;
        }
        if (char === '\\') {
          this.escaped = true;
          continue;
        }
        if (char === '"') {
          this.inString = false;
          if (this.collectingKey) {
            if (this.stripSummaryDiffs && this.key === 'diffs') {
              this.pendingArrayKey = 'diffs';
            } else if (this.stripMessageParts && this.key === 'parts') {
              this.pendingArrayKey = 'parts';
            } else if (this.stripToolAttachments && this.key === 'attachments') {
              this.pendingArrayKey = 'attachments';
            } else {
              this.pendingArrayKey = null;
            }
          }
          continue;
        }
        if (this.collectingKey && this.key.length < 32) this.key += char;
        continue;
      }

      if (this.pendingArrayKey && char === ':') {
        output += char;
        this.stripNextArrayKey = this.pendingArrayKey;
        this.pendingArrayKey = null;
        const object = this.currentObject();
        if (object) object.expectingKey = false;
        continue;
      }
      if (this.pendingArrayKey && !/\s/.test(char)) this.pendingArrayKey = null;
      if (this.stripNextArrayKey && char === '[') {
        this.strippedArrayKey = this.stripNextArrayKey;
        this.stripNextArrayKey = null;
        this.stripping = true;
        this.stripDepth = 1;
        if (this.keepQuestionTimings && this.strippedArrayKey === 'parts')
          this.toolTimings = new ToolTimingScanner();
        continue;
      }
      if (this.stripNextArrayKey && !/\s/.test(char)) this.stripNextArrayKey = null;

      output += char;
      if (char === '"') {
        this.inString = true;
        this.escaped = false;
        this.collectingKey = this.currentObject()?.expectingKey === true;
        this.key = '';
      } else if (char === '{') {
        this.stack.push({ type: 'object', expectingKey: true });
      } else if (char === '[') {
        this.stack.push({ type: 'array' });
      } else if (char === '}' || char === ']') {
        this.stack.pop();
      } else if (char === ',') {
        const object = this.currentObject();
        if (object) object.expectingKey = true;
      } else if (char === ':') {
        const object = this.currentObject();
        if (object) object.expectingKey = false;
      }
    }
    return output;
  }

  finish(): string {
    if (this.stripping || this.inString) throw new Error('Malformed JSON response');
    return '';
  }

  private currentObject(): Extract<JsonContainer, { type: 'object' }> | undefined {
    const current = this.stack[this.stack.length - 1];
    return current?.type === 'object' ? current : undefined;
  }

  private consumeStrippedChunk(chunk: string, start: number): number {
    for (let index = start; index < chunk.length; index += 1) {
      const code = chunk.charCodeAt(index);
      if (this.stripInString) {
        if (this.stripEscaped) this.stripEscaped = false;
        else if (code === 92) this.stripEscaped = true;
        else if (code === 34) this.stripInString = false;
        continue;
      }
      if (code === 34) this.stripInString = true;
      else if (code === 91 || code === 123) this.stripDepth += 1;
      else if (code === 93 || code === 125) this.stripDepth -= 1;
      if (this.stripDepth !== 0) continue;
      this.stripping = false;
      return index + 1;
    }
    return -1;
  }
}

/** Longest key or value the scanner compares. Longer text is never a tool name or a time. */
const TOOL_TIMING_TEXT_LIMIT = 64;

type ScannedTool = { type?: string; tool?: string; state: { time: UnknownRecord } };

/** Reads tool names and times from a `parts` array without holding any part body in memory. */
class ToolTimingScanner {
  readonly parts: ScannedTool[] = [];
  /** The key being read in each open object of the current part, or `[]` for an array. */
  private readonly path: string[] = [];
  private part: ScannedTool = { state: { time: {} } };
  private text = '';
  private inString = false;
  private escaped = false;

  /** Returns the index after the array's closing bracket, or -1 when it needs another chunk. */
  consume(chunk: string, start: number): number {
    for (let index = start; index < chunk.length; index += 1) {
      const char = chunk[index]!;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (char === '\\') this.escaped = true;
        else if (char === '"') {
          this.inString = false;
          continue;
        }
        if (this.text.length <= TOOL_TIMING_TEXT_LIMIT) this.text += char;
      } else if (char === '"') this.inString = true;
      else if (char === ':') {
        this.path[this.path.length - 1] = this.text;
        this.text = '';
      } else if (char === '{' || char === '[') {
        this.path.push(char === '[' ? '[]' : '');
      } else if (char === ',' || char === '}' || char === ']') {
        this.readValue();
        if (char === ',') continue;
        if (!this.path.length) return index + 1;
        this.path.pop();
        if (this.path.length) continue;
        this.parts.push(this.part);
        this.part = { state: { time: {} } };
      } else if (char > ' ' && this.text.length <= TOOL_TIMING_TEXT_LIMIT) this.text += char;
    }
    return -1;
  }

  private readValue(): void {
    const { path, text } = this;
    this.text = '';
    if (!text) return;
    const key = path[path.length - 1];
    if (path.length === 1 && (key === 'type' || key === 'tool')) this.part[key] = text;
    else if (
      path.length === 3 &&
      path[0] === 'state' &&
      path[1] === 'time' &&
      (key === 'start' || key === 'end')
    )
      this.part.state.time[key] = Number(text);
  }
}

function getResponseErrorMessage(data: unknown, fallback: string) {
  const record = asRecord(data);
  const direct =
    getString(record?.message) || getString(record?.detail) || getString(record?.error);
  if (direct) return direct;

  const nestedData = asRecord(record?.data);
  const nested = getString(nestedData?.message) || getString(nestedData?.detail);
  if (nested) return nested;

  return fallback;
}
