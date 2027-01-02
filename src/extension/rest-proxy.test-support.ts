/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import { expect, onTestFinished, vi, type Mock } from 'vitest';

import { RestProxy } from './rest-proxy';
import type { RestProxyCallbacks } from './rest-proxy/types';
import type { QueuedMessageStore } from './queued-message-store';
import { SessionStateManager } from './session-state-manager';
import type { OpenCodeServerMemoryPermission } from '../shared/opencode-types';
import type { RecycleBinEntry } from '../shared/protocol';
const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  vscode: {
    commands: {
      executeCommand: vi.fn(() => Promise.resolve()),
    },
    window: {
      activeTextEditor: undefined as unknown,
      activeTerminal: undefined as unknown,
      createTerminal: vi.fn(() => ({ show: vi.fn(), sendText: vi.fn() })),
      showOpenDialog: vi.fn(() => Promise.resolve(undefined)),
      showTextDocument: vi.fn(() => Promise.resolve()),
      showInformationMessage: vi.fn(() => Promise.resolve(undefined)),
      showErrorMessage: vi.fn(() => Promise.resolve(undefined)),
    },
    workspace: {
      textDocuments: [],
      getWorkspaceFolder: vi.fn(() => undefined),
      getConfiguration: vi.fn(() => ({
        get: vi.fn<() => string | undefined>(() => undefined),
        inspect: vi.fn((_key?: string) => ({ globalValue: undefined as unknown })),
      })),
      asRelativePath: vi.fn((uri: { fsPath: string }) => uri.fsPath),
      fs: {
        readFile: vi.fn(),
        writeFile: vi.fn((_uri: { fsPath: string }, _encoded: Uint8Array) => Promise.resolve()),
        stat: vi.fn(),
        createDirectory: vi.fn(() => Promise.resolve()),
      },
      openTextDocument: vi.fn(() => Promise.resolve({})),
    },
    Uri: {
      file: vi.fn((fsPath: string) => ({ fsPath, toString: () => fsPath })),
    },
  },
}));

vi.mock('vscode', () => mocks.vscode);
vi.mock('./logger', () => ({ logger: mocks.logger }));
export { mocks };
export type SanitizedMessageResponse = {
  id: number;
  data: SanitizedMessageEntry[];
};

export type SanitizedMessageEntry = {
  info: { id: string; [key: string]: unknown };
  parts: Array<{ id: string }>;
};

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export const allViewsEligible = () => true;

// Proxy work settles within a few event-loop turns; poll often instead of at the 50 ms default.
// On the fake clock, `vi.waitFor` would advance timers synchronously, ahead of pending
// microtasks; step the clock asynchronously instead.
export async function settle(assertion: () => void): Promise<void> {
  if (!vi.isFakeTimers()) return vi.waitFor(assertion, { interval: 5 });
  for (let step = 0; ; step += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      if (step >= 200) throw error;
    }
    await vi.advanceTimersByTimeAsync(5);
  }
}

/** Run the current test on a fake clock, so late work is released by advancing it. */
export function useFakeClock() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}
/** How long a pending operation is held open before checking that nothing repeated meanwhile. */
export const PENDING_WINDOW_MS = 50;

export function withSignal(options: Record<string, unknown> = {}) {
  return { ...options, signal: expect.any(AbortSignal) };
}

/** Editor context with the given workspace and no active file, selection, or diagnostics. */
export function workspaceContext(workspace: {
  workspacePath: string;
  workspaceDirectory?: string;
  workspaceFolders?: Array<{ name: string; path: string }>;
}) {
  return { ...workspace, activeFile: null, selection: null, diagnostics: [] };
}

export function createCallbacks(overrides: Partial<RestProxyCallbacks> = {}): RestProxyCallbacks {
  const serverMemoryPermissions = new Map<string, OpenCodeServerMemoryPermission>();
  return {
    server: {
      apiVersion: 1,
      sessionListRevision: undefined,
      getWorkspaceCwd: vi.fn(() => '/repo'),
      request: vi.fn(() => Promise.resolve(undefined)),
      editorDirectory: (directory) => directory,
      workspaceDirectory: (directory) => directory,
      savedDirectories: () => Promise.resolve([]),
      learnLoadedDirectories: () => Promise.resolve([]),
    },
    contextProvider: {
      context: workspaceContext({
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'repo', path: '/repo' }],
      }),
      getOpenWorkspaceRoot: vi.fn((path: string) => path),
      readFile: vi.fn(() => Promise.resolve(null as string | null)),
      resolvePath: vi.fn(() => Promise.resolve(null)),
      validateCitationPaths: vi.fn(() => Promise.resolve([])),
      resolveCitationSymbols: vi.fn(() => Promise.resolve([])),
    },
    providerLimitService: {
      get: vi.fn(() =>
        Promise.resolve({
          providerID: 'test',
          modelID: null,
          status: 'unsupported' as const,
          source: 'opencode' as const,
          checkedAt: 0,
          note: '',
        })
      ),
    },
    activateSession: vi.fn(() => Promise.resolve()),
    showWorktreeFiles: vi.fn(() => Promise.resolve()),
    showWorktreeChanges: vi.fn(() => Promise.resolve()),
    closeWorktreeFiles: vi.fn(() => Promise.resolve()),
    sessionState: {
      handleServerEvent: vi.fn(),
      getSessionWorkspaceMatch: vi.fn(() => true),
      isSessionInWorkspace: vi.fn(() => true),
      workspaceScopeFor: vi.fn(() => 'folder' as const),
      sessionLineageFor: vi.fn((sessionID: string) => [sessionID]),
      pending: new Map(),
      markSessionBusy: vi.fn((sessionID: string) => ({ sessionID, id: 1 })),
      beginPendingAttentionReconciliation: vi.fn((kind: 'permission' | 'question') => ({
        kind,
        mutationRevision: 0,
        requestGeneration: 1,
      })),
      finishPendingAttentionReconciliation: vi.fn(),
      deferPromptFailure: vi.fn(),
      reconcilePromptFailure: vi.fn(),
      reconcilePendingAttention: vi.fn(),
      removeSessions: vi.fn(),
    },
    sessionTrash: {
      hiddenSessionIds: () => new Set<string>(),
      cleanupExpired: vi.fn(() => Promise.resolve([] as never[])),
      deletePermanently: vi.fn(() => Promise.resolve(null)),
      empty: vi.fn(() => Promise.resolve([] as never[])),
      filterVisibleSessionRequests: vi.fn(<T>(arr: T[]) => arr) as never,
      filterVisibleSessions: vi.fn(<T>(arr: T[]) => arr) as never,
      filterVisibleSessionStatuses: vi.fn(<T>(obj: Record<string, T>) => obj) as never,
      isHidden: vi.fn(() => false),
      list: vi.fn(() => []),
      moveToTrash: vi.fn(() => Promise.resolve(null)),
      restore: vi.fn(() => Promise.resolve(null)),
    },
    pinnedSessions: {
      reorder: vi.fn((_sourceSessionID: string, _targetSessionID: string) =>
        Promise.resolve(['session-1', 'session-2'])
      ),
      setPinned: vi.fn((_sessionID: string, pinned: boolean) =>
        Promise.resolve(pinned ? ['session-1'] : [])
      ),
    },
    todoSessions: {
      setTodo: vi.fn((_sessionID: string, todo: boolean) =>
        Promise.resolve(todo ? ['session-1'] : [])
      ),
    },
    continuations: {
      reserveRetry: vi.fn(async () => ({ state: 'exhausted' as const })),
      claimRetry: vi.fn(async () => false),
      retryAt: vi.fn(() => undefined),
      isClaimed: vi.fn(() => false),
      mayContinue: vi.fn(() => true),
      mayStart: vi.fn(() => true),
      stopSince: vi.fn(() => undefined),
    },
    hiddenSessions: {
      hiddenSessionIds: () => new Set<string>(),
      registerPendingTitle: vi.fn(),
      forgetPendingTitle: vi.fn(),
      hide: vi.fn(),
      filterVisibleSessionRequests: vi.fn(<T>(arr: T[]) => arr) as never,
      filterVisibleSessions: vi.fn(<T>(arr: T[]) => arr) as never,
      filterVisibleSessionStatuses: vi.fn(<T>(obj: Record<string, T>) => obj) as never,
      isHidden: vi.fn(() => false),
      observeSessionList: vi.fn(() => []),
      retainUntilDeleted: vi.fn(),
    },
    autoApproveJudge: {
      judge: vi.fn(() => Promise.resolve({ decision: 'ask' as const, reason: 'test' })),
      resolveModel: vi.fn(() => Promise.resolve(null)),
    },
    dictationPolish: { polish: vi.fn(() => Promise.resolve({ text: 'Polished.' })) },
    shellTitles: { generate: vi.fn(() => Promise.resolve({ title: 'Running tests' })) },
    sessionTitleFallback: {
      trackUntitledCreation: vi.fn(),
      onExplicitRename: vi.fn(),
      renameIfUntitled: vi.fn(() => Promise.resolve(null)),
    },
    simulateNoProviders: false,
    getRequestGeneration: vi.fn(() => 1),
    getStatus: vi.fn(() => ({ state: 'running' as const, url: 'http://127.0.0.1:4096' })),
    ensureServerStarted: vi.fn(() => Promise.resolve('http://127.0.0.1:4096')),
    confirmPromptAdmission: vi.fn(() => Promise.resolve(true)),
    isPermissionAutomationLeaseCurrent: vi.fn(() => true),
    beginQueuedMessageDispatchClaim: vi.fn(() => Promise.resolve(true)),
    isQueuedMessageDispatchClaimCurrent: vi.fn(() => true),
    completeQueuedMessageDispatchClaim: vi.fn(() => Promise.resolve(true)),
    releaseQueuedMessageDispatchClaim: vi.fn(),
    updatePermissionMode: vi.fn(() => Promise.resolve(undefined)),
    allowPermissionForSession: vi.fn(() => Promise.resolve(undefined)),
    cleanupExpiredRecycleBin: vi.fn(() => Promise.resolve()),
    removeSessionImages: vi.fn(() => Promise.resolve()),
    rememberServerMemoryPermissions: vi.fn((rules) => {
      for (const rule of rules) {
        serverMemoryPermissions.set(`${rule.projectID}\0${rule.id}`, rule);
      }
    }),
    forgetServerMemoryPermission: vi.fn((rule) => {
      serverMemoryPermissions.delete(`${rule.projectID}\0${rule.id}`);
    }),
    getServerMemoryPermissions: vi.fn((projectID) =>
      [...serverMemoryPermissions.values()].filter((rule) => rule.projectID === projectID)
    ),
    postApiResponse: vi.fn(),
    ...overrides,
  };
}

export function serverWith(request: unknown) {
  return { ...createCallbacks().server, request } as never;
}

export type CallbackGroup =
  | 'server'
  | 'contextProvider'
  | 'sessionState'
  | 'sessionTrash'
  | 'pinnedSessions'
  | 'hiddenSessions';

/**
 * A default callback group from `createCallbacks` with some members replaced. Overrides are
 * type-checked against the group; mocks that deliberately do not match it are cast where used.
 */
export function callbackPart<K extends CallbackGroup>(
  key: K,
  overrides: Partial<RestProxyCallbacks[K]>
): RestProxyCallbacks[K] {
  return { ...createCallbacks()[key], ...overrides };
}

export const siblingRoots = () => [
  { name: 'repo-a', path: '/repo-a' },
  { name: 'repo-b', path: '/repo-b' },
];
export const openSiblingRoot = (directory: string) =>
  directory === '/repo-a' || directory === '/repo-b' ? directory : null;

export function openSiblingRoots(callbacks: RestProxyCallbacks) {
  callbacks.contextProvider.context.workspaceFolders = siblingRoots();
  callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn(openSiblingRoot);
}

/** Dispatch-claim callbacks that drive a real queue on behalf of the `view-a` webview. */
export function queueDispatchCallbacks(queue: QueuedMessageStore): Partial<RestProxyCallbacks> {
  return {
    beginQueuedMessageDispatchClaim: (sessionId, itemId, lease, requestId, messageId) =>
      queue.beginDispatchAdmission('view-a', sessionId, itemId, lease, requestId, messageId),
    isQueuedMessageDispatchClaimCurrent: (sessionId, itemId, lease, requestId) =>
      queue.isDispatchAdmissionCurrent('view-a', sessionId, itemId, lease, requestId),
    completeQueuedMessageDispatchClaim: async (sessionId, itemId, lease, requestId) => {
      const completion = queue.completeDispatchAdmission(
        'view-a',
        sessionId,
        itemId,
        lease,
        requestId
      );
      if (!completion) return false;
      await completion;
      return true;
    },
    releaseQueuedMessageDispatchClaim: (sessionId, itemId, lease, requestId) =>
      queue.releaseDispatchAdmission('view-a', sessionId, itemId, lease, requestId),
  };
}

/** A session state manager backed by in-memory, no-op persistence. */
export function createSessionStateManager() {
  return new SessionStateManager(
    {
      get: vi.fn(),
      set: vi.fn(() => Promise.resolve()),
      remove: vi.fn(() => Promise.resolve()),
    } as never,
    { onStatusChange: vi.fn() },
    { shouldShow: () => false }
  );
}

/** A proxy in the given history scope where only `/repo` is an open workspace root. */
export function createProjectScopeProxy(
  request: unknown,
  scope: 'project' | 'descendants' = 'project'
) {
  const callbacks = createCallbacks({
    getSessionHistoryScope: () => scope,
    server: serverWith(request),
  });
  callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
    path === '/repo' ? '/repo' : null
  );
  return createProxy(callbacks);
}

/** An unsaved multi-root workspace: `/repo-b` is active, and `/repo-a` is its first root. */
export function openUnsavedSiblingWorkspace(callbacks: RestProxyCallbacks) {
  callbacks.contextProvider.context.workspacePath = '/repo-b';
  callbacks.contextProvider.context.workspaceDirectory = '/repo-a';
  openSiblingRoots(callbacks);
}

export function siblingRootsContextProvider(workspacePath: string) {
  return {
    ...createCallbacks().contextProvider,
    context: workspaceContext({
      workspacePath,
      workspaceFolders: siblingRoots(),
    }),
    getOpenWorkspaceRoot: vi.fn(openSiblingRoot),
  } as never;
}

export function createProxy(overrides: Partial<RestProxyCallbacks> = {}) {
  const callbacks = createCallbacks(overrides);
  return { proxy: new RestProxy(callbacks), callbacks };
}

export function expectApiResponse(
  callbacks: RestProxyCallbacks,
  response: { id: number; data?: unknown; error?: string }
) {
  expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, response);
}

export function expectLastApiResponse(
  callbacks: RestProxyCallbacks,
  response: { id: number; data?: unknown; error?: string }
) {
  expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, response);
}

export function makePayload(id: number, method: string, path: string, body?: unknown) {
  return { id, method, path, body };
}

/** The turn that follow-up requests describe. */
export const FOLLOWUP_SOURCE = {
  assistantMessageId: 'a',
  userMessageId: 'u',
  userPrompt: 'Review',
  answer: 'One bug remains',
};

/**
 * Serve one project config file through the VS Code filesystem mock; every other path is
 * missing. Also clears earlier config writes.
 */
export function serveProjectConfig(path: string, raw: string) {
  mocks.vscode.workspace.textDocuments = [];
  mocks.vscode.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
    uri.fsPath === path
      ? Promise.resolve(new TextEncoder().encode(raw))
      : Promise.reject({ code: 'FileNotFound' })
  );
  mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: raw.length });
  mocks.vscode.workspace.fs.writeFile.mockClear();
}

/** How many requests a server mock received for exactly this path. */
export function requestsTo(request: { mock: { calls: unknown[][] } }, path: string) {
  return request.mock.calls.filter(([, requestPath]) => requestPath === path).length;
}

/**
 * A server mock that lists these pending permission requests and answers nothing else. Each read
 * returns fresh objects, as independent HTTP responses would.
 */
export function pendingPermissionServer(requests: unknown[]) {
  return vi.fn((method: string, path: string) =>
    Promise.resolve(
      method === 'GET' && path === '/permission' ? structuredClone(requests) : undefined
    )
  );
}

/**
 * Serve `/repo/opencode.json` through the VS Code filesystem mock and keep the latest write in
 * `raw`; every other path is missing.
 */
export function serveWritableProjectConfig(initial: string) {
  const file = { raw: initial };
  mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
    if (uri.fsPath !== '/repo/opencode.json') throw { code: 'FileNotFound' };
    return new TextEncoder().encode(file.raw);
  });
  mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 3, type: 0, ctime: 1 });
  mocks.vscode.workspace.fs.writeFile.mockImplementation(
    async (_uri: { fsPath: string }, encoded: Uint8Array) => {
      file.raw = new TextDecoder().decode(encoded);
    }
  );
  return file;
}

/** A conversation moved from `/repo` to `/outside`, as the transfer catalog reports it. */
export function transferredToOutside() {
  return {
    id: 'moved',
    projectID: 'project-1',
    directory: '/outside',
    title: 'Transferred conversation',
    version: '2',
    time: { created: 1, updated: 2 },
    transfer: { originDirectory: '/repo', available: false },
  };
}

/** The VS Code configuration that the `vscode` mock returns by default. */
export function defaultConfiguration() {
  return {
    get: vi.fn(() => undefined),
    inspect: vi.fn(() => ({ globalValue: undefined })),
  };
}

export function recycleBinEntry(
  rootID: string,
  directory: string,
  sessionIDs: string[] = [rootID]
): RecycleBinEntry {
  const session = (id: string) => ({
    id,
    projectID: 'project-1',
    directory,
    title: id,
    version: '1',
    time: { created: 1, updated: 2 },
  });
  return {
    rootID,
    deletedAt: 1,
    expiresAt: 2,
    root: session(rootID),
    sessions: sessionIDs.map(session),
  };
}

export function makeSessionMessage(messageID: string, partID: string, sessionID = 's1') {
  return {
    info: {
      id: messageID,
      sessionID,
      role: 'user',
      time: { created: 1234567890 },
    },
    parts: [{ id: partID, messageID, sessionID, type: 'text', text: messageID }],
  };
}

export async function requestSanitizedMessagePage(messages: unknown[]) {
  const serverRequest = vi.fn(() => Promise.resolve({ data: messages }));
  const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

  await proxy.handleRequest(makePayload(118, 'GET', '/session/s1/message?limit=50'));

  const response = (callbacks.postApiResponse as Mock<RestProxyCallbacks['postApiResponse']>).mock
    .calls[0]![1] as { id: number; data: { items: SanitizedMessageEntry[] } };
  return response.data.items;
}
