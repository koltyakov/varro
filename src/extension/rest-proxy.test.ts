/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import { describe, expect, it, vi, type Mock } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  vscode: {
    commands: {
      executeCommand: vi.fn(() => Promise.resolve()),
    },
    window: {
      activeTextEditor: undefined as unknown,
      activeTerminal: undefined as unknown,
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

import {
  InternalHelperCleanupCoordinator,
  RestProxy,
  getOpenCodeDirectoryHeaders,
  resolveOpenCodeProjectConfigPaths,
  scopeOpenCodeRequest,
} from './rest-proxy';
import { createStepFilesBudget } from './session-step-files';
import type { RestProxyCallbacks } from './rest-proxy';
import { SharedThumbnailClient } from './image-thumbnail-shared-client';
import { RemoteImages } from './remote-images';
import { LocalImages } from './local-images';
import * as workspaceProblems from './workspace-problems';
import { OpenCodeResponseTooLargeError, type OpenCodeRequestOptions } from './open-code-transport';
import { OpenCodeV2Adapter } from './opencode-v2-adapter';
import { OpenCodeV2SessionState } from './opencode-v2-session-state';
import { HiddenSessionManager } from './hidden-session-manager';
import { PromptCompletionService } from './prompt-completion-service';
import { FollowupService } from './followup-service';
import { QueuedMessageStore } from './queued-message-store';
import { SessionStateManager } from './session-state-manager';
import { ServerMemoryPermissionStore } from './server-memory-permission-store';
import { fixture as testFixture } from '../webview/test-fixtures';
import type { OpenCodeServerMemoryPermission, Session } from '../shared/opencode-types';
import type { Persistence } from '../shared/persistence';
import type { RecycleBinEntry, SessionStepFiles } from '../shared/protocol';
import { asRecord, isString } from '../shared/type-utils';
import { readLocalSessionSummary as readLocalSummary } from './local-session-summary';

type SanitizedMessageResponse = {
  id: number;
  data: SanitizedMessageEntry[];
};

type SanitizedMessageEntry = {
  info: { id: string; [key: string]: unknown };
  parts: Array<{ id: string }>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const allViewsEligible = () => true;

function withSignal(options: Record<string, unknown> = {}) {
  return { ...options, signal: expect.any(AbortSignal) };
}

function createCallbacks(overrides: Partial<RestProxyCallbacks> = {}): RestProxyCallbacks {
  const serverMemoryPermissions = new Map<string, OpenCodeServerMemoryPermission>();
  return {
    server: {
      apiVersion: 1,
      getWorkspaceCwd: vi.fn(() => '/repo'),
      request: vi.fn(() => Promise.resolve(undefined)),
    },
    contextProvider: {
      context: {
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'repo', path: '/repo' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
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
    hiddenSessions: {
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
    sessionTitleFallback: {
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

function serverWith(request: unknown) {
  return { ...createCallbacks().server, request } as never;
}

const siblingRoots = () => [
  { name: 'repo-a', path: '/repo-a' },
  { name: 'repo-b', path: '/repo-b' },
];
const openSiblingRoot = (directory: string) =>
  directory === '/repo-a' || directory === '/repo-b' ? directory : null;

function openSiblingRoots(callbacks: RestProxyCallbacks) {
  callbacks.contextProvider.context.workspaceFolders = siblingRoots();
  callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn(openSiblingRoot);
}

function siblingRootsContextProvider(workspacePath: string) {
  return {
    ...createCallbacks().contextProvider,
    context: {
      workspacePath,
      workspaceFolders: siblingRoots(),
      activeFile: null,
      selection: null,
      diagnostics: [],
    },
    getOpenWorkspaceRoot: vi.fn(openSiblingRoot),
  } as never;
}

function createProxy(overrides: Partial<RestProxyCallbacks> = {}) {
  const callbacks = createCallbacks(overrides);
  return { proxy: new RestProxy(callbacks), callbacks };
}

describe('cross-project session references', () => {
  it.each([1, 2] as const)(
    'reads only metadata on API V%s without granting workspace access',
    async (apiVersion) => {
      const source = {
        id: 'ses_other',
        title: 'Other project',
        directory: '/other',
        permission: ['secret'],
        metadata: { secret: true },
      };
      const server = {
        ...createCallbacks().server,
        apiVersion,
        request: vi.fn(async () => source),
      };
      const { proxy, callbacks } = createProxy({ server });
      await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_other/reference'));
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 1,
        data: { id: source.id, title: source.title, directory: source.directory, external: true },
      });
      expect(server.request).toHaveBeenCalledExactlyOnceWith(
        'GET',
        '/session/ses_other',
        undefined,
        {
          directory: '/repo',
          signal: expect.any(AbortSignal),
        }
      );
      expect(proxy.isSessionCatalogInventoryAuthorized(source.id, source.directory)).toBe(false);
      expect(callbacks.sessionState.handleServerEvent).not.toHaveBeenCalled();
    }
  );

  it('keeps references to an open workspace folder local', async () => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.server.request).mockResolvedValue({
      id: 'ses_here',
      title: 'Here',
      directory: '/repo',
    });
    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_here/reference'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: { id: 'ses_here', title: 'Here', directory: '/repo', external: false },
    });
  });

  it('rechecks the current server directory on explicit open instead of trusting a client path', async () => {
    const openReferencedSession = vi.fn(async () => {});
    const { proxy, callbacks } = createProxy({ openReferencedSession });
    vi.mocked(callbacks.server.request).mockResolvedValue({
      id: 'ses_other',
      title: 'Moved',
      directory: '/new-location',
    });
    await proxy.handleRequest(
      makePayload(1, 'POST', '/varro/session/ses_other/reference', { directory: '/stale' })
    );
    expect(openReferencedSession).toHaveBeenCalledExactlyOnceWith({
      id: 'ses_other',
      title: 'Moved',
      directory: '/new-location',
      external: true,
    });
  });

  it.each([
    { id: 'ses_wrong', title: 'Wrong', directory: '/other' },
    { id: 'ses_other', title: null, directory: '/other' },
    { id: 'ses_other', title: 'Other', directory: '' },
  ])('does not link malformed metadata %j', async (value) => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.server.request).mockResolvedValue(value);
    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_other/reference'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      error: '404 Session not found',
    });
  });

  it('keeps hidden sessions unavailable', async () => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.sessionTrash.isHidden).mockReturnValue(true);
    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_hidden/reference'));
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      error: '404 Session not found',
    });
  });
});

describe('step files', () => {
  const path = '/varro/session/root/step-files';
  const stepRecord = (id: string, files: string[]) => ({
    id,
    ranShell: false,
    steps: [{ startedAt: 1, completedAt: 9, files }],
  });

  it('combines local records for the chat and its subagents without reading the API', async () => {
    const request = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => [
        stepRecord('root', ['/repo/a.ts']),
        stepRecord('child', ['/repo/a.ts', '/repo/b.ts']),
      ]),
      server: serverWith(request),
    });

    await proxy.handleRequest(makePayload(1, 'GET', path));

    expect(request).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: { applies: true, files: [{ path: '/repo/a.ts' }, { path: '/repo/b.ts' }] },
    });
  });

  it('does not treat a hidden helper session as a subagent', async () => {
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => [
        stepRecord('root', ['/repo/manual.ts']),
        stepRecord('helper', ['/repo/manual.ts']),
      ]),
    });
    vi.mocked(callbacks.hiddenSessions.isHidden).mockImplementation((id) => id === 'helper');

    await proxy.handleRequest(makePayload(1, 'GET', path));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: { applies: false, files: [] },
    });
  });

  function createApiTree(
    children: Record<string, object[]>,
    read: (id: string, options: OpenCodeRequestOptions) => unknown
  ) {
    return vi.fn(
      async (
        _method: string,
        target: string,
        _body?: unknown,
        options?: OpenCodeRequestOptions
      ) => {
        const [, , id, action] = target.split('/');
        if (action?.startsWith('children')) return { data: children[id!] ?? [] };
        if (!action) return { id, time: { created: 1 } };
        return read(id!, options ?? {});
      }
    );
  }

  it.each([1, 2] as const)('reads the v%s session tree from the API as a fallback', async (api) => {
    // Subagents are listed by parent, whatever folder they run in.
    const request = createApiTree(
      {
        root: [{ id: 'child', parentID: 'root', directory: '/repo/sub' }, { id: 'helper' }],
        child: [{ id: 'grandchild', parentID: 'child', directory: '/elsewhere' }],
        helper: [{ id: 'nested-helper' }],
      },
      (id) =>
        api === 2
          ? stepRecord(id, [`/repo/${id}.ts`])
          : {
              data: [
                {
                  info: { id: 'msg_1', role: 'assistant', time: { created: 1, completed: 9 } },
                  parts: [{ type: 'patch', files: [`/repo/${id}.ts`] }],
                },
              ],
            }
    );
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => null),
      server: { ...createCallbacks().server, apiVersion: api, request } as never,
    });
    vi.mocked(callbacks.hiddenSessions.isHidden).mockImplementation((id) => id === 'helper');

    await proxy.handleRequest(makePayload(1, 'GET', path));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: {
        applies: true,
        files: [
          // The panel uses these to check that the chat's own edits are the whole change.
          { path: '/repo/root.ts', ownSteps: [1] },
          { path: '/repo/child.ts' },
          { path: '/repo/grandchild.ts' },
        ],
      },
    });
  });

  it('shares one read budget between all sessions and returns what fits', async () => {
    const children = Array.from({ length: 12 }, (_, index) => ({ id: `child-${index}` }));
    let allowed = createStepFilesBudget().bytes;
    const request = createApiTree({ root: children }, (id, { stepFilesBudget: budget }) => {
      // The root uses half; every child uses all that its reader has left.
      const bytes = id === 'root' ? budget!.bytes / 2 : budget!.bytes;
      budget!.bytes -= bytes;
      allowed -= bytes;
      return stepRecord(id, [`/repo/${id}.ts`]);
    });
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => null),
      server: { ...createCallbacks().server, apiVersion: 2, request } as never,
    });

    await proxy.handleRequest(makePayload(1, 'GET', path));

    const reads = request.mock.calls.filter(([, target]) => target.endsWith('/step-files'));
    expect(reads).toHaveLength(5);
    expect(allowed).toBeGreaterThanOrEqual(0);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: {
        applies: true,
        files: ['root', 'child-0', 'child-1', 'child-2', 'child-3'].map((id) => ({
          path: `/repo/${id}.ts`,
        })),
        truncated: true,
      },
    });
  });

  it('reports an oversized v1 history as unknown instead of edit-only', async () => {
    const request = createApiTree({}, () => {
      throw new OpenCodeResponseTooLargeError(1);
    });
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => null),
      server: { ...createCallbacks().server, apiVersion: 1, request } as never,
    });

    await proxy.handleRequest(makePayload(1, 'GET', path));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: { applies: true, files: [], truncated: true },
    });
  });

  it.each([
    [true, undefined],
    [false, [{ from: 1, through: 2, directory: '/repo' }]],
  ])('when attach-only is %s, reports covered ranges %j', async (isAttachOnly, ranges) => {
    const tree = 'a'.repeat(40);
    const request = createApiTree({}, (id) => ({
      id,
      ranShell: true,
      steps: [
        {
          location: { projectID: 'project', directory: '/repo', checkout: '/repo' },
          startedAt: 1,
          completedAt: 2,
          start: tree,
          end: tree,
          files: [],
        },
      ],
    }));
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => null),
      server: { ...createCallbacks().server, apiVersion: 2, isAttachOnly, request } as never,
    });

    await proxy.handleRequest(makePayload(1, 'GET', path));

    const response = vi.mocked(callbacks.postApiResponse).mock.calls[0]![1] as {
      data: SessionStepFiles;
    };
    expect(response.data.applies).toBe(true);
    expect(response.data.covered?.ranges).toEqual(ranges);
  });

  it.each([
    ['the history of the root', 'step-files'],
    ['the list of its subagents', 'children'],
  ])('answers before the panel gives up when %s hangs', async (_name, hanging) => {
    vi.useFakeTimers();
    // Node's timeout signal does not use the fake clock.
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('timeout')), delay);
      return controller.signal;
    });
    try {
      const request = vi.fn((_method: string, target: string) =>
        target.includes(`/${hanging}`)
          ? new Promise(() => {})
          : Promise.resolve(
              target.includes('/children')
                ? { data: [] }
                : stepRecord(target.split('/')[2]!, [`/repo/${target.split('/')[2]}.ts`])
            )
      );
      const { proxy, callbacks } = createProxy({
        readLocalSessionStepRecords: vi.fn(async () => null),
        server: { ...createCallbacks().server, apiVersion: 2, request } as never,
      });

      const handled = proxy.handleRequest(makePayload(1, 'GET', path));
      await vi.advanceTimersByTimeAsync(15_000);
      await handled;

      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 1,
        data: { applies: true, files: [], truncated: true },
      });
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('rejects hidden and out-of-workspace sessions before reading records', async () => {
    const readLocalSessionStepRecords = vi.fn(async () => null);
    const { proxy, callbacks } = createProxy({ readLocalSessionStepRecords });
    vi.mocked(callbacks.hiddenSessions.isHidden).mockReturnValueOnce(true);
    await proxy.handleRequest(makePayload(1, 'GET', path));

    vi.mocked(callbacks.sessionState.isSessionInWorkspace).mockReturnValue(false);
    vi.mocked(callbacks.server.request).mockResolvedValue({ id: 'root', directory: '/other' });
    await proxy.handleRequest(makePayload(2, 'GET', path));

    for (const id of [1, 2]) {
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id,
        error: '404 Session not found',
      });
    }
    expect(readLocalSessionStepRecords).not.toHaveBeenCalled();
  });
});

describe('follow-up usage', () => {
  const summary = { supported: true, complete: true, intervals: [], pendingPromptIDs: ['p'] };

  it('reads the native summary for a session in the workspace', async () => {
    const request = vi.fn(async () => summary);
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request },
    });

    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_child/followup-usage'));

    expect(callbacks.sessionState.isSessionInWorkspace).toHaveBeenCalledWith('ses_child', '/repo');
    expect(request).toHaveBeenCalledWith('GET', '/session/ses_child/followup-usage', undefined, {
      directory: '/repo',
      maxResponseBytes: 8 * 1024 * 1024,
      signal: expect.any(AbortSignal),
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 1, data: summary });
  });

  it('authorizes hidden and out-of-workspace sessions before reading history', async () => {
    const request = vi.fn<RestProxyCallbacks['server']['request']>(async () => summary);
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request },
    });
    vi.mocked(callbacks.hiddenSessions.isHidden).mockReturnValueOnce(true);

    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_hidden/followup-usage'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      error: '404 Session not found',
    });

    vi.mocked(callbacks.sessionState.isSessionInWorkspace).mockReturnValue(false);
    request.mockImplementation(async () => ({ id: 'ses_other', directory: '/other' }));
    await proxy.handleRequest(makePayload(2, 'GET', '/varro/session/ses_other/followup-usage'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2,
      error: '404 Session not found',
    });
    expect(request.mock.calls.some(([, path]) => String(path).endsWith('/followup-usage'))).toBe(
      false
    );
  });

  it('reads in an explicitly requested open workspace directory', async () => {
    const request = vi.fn(async () => summary);
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request },
    });

    await proxy.handleRequest(
      makePayload(1, 'GET', '/varro/session/ses_child/followup-usage?directory=%2Fother')
    );

    expect(callbacks.sessionState.isSessionInWorkspace).toHaveBeenCalledWith('ses_child', '/other');
    expect(request).toHaveBeenCalledWith('GET', '/session/ses_child/followup-usage', undefined, {
      directory: '/other',
      maxResponseBytes: 8 * 1024 * 1024,
      signal: expect.any(AbortSignal),
    });
  });

  it('reports unsupported usage on API V1 without reading history', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_child/followup-usage'));

    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: { supported: false, complete: false, intervals: [], pendingPromptIDs: [] },
    });
  });
});

function makePayload(id: number, method: string, path: string, body?: unknown) {
  return { id, method, path, body };
}

function recycleBinEntry(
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

function makeSessionMessage(messageID: string, partID: string, sessionID = 's1') {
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

async function requestSanitizedMessagePage(messages: unknown[]) {
  const serverRequest = vi.fn(() => Promise.resolve({ data: messages }));
  const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

  await proxy.handleRequest(makePayload(118, 'GET', '/session/s1/message?limit=50'));

  const response = (callbacks.postApiResponse as Mock<RestProxyCallbacks['postApiResponse']>).mock
    .calls[0]![1] as { id: number; data: { items: SanitizedMessageEntry[] } };
  return response.data.items;
}

describe('native-form proxy boundary', () => {
  it('loads pending session questions when OpenCode also has a global MCP form', async () => {
    const fields = [{ key: 'enabled', type: 'boolean' }];
    const wire = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && new URL(path, 'http://localhost').pathname === '/api/form') {
        return {
          data: [
            { id: 'frm_global', sessionID: 'global', title: 'MCP input', fields },
            { id: 'frm_child', sessionID: 'ses_child', title: 'Session input', fields },
          ],
        };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);
    const { proxy, callbacks } = createProxy({
      server: {
        ...createCallbacks().server,
        apiVersion: 2,
        request: adapter.request.bind(adapter),
      } as never,
      sessionState: {
        ...createCallbacks().sessionState,
        getSessionWorkspaceMatch: vi.fn((id: string) => (id === 'ses_child' ? true : undefined)),
      } as never,
    });

    await proxy.handleRequest(makePayload(3, 'GET', '/question'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 3,
      data: [expect.objectContaining({ id: 'frm_child', sessionID: 'ses_child' })],
    });
    expect(callbacks.sessionState.reconcilePendingAttention).toHaveBeenCalledWith(
      'question',
      [expect.objectContaining({ id: 'frm_child', sessionID: 'ses_child' })],
      expect.anything(),
      new Set()
    );
    expect(wire).toHaveBeenCalledTimes(1);
    proxy.dispose();
  });

  it('does not forward a native reply to a V1 server', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(1, 'POST', '/question/frm_one/reply', {
        kind: 'native-form',
        sessionID: 'ses_child',
        answer: { enabled: false },
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      error: 'Native forms require OpenCode V2',
    });
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });
  it('checks the owning session before forwarding a native reply', async () => {
    const request = vi.fn(async () => true);
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request },
    });
    const body = {
      kind: 'native-form',
      sessionID: 'ses_child',
      answer: { enabled: false, count: 0 },
    };
    await proxy.handleRequest(makePayload(2, 'POST', '/question/frm_one/reply', body));
    expect(callbacks.sessionState.isSessionInWorkspace).toHaveBeenCalledWith('ses_child', '/repo');
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/question/frm_one/reply',
      body,
      expect.anything()
    );
    proxy.dispose();
  });
});

describe('side-question proxy boundary', () => {
  it('authorizes a narrow V2 action without prompt admission or lifecycle writes', async () => {
    const request = vi.fn().mockResolvedValue({ text: 'Because.' });
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request },
    });
    await proxy.handleRequest(
      makePayload(1, 'POST', '/session/ses_side/side-question', { question: 'Why?' })
    );
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/session/ses_side/side-question',
      { question: 'Why?' },
      expect.objectContaining({ signal: expect.any(AbortSignal), maxResponseBytes: 512 * 1024 })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: { text: 'Because.' },
    });
    expect(callbacks.sessionState.markSessionBusy).not.toHaveBeenCalled();
    expect(callbacks.confirmPromptAdmission).not.toHaveBeenCalled();
    expect(callbacks.cleanupExpiredRecycleBin).not.toHaveBeenCalled();
    proxy.dispose();
  });

  it('rejects V1 without forwarding or creating a helper session', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(2, 'POST', '/session/ses_side/side-question', { question: 'Why?' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2,
      error: 'Side questions require OpenCode V2',
    });
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });

  it('rejects a foreign directory before generation', async () => {
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2 },
      contextProvider: {
        ...createCallbacks().contextProvider,
        getOpenWorkspaceRoot: vi.fn(() => null),
      },
    });
    await proxy.handleRequest(
      makePayload(3, 'POST', '/session/ses_side/side-question?directory=%2Fforeign', {
        question: 'Why?',
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 3, error: expect.any(String) })
    );
    expect(callbacks.server.request).not.toHaveBeenCalledWith(
      'POST',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
    proxy.dispose();
  });
});

describe('child task proxy boundary', () => {
  it('does not dispatch after connection generation changes during native authorization', async () => {
    let generation = 1;
    const request = vi.fn(async () => {
      generation = 2;
      return { parentID: 'ses_parent', directory: '/repo', stopChild: true };
    });
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request },
      getRequestGeneration: () => generation,
    });
    await proxy.handleRequest(makePayload(6, 'POST', '/session/ses_child/interrupt-child'));
    expect(request).toHaveBeenCalledTimes(1);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 6, error: expect.stringContaining('Connection changed') })
    );
    proxy.dispose();
  });
  it.each(['interrupt-child', 'background-parent'])(
    'revalidates native scope before %s',
    async (action) => {
      const request = vi.fn(async (_method: string, path: string) =>
        path.includes('/child-task-controls')
          ? {
              parentID: 'ses_parent',
              directory: '/repo',
              stopChild: true,
              backgroundEligible: true,
            }
          : { interrupted: true }
      );
      const { proxy, callbacks } = createProxy({
        server: { ...createCallbacks().server, apiVersion: 2, request },
      });
      await proxy.handleRequest(makePayload(1, 'POST', `/session/ses_child/${action}`));
      expect(request.mock.calls.map(([method]) => method)).toEqual(['GET', 'POST']);
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 1,
        data: { interrupted: true },
      });
      expect(callbacks.confirmPromptAdmission).not.toHaveBeenCalled();
      proxy.dispose();
    }
  );
  it('rejects canonical directory drift even with stale cached workspace membership', async () => {
    const request = vi.fn().mockResolvedValue({ parentID: 'ses_parent', directory: '/foreign' });
    const base = createCallbacks();
    const { proxy, callbacks } = createProxy({
      server: { ...base.server, apiVersion: 2, request },
      contextProvider: {
        ...base.contextProvider,
        getOpenWorkspaceRoot: vi.fn((directory) => (directory === '/repo' ? directory : null)),
      },
    });
    await proxy.handleRequest(makePayload(2, 'POST', '/session/ses_child/interrupt-child'));
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 2, error: expect.any(String) })
    );
    proxy.dispose();
  });
  it('rejects a supplied tree before dispatch', async () => {
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2 },
    });
    await proxy.handleRequest(
      makePayload(3, 'POST', '/session/ses_child/interrupt-child', { tree: ['ses_parent'] })
    );
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });
  it('hides unsupported V1 actions and refuses mutation', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(4, 'GET', '/session/ses_child/child-task-controls'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 4,
      data: { parentID: null, stopChild: false, backgroundEligible: false },
    });
    await proxy.handleRequest(makePayload(5, 'POST', '/session/ses_child/interrupt-child'));
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });
});

describe('scopeOpenCodeRequest', () => {
  it('returns URL string when path is valid', () => {
    const result = scopeOpenCodeRequest('http://127.0.0.1:4096', '/session');
    expect(result.url).toBe('http://127.0.0.1:4096/session');
  });

  it('appends directory query param when directory is provided and not a global path', () => {
    const result = scopeOpenCodeRequest('http://127.0.0.1:4096', '/session', '/workspace');
    expect(result.url).toContain('directory=%2Fworkspace');
    expect(result.directory).toBe('/workspace');
  });

  it('adds current API location directory query params for /api paths', () => {
    const result = scopeOpenCodeRequest('http://127.0.0.1:4096', '/api/event', '/repo');

    expect(result.url).toBe(
      'http://127.0.0.1:4096/api/event?directory=%2Frepo&location%5Bdirectory%5D=%2Frepo'
    );
    expect(result.directory).toBe('/repo');
  });

  it('normalizes Windows directory scoping for session requests', () => {
    const result = scopeOpenCodeRequest(
      'http://127.0.0.1:4096',
      '/session',
      'C:\\Users\\Andrew\\Projects\\Varro\\'
    );

    expect(result.url).toBe(
      'http://127.0.0.1:4096/session?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'
    );
    expect(result.directory).toBe('C:\\Users\\Andrew\\Projects\\Varro');
  });

  it('preserves Windows path separators and casing when scoping requests', () => {
    const result = scopeOpenCodeRequest(
      'http://127.0.0.1:4096',
      '/session',
      'C:\\Users\\Andrew\\Projects\\Varro'
    );

    expect(result.url).toContain('directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro');
    expect(result.url).not.toContain('c%3A%2Fusers%2Fandrew%2Fprojects%2Fvarro');
    expect(result.directory).toBe('C:\\Users\\Andrew\\Projects\\Varro');
  });

  it('preserves Windows drive and UNC roots', () => {
    expect(scopeOpenCodeRequest('http://127.0.0.1:4096', '/session', 'C:\\').directory).toBe(
      'C:\\'
    );
    expect(
      scopeOpenCodeRequest('http://127.0.0.1:4096', '/session', '\\\\server\\share\\').directory
    ).toBe('\\\\server\\share\\');
  });

  it('prefers an explicit directory query over the fallback workspace directory', () => {
    const result = scopeOpenCodeRequest(
      'http://127.0.0.1:4096',
      '/session?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro',
      'D:\\Other'
    );

    expect(result.url).toBe(
      'http://127.0.0.1:4096/session?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'
    );
    expect(result.directory).toBe('C:\\Users\\Andrew\\Projects\\Varro');
  });

  it('normalizes an explicit Windows directory query for session deletes', () => {
    const result = scopeOpenCodeRequest(
      'http://127.0.0.1:4096',
      '/session/some-id?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro%5C'
    );

    expect(result.url).toBe(
      'http://127.0.0.1:4096/session/some-id?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'
    );
    expect(result.directory).toBe('C:\\Users\\Andrew\\Projects\\Varro');
  });

  it('skips directory param for global paths', () => {
    const result = scopeOpenCodeRequest('http://127.0.0.1:4096', '/global/health', '/workspace');
    expect(result.url).toBe('http://127.0.0.1:4096/global/health');
  });

  it('throws for paths that do not start with /', () => {
    expect(() => scopeOpenCodeRequest('http://127.0.0.1:4096', 'session')).toThrow(
      'Unsupported OpenCode API path'
    );
  });

  it('throws for paths starting with //', () => {
    expect(() => scopeOpenCodeRequest('http://127.0.0.1:4096', '//evil')).toThrow(
      'Unsupported OpenCode API path'
    );
  });

  it('throws when resulting origin does not match baseUrl', () => {
    expect(() => scopeOpenCodeRequest('http://127.0.0.1:4096', 'http://evil.com/session')).toThrow(
      'Unsupported OpenCode API path'
    );
  });
});

describe('resolveOpenCodeProjectConfigPaths', () => {
  it.each(['/repo/packages/app', 'C:\\repo\\packages\\app'])(
    'loads v2 ancestor configs through the filesystem root, then .opencode configs: %s',
    (directory) => {
      const windows = directory.startsWith('C:');
      const path = (value: string) => (windows ? `C:${value.replaceAll('/', '\\')}` : value);
      const expected = [
        '/opencode.json',
        '/repo/opencode.json',
        '/repo/packages/app/opencode.jsonc',
        '/.opencode/opencode.json',
        '/repo/.opencode/opencode.json',
        '/repo/.opencode/opencode.jsonc',
        '/repo/packages/app/.opencode/opencode.json',
      ].map(path);
      const existing = new Set([...expected, path('/repo/.git')]);
      expect(resolveOpenCodeProjectConfigPaths(directory, (file) => existing.has(file), 2)).toEqual(
        expected
      );
    }
  );

  it('loads ancestors first, lets JSONC win, and stops at the worktree', () => {
    const existing = new Set([
      '/repo/.git',
      '/repo/opencode.json',
      '/repo/opencode.jsonc',
      '/repo/packages/app/opencode.jsonc',
      '/opencode.json',
    ]);

    expect(
      resolveOpenCodeProjectConfigPaths('/repo/packages/app', (path) => existing.has(path))
    ).toEqual(['/repo/opencode.json', '/repo/opencode.jsonc', '/repo/packages/app/opencode.jsonc']);
  });

  it('resolves Windows workspace paths independently of the host platform', () => {
    const existing = new Set([
      'C:\\repo\\.git',
      'C:\\repo\\opencode.json',
      'C:\\repo\\packages\\app\\opencode.jsonc',
    ]);

    expect(
      resolveOpenCodeProjectConfigPaths('C:\\repo\\packages\\app', (path) => existing.has(path))
    ).toEqual(['C:\\repo\\opencode.json', 'C:\\repo\\packages\\app\\opencode.jsonc']);
  });
});

describe('getOpenCodeDirectoryHeaders', () => {
  it('returns empty object when no directory provided', () => {
    expect(getOpenCodeDirectoryHeaders()).toEqual({});
    expect(getOpenCodeDirectoryHeaders(undefined)).toEqual({});
  });

  it('returns an encoded directory header', () => {
    expect(getOpenCodeDirectoryHeaders('/some/path')).toEqual({
      'x-opencode-directory': '%2Fsome%2Fpath',
    });
  });

  it('encodes Windows directories without changing separators or casing', () => {
    expect(getOpenCodeDirectoryHeaders('C:\\Users\\Andrew\\Projects\\Varro')).toEqual({
      'x-opencode-directory': 'C%3A%5CUsers%5CAndrew%5CProjects%5CVarro',
    });
  });

  it.each(['/workspace/日本語/🚀', '/workspace/project\nname', '/workspace/%2Fproject'])(
    'round trips %j through Fetch headers and server URI decoding',
    (directory) => {
      const request = new Request('http://localhost/path', {
        headers: getOpenCodeDirectoryHeaders(directory),
      });
      expect(decodeURIComponent(request.headers.get('x-opencode-directory')!)).toBe(directory);
    }
  );
});

describe('transferred session authorization', () => {
  type WorktreeAuthorizationState = {
    canonical: Session;
    projectID: string;
    projects: unknown;
    worktrees: unknown;
    roots: string[];
    known: boolean;
  };

  function createWorktreeProxy(apiVersion: 1 | 2 = 2) {
    const moved: Session = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/worktrees/feature',
      title: 'Moved conversation',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false },
    };
    const state: WorktreeAuthorizationState = {
      canonical: { ...moved },
      projectID: 'project-1',
      projects: [{ id: 'project-1', vcs: 'git' }],
      worktrees:
        apiVersion === 1 ? [moved.directory] : [{ directory: moved.directory, strategy: 'git' }],
      roots: ['/repo'],
      known: true,
    };
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
      async (method, path, body) => {
        const url = new URL(path, 'http://localhost');
        if (url.pathname === '/project/current') return { id: state.projectID, worktree: '/repo' };
        if (url.pathname === '/project') return state.projects;
        if (url.pathname === '/experimental/worktree') return state.worktrees;
        if (url.pathname === '/session/moved') return { ...state.canonical, ...asRecord(body) };
        if (url.pathname === '/session/moved/prompt_async' && method === 'POST') return true;
        if (url.pathname === '/session') return [];
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion, request: serverRequest },
      getSessionHistoryScope: () => 'directory',
      getTransferredSessions: (): Session[] =>
        state.known
          ? [
              {
                ...moved,
                transfer: {
                  originDirectory: '/repo',
                  available: proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory),
                },
              },
            ]
          : [],
    });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      state.roots.includes(path) ? path : null
    );
    return { proxy, callbacks, serverRequest, state, moved };
  }

  it.each([1, 2] as const)(
    'sends to a moved non-Git folder on v%s without opening or listing that folder',
    async (apiVersion) => {
      const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy(apiVersion);
      moved.directory = '/outside';
      state.canonical = { ...moved };
      state.worktrees = [];
      await proxy.handleRequest(
        makePayload(9044, 'POST', '/session/moved/prompt_async?directory=%2Foutside', {
          parts: [],
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 9044, data: true });
      expect(serverRequest).toHaveBeenCalledWith(
        'POST',
        expect.stringContaining('/session/moved/prompt_async'),
        expect.objectContaining({ parts: [] }),
        expect.objectContaining({ directory: '/outside' })
      );
      expect(serverRequest.mock.calls.some(([, path]) => path.startsWith('/session?'))).toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized('foreign', '/outside')).toBe(false);
    }
  );

  it.each([1, 2] as const)(
    'follows only the known session into a saved Git worktree on v%s without widening history',
    async (apiVersion) => {
      const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy(apiVersion);
      await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(true);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
      expect(proxy.isSessionCatalogEventAuthorized('foreign', moved.directory)).toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, '/worktrees/other')).toBe(false);
      expect(
        serverRequest.mock.calls.every(
          ([method, , , options]) => method === 'GET' && options?.directory === '/repo'
        )
      ).toBe(true);

      // An ordinary directory-only catalog refresh must not drop this session's verified grant.
      await proxy.handleRequest(makePayload(9030, 'GET', '/session?limit=20&directory=%2Frepo'));
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
      await proxy.handleRequest(
        makePayload(9031, 'POST', '/varro/session/moved/activate', {
          directory: moved.directory,
        })
      );
      expect(callbacks.activateSession).toHaveBeenCalledWith(
        moved.id,
        moved.directory,
        '/repo',
        expect.any(AbortSignal)
      );
      await proxy.handleRequest(
        makePayload(9032, 'POST', '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature', {
          parts: [],
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 9032, data: true });
      expect(serverRequest).toHaveBeenCalledWith(
        'POST',
        expect.stringContaining('/session/moved/prompt_async'),
        expect.anything(),
        expect.objectContaining({ directory: moved.directory })
      );
      expect(callbacks.updatePermissionMode).not.toHaveBeenCalled();
    }
  );

  it('authorizes a retained link through the actual v2 adapter response shapes and admits a prompt', async () => {
    const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
    const parent = resolvePath('artifacts/ai-test-data');
    await mkdir(parent, { recursive: true });
    const directory = await mkdtemp(join(parent, 'worktree-wire-'));
    const nativeSession = {
      id: moved.id,
      projectID: moved.projectID,
      title: moved.title,
      time: moved.time,
      location: { directory: moved.directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const wire = vi.fn<ConstructorParameters<typeof OpenCodeV2Adapter>[0]>(async (method, path) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/api/location') {
        expect(url.searchParams.get('location[directory]')).toBe('/repo');
        return {
          directory: '/repo',
          project: { id: moved.projectID, directory: '/repo', canonical: '/repo' },
        };
      }
      if (url.pathname === '/api/project') return state.projects;
      if (url.pathname === '/api/worktree') {
        expect(url.searchParams.get('projectID')).toBe(moved.projectID);
        expect(url.searchParams.has('location[directory]')).toBe(false);
        return state.worktrees;
      }
      if (url.pathname === '/api/session/moved') return { data: nativeSession };
      if (method === 'PUT' && url.pathname.endsWith('/instructions/entries/varro.system')) return;
      if (method === 'POST' && url.pathname === '/api/session/moved/prompt')
        return { id: 'msg_fixture' };
      throw new Error(`Unexpected native request: ${method} ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire, new OpenCodeV2SessionState(directory));
    serverRequest.mockImplementation((method, path, body, options) =>
      adapter.request(method, path, body, options)
    );
    try {
      await proxy.handleRequest(
        makePayload(9037, 'GET', '/session/moved?directory=%2Fworktrees%2Ffeature')
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 9037,
        data: expect.objectContaining({
          directory: moved.directory,
          transfer: expect.objectContaining({ available: true }),
        }),
      });
      await proxy.handleRequest(
        makePayload(9038, 'POST', '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature', {
          parts: [{ type: 'text', text: 'Continue from here' }],
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 9038,
        data: { id: 'msg_fixture' },
      });
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/session/moved/prompt',
        expect.objectContaining({ text: 'Continue from here' }),
        expect.anything()
      );
    } finally {
      proxy.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('lets a subagent inherit only its verified conversation grant in the same directory', async () => {
    const { proxy, callbacks, state, moved } = createWorktreeProxy();
    // `unplaced` has a known parent but no recorded location of its own.
    const directories = new Map<string, string | undefined>([
      ['child', moved.directory],
      ['grandchild', moved.directory],
      ['stray', '/worktrees/other'],
      ['unplaced', undefined],
    ]);
    vi.mocked(callbacks.sessionState.sessionLineageFor).mockImplementation((sessionID) =>
      sessionID === 'grandchild'
        ? ['grandchild', 'child', moved.id]
        : directories.has(sessionID)
          ? [sessionID, moved.id]
          : [sessionID]
    );
    vi.mocked(callbacks.sessionState.getSessionWorkspaceMatch).mockImplementation(
      (sessionID, workspacePath) => {
        if (!directories.has(sessionID)) return true;
        const directory = directories.get(sessionID);
        return directory === undefined ? undefined : directory === workspacePath;
      }
    );
    expect(proxy.isSessionCatalogEventAuthorized('child', moved.directory)).toBe(false);

    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(true);
    expect(proxy.isSessionCatalogInventoryAuthorized('grandchild', moved.directory)).toBe(true);
    expect(proxy.getAuthorizedSessionOwningRoot('child')).toBe('/repo');
    expect(proxy.isSessionCatalogInventoryAuthorized('stray', '/worktrees/other')).toBe(false);
    expect(proxy.isSessionCatalogInventoryAuthorized('child', '/worktrees/other')).toBe(false);
    expect(proxy.isSessionCatalogInventoryAuthorized('unplaced')).toBe(false);

    // Closing the conversation's origin folder revokes its subagents' inherited grant.
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo', path: '/repo' },
      { name: 'other', path: '/other' },
    ];
    state.roots = ['/other'];
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(false);
    state.roots = ['/repo'];
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(true);

    // Revoking the conversation revokes its subagents with it.
    proxy.invalidateSessionCatalog();
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(false);
  });

  it.each([
    'unrelated project',
    'not Git',
    'missing inventory',
    'path prefix',
    'custom strategy',
    'malformed inventory',
    'global project',
  ])('allows a known moved session despite %s', async (condition) => {
    const { proxy, state, moved } = createWorktreeProxy();
    if (condition === 'unrelated project') state.projectID = 'project-2';
    if (condition === 'not Git') state.projects = [{ id: 'project-1' }];
    if (condition === 'missing inventory') state.worktrees = [];
    if (condition === 'path prefix') state.worktrees = [{ directory: `${moved.directory}-other` }];
    if (condition === 'custom strategy')
      state.worktrees = [{ directory: moved.directory, strategy: 'copy' }];
    if (condition === 'malformed inventory') state.worktrees = [{ directory: 42 }];
    if (condition === 'global project') {
      moved.projectID = 'global';
      state.canonical.projectID = 'global';
    }
    await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('foreign', moved.directory)).toBe(false);
  });

  it.each(['wrong session', 'stale destination', 'canonical project mismatch', 'unknown transfer'])(
    'keeps %s unapproved',
    async (failure) => {
      const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
      if (failure === 'wrong session') state.canonical.id = 'foreign';
      if (failure === 'stale destination') state.canonical.directory = '/outside';
      if (failure === 'canonical project mismatch') state.canonical.projectID = 'project-2';
      if (failure === 'unknown transfer') state.known = false;
      await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
      if (state.known) {
        await proxy.handleRequest(
          makePayload(
            9033,
            'POST',
            '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature',
            {
              parts: [],
            }
          )
        );
        expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
          id: 9033,
          error:
            'Could not verify the current location of this conversation. Refresh and try again.',
        });
      }
      expect(serverRequest.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  );

  it('rechecks a saved link after invalidation and admits a rename in its verified worktree', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    proxy.invalidateSessionCatalog();
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    await proxy.handleRequest(
      makePayload(9034, 'PATCH', '/session/moved?directory=%2Fworktrees%2Ffeature', {
        title: 'Renamed',
      })
    );
    expect(serverRequest).toHaveBeenCalledWith(
      'PATCH',
      expect.stringContaining('/session/moved'),
      { title: 'Renamed' },
      expect.objectContaining({ directory: moved.directory })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9034,
      data: expect.objectContaining({
        title: 'Renamed',
        transfer: expect.objectContaining({ available: true }),
      }),
    });
  });

  it.each([false, true])(
    'reports session worktree metadata with a registered Git strategy=%s',
    async (registered) => {
      const { proxy, callbacks, state, moved } = createWorktreeProxy();
      state.worktrees = [{ directory: moved.directory, strategy: registered ? 'git' : 'copy' }];
      await proxy.handleRequest(
        makePayload(9040, 'GET', '/varro/session/moved/location?directory=%2Fworktrees%2Ffeature')
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 9040,
        data: registered
          ? { directory: moved.directory, isGitWorktree: true, projectDirectory: '/repo' }
          : { directory: moved.directory, isGitWorktree: false },
      });
    }
  );

  it('does not read metadata for an unrelated transfer directory', async () => {
    const { proxy, callbacks, serverRequest } = createWorktreeProxy();
    await proxy.handleRequest(
      makePayload(9041, 'GET', '/varro/session/moved/location?directory=%2Funrelated')
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9041,
      error: '404 Session not found',
    });
    expect(serverRequest).not.toHaveBeenCalled();
  });

  it('annotates an entire session list with one cached worktree inventory read per project', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    const sessions = Array.from({ length: 222 }, (_, index) => ({
      ...moved,
      id: `session-${index}`,
      directory: '/repo',
      transfer: undefined,
    }));
    const original = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation((method, path, body, options) =>
      new URL(path, 'http://localhost').pathname === '/session'
        ? Promise.resolve(sessions)
        : original(method, path, body, options)
    );
    for (const id of [9042, 9043]) {
      await proxy.handleRequest(makePayload(id, 'GET', '/session?limit=300'));
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id,
        data: expect.objectContaining({
          items: expect.arrayContaining([
            expect.objectContaining({ id: moved.id, isGitWorktree: true }),
            expect.objectContaining({ id: 'session-1', isGitWorktree: false }),
          ]),
        }),
      });
    }
    expect(
      serverRequest.mock.calls.filter(([, path]) => path.startsWith('/experimental/worktree'))
    ).toHaveLength(1);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
  });

  it.each(['invalidation', 'closed root', 'unavailable session'])(
    'fails closed during %s',
    async (failure) => {
      const { proxy, serverRequest, state, moved } = createWorktreeProxy();
      const canonical = deferred<unknown>();
      const original = serverRequest.getMockImplementation()!;
      serverRequest.mockImplementation((method, path, body, options) =>
        new URL(path, 'http://localhost').pathname === '/session/moved'
          ? canonical.promise
          : original(method, path, body, options)
      );
      const pending = proxy.authorizeSessionDirectory(moved.id, moved.directory);
      await vi.waitFor(() =>
        expect(serverRequest).toHaveBeenCalledWith(
          'GET',
          '/session/moved',
          undefined,
          expect.anything()
        )
      );
      if (failure === 'invalidation') proxy.invalidateSessionCatalog();
      if (failure === 'closed root') {
        state.roots = [];
        state.known = false;
      }
      canonical.resolve(failure === 'unavailable session' ? undefined : state.canonical);
      await expect(pending).resolves.toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    }
  );

  it('revokes a worktree grant when the canonical session has moved again', async () => {
    const { proxy, state, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    state.canonical.directory = '/outside';
    await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
  });

  it('revokes worktree access before routing events from an unrelated destination', async () => {
    const { proxy, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    await expect(
      proxy.refreshSessionCatalogEventAuthorization([moved.id], '/outside')
    ).resolves.toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, '/outside')).toBe(false);
  });

  it('keeps a verified moved session writable when optional worktree metadata is unavailable', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    const original = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation((method, path, body, options) => {
      if (path.startsWith('/experimental/worktree')) throw new Error('Inventory unavailable');
      return original(method, path, body, options);
    });
    await proxy.handleRequest(
      makePayload(9035, 'GET', '/session/moved?directory=%2Fworktrees%2Ffeature')
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9035,
      data: expect.objectContaining({
        id: moved.id,
        transfer: expect.objectContaining({ available: true }),
      }),
    });
    await proxy.handleRequest(
      makePayload(9036, 'PATCH', '/session/moved?directory=%2Fworktrees%2Ffeature', {
        title: 'Renamed',
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9036,
      data: expect.objectContaining({ id: moved.id, title: 'Renamed' }),
    });
    expect(serverRequest).toHaveBeenCalledWith(
      'PATCH',
      expect.stringContaining('/session/moved'),
      { title: 'Renamed' },
      expect.objectContaining({ directory: moved.directory })
    );
  });
});

describe('RestProxy handleRequest', () => {
  it('loads local images independently of remote-image settings without contacting the server', async () => {
    const { proxy, callbacks } = createProxy();
    const data = {
      url: 'data:image/webp;base64,AAAA',
      path: '/repo/chart.png',
      mime: 'image/webp',
    };
    const load = vi.spyOn(LocalImages.prototype, 'load').mockResolvedValue(data);
    try {
      await proxy.handleRequest(
        makePayload(99100, 'POST', '/varro/local-image', {
          path: 'file:///repo/chart.png',
          directory: '/repo',
          original: true,
        })
      );
      expect(load).toHaveBeenCalledWith('/repo/chart.png', '/repo', expect.any(AbortSignal), true);
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 99100, data });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
      proxy.dispose();
    }
  });

  it.each([
    { path: 'https://images.test/chart.png' },
    { path: 'file://network-host/chart.png' },
    { path: 'chart.png', directory: 42 },
    { path: 'chart.png', sessionID: 42 },
  ])('rejects malformed local-image requests before reading files: %j', async (body) => {
    const { proxy, callbacks } = createProxy();
    const load = vi.spyOn(LocalImages.prototype, 'load');
    try {
      await proxy.handleRequest(makePayload(99101, 'POST', '/varro/local-image', body));
      expect(load).not.toHaveBeenCalled();
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 99101,
        error: expect.stringContaining('Invalid local image'),
      });
    } finally {
      load.mockRestore();
      proxy.dispose();
    }
  });

  it('refuses remote-image requests when disabled without network or server access', async () => {
    const { proxy, callbacks } = createProxy();
    mocks.vscode.workspace.getConfiguration.mockReturnValueOnce({
      get: vi.fn<() => string | undefined>(() => undefined),
      inspect: vi.fn(() => ({ globalValue: 'off' })),
    });
    const load = vi.spyOn(RemoteImages.prototype, 'load');
    await proxy.handleRequest(
      makePayload(99001, 'POST', '/varro/remote-image', { url: 'https://images.test/a.png' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 99001,
      error: 'Remote image loading is disabled in Varro settings',
    });
    expect(load).not.toHaveBeenCalled();
    expect(callbacks.server.request).not.toHaveBeenCalled();
    load.mockRestore();
    proxy.dispose();
  });

  it('requires on mode before admitting automatic image requests', async () => {
    const { proxy, callbacks } = createProxy();
    const load = vi.spyOn(RemoteImages.prototype, 'load');
    await proxy.handleRequest(
      makePayload(99003, 'POST', '/varro/remote-image', {
        url: 'https://images.test/a.png',
        automatic: true,
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 99003,
      error: 'Automatic remote image loading is disabled',
    });
    expect(load).not.toHaveBeenCalled();
    load.mockRestore();
    proxy.dispose();
  });

  it('admits automatic image requests in explicit on mode', async () => {
    const { proxy, callbacks } = createProxy();
    const config = {
      get: vi.fn<() => string | undefined>(() => undefined),
      inspect: vi.fn(() => ({ globalValue: 'on' })),
    };
    mocks.vscode.workspace.getConfiguration
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config);
    const data = { url: 'data:image/webp;base64,AAAA', hostname: 'images.test' };
    const load = vi.spyOn(RemoteImages.prototype, 'load').mockResolvedValue(data);
    await proxy.handleRequest(
      makePayload(99004, 'POST', '/varro/remote-image', {
        url: 'https://images.test/a.png',
        automatic: true,
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 99004, data });
    load.mockRestore();
    proxy.dispose();
  });

  it('handles a manually admitted remote-image request locally', async () => {
    const { proxy, callbacks } = createProxy();
    const config = {
      get: vi.fn<() => string | undefined>(() => undefined),
      inspect: vi.fn(() => ({ globalValue: 'ask' })),
    };
    mocks.vscode.workspace.getConfiguration
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config)
      .mockReturnValueOnce(config);
    const data = { url: 'data:image/webp;base64,AAAA', hostname: 'images.test' };
    const load = vi.spyOn(RemoteImages.prototype, 'load').mockResolvedValue(data);
    await proxy.handleRequest(
      makePayload(99002, 'POST', '/varro/remote-image', { url: 'https://images.test/a.png' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 99002, data });
    expect(load).toHaveBeenCalledWith('https://images.test/a.png', expect.any(AbortSignal));
    expect(callbacks.server.request).not.toHaveBeenCalled();
    load.mockRestore();
    proxy.dispose();
  });
  it.each([true, false])(
    'notifies completion test results without changing model assignment, success=%s',
    async (success) => {
      const testResult = success
        ? { success: true, elapsedMs: 1234 }
        : { success: false, elapsedMs: 1234, error: 'Prompt completion API returned HTTP 403' };
      const spy = vi.spyOn(PromptCompletionService.prototype, 'test').mockResolvedValue(testResult);
      mocks.vscode.window.showInformationMessage.mockClear();
      mocks.vscode.window.showErrorMessage.mockClear();
      try {
        const { proxy, callbacks } = createProxy();
        await proxy.handleRequest(
          makePayload(504, 'POST', '/varro/prompt-completion/test', {
            providerID: 'openrouter',
            modelID: 'openai/gpt-6-luna',
          })
        );
        expect(spy).toHaveBeenCalledWith(
          { providerID: 'openrouter', modelID: 'openai/gpt-6-luna' },
          '/repo',
          expect.any(AbortSignal)
        );
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
          id: 504,
          data: testResult,
        });
        expect(callbacks.server.request).not.toHaveBeenCalled();
        if (success) {
          expect(mocks.vscode.window.showInformationMessage).toHaveBeenCalledWith(
            'Prompt completion test succeeded for openrouter/openai/gpt-6-luna in 1.23 s.'
          );
          expect(mocks.vscode.window.showErrorMessage).not.toHaveBeenCalled();
        } else {
          expect(mocks.vscode.window.showErrorMessage).toHaveBeenCalledWith(
            'Prompt completion test failed for openrouter/openai/gpt-6-luna after 1.23 s: Prompt completion API returned HTTP 403'
          );
          expect(mocks.vscode.window.showInformationMessage).not.toHaveBeenCalled();
        }
      } finally {
        spy.mockRestore();
      }
    }
  );

  it('rejects malformed test requests before inference', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(505, 'POST', '/varro/prompt-completion/test', { modelID: 'missing-provider' })
    );
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 505,
      error: 'Invalid prompt completion test model',
    });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('honors the user follow-up opt-out even with a model and repository opt-in', async () => {
    const { proxy, callbacks } = createProxy();
    const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
      get: vi.fn(() => 'openai/repository-model'),
      inspect: vi.fn((key?: string) => ({
        globalValue: key === 'followups.enabled' ? false : 'openai/user-model',
      })),
    });
    try {
      await proxy.handleRequest(
        makePayload(508, 'POST', '/varro/session/session-1/followups', {
          assistantMessageId: 'a',
          userMessageId: 'u',
          userPrompt: 'Fix the parser',
          answer: 'One issue remains.',
          model: { providerID: 'openai', modelID: 'session', variant: 'high' },
          allowGenerate: true,
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 508,
        data: { summary: '', actions: [] },
      });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      configuration.mockReturnValue({
        get: vi.fn(() => undefined),
        inspect: vi.fn(() => ({ globalValue: undefined })),
      });
    }
  });

  it.each([undefined, false, true, 'true'])(
    'does not forward client-controlled trace fields to follow-up generation: %s',
    async (trace) => {
      const { proxy, callbacks } = createProxy();
      const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
        get: vi.fn(() => 'true'),
        inspect: vi.fn((key?: string) => ({
          globalValue: key === 'promptTracing.enabled' ? trace : undefined,
        })),
      });
      const suggest = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'suggest')
        .mockResolvedValue({ summary: '', actions: [] });
      try {
        await proxy.handleRequest(
          makePayload(513, 'POST', '/varro/session/session-1/followups', {
            assistantMessageId: 'a',
            userMessageId: 'u',
            userPrompt: 'Review',
            answer: 'One bug remains',
            model: { providerID: 'openai', modelID: 'session' },
            allowGenerate: true,
            trace: true,
            rootSessionID: 'forged-root',
          })
        );
        expect(suggest).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1' }));
        expect(suggest.mock.calls[0]?.[0]).not.toHaveProperty('trace');
        expect(suggest.mock.calls[0]?.[0]).not.toHaveProperty('rootSessionID');
      } finally {
        suggest.mockRestore();
        configuration.mockReturnValue({
          get: vi.fn(() => undefined),
          inspect: vi.fn(() => ({ globalValue: undefined })),
        });
        proxy.dispose();
      }
    }
  );

  it.each([undefined, 'openai/small'])(
    'uses the session model and reasoning unless an override is set: %s',
    async (override) => {
      const { proxy, callbacks } = createProxy();
      let enabled = true;
      const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
        get: vi.fn(() => 'openai/repository-model'),
        inspect: vi.fn((key?: string) => ({
          globalValue: key === 'followups.enabled' ? enabled : override,
        })),
      });
      const suggest = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'suggest')
        .mockResolvedValue({ summary: '', actions: [] });
      const model = { providerID: 'openai', modelID: 'session', variant: 'high' };
      try {
        await proxy.handleRequest(
          makePayload(511, 'POST', '/varro/session/session-1/followups', {
            assistantMessageId: 'a',
            userMessageId: 'u',
            userPrompt: 'Review',
            answer: 'One bug remains',
            model,
            allowGenerate: true,
          })
        );
        expect(suggest).toHaveBeenCalledWith(
          expect.objectContaining({
            model: override ? { providerID: 'openai', modelID: 'small' } : model,
            allowGenerate: true,
          })
        );
        const isModelCurrent = suggest.mock.calls[0]![0].isModelCurrent;
        expect(isModelCurrent()).toBe(true);
        enabled = false;
        expect(isModelCurrent()).toBe(false);
      } finally {
        suggest.mockRestore();
        configuration.mockReturnValue({
          get: vi.fn(() => undefined),
          inspect: vi.fn(() => ({ globalValue: undefined })),
        });
        proxy.dispose();
      }
    }
  );

  it.each([
    undefined,
    { providerID: '', modelID: 'session' },
    { providerID: 'openai', modelID: 'session', variant: 42 },
  ])('does not infer without a valid session fallback: %j', async (model) => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(512, 'POST', '/varro/session/session-1/followups', {
        assistantMessageId: 'a',
        userMessageId: 'u',
        userPrompt: 'Review',
        answer: 'One bug remains',
        model,
        allowGenerate: true,
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 512,
      data: { summary: '', actions: [] },
    });
    expect(callbacks.server.request).not.toHaveBeenCalled();
    proxy.dispose();
  });

  it.each([
    { allowGenerate: false, cacheOnly: false },
    { allowGenerate: true, cacheOnly: false },
    { allowGenerate: false, cacheOnly: true },
  ])(
    'forwards explicit follow-up admission $allowGenerate and cache-only $cacheOnly to the host service',
    async ({ allowGenerate, cacheOnly }) => {
      const { proxy, callbacks } = createProxy();
      const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
        get: vi.fn(() => 'openai/small'),
        inspect: vi.fn(() => ({ globalValue: 'openai/small' })),
      });
      const suggest = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'suggest')
        .mockResolvedValue({ summary: '', actions: [] });
      try {
        await proxy.handleRequest(
          makePayload(509, 'POST', '/varro/session/session-1/followups', {
            assistantMessageId: 'a',
            userMessageId: 'u',
            userPrompt: 'Review',
            answer: 'One bug remains',
            allowGenerate,
            cacheOnly,
          })
        );
        expect(suggest).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'session-1', allowGenerate, cacheOnly })
        );
      } finally {
        suggest.mockRestore();
        configuration.mockReturnValue({
          get: vi.fn(() => undefined),
          inspect: vi.fn(() => ({ globalValue: undefined })),
        });
      }
    }
  );

  it('persists dismissal through the host rather than forwarding it to OpenCode', async () => {
    const { proxy, callbacks } = createProxy();
    const dismiss = vi
      .spyOn(FollowupService.forServer(callbacks.server), 'dismiss')
      .mockResolvedValue();
    try {
      await proxy.handleRequest(
        makePayload(510, 'POST', '/varro/session/session-1/followups/dismiss', {
          assistantMessageId: 'a',
          userMessageId: 'u',
          userPrompt: 'Review',
          answer: 'One bug remains',
        })
      );
      expect(dismiss).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1', directory: '/repo' })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 510, data: true });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      dismiss.mockRestore();
    }
  });

  it('persists a follow-up action session ID through the host service', async () => {
    const { proxy, callbacks } = createProxy();
    const link = vi
      .spyOn(FollowupService.forServer(callbacks.server), 'linkSession')
      .mockResolvedValue(true);
    const source = {
      assistantMessageId: 'a',
      userMessageId: 'u',
      userPrompt: 'Review',
      answer: 'One bug remains',
    };
    const action = {
      title: 'Fix the bug',
      prompt: 'Fix the reported bug.',
      sessionId: 'ses_fork-1',
    };
    try {
      await proxy.handleRequest(
        makePayload(513, 'POST', '/varro/session/session-1/followups/session', {
          ...source,
          action,
        })
      );
      expect(link).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'session-1',
        directory: '/repo',
        source,
        action,
      });
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 513, data: true });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      link.mockRestore();
    }
  });

  it.each(['', '../other', 'session-1'])(
    'rejects invalid follow-up session links %j',
    async (sessionId) => {
      const { proxy, callbacks } = createProxy();
      const link = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'linkSession')
        .mockResolvedValue(true);
      try {
        await proxy.handleRequest(
          makePayload(514, 'POST', '/varro/session/session-1/followups/session', {
            assistantMessageId: 'a',
            userMessageId: 'u',
            userPrompt: 'Review',
            answer: 'One bug remains',
            action: { title: 'Fix the bug', prompt: 'Fix the reported bug.', sessionId },
          })
        );
        expect(link).not.toHaveBeenCalled();
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
          id: 514,
          error: 'Invalid follow-up session link',
        });
      } finally {
        link.mockRestore();
      }
    }
  );

  it.each([false, true])(
    'clears the prior follow-up cache only after accepted prompts, rejected=%s',
    async (rejected) => {
      const { proxy, callbacks } = createProxy();
      const clear = vi
        .spyOn(FollowupService.forServer(callbacks.server), 'clearPreviousTurn')
        .mockResolvedValue();
      if (rejected)
        vi.mocked(callbacks.server.request).mockRejectedValue(new Error('Rejected prompt'));
      try {
        await proxy.handleRequest(
          makePayload(511, 'POST', '/session/session-1/prompt_async', {
            messageID: 'next-user',
            parts: [],
          })
        );
        if (rejected) expect(clear).not.toHaveBeenCalled();
        else
          expect(clear).toHaveBeenCalledWith(
            expect.objectContaining({
              sessionId: 'session-1',
              userMessageId: 'next-user',
              directory: '/repo',
            })
          );
      } finally {
        clear.mockRestore();
      }
    }
  );

  it('does not notify tests after their request generation changes', async () => {
    const { proxy, callbacks } = createProxy();
    const spy = vi
      .spyOn(PromptCompletionService.prototype, 'test')
      .mockImplementationOnce(async () => {
        callbacks.getRequestGeneration = () => 2;
        return { success: true, elapsedMs: 1 };
      });
    mocks.vscode.window.showInformationMessage.mockClear();
    try {
      await proxy.handleRequest(
        makePayload(506, 'POST', '/varro/prompt-completion/test', {
          providerID: 'openai',
          modelID: 'fast',
        })
      );
      expect(mocks.vscode.window.showInformationMessage).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('does not notify a completion test cancelled while inference is pending', async () => {
    const completion = deferred<{ success: boolean; elapsedMs: number }>();
    const spy = vi
      .spyOn(PromptCompletionService.prototype, 'test')
      .mockReturnValueOnce(completion.promise);
    const { proxy } = createProxy();
    mocks.vscode.window.showInformationMessage.mockClear();
    mocks.vscode.window.showErrorMessage.mockClear();
    try {
      const pending = proxy.handleRequest({
        ...makePayload(507, 'POST', '/varro/prompt-completion/test', {
          providerID: 'openai',
          modelID: 'fast',
        }),
        cancelKey: 'completion-test',
      });
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      proxy.cancelRequest({ id: 507, cancelKey: 'completion-test' });
      completion.resolve({ success: true, elapsedMs: 100 });
      await pending;
      expect(mocks.vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(mocks.vscode.window.showErrorMessage).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it('rejects prompt completion assignment before saving an unsupported connection', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(500, 'POST', '/varro/opencode-config/model-routing', {
        target: 'prompt_completion',
        providerID: 'openai',
        modelID: 'subscription-model',
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 500,
      error: expect.stringContaining('V2'),
    });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('rejects manually configured unsupported completion without creating chats', async () => {
    mocks.vscode.workspace.getConfiguration.mockReturnValueOnce({
      get: vi.fn(() => 'openai/subscription-model'),
      inspect: vi.fn(() => ({ globalValue: undefined })),
    });
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(502, 'POST', '/varro/prompt-completion', { draft: 'Add a feature', history: [] })
    );
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 502,
      error: expect.stringContaining('V2'),
    });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('reports direct API eligibility as a host-only check', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(503, 'GET', '/varro/prompt-completion/models'));
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 503, data: {} });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });
  it('does not generate or create helpers when prompt completion is disabled', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(501, 'POST', '/varro/prompt-completion', {
        draft: 'Add a feature',
        history: [],
      })
    );
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 501,
      data: { suffix: '' },
    });
  });
  it('keeps a transferred session link in the originating folder catalog without authorizing execution', async () => {
    const moved = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/outside',
      title: 'Transferred conversation',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false },
    };
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => [moved],
      server: { ...createCallbacks().server, request: vi.fn(async () => []) },
    });
    await proxy.handleRequest(makePayload(9010, 'GET', '/session?limit=20&directory=%2Frepo'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9010,
      data: { items: [moved], hasMore: false },
    });
    expect(proxy.isSessionCatalogEventAuthorized('moved', '/outside')).toBe(false);
  });

  it('admits session-scoped reads and sends for a verified retained transfer but rejects unrelated directories', async () => {
    const moved = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/outside',
      title: 'Transferred conversation',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false },
    };
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => moved);
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => [moved],
      server: { ...createCallbacks().server, request: serverRequest },
    });
    await proxy.handleRequest(makePayload(9011, 'GET', '/session/moved?directory=%2Foutside'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 9011, data: moved });
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      expect.stringContaining('/session/moved'),
      undefined,
      expect.objectContaining({ directory: '/outside' })
    );
    serverRequest.mockClear();
    await proxy.handleRequest(
      makePayload(9012, 'POST', '/session/moved/prompt_async?directory=%2Foutside', { parts: [] })
    );
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('/session/moved/prompt_async'),
      expect.objectContaining({ parts: [] }),
      expect.objectContaining({ directory: '/outside' })
    );
    serverRequest.mockClear();
    await proxy.handleRequest(makePayload(9013, 'GET', '/session/moved?directory=%2Funrelated'));
    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9012,
      data: moved,
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9013,
      error: '404 Session not found',
    });
  });
  it.each([
    { type: 'busy' },
    { type: 'busy', background: true, backgroundStartedAt: 10, backgroundCommand: 'npm test' },
    { type: 'retry', attempt: 1, next: 20, message: 'Retrying provider' },
  ])('retains moved-session status in folder snapshots: %j', async (status) => {
    const moved = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/outside',
      title: 'Transferred conversation',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false },
    };
    let retained = false;
    let completed = false;
    let destinationUnavailable = false;
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
      async (_method, path, _body, options) => {
        if (path === '/session/status') {
          if (options?.directory !== moved.directory) return {};
          if (destinationUnavailable) throw new Error('Destination status unavailable');
          if (completed) return {};
          return { moved: status, unrelated: { type: 'busy' } };
        }
        return [];
      }
    );
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => (retained ? [moved] : []),
      server: { ...createCallbacks().server, request: serverRequest },
    });

    await proxy.handleRequest(makePayload(9029, 'GET', '/session/status'));
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 9029, data: {} });
    retained = true;
    await proxy.handleRequest(makePayload(9030, 'GET', '/session/status'));

    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 9030,
      data: { moved: status },
    });
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/status', undefined, {
      directory: moved.directory,
    });
    expect(proxy.isSessionCatalogEventAuthorized('moved', moved.directory)).toBe(false);

    destinationUnavailable = true;
    await proxy.handleRequest(makePayload(9031, 'GET', '/session/status'));
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 9031,
      error: 'Could not load session statuses from: /repo',
    });

    destinationUnavailable = false;
    completed = true;
    await proxy.handleRequest(makePayload(9032, 'GET', '/session/status'));
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 9032, data: {} });
    proxy.dispose();
  });

  it.each([undefined, '/repo'])(
    'hides a transferred link locally with scope %s, without mutating the server',
    async (directory) => {
      const hideTransferredSession = vi.fn(async () => true);
      const { proxy, callbacks } = createProxy({ hideTransferredSession });
      const path = '/varro/session-transfer/hide' + (directory ? '?directory=%2Frepo' : '');
      await proxy.handleRequest(makePayload(9020, 'POST', path, { sessionID: 'moved' }));
      expect(hideTransferredSession).toHaveBeenCalledExactlyOnceWith('moved', ['/repo']);
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 9020, data: true });
      expect(callbacks.server.request).not.toHaveBeenCalled();
      expect(callbacks.sessionTrash.moveToTrash).not.toHaveBeenCalled();
      expect(callbacks.hiddenSessions.hide).not.toHaveBeenCalled();
    }
  );

  it('rejects malformed IDs, closed folders, and missing transfer links', async () => {
    const hideTransferredSession = vi.fn(async () => false);
    const { proxy, callbacks } = createProxy({ hideTransferredSession });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    await proxy.handleRequest(
      makePayload(9021, 'POST', '/varro/session-transfer/hide', { sessionID: '' })
    );
    await proxy.handleRequest(
      makePayload(9022, 'POST', '/varro/session-transfer/hide?directory=%2Foutside', {
        sessionID: 'moved',
      })
    );
    expect(hideTransferredSession).not.toHaveBeenCalled();
    await proxy.handleRequest(
      makePayload(9023, 'POST', '/varro/session-transfer/hide', { sessionID: 'unknown' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9021,
      error: 'Invalid session ID',
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9022,
      error: expect.any(String),
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9023,
      error: '404 Transferred session not found',
    });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('retains hidden transfer metadata in paginated snapshots and history reads', async () => {
    const moved = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/outside',
      title: 'Moved chat',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false, hidden: true },
    };
    const getTransferredSessions = vi.fn(
      (_roots: readonly string[], options?: { includeHidden?: boolean }) =>
        options?.includeHidden ? [moved] : []
    );
    const { proxy, callbacks } = createProxy({
      getTransferredSessions,
      server: {
        ...createCallbacks().server,
        request: vi.fn(async (_method: string, path: string) =>
          path.startsWith('/session/moved') ? moved : []
        ),
      },
    });
    await proxy.handleRequest(makePayload(9024, 'GET', '/session?limit=20&directory=%2Frepo'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9024,
      data: { items: [moved], hasMore: false },
    });
    await proxy.handleRequest(makePayload(9025, 'GET', '/session/moved?directory=%2Foutside'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 9025, data: moved });
    expect(proxy.isSessionCatalogEventAuthorized('moved', '/outside')).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('foreign', '/outside')).toBe(false);
  });
  it('detects a missed transfer when a session read returns a different directory', async () => {
    const sessionTransferred = vi.fn(async () => {});
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => ({
      id: 'session-1',
      directory: '/outside',
    }));
    const { proxy, callbacks } = createProxy({
      sessionTransferred,
      server: { ...createCallbacks().server, request: serverRequest },
    });
    await proxy.handleRequest(makePayload(9001, 'GET', '/session/session-1'));
    expect(sessionTransferred).toHaveBeenCalledExactlyOnceWith('session-1', '/outside', '/repo');
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9001,
      error: 'Conversation moved to /outside. Try again.',
    });
    expect(serverRequest.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('does not reveal a foreign session destination as a transfer', async () => {
    const sessionTransferred = vi.fn(async () => {});
    const callbacks = createCallbacks();
    callbacks.sessionState.isSessionInWorkspace = vi.fn(() => false);
    callbacks.server.request = vi.fn(async () => ({ id: 'foreign', directory: '/outside' }));
    const { proxy } = createProxy({ ...callbacks, sessionTransferred });
    await proxy.handleRequest(makePayload(9002, 'GET', '/session/foreign'));
    expect(sessionTransferred).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9002,
      error: '404 Session not found',
    });
  });
  it('reads problems from the endpoint workspace without contacting OpenCode', async () => {
    const snapshot = {
      total: 1,
      diagnostics: [
        { path: '/repo/a.ts', line: 1, severity: 'error' as const, message: 'Bad type' },
      ],
    };
    const collect = vi.spyOn(workspaceProblems, 'getWorkspaceProblems').mockReturnValue(snapshot);
    try {
      const callbacks = createCallbacks();
      const proxy = new RestProxy(callbacks);
      await proxy.handleRequest(makePayload(990, 'GET', '/varro/workspace-problems'));
      expect(collect).toHaveBeenCalledWith('/repo');
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(expect.any(Number), {
        id: 990,
        data: snapshot,
      });
      expect(callbacks.server.request).not.toHaveBeenCalled();
    } finally {
      collect.mockRestore();
    }
  });
  it('opens plans in Markdown preview', async () => {
    mocks.vscode.commands.executeCommand.mockClear();
    mocks.vscode.workspace.openTextDocument.mockClear();
    mocks.vscode.window.showTextDocument.mockClear();
    const { proxy } = createProxy();

    await proxy.handleRequest(
      makePayload(1, 'POST', '/varro/plan/open', { content: '# Plan\n\n1. Ship it' })
    );

    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith(
      'vscode.openWith',
      expect.objectContaining({ fsPath: expect.stringMatching(/\/plan-[a-f0-9]{16}\.md$/) }),
      'vscode.markdown.preview.editor'
    );
    expect(mocks.vscode.workspace.openTextDocument).not.toHaveBeenCalled();
    expect(mocks.vscode.window.showTextDocument).not.toHaveBeenCalled();
  });

  it('persists workspace scope in OpenCode session metadata', async () => {
    const { proxy, callbacks } = createProxy();
    const metadata = {
      varro: { workspaceScope: 'workspace', schemaVersion: 1 },
    };
    vi.mocked(callbacks.server.request).mockResolvedValue({
      id: 'session-workspace',
      directory: '/repo',
      title: 'Workspace session',
      metadata,
    });

    await proxy.handleRequest(makePayload(1, 'POST', '/session?directory=%2Frepo', { metadata }));

    expect(callbacks.server.request).toHaveBeenCalledWith(
      'POST',
      '/session?directory=%2Frepo',
      { metadata },
      expect.anything()
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      data: expect.objectContaining({ metadata, workspaceScope: 'workspace' }),
    });
  });

  it('injects different system context for workspace and folder sessions', async () => {
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        context: {
          workspacePath: '/repo-a',
          workspaceDirectory: '/workspace',
          workspaceFolders: [
            { name: 'a', path: '/repo-a' },
            { name: 'b', path: '/repo-b' },
          ],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
        getOpenWorkspaceRoot: vi.fn((path: string) => path),
        readFile: vi.fn(() => Promise.resolve(null)),
        resolvePath: vi.fn(() => Promise.resolve(null)),
        validateCitationPaths: vi.fn(() => Promise.resolve([])),
        resolveCitationSymbols: vi.fn(() => Promise.resolve([])),
      },
    });

    const workspaceMetadata = {
      varro: { workspaceScope: 'workspace', schemaVersion: 1 },
    };
    vi.mocked(callbacks.server.request).mockResolvedValueOnce({
      id: 'workspace-session',
      directory: '/workspace',
      title: 'Workspace session',
      metadata: workspaceMetadata,
    });
    await proxy.handleRequest(
      makePayload(0, 'POST', '/session?directory=%2Fworkspace', {
        metadata: workspaceMetadata,
      })
    );
    vi.mocked(callbacks.server.request).mockClear();

    await proxy.handleRequest(
      makePayload(1, 'POST', '/session/workspace-session/prompt_async?directory=%2Fworkspace', {
        parts: [{ type: 'text', text: 'hello' }],
      })
    );
    await proxy.handleRequest(
      makePayload(2, 'POST', '/session/folder-session/prompt_async?directory=%2Frepo-a', {
        system: 'Existing instruction',
        parts: [{ type: 'text', text: 'hello' }],
      })
    );

    const workspaceBody = vi.mocked(callbacks.server.request).mock.calls[0]?.[2];
    const folderBody = vi.mocked(callbacks.server.request).mock.calls[1]?.[2];
    for (const body of [workspaceBody, folderBody]) {
      for (const instruction of [
        'do not reach the same result through another tool, command, or subagent on your own',
        'If the rejection feedback or a later user message asks for a different approach, follow it as a new instruction',
        'That alternative still goes through its own permission check',
        'continue any independent permitted work',
        'explain what is blocked and ask the user how to proceed',
        'use complete paths relative to the session working directory',
        'Do not use a basename unless the file is directly in that directory',
        'For locations outside that directory, use absolute paths',
        'use a Markdown link with the symbol as its label',
        'Do not invent targets for symbols you have not located',
        'keep them in fenced code blocks, not file links',
      ]) {
        expect(body).toEqual(
          expect.objectContaining({ system: expect.stringContaining(instruction) })
        );
      }
    }
    expect(workspaceBody).toEqual(
      expect.objectContaining({
        system: expect.stringContaining('Treat these folders as one logical workspace'),
      })
    );
    expect(workspaceBody).toEqual(
      expect.objectContaining({ system: expect.stringContaining('/repo-b') })
    );
    expect(folderBody).toEqual(
      expect.objectContaining({
        system: expect.stringContaining('Existing instruction\n\nVS Code workspace context:'),
      })
    );
    expect(folderBody).toEqual(
      expect.objectContaining({ system: expect.stringContaining('/repo-a') })
    );
    expect(folderBody).toEqual(
      expect.objectContaining({ system: expect.stringContaining('/repo-b') })
    );
  });

  it('keeps the installation goal in every turn of a setup chat', async () => {
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        context: {
          workspacePath: '/repo-a',
          workspaceDirectory: '/repo-a',
          workspaceFolders: [{ name: 'a', path: '/repo-a' }],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
        getOpenWorkspaceRoot: vi.fn((path: string) => path),
        readFile: vi.fn(() => Promise.resolve(null)),
        resolvePath: vi.fn(() => Promise.resolve(null)),
        validateCitationPaths: vi.fn(() => Promise.resolve([])),
        resolveCitationSymbols: vi.fn(() => Promise.resolve([])),
      },
    });
    const metadata = {
      varro: {
        workspaceScope: 'folder',
        schemaVersion: 1,
        setup: { kind: 'skill', scope: 'project' },
      },
    };
    vi.mocked(callbacks.server.request).mockResolvedValueOnce({
      id: 'setup-session',
      directory: '/repo-a',
      title: 'Setup',
      metadata,
    });
    await proxy.handleRequest(makePayload(0, 'POST', '/session?directory=%2Frepo-a', { metadata }));
    vi.mocked(callbacks.server.request).mockClear();

    for (const [index, sessionID] of ['setup-session', 'setup-session', 'other'].entries()) {
      await proxy.handleRequest(
        makePayload(index + 1, 'POST', `/session/${sessionID}/prompt_async?directory=%2Frepo-a`, {
          parts: [{ type: 'text', text: 'hello' }],
        })
      );
    }

    const bodies = vi.mocked(callbacks.server.request).mock.calls.map((call) => call[2]);
    for (const body of bodies.slice(0, 2)) {
      expect(body).toEqual(
        expect.objectContaining({
          system: expect.stringContaining("started this chat from Varro's skill settings"),
        })
      );
      expect(body).toEqual(
        expect.objectContaining({ system: expect.stringContaining('/repo-a/.opencode/skills') })
      );
    }
    expect(bodies[2]).toEqual(
      expect.objectContaining({ system: expect.not.stringContaining('Session goal') })
    );
  });

  it('applies user permission guidance settings without leaving empty prompt sections', async () => {
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        context: {
          workspacePath: '/repo-a',
          workspaceDirectory: '/workspace',
          workspaceFolders: [{ name: 'a', path: '/repo-a' }],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
        getOpenWorkspaceRoot: vi.fn((path: string) => path),
        readFile: vi.fn(() => Promise.resolve(null)),
        resolvePath: vi.fn(() => Promise.resolve(null)),
        validateCitationPaths: vi.fn(() => Promise.resolve([])),
        resolveCitationSymbols: vi.fn(() => Promise.resolve([])),
      },
    });
    const settings = new Map<string, unknown>();
    const configuration = mocks.vscode.workspace.getConfiguration.mockReturnValue({
      // Repository values arrive through get() and must not change the guidance.
      get: vi.fn((key?: string) => (key === 'permissions.onReject' ? 'off' : undefined)),
      inspect: vi.fn((key?: string) => ({ globalValue: settings.get(key ?? '') })),
    });
    const sendPrompt = async (id: number) => {
      vi.mocked(callbacks.server.request).mockClear();
      await proxy.handleRequest(
        makePayload(id, 'POST', `/session/folder-session-${id}/prompt_async?directory=%2Frepo-a`, {
          parts: [{ type: 'text', text: 'hello' }],
        })
      );
      const body = asRecord(vi.mocked(callbacks.server.request).mock.calls[0]?.[2]);
      return isString(body?.system) ? body.system : '';
    };
    try {
      expect(await sendPrompt(1)).toContain(
        'That alternative still goes through its own permission check'
      );

      settings.set('permissions.onReject', 'custom');
      settings.set('permissions.onRejectCustom', '  Follow the rejection feedback.  ');
      const custom = await sendPrompt(2);
      expect(custom).toContain('\n\nFollow the rejection feedback.');
      expect(custom).not.toContain('That alternative still goes through');

      settings.set('permissions.onRejectCustom', '   ');
      expect(await sendPrompt(3)).toContain('That alternative still goes through');

      settings.set('permissions.onReject', 'off');
      const off = await sendPrompt(4);
      expect(off).not.toContain('rejects a tool permission');
      expect(off).toContain('use complete paths relative to the session working directory');
      expect(off).not.toMatch(/\n{3,}|\n\n$/);
    } finally {
      configuration.mockReturnValue({
        get: vi.fn(() => undefined),
        inspect: vi.fn(() => ({ globalValue: undefined })),
      });
    }
  });

  it('grounds each prompt in its captured agent after repeated mode switches', async () => {
    const { proxy, callbacks } = createProxy();
    for (const [id, agent] of ['ask', 'build', 'ask', 'build'].entries()) {
      await proxy.handleRequest(
        makePayload(id, 'POST', '/session/session-1/prompt_async?directory=%2Frepo', {
          agent,
          parts: [{ type: 'text', text: 'Continue' }],
        })
      );
      expect(callbacks.server.request).toHaveBeenLastCalledWith(
        'POST',
        '/session/session-1/prompt_async?directory=%2Frepo',
        expect.objectContaining({
          agent,
          system: expect.stringContaining(`The selected agent for this turn is "${agent}".`),
        }),
        withSignal({ directory: '/repo' })
      );
    }
  });

  it.each([1, 2] as const)(
    'scopes no-project creation, prompts, and history to scratch on API v%s',
    async (apiVersion) => {
      const scratch = '/varro/scratch';
      const { proxy, callbacks } = createProxy({
        server: { ...createCallbacks().server, apiVersion },
      });
      callbacks.contextProvider.context.workspacePath = scratch;
      callbacks.contextProvider.context.workspaceDirectory = scratch;
      callbacks.contextProvider.context.workspaceFolders = [];
      vi.mocked(callbacks.server.getWorkspaceCwd).mockReturnValue(scratch);
      vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
        path === scratch ? scratch : null
      );
      const session = {
        id: 'scratch-session',
        directory: scratch,
        title: 'Notes',
        time: { created: 1, updated: 2 },
      };
      vi.mocked(callbacks.server.request).mockResolvedValueOnce(session);

      await proxy.handleRequest(
        makePayload(1, 'POST', '/session?directory=%2Fvarro%2Fscratch', {})
      );
      expect(callbacks.server.request).toHaveBeenLastCalledWith(
        'POST',
        '/session?directory=%2Fvarro%2Fscratch',
        {},
        withSignal({ directory: scratch })
      );
      vi.mocked(callbacks.server.request).mockClear();
      await proxy.handleRequest(
        makePayload(
          2,
          'POST',
          '/session/scratch-session/prompt_async?directory=%2Fvarro%2Fscratch',
          {
            system: 'Keep this instruction',
            agent: 'build',
            parts: [{ type: 'text', text: 'Write notes' }],
          }
        )
      );
      const body = vi.mocked(callbacks.server.request).mock.calls[0]?.[2];
      for (const instruction of [
        'Keep this instruction',
        'No project or workspace folder is open in VS Code.',
        'general-purpose Varro scratch folder, not a project root',
        'Do not assume any repository or project is in scope',
        'subject to tool permissions',
        'do not retry the denied action',
        'The selected agent for this turn is "build".',
      ]) {
        expect(body).toEqual(
          expect.objectContaining({ system: expect.stringContaining(instruction) })
        );
      }
      expect(body).not.toEqual(
        expect.objectContaining({ system: expect.stringContaining('multi-root workspace') })
      );

      vi.mocked(callbacks.server.request).mockResolvedValue([
        session,
        { ...session, id: 'project-session', directory: '/repo' },
      ]);
      await proxy.handleRequest(makePayload(3, 'GET', '/session'));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 3,
        error: 'OpenCode returned a session outside workspace root /varro/scratch',
      });
      vi.mocked(callbacks.server.request).mockResolvedValue([session]);
      await proxy.handleRequest(makePayload(5, 'GET', '/session'));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 5, data: [session] });
      vi.mocked(callbacks.server.request).mockClear();
      await proxy.handleRequest(makePayload(4, 'POST', '/session?directory=%2Frepo', {}));
      expect(callbacks.server.request).not.toHaveBeenCalled();
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 4,
        error: 'Workspace directory is not an open workspace folder',
      });
    }
  );

  it('persists inherited workspace metadata when OpenCode omits it from a fork', async () => {
    const { proxy, callbacks } = createProxy();
    const metadata = {
      varro: { workspaceScope: 'workspace', schemaVersion: 1 },
    };
    vi.mocked(callbacks.server.request)
      .mockResolvedValueOnce({
        id: 'parent',
        directory: '/repo',
        title: 'Parent',
        metadata,
      })
      .mockResolvedValueOnce({ id: 'child', directory: '/repo', title: 'Child' })
      .mockResolvedValueOnce({
        id: 'child',
        directory: '/repo',
        title: 'Child',
        metadata,
      });

    await proxy.handleRequest(makePayload(1, 'POST', '/session', { metadata }));
    vi.mocked(callbacks.server.request).mockClear();
    await proxy.handleRequest(makePayload(2, 'POST', '/session/parent/fork', {}));

    expect(callbacks.server.request).toHaveBeenNthCalledWith(
      2,
      'PATCH',
      '/session/child?directory=%2Frepo',
      { metadata }
    );
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 2,
      data: expect.objectContaining({ metadata, workspaceScope: 'workspace' }),
    });
  });
  it('aborts only the request matching an opaque cancellation key', async () => {
    let requestSignal: AbortSignal | undefined;
    const serverRequest = vi.fn(
      (_method: string, _path: string, _body: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<unknown>((_resolve, reject) => {
          requestSignal = options?.signal;
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        })
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    const operation = proxy.handleRequest({
      id: 41,
      cancelKey: 'request-token-1',
      method: 'GET',
      path: '/session',
    });
    await vi.waitFor(() => expect(requestSignal).toBeDefined());

    proxy.cancelRequest({ id: 42, cancelKey: 'request-token-1' });
    expect(requestSignal?.aborted).toBe(false);
    proxy.cancelRequest({ id: 41, cancelKey: 'request-token-1' });
    await operation;

    expect(requestSignal?.aborted).toBe(true);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 41,
      error: 'API call aborted',
    });
  });

  it('aborts only requests owned by earlier webview generations', async () => {
    const signals = new Map<string, AbortSignal>();
    const serverRequest = vi.fn(
      (_method: string, path: string, _body: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<unknown>((_resolve, reject) => {
          if (options?.signal) signals.set(path, options.signal);
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        })
    );
    let generation = 1;
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      getRequestGeneration: () => generation,
    });

    const oldRequest = proxy.handleRequest({
      id: 41,
      cancelKey: 'old-request',
      method: 'GET',
      path: '/session/old',
    });
    generation = 2;
    const currentRequest = proxy.handleRequest({
      id: 42,
      cancelKey: 'current-request',
      method: 'GET',
      path: '/session/current',
    });
    await vi.waitFor(() => expect(signals.size).toBe(2));

    proxy.cancelRequestsBeforeGeneration(2);

    expect(signals.get('/session/old')?.aborted).toBe(true);
    expect(signals.get('/session/current')?.aborted).toBe(false);
    proxy.dispose();
    await Promise.all([oldRequest, currentRequest]);
    expect(signals.get('/session/current')?.aborted).toBe(true);
  });

  it('rejects requests received after disposal without contacting the server', async () => {
    const { proxy, callbacks } = createProxy();

    proxy.dispose();
    proxy.dispose();
    await proxy.handleRequest({
      id: 43,
      cancelKey: 'disposed-request',
      method: 'GET',
      path: '/session',
    });

    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 43,
      error: 'REST proxy disposed',
    });
  });

  it('keeps the request-scoped workspace directory through asynchronous preparation', async () => {
    const cleanup = deferred<void>();
    const serverRequest = vi.fn(() => Promise.resolve([]));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      cleanupExpiredRecycleBin: vi.fn(() => cleanup.promise),
    });

    const request = proxy.handleRequest(makePayload(44, 'GET', '/config/providers'), '/repo-a');
    await vi.waitFor(() => expect(callbacks.cleanupExpiredRecycleBin).toHaveBeenCalled());
    cleanup.resolve();
    await request;

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/config/providers',
      undefined,
      withSignal({ directory: '/repo-a' })
    );
  });

  it('returns error for disallowed API request', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(1, 'DELETE', '/global/health'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1,
      error: 'Unsupported API request',
    });
  });

  it('returns an error for malformed prompt session encoding', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(2, 'POST', '/session/%/prompt_async'));

    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2,
      error: 'URI malformed',
    });
  });

  it('returns an error for malformed queued-history session encoding', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest({
      ...makePayload(3, 'GET', '/session/%/message', { messageID: 'message-3' }),
      queuedMessageDispatch: { itemId: 'queue-3', lease: 1 },
    });

    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 3,
      error: 'URI malformed',
    });
  });

  it('forwards session unshare requests to OpenCode', async () => {
    const response = {
      id: 'session-1',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Session one',
      version: '1',
      time: { created: 1, updated: 2 },
    };
    const serverRequest = vi.fn(() => Promise.resolve(response));
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, request: serverRequest },
    });

    await proxy.handleRequest(
      makePayload(7, 'DELETE', '/session/session-1/share?directory=%2Frepo')
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'DELETE',
      '/session/session-1/share?directory=%2Frepo',
      undefined,
      withSignal({ directory: '/repo' })
    );
    expect(callbacks.sessionTrash.moveToTrash).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 7, data: response });
  });

  it('updates pinned sessions without starting OpenCode', async () => {
    const setPinned = vi.fn(() => Promise.resolve(['session-1']));
    const { proxy, callbacks } = createProxy({
      pinnedSessions: { ...createCallbacks().pinnedSessions, setPinned },
    });

    await proxy.handleRequest(
      makePayload(8, 'POST', '/varro/session/session-1/pin', { pinned: true })
    );

    expect(setPinned).toHaveBeenCalledWith('session-1', true);
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 8,
      data: ['session-1'],
    });
  });

  it('updates todo sessions and rejects malformed todo requests', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(
      makePayload(10, 'POST', '/varro/session/session-1/todo', { todo: true })
    );
    expect(callbacks.todoSessions.setTodo).toHaveBeenCalledWith('session-1', true);
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 10, data: ['session-1'] });

    await proxy.handleRequest(
      makePayload(11, 'POST', '/varro/session/session-1/todo', { todo: 'yes' })
    );
    expect(callbacks.todoSessions.setTodo).toHaveBeenCalledTimes(1);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 11,
      error: 'Invalid todo request',
    });
  });

  it('rejects malformed pin requests', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(
      makePayload(9, 'POST', '/varro/session/session-1/pin', { pinned: 'yes' })
    );

    expect(callbacks.pinnedSessions.setPinned).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9,
      error: 'Invalid pin request',
    });
  });

  it('reorders pinned sessions without starting OpenCode', async () => {
    const reorder = vi.fn(() => Promise.resolve(['session-2', 'session-1']));
    const { proxy, callbacks } = createProxy({
      pinnedSessions: { ...createCallbacks().pinnedSessions, reorder },
    });

    await proxy.handleRequest(
      makePayload(93, 'POST', '/varro/session/session-1/reorder-pin?directory=%2Frepo', {
        targetSessionID: 'session-2',
        targetDirectory: '/repo',
      })
    );

    expect(reorder).toHaveBeenCalledWith('session-1', 'session-2');
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 93,
      data: ['session-2', 'session-1'],
    });
  });

  it('rejects malformed pinned session reorder requests', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(
      makePayload(94, 'POST', '/varro/session/session-1/reorder-pin', {
        targetSessionID: '',
      })
    );

    expect(callbacks.pinnedSessions.reorder).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 94,
      error: 'Invalid pinned session reorder request',
    });
  });

  it('rejects direct session requests owned by another workspace', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/foreign?directory=%2Frepo') {
        return { id: 'foreign', directory: '/other' };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        isSessionInWorkspace: vi.fn(() => false),
      } as never,
    });

    await proxy.handleRequest(makePayload(91, 'GET', '/session/foreign/message'));

    expect(serverRequest).toHaveBeenCalledTimes(1);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 91,
      error: '404 Session not found',
    });
  });

  it('rejects foreign sessions before local Varro actions run', async () => {
    const setPinned = vi.fn(() => Promise.resolve(['foreign']));
    const { proxy, callbacks } = createProxy({
      server: {
        ...createCallbacks().server,
        request: vi.fn(() => Promise.resolve([{ id: 'foreign', directory: '/other' }])),
      } as never,
      sessionState: {
        ...createCallbacks().sessionState,
        isSessionInWorkspace: vi.fn(() => false),
      } as never,
      pinnedSessions: { ...createCallbacks().pinnedSessions, setPinned },
    });

    await proxy.handleRequest(
      makePayload(92, 'POST', '/varro/session/foreign/pin', { pinned: true })
    );

    expect(setPinned).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 92,
      error: '404 Session not found',
    });
  });

  it('allows normalized Windows workspace matches from an authoritative lookup', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (
        method === 'GET' &&
        path === '/session/session%20one?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'
      ) {
        return { id: 'session one', directory: 'c:/users/andrew/projects/VARRO/' };
      }
      if (method === 'GET' && path === '/session/session%20one/message') return [];
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        ...createCallbacks().contextProvider,
        context: {
          workspacePath: 'C:\\Users\\Andrew\\Projects\\Varro',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      } as never,
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        isSessionInWorkspace: vi.fn(() => false),
      } as never,
    });

    await proxy.handleRequest(makePayload(93, 'GET', '/session/session%20one/message'));

    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/session%20one?directory=C%3A%5CUsers%5CAndrew%5CProjects%5CVarro'],
      ['GET', '/session/session%20one/message', undefined, withSignal()],
    ]);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 93, data: [] });
  });

  it('uses the endpoint workspace when validating an explicitly scoped session request', async () => {
    const serverRequest = vi.fn(() => Promise.resolve([]));
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-b',
      contextProvider: {
        ...createCallbacks().contextProvider,
        context: {
          workspacePath: '/repo-a',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      } as never,
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(931, 'POST', '/session/session-b/prompt_async?directory=%2Frepo-b', {
        parts: [],
      })
    );

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 931, data: [] });
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session/session-b/prompt_async?directory=%2Frepo-b',
      {
        parts: [],
        system: expect.stringContaining('folder selected for this session'),
      },
      withSignal({ directory: '/repo-b' })
    );
  });

  it('serves decision provider status and updates', async () => {
    const status = { jev: { connected: true, autoApprove: true } };
    const decisionProviders = {
      status: vi.fn(async () => status),
      handle: vi.fn(async () => status),
    };
    const { proxy, callbacks } = createProxy({ decisionProviders: decisionProviders as never });

    await proxy.handleRequest(makePayload(935, 'GET', '/varro/decision-providers'));
    await proxy.handleRequest(
      makePayload(936, 'POST', '/varro/decision-providers', {
        action: 'update',
        autoApprove: true,
        ignored: 'x',
      })
    );

    expect(decisionProviders.handle).toHaveBeenCalledWith({
      action: 'update',
      autoApprove: true,
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 935, data: status });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 936, data: status });
    await proxy.handleRequest(
      makePayload(937, 'POST', '/varro/decision-providers', {
        action: 'native',
        model: 'typesafe-ai/jev',
        ignored: true,
      })
    );
    expect(decisionProviders.handle).toHaveBeenLastCalledWith({
      action: 'native',
      model: 'typesafe-ai/jev',
    });
    decisionProviders.handle.mockClear();
    for (const model of [null, 42, 'x'.repeat(501)]) {
      await proxy.handleRequest(
        makePayload(938, 'POST', '/varro/decision-providers', {
          action: 'native',
          model,
        })
      );
    }
    expect(decisionProviders.handle).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 938,
      error: expect.stringContaining('Invalid decision model'),
    });
  });

  it('allows a leased queued prompt to target another open workspace', async () => {
    const serverRequest = vi.fn(() => Promise.resolve({ ok: true }));
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-b',
      contextProvider: siblingRootsContextProvider('/repo-b'),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      {
        ...makePayload(932, 'POST', '/session/session-a/prompt_async?directory=%2Frepo-a', {
          messageID: 'message-932',
          parts: [],
        }),
        queuedMessageDispatch: { itemId: 'queue-1', lease: 4 },
      },
      '/repo-b'
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session/session-a/prompt_async?directory=%2Frepo-a',
      {
        messageID: 'message-932',
        parts: [],
        system: expect.stringContaining('folder selected for this session'),
      },
      withSignal({ directory: '/repo-a' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 932,
      data: { ok: true },
    });
  });

  it('cancels a sibling-root request when that workspace folder closes', async () => {
    const promptStarted = deferred<void>();
    const serverRequest = vi.fn(
      (_method: string, path: string, _body: unknown, options?: { signal?: AbortSignal }) => {
        if (path !== '/session/session-b/prompt_async?directory=%2Frepo-b') {
          throw new Error(`Unexpected path: ${path}`);
        }
        promptStarted.resolve();
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        });
      }
    );
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider: siblingRootsContextProvider('/repo-a'),
      server: serverWith(serverRequest),
    });

    const request = proxy.handleRequest(
      makePayload(933, 'POST', '/session/session-b/prompt_async?directory=%2Frepo-b', {
        parts: [],
      })
    );
    await promptStarted.promise;
    proxy.cancelRequestsOutsideDirectories(['/repo-a']);
    await request;

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 933,
      error: 'Workspace folder was removed',
    });
  });

  it('rejects sibling-root overrides for non-session snapshots before forwarding', async () => {
    const serverRequest = vi.fn();
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider: siblingRootsContextProvider('/repo-a'),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(934, 'GET', '/varro/workspace-file?path=README.md&directory=%2Frepo-b')
    );

    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 934,
      error: 'Unsupported API request',
    });
  });

  it('rejects an explicit directory outside open roots before server startup', async () => {
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        ...createCallbacks().contextProvider,
        getOpenWorkspaceRoot: vi.fn(() => null),
      } as never,
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
    });

    await proxy.handleRequest(makePayload(94, 'POST', '/session?directory=%2Foutside', {}));

    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 94,
      error: 'Workspace directory is not an open workspace folder',
    });
  });

  it('forwards the canonical matched root instead of explicit renderer spelling', async () => {
    const serverRequest = vi.fn(() => Promise.resolve({ id: 'created' }));
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        ...createCallbacks().contextProvider,
        getOpenWorkspaceRoot: vi.fn(() => 'C:\\Projects\\Varro'),
      } as never,
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(941, 'POST', '/session?directory=c%3A%2Fprojects%2FVARRO%2F', {})
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session?directory=C%3A%5CProjects%5CVarro',
      {},
      withSignal({ directory: 'C:\\Projects\\Varro' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 941,
      data: { id: 'created' },
    });
  });

  it('accepts a direct session when its explicit directory matches the selected root', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-a?directory=%2Frepo') {
        return { id: 'session-a', directory: '/repo' };
      }
      if (method === 'POST' && path === '/session/session-a/prompt_async?directory=%2Frepo') {
        return { ok: true };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        isSessionInWorkspace: vi.fn(() => false),
      } as never,
    });

    await proxy.handleRequest(
      makePayload(95, 'POST', '/session/session-a/prompt_async?directory=%2Frepo', { parts: [] })
    );

    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/session-a?directory=%2Frepo', undefined, { directory: '/repo' }],
      [
        'POST',
        '/session/session-a/prompt_async?directory=%2Frepo',
        {
          parts: [],
          system: expect.stringContaining('folder selected for this session'),
        },
        withSignal({ directory: '/repo' }),
      ],
    ]);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 95,
      data: { ok: true },
    });
  });

  it('rejects an explicit root that does not match the cataloged session directory', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session?limit=1000000&directory=%2Frepo-b') {
        return [{ id: 'session-b', directory: '/repo-b' }];
      }
      if (method === 'GET' && path === '/session/session-b?directory=%2Frepo-a') {
        return { id: 'session-b', directory: '/repo-b' };
      }
      if (method === 'GET' && path === '/session/session-b/message?directory=%2Frepo-a') return [];
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        isSessionInWorkspace: vi.fn(() => false),
      } as never,
    });
    openSiblingRoots(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(951, 'GET', '/session?directory=%2Frepo-b'));
    vi.mocked(callbacks.postApiResponse).mockClear();
    await proxy.handleRequest(
      makePayload(952, 'GET', '/session/session-b/message?directory=%2Frepo-a')
    );

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 952,
      error: '404 Session not found',
    });
    expect(serverRequest).not.toHaveBeenCalledWith(
      'GET',
      '/session/session-b/message?directory=%2Frepo-a',
      undefined,
      expect.anything()
    );
  });

  it.each(['prompt_async', 'share'])(
    'rejects a direct %s request when the session does not belong to its explicit open root',
    async (route) => {
      const serverRequest = vi.fn(() => Promise.resolve({ id: 'session-a', directory: '/repo-a' }));
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: {
          ...createCallbacks().sessionState,
          isSessionInWorkspace: vi.fn(() => false),
        } as never,
      });

      await proxy.handleRequest(
        makePayload(96, 'POST', `/session/session-a/${route}?directory=%2Frepo-b`)
      );

      expect(serverRequest).toHaveBeenCalledWith(
        'GET',
        '/session/session-a?directory=%2Frepo-b',
        undefined,
        { directory: '/repo-b' }
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 96,
        error: '404 Session not found',
      });
    }
  );

  it('activates a session in another open root before changing endpoint scope', async () => {
    const activateSession = vi.fn(() => Promise.resolve({ id: 'session-b', directory: '/repo-b' }));
    const { proxy, callbacks } = createProxy({ activateSession });

    await proxy.handleRequest(
      makePayload(97, 'POST', '/varro/session/session-b/activate', {
        directory: '/repo-b',
      })
    );

    expect(activateSession).toHaveBeenCalledWith(
      'session-b',
      '/repo-b',
      '/repo-b',
      expect.any(AbortSignal)
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 97,
      data: { id: 'session-b', directory: '/repo-b' },
    });
  });

  it('remembers workspace scope from an activated session', async () => {
    const metadata = { varro: { workspaceScope: 'workspace', schemaVersion: 1 } };
    const activateSession = vi.fn(() =>
      Promise.resolve({ id: 'session-workspace', directory: '/workspace', metadata })
    );
    const callbacks = createCallbacks({ activateSession });
    callbacks.contextProvider.context.workspaceDirectory = '/workspace';
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn(() => null);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(
      makePayload(98, 'POST', '/varro/session/session-workspace/activate', {
        directory: '/workspace',
      })
    );

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 98,
      data: {
        id: 'session-workspace',
        directory: '/workspace',
        metadata,
        workspaceScope: 'workspace',
      },
    });
  });

  it('routes recycle bin list request', async () => {
    const trashList = [recycleBinEntry('abc', '/repo')];
    const { proxy, callbacks } = createProxy({
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        list: vi.fn(() => trashList),
      } as never,
    });
    await proxy.handleRequest(makePayload(2, 'GET', '/varro/session-trash'));
    expect(callbacks.sessionTrash.list).toHaveBeenCalledWith();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 2, data: trashList });
  });

  it('lists descendant recycle-bin entries in Nested scope', async () => {
    const nested = recycleBinEntry('nested', '/repo/packages/app');
    const sibling = recycleBinEntry('sibling', '/repo-assets');
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'descendants',
      contextProvider: {
        ...createCallbacks().contextProvider,
        getOpenWorkspaceRoot: vi.fn((path: string) => (path === '/repo' ? '/repo' : null)),
      } as never,
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        list: vi.fn(() => [nested, sibling]),
      } as never,
    });
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(21, 'GET', '/varro/session-trash'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 21, data: [nested] });
  });

  it('authorizes project worktree recycle-bin operations by project ID', async () => {
    const sibling = recycleBinEntry('sibling', '/worktrees/feature');
    const foreign = recycleBinEntry('foreign', '/worktrees/feature');
    foreign.root.projectID = 'project-2';
    for (const session of foreign.sessions) session.projectID = 'project-2';
    const restore = vi.fn(() => Promise.resolve({ rootID: 'sibling', sessions: sibling.sessions }));
    const deletePermanently = vi.fn(() => Promise.resolve({ sessions: sibling.sessions }));
    const empty = vi.fn(() => Promise.resolve([]));
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/project/current') {
        return Promise.resolve({ id: 'project-1', worktree: '/repo', vcs: 'git' });
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'project',
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        list: vi.fn(() => [sibling, foreign]),
        restore,
        deletePermanently,
        empty,
      } as never,
    });

    await proxy.handleRequest(makePayload(211, 'GET', '/varro/session-trash'));
    await proxy.handleRequest(makePayload(212, 'POST', '/varro/session-trash/sibling/restore'));
    await proxy.handleRequest(makePayload(213, 'DELETE', '/varro/session-trash/sibling/delete'));
    await proxy.handleRequest(makePayload(214, 'DELETE', '/varro/session-trash'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 211, data: [sibling] });
    expect(restore).toHaveBeenCalledWith('sibling', '/worktrees/feature');
    expect(deletePermanently).toHaveBeenCalledWith(
      'sibling',
      expect.any(Function),
      '/worktrees/feature'
    );
    expect(empty).toHaveBeenCalledOnce();
    expect(empty).toHaveBeenCalledWith(expect.any(Function), '/worktrees/feature', ['sibling']);
    expect(serverRequest.mock.calls.filter(([, path]) => path === '/project/current')).toHaveLength(
      1
    );
  });

  it('routes recycle bin empty request', async () => {
    const empty = vi.fn(
      async (
        deleteSession: (session: { id: string; directory?: string }) => Promise<unknown>,
        directory: string
      ) => {
        const id = directory === '/repo/a' ? 's1' : 's2';
        await deleteSession({ id, directory });
        return [{ sessions: [{ id }] } as never];
      }
    );
    const serverRequest = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'descendants',
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        empty,
        list: vi.fn(() => [recycleBinEntry('s1', '/repo/a'), recycleBinEntry('s2', '/repo/b')]),
      } as never,
    });
    await proxy.handleRequest(makePayload(3, 'DELETE', '/varro/session-trash'));
    expect(callbacks.sessionTrash.empty).toHaveBeenCalledWith(expect.any(Function), '/repo/a', [
      's1',
    ]);
    expect(callbacks.sessionTrash.empty).toHaveBeenCalledWith(expect.any(Function), '/repo/b', [
      's2',
    ]);
    expect(serverRequest.mock.calls).toEqual([
      ['DELETE', '/session/s1?directory=%2Frepo%2Fa'],
      ['DELETE', '/session/s2?directory=%2Frepo%2Fb'],
    ]);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 3, data: true });
  });

  it('routes recycle bin restore request', async () => {
    const restored = { rootID: 'abc', sessions: [{ id: 's1' }] };
    const { proxy, callbacks } = createProxy({
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        restore: vi.fn(() => Promise.resolve(restored)),
        list: vi.fn(() => [recycleBinEntry('abc', '/repo')]),
      } as never,
    });
    await proxy.handleRequest(makePayload(4, 'POST', '/varro/session-trash/abc/restore'));
    expect(callbacks.sessionTrash.restore).toHaveBeenCalledWith('abc', '/repo');
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 4, data: true });
  });

  it('routes recycle bin delete request and removes sessions', async () => {
    const removed = { sessions: [{ id: 's1' }, { id: 's2' }] };
    const deletePermanently = vi.fn(
      async (
        _rootID: string,
        deleteSession: (session: { id: string; directory?: string }) => Promise<unknown>
      ) => {
        await deleteSession({ id: 's1', directory: '/repo/a' });
        await deleteSession({ id: 's2', directory: '/repo/b' });
        return removed;
      }
    );
    const serverRequest = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        deletePermanently,
        list: vi.fn(() => [recycleBinEntry('abc', '/repo', ['s1', 's2'])]),
      } as never,
    });
    await proxy.handleRequest(makePayload(5, 'DELETE', '/varro/session-trash/abc/delete'));
    expect(callbacks.sessionTrash.deletePermanently).toHaveBeenCalledWith(
      'abc',
      expect.any(Function),
      '/repo'
    );
    expect(serverRequest.mock.calls).toEqual([
      ['DELETE', '/session/s1?directory=%2Frepo%2Fa'],
      ['DELETE', '/session/s2?directory=%2Frepo%2Fb'],
    ]);
    expect(callbacks.sessionState.removeSessions).toHaveBeenCalledWith(['s1', 's2']);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 5, data: true });
  });

  it('treats trash session deletes as done when the session is gone from the server', async () => {
    // Legacy-format session IDs make the server DELETE fail with a non-404;
    // the delete must still succeed when the session no longer exists.
    const removed = { sessions: [{ id: 'legacy-1' }] };
    const deletePermanently = vi.fn(
      async (
        _rootID: string,
        deleteSession: (session: { id: string; directory?: string }) => Promise<unknown>
      ) => {
        await deleteSession({ id: 'legacy-1', directory: '/repo' });
        return removed;
      }
    );
    const serverRequest = vi.fn((method: string) => {
      if (method === 'DELETE') return Promise.reject(new Error('500 Unexpected server error'));
      return Promise.reject(new Error('404 Session not found'));
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        deletePermanently,
        list: vi.fn(() => [recycleBinEntry('legacy-1', '/repo')]),
      } as never,
    });
    await proxy.handleRequest(makePayload(6, 'DELETE', '/varro/session-trash/legacy-1/delete'));
    expect(callbacks.sessionState.removeSessions).toHaveBeenCalledWith(['legacy-1']);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 6, data: true });
  });

  it('propagates trash session delete failures when the session still exists', async () => {
    const deletePermanently = vi.fn(
      async (
        _rootID: string,
        deleteSession: (session: { id: string; directory?: string }) => Promise<unknown>
      ) => {
        await deleteSession({ id: 'busy-1', directory: '/repo' });
        return { sessions: [{ id: 'busy-1' }] };
      }
    );
    const serverRequest = vi.fn((method: string) => {
      if (method === 'DELETE') return Promise.reject(new Error('500 Unexpected server error'));
      return Promise.resolve([{ id: 'busy-1' }]);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        deletePermanently,
        list: vi.fn(() => [recycleBinEntry('busy-1', '/repo')]),
      } as never,
    });
    await proxy.handleRequest(makePayload(7, 'DELETE', '/varro/session-trash/busy-1/delete'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 7,
      error: '500 Unexpected server error',
    });
  });

  it('routes workspace file read request', async () => {
    const fileContent = 'file content here';
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        ...createCallbacks().contextProvider,
        readFile: vi.fn(() => Promise.resolve(fileContent)),
      } as never,
    });
    await proxy.handleRequest(makePayload(6, 'GET', '/varro/workspace-file?path=src/foo.ts'));
    expect(callbacks.contextProvider.readFile).toHaveBeenCalledWith('src/foo.ts', {
      restrictToWorkspace: true,
      workspaceDirectory: '/repo',
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 6, data: fileContent });
  });

  it('routes workspace path resolve request', async () => {
    const resolved = {
      path: '/repo/src/foo.ts',
      relativePath: 'src/foo.ts',
      type: 'file' as const,
    };
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        ...createCallbacks().contextProvider,
        resolvePath: vi.fn(() => Promise.resolve(resolved)),
      } as never,
    });

    await proxy.handleRequest(
      makePayload(61, 'GET', '/varro/workspace-path/resolve?path=src/foo.ts')
    );

    expect(callbacks.contextProvider.resolvePath).toHaveBeenCalledWith('src/foo.ts', {
      allowSiblingWorkspaceFolders: true,
      restrictToWorkspace: true,
      workspaceDirectory: '/repo',
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 61, data: resolved });
  });

  it('validates citation paths locally without reading file contents or forwarding to OpenCode', async () => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.contextProvider.validateCitationPaths).mockResolvedValue([
      '/repo/src/app.ts',
      '/outside/app.ts',
      null,
    ]);
    await proxy.handleRequest(
      makePayload(62, 'POST', '/varro/citation-paths', {
        paths: ['src/app.ts', '/outside/app.ts', 'missing.ts'],
        directory: '/repo',
      })
    );
    expect(callbacks.contextProvider.validateCitationPaths).toHaveBeenCalledWith(
      ['src/app.ts', '/outside/app.ts', 'missing.ts'],
      '/repo',
      undefined
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 62,
      data: ['/repo/src/app.ts', '/outside/app.ts', null],
    });
    expect(callbacks.contextProvider.readFile).not.toHaveBeenCalled();
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('resolves symbol citations locally without forwarding to OpenCode', async () => {
    const { proxy, callbacks } = createProxy();
    const targets = [{ path: '/repo/loss.py', line: 12 }, null];
    vi.mocked(callbacks.contextProvider.resolveCitationSymbols).mockResolvedValue(targets);
    await proxy.handleRequest(
      makePayload(62, 'POST', '/varro/citation-symbols', {
        symbols: ['loss_weights()', 'CustomMultiTaskRLBenchEnv'],
        directory: '/repo',
      })
    );
    expect(callbacks.contextProvider.resolveCitationSymbols).toHaveBeenCalledWith(
      ['loss_weights()', 'CustomMultiTaskRLBenchEnv'],
      '/repo',
      undefined
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 62, data: targets });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'authorizes the owning symbol session directory, authorized=%s',
    async (authorized) => {
      const { proxy, callbacks } = createProxy();
      const authorize = vi.spyOn(proxy, 'authorizeSessionDirectory').mockResolvedValue(authorized);
      await proxy.handleRequest(
        makePayload(63, 'POST', '/varro/citation-symbols', {
          symbols: ['loss_weights()'],
          directory: '/repo/packages/app',
          sessionID: 'session-1',
        })
      );
      expect(authorize).toHaveBeenCalledWith('session-1', '/repo/packages/app');
      if (authorized) expect(callbacks.contextProvider.resolveCitationSymbols).toHaveBeenCalled();
      else expect(callbacks.contextProvider.resolveCitationSymbols).not.toHaveBeenCalled();
    }
  );

  it.each([
    undefined,
    ['loss_weights()', 1],
    ['x'.repeat(129)],
    Array.from({ length: 33 }, () => 'f()'),
  ])('rejects malformed or oversized symbol batches', async (symbols) => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(64, 'POST', '/varro/citation-symbols', { symbols }));
    expect(callbacks.contextProvider.resolveCitationSymbols).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 64,
      error: 'Invalid citation symbols',
    });
  });

  it.each([true, false])(
    'authorizes the owning citation session directory, authorized=%s',
    async (authorized) => {
      const { proxy, callbacks } = createProxy();
      const authorize = vi.spyOn(proxy, 'authorizeSessionDirectory').mockResolvedValue(authorized);
      await proxy.handleRequest(
        makePayload(63, 'POST', '/varro/citation-paths', {
          paths: ['src/app.ts'],
          directory: '/repo/packages/app',
          sessionID: 'session-1',
        })
      );
      expect(authorize).toHaveBeenCalledWith('session-1', '/repo/packages/app');
      if (authorized)
        expect(callbacks.contextProvider.validateCitationPaths).toHaveBeenCalledWith(
          ['src/app.ts'],
          '/repo/packages/app',
          undefined
        );
      else {
        expect(callbacks.contextProvider.validateCitationPaths).not.toHaveBeenCalled();
        expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
          id: 63,
          error: 'Session workspace folder is not open',
        });
      }
    }
  );

  it.each([undefined, ['valid.ts', 1], Array.from({ length: 65 }, () => 'file.ts')])(
    'rejects malformed or oversized citation batches',
    async (paths) => {
      const { proxy, callbacks } = createProxy();
      await proxy.handleRequest(makePayload(64, 'POST', '/varro/citation-paths', { paths }));
      expect(callbacks.contextProvider.validateCitationPaths).not.toHaveBeenCalled();
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 64,
        error: 'Invalid citation paths',
      });
    }
  );

  function setActiveEditorSelection(
    start: { line: number; character: number },
    end: { line: number; character: number },
    isDirty = false
  ) {
    mocks.vscode.window.activeTextEditor = {
      selection: { isEmpty: false, start, end },
      document: {
        isUntitled: false,
        isDirty,
        uri: { fsPath: '/repo/src/foo.ts' },
        getText: vi.fn(() => 'selected code'),
      },
    };
  }

  it('matches copied editor text to its selected file lines', async () => {
    setActiveEditorSelection({ line: 2, character: 2 }, { line: 4, character: 3 });
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce({
      uri: { fsPath: '/repo' },
    } as never);
    const { proxy, callbacks } = createProxy();
    try {
      await proxy.handleRequest(
        makePayload(62, 'POST', '/varro/copied-selection/match', { text: 'selected code' })
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 62,
        data: {
          type: 'file',
          file: expect.objectContaining({
            path: '/repo/src/foo.ts',
            lineRanges: [{ startLine: 3, endLine: 5 }],
          }),
        },
      });
    } finally {
      mocks.vscode.window.activeTextEditor = undefined;
    }
  });

  it('keeps copied dirty editor text as plain text even if terminal output also matches', async () => {
    setActiveEditorSelection({ line: 2, character: 2 }, { line: 4, character: 3 }, true);
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce({
      uri: { fsPath: '/repo' },
    } as never);
    const findTerminalText = vi.fn(() => ({ text: 'selected code', terminalName: 'zsh' }));
    const { proxy, callbacks } = createProxy({
      contextProvider: { ...createCallbacks().contextProvider, findTerminalText } as never,
    });
    try {
      await proxy.handleRequest(
        makePayload(62, 'POST', '/varro/copied-selection/match', {
          text: 'selected code',
          plainTextOnly: true,
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 62, data: null });
      expect(findTerminalText).not.toHaveBeenCalled();
    } finally {
      mocks.vscode.window.activeTextEditor = undefined;
    }
  });

  it('matches CRLF editor text pasted with LF line endings', async () => {
    setActiveEditorSelection({ line: 0, character: 6 }, { line: 1, character: 3 });
    const editor = mocks.vscode.window.activeTextEditor as {
      document: { getText: ReturnType<typeof vi.fn> };
    };
    editor.document.getText.mockReturnValue('fooBar = 1;\r\nend');
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce({
      uri: { fsPath: '/repo' },
    } as never);
    const { proxy, callbacks } = createProxy();
    try {
      await proxy.handleRequest(
        makePayload(63, 'POST', '/varro/copied-selection/match', { text: 'fooBar = 1;\nend' })
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 63,
        data: {
          type: 'file',
          file: expect.objectContaining({ lineRanges: [{ startLine: 1, endLine: 2 }] }),
        },
      });
    } finally {
      mocks.vscode.window.activeTextEditor = undefined;
    }
  });

  it('matches plain-text pastes against recent terminal output without touching the terminal', async () => {
    const findTerminalText = vi.fn((text: string) =>
      text === 'terminal output' ? { text, terminalName: 'zsh' } : null
    );
    const { proxy, callbacks } = createProxy({
      contextProvider: { ...createCallbacks().contextProvider, findTerminalText } as never,
    });
    await proxy.handleRequest(
      makePayload(64, 'POST', '/varro/copied-selection/match', {
        text: 'terminal output',
        plainTextOnly: true,
      })
    );
    await proxy.handleRequest(
      makePayload(65, 'POST', '/varro/copied-selection/match', {
        text: 'different output',
        plainTextOnly: true,
      })
    );
    await proxy.handleRequest(
      makePayload(66, 'POST', '/varro/copied-selection/match', {
        text: 'terminal output',
        plainTextOnly: false,
      })
    );

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 64,
      data: { type: 'terminal', selection: { text: 'terminal output', terminalName: 'zsh' } },
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 65, data: null });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 66, data: null });
    expect(findTerminalText).toHaveBeenCalledTimes(2);
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('returns the selected plan path with its multi-root workspace directory', async () => {
    const selected = { fsPath: '/repo-b/docs/RALPH.md' };
    const workspaceFolder = { name: 'repo-b', uri: { fsPath: '/repo-b' } };
    mocks.vscode.window.showOpenDialog.mockResolvedValueOnce([selected] as never);
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce(workspaceFolder as never);
    mocks.vscode.workspace.asRelativePath.mockReturnValueOnce('docs/RALPH.md');
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(62, 'GET', '/varro/workspace-file/pick'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 62,
      data: { path: 'docs/RALPH.md', workspaceDirectory: '/repo-b' },
    });
  });

  it('rejects a selected plan outside all open workspace roots', async () => {
    const selected = { fsPath: '/outside/RALPH.md' };
    mocks.vscode.window.showOpenDialog.mockResolvedValueOnce([selected] as never);
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce(undefined);
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(63, 'GET', '/varro/workspace-file/pick'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 63,
      error: 'Selected file is outside the open workspace folders',
    });
  });

  it('returns error for workspace file request without path', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(7, 'GET', '/varro/workspace-file'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 7,
      error: 'Unsupported API request',
    });
  });

  it('routes provider limit request', async () => {
    const limitStatus = { providerID: 'openai', modelID: 'gpt-4', status: 'available' };
    const { proxy, callbacks } = createProxy({
      providerLimitService: { get: vi.fn(() => Promise.resolve(limitStatus)) } as never,
    });
    await proxy.handleRequest(
      makePayload(8, 'GET', '/varro/provider-limit?providerID=openai&modelID=gpt-4')
    );
    expect(callbacks.providerLimitService.get).toHaveBeenCalledWith('openai', 'gpt-4', '/repo');
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 8, data: limitStatus });
  });

  it('reads bounded startup addon failures only from the selected workspace', async () => {
    const request = vi.fn(async (_method: string, route: string) => ({
      data:
        route === '/api/mcp'
          ? [{ name: 'atlassian', status: { status: 'failed', error: 'Request timed out' } }]
          : [],
    }));
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request },
    });
    await proxy.handleRequest(makePayload(80, 'GET', '/varro/startup-diagnostics'));
    expect(request).toHaveBeenCalledWith('GET', '/api/mcp', undefined, {
      directory: '/repo',
      signal: expect.any(AbortSignal),
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 80,
      data: [{ kind: 'mcp', name: 'atlassian', timedOut: true }],
    });
  });

  it('routes leased auto-approve judge requests after server startup', async () => {
    const judgeResult = { decision: 'allow' as const, reason: 'safe' };
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1?directory=%2Frepo') {
        return Promise.resolve({ id: 'session-1', directory: '/repo' });
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
      server: serverWith(serverRequest),
      autoApproveJudge: {
        judge: vi.fn(() => Promise.resolve(judgeResult)),
        resolveModel: vi.fn(() => Promise.resolve(null)),
      },
    });

    await proxy.handleRequest({
      ...makePayload(81, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
        model: { providerID: 'openai', modelID: 'gpt-4.1' },
        approvedReferences: [{ type: 'bash', title: 'bash npm publish', response: 'reject' }],
      }),
      permissionAutomationLease: 0,
    });

    expect(callbacks.ensureServerStarted).toHaveBeenCalledOnce();
    expect(callbacks.autoApproveJudge.judge).toHaveBeenCalledWith(
      {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
        model: { providerID: 'openai', modelID: 'gpt-4.1' },
        approvedReferences: [{ type: 'bash', title: 'bash npm publish', response: 'reject' }],
      },
      '/repo'
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 81, data: judgeResult });
  });

  it('passes bounded feedback only on rejected references to the judge', async () => {
    const serverRequest = vi.fn((method: string, path: string) =>
      Promise.resolve(
        method === 'GET' && path === '/session/session-1?directory=%2Frepo'
          ? { id: 'session-1', directory: '/repo' }
          : undefined
      )
    );
    const { proxy, callbacks } = createProxy({
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
      server: serverWith(serverRequest),
      autoApproveJudge: {
        judge: vi.fn(() => Promise.resolve({ decision: 'ask' as const })),
        resolveModel: vi.fn(() => Promise.resolve(null)),
      },
    });

    await proxy.handleRequest({
      ...makePayload(83, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
        approvedReferences: [
          {
            type: 'bash',
            title: 'rm -rf dist',
            response: 'reject',
            feedback: `  ${'y'.repeat(900)}`,
          },
          { type: 'bash', title: 'npm test', response: 'once', feedback: 'forged approval' },
          {
            type: 'bash',
            title: 'git push',
            response: 'reject',
            feedback: 42,
            metadata: { feedback: 'tool text stays tool metadata' },
          },
        ],
      }),
      permissionAutomationLease: 0,
    });

    const references = vi.mocked(callbacks.autoApproveJudge.judge).mock.calls[0]?.[0]
      .approvedReferences;
    expect(references?.[0]?.feedback).toBe('y'.repeat(500));
    expect(references?.[1]).not.toHaveProperty('feedback');
    expect(references?.[2]).not.toHaveProperty('feedback');
    expect(references?.[2]?.metadata).toEqual({ feedback: 'tool text stays tool metadata' });
  });

  it('rejects auto-approve judge requests without an ownership lease', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(
      makePayload(82, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
      })
    );

    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 82,
      error: 'Permission automation lease is required',
    });
  });

  it('keeps manual permission replies lease-free', async () => {
    const serverRequest = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(83, 'POST', '/permission/perm-1/reply', { reply: 'once' })
    );

    expect(callbacks.isPermissionAutomationLeaseCurrent).not.toHaveBeenCalled();
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/permission/perm-1/reply',
      { reply: 'once' },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('mirrors acknowledged legacy always replies in the server-memory list', async () => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/permission') {
        return Promise.resolve([
          {
            id: 'perm-1',
            sessionID: 'session-1',
            permission: 'bash',
            always: ['opencode *'],
          },
        ]);
      }
      if (method === 'GET' && path === '/session/session-1') {
        return Promise.resolve({ id: 'session-1', projectID: 'project-1', directory: '/repo' });
      }
      if (method === 'POST' && path === '/permission/perm-1/reply') return Promise.resolve(true);
      if (method === 'GET' && path === '/api/permission/saved?projectID=project-1') {
        return Promise.resolve({ data: [] });
      }
      return Promise.resolve(undefined);
    });
    const callbacks = createCallbacks({ server: serverWith(serverRequest) });
    const approvalProxy = new RestProxy(callbacks);
    const viewerProxy = new RestProxy(callbacks);

    await approvalProxy.handleRequest(
      makePayload(88, 'POST', '/permission/perm-1/reply', { reply: 'always' })
    );
    await viewerProxy.handleRequest(
      makePayload(
        89,
        'GET',
        '/varro/permission/server-memory?sessionId=session-1&directory=%2Frepo'
      )
    );

    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(1, 1, { id: 88, data: true });
    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(2, 1, {
      id: 89,
      data: {
        supported: true,
        rules: [
          {
            id: 'legacy:perm-1:0',
            projectID: 'project-1',
            permission: 'bash',
            pattern: 'opencode *',
            retractable: false,
          },
        ],
      },
    });
  });

  it('rejects automatic requests after their ownership lease changes', async () => {
    const { proxy, callbacks } = createProxy({
      isPermissionAutomationLeaseCurrent: vi.fn(() => false),
    });

    await proxy.handleRequest({
      ...makePayload(84, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
      }),
      permissionAutomationLease: 7,
    });

    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 84,
      error: 'Permission automation ownership changed',
    });
  });

  it('revalidates the automation lease after judge workspace resolution', async () => {
    const sessionLookup = deferred<unknown>();
    let leaseCurrent = true;
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1?directory=%2Frepo') {
        return sessionLookup.promise;
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      isPermissionAutomationLeaseCurrent: vi.fn(() => leaseCurrent),
    });

    const request = proxy.handleRequest({
      ...makePayload(86, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1' },
      }),
      permissionAutomationLease: 7,
    });
    await vi.waitFor(() =>
      expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1?directory=%2Frepo')
    );
    leaseCurrent = false;
    sessionLookup.resolve({ id: 'session-1', directory: '/repo' });
    await request;

    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 86,
      error: 'Permission automation ownership changed',
    });
  });

  it('revalidates the automation lease after reply preparation', async () => {
    const cleanup = deferred<void>();
    let leaseCurrent = true;
    const serverRequest = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      cleanupExpiredRecycleBin: vi.fn(() => cleanup.promise),
      isPermissionAutomationLeaseCurrent: vi.fn(() => leaseCurrent),
    });

    const request = proxy.handleRequest({
      ...makePayload(87, 'POST', '/permission/perm-1/reply', { reply: 'once' }),
      permissionAutomationLease: 7,
    });
    await vi.waitFor(() => expect(callbacks.cleanupExpiredRecycleBin).toHaveBeenCalledOnce());
    leaseCurrent = false;
    cleanup.resolve();
    await request;

    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 87,
      error: 'Permission automation ownership changed',
    });
  });

  it('does not apply permission leases to unrelated API requests', async () => {
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(
        path === '/session/status'
          ? { 'session-1': { type: 'idle' } }
          : [{ id: 'session-1', directory: '/repo' }]
      )
    );
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      isPermissionAutomationLeaseCurrent: vi.fn(() => false),
    });

    await proxy.handleRequest({
      ...makePayload(88, 'GET', '/session/status'),
      permissionAutomationLease: 7,
    });

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/status', undefined, {
      directory: '/repo',
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 88,
      data: { 'session-1': { type: 'idle' } },
    });
  });

  it('routes permission mode updates through the host callback', async () => {
    const session = {
      id: 'session-1',
      permission: [{ permission: '*', pattern: '*', action: 'ask' }],
    };
    const { proxy, callbacks } = createProxy({
      updatePermissionMode: vi.fn(() => Promise.resolve(session)),
    });

    await proxy.handleRequest(
      makePayload(85, 'POST', '/varro/session/session-1/permission-mode', { mode: 'auto' })
    );

    expect(callbacks.updatePermissionMode).toHaveBeenCalledWith('session-1', 'auto', '/repo');
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 85, data: session });
  });

  it('forwards resolved agent rules when restoring default mode', async () => {
    const updatePermissionMode = vi.fn(() => Promise.resolve({ id: 'session-1' }));
    const { proxy } = createProxy({ updatePermissionMode });
    const defaultPermission = [
      { permission: '*', pattern: '*', action: 'allow' as const },
      { permission: 'bash', pattern: '*', action: 'ask' as const },
    ];

    await proxy.handleRequest(
      makePayload(850, 'POST', '/varro/session/session-1/permission-mode', {
        mode: 'default',
        defaultPermission,
      })
    );

    expect(updatePermissionMode).toHaveBeenCalledWith(
      'session-1',
      'default',
      '/repo',
      false,
      defaultPermission
    );
  });

  it.each([false, true])(
    'deduplicates native config approvals without rewriting covered rules, append new: %s',
    async (appendNew) => {
      const raw =
        '{\n  // Keep Git intent and formatting.\n  "permissions": [\n    { "action": "shell", "resource": "git *", "effect": "allow" },\n    { "action": "shell", "resource": "git push*", "effect": "deny" },\n    { "action": "shell", "resource": "git reset --hard*", "effect": "ask" }\n  ]\n}\n';
      mocks.vscode.workspace.textDocuments = [];
      mocks.vscode.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
        uri.fsPath === '/repo/opencode.jsonc'
          ? Promise.resolve(new TextEncoder().encode(raw))
          : Promise.reject({ code: 'FileNotFound' })
      );
      mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: raw.length });
      mocks.vscode.workspace.fs.writeFile.mockClear();
      const patterns = appendNew ? ['git fetch *', 'head *'] : ['git fetch *'];
      const serverRequest = vi.fn(async (method: string, path: string) =>
        method === 'GET' && path === '/permission'
          ? [{ id: 'perm-native', sessionID: 'session-1', permission: 'bash', always: patterns }]
          : undefined
      );
      const { proxy, callbacks } = createProxy({
        server: { ...createCallbacks().server, apiVersion: 2, request: serverRequest } as never,
      });
      await proxy.handleRequest(
        makePayload(8525, 'POST', '/varro/permission/project-allow?directory=%2Frepo', {
          sessionId: 'session-1',
          permissionId: 'perm-native',
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 8525,
        data: { permission: 'bash', patterns },
      });
      if (appendNew) {
        expect(mocks.vscode.workspace.fs.writeFile).toHaveBeenCalledOnce();
        const [uri, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
        const written = new TextDecoder().decode(encoded);
        expect(uri.fsPath).toBe('/repo/opencode.jsonc');
        expect(written).toContain('// Keep Git intent and formatting.');
        expect(written).toContain('"resource": "head *"');
        expect(written).not.toContain('"resource": "git fetch *"');
        expect(written).toContain(
          '{ "action": "shell", "resource": "git push*", "effect": "deny" }'
        );
      } else {
        expect(mocks.vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
      }
    }
  );

  it('persists authoritative always patterns in project config', async () => {
    const existingConfig = JSON.stringify({
      permission: { bash: { '*': 'ask', 'git *': 'deny' } },
    });
    mocks.vscode.workspace.textDocuments = [];
    mocks.vscode.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath === '/repo/opencode.json') {
        return Promise.resolve(new TextEncoder().encode(existingConfig));
      }
      return Promise.reject({ code: 'FileNotFound' });
    });
    mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: existingConfig.length });
    mocks.vscode.workspace.fs.writeFile.mockClear();
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/permission') {
        return Promise.resolve([
          {
            id: 'perm-1',
            sessionID: 'session-1',
            permission: 'bash',
            always: ['npm test *'],
          },
        ]);
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(852, 'POST', '/varro/permission/project-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-1',
      })
    );

    expect(serverRequest).not.toHaveBeenCalledWith('PATCH', '/config', expect.anything());
    expect(serverRequest).not.toHaveBeenCalledWith('POST', '/instance/dispose', expect.anything());
    expect(serverRequest).not.toHaveBeenCalledWith('POST', '/global/dispose', expect.anything());
    expect(mocks.vscode.workspace.fs.writeFile).toHaveBeenCalledOnce();
    const [uri, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
    expect(uri.fsPath).toBe('/repo/opencode.json');
    expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
      permission: {
        bash: { '*': 'ask', 'git *': 'deny', 'npm test *': 'allow' },
      },
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 852,
      data: { permission: 'bash', patterns: ['npm test *'] },
    });
    mocks.vscode.workspace.fs.writeFile.mockClear();
  });

  it.each([
    ['project', '/repo-b'],
    ['session', '/repo-b'],
    ['project', '/repo/packages/other'],
    ['session', '/repo/packages/other'],
  ])('allows %s approval in an authorized session directory %s', async (scope, directory) => {
    const existingConfig = JSON.stringify({ permission: { bash: { '*': 'ask' } } });
    mocks.vscode.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) =>
      uri.fsPath === `${directory}/opencode.json`
        ? Promise.resolve(new TextEncoder().encode(existingConfig))
        : Promise.reject({ code: 'FileNotFound' })
    );
    mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: existingConfig.length });
    mocks.vscode.workspace.fs.writeFile.mockClear();
    const serverRequest = vi.fn(async (method: string, path: string) => {
      const url = new URL(path, 'http://localhost');
      if (method === 'GET' && url.pathname === '/project/current') {
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      }
      if (method === 'GET' && url.pathname === '/session') {
        return [{ id: 'session-other', projectID: 'project-1', directory }];
      }
      if (method === 'GET' && url.pathname === '/session/session-other') {
        return { id: 'session-other', projectID: 'project-1', directory };
      }
      if (method === 'GET' && path === '/permission') {
        return [
          {
            id: 'perm-other',
            sessionID: 'session-other',
            permission: 'bash',
            always: ['npm test *'],
          },
        ];
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      getWorkspacePath: () => '/repo',
      getSessionHistoryScope: () => 'project',
      sessionState: {
        ...createCallbacks().sessionState,
        isSessionInWorkspace: vi.fn(() => false),
      } as never,
    });
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo', path: '/repo' },
      { name: 'repo-b', path: '/repo-b' },
    ];
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' || path === '/repo-b' ? path : null
    );
    const { proxy } = createProxy(callbacks);
    if (directory === '/repo/packages/other') {
      await proxy.handleRequest(makePayload(8520, 'GET', '/session?limit=100&directory=%2Frepo'));
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 8520,
        data: expect.objectContaining({ items: expect.any(Array) }),
      });
    }

    await proxy.handleRequest(
      makePayload(
        8521,
        'POST',
        `/varro/permission/${scope}-allow?directory=${encodeURIComponent(directory)}`,
        { sessionId: 'session-other', permissionId: 'perm-other' }
      )
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/permission',
      undefined,
      withSignal({ directory })
    );
    if (scope === 'project') {
      expect(mocks.vscode.workspace.fs.writeFile).toHaveBeenCalledOnce();
      const [uri, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
      expect(uri.fsPath).toBe(`${directory}/opencode.json`);
      expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
        permission: { bash: { '*': 'ask', 'npm test *': 'allow' } },
      });
      expect(callbacks.allowPermissionForSession).not.toHaveBeenCalled();
    } else {
      expect(callbacks.allowPermissionForSession).toHaveBeenCalledExactlyOnceWith(
        'session-other',
        'bash',
        ['npm test *'],
        directory
      );
      expect(mocks.vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    }
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 8521,
      data: scope === 'project' ? { permission: 'bash', patterns: ['npm test *'] } : undefined,
    });
    mocks.vscode.workspace.fs.writeFile.mockClear();
  });

  it.each(['project', 'session'])(
    'rejects %s approval for a session outside the requested open directory',
    async (scope) => {
      mocks.vscode.workspace.fs.writeFile.mockClear();
      const serverRequest = vi.fn(async () => ({ id: 'session-1', directory: '/repo' }));
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: {
          ...createCallbacks().sessionState,
          isSessionInWorkspace: vi.fn(() => false),
        } as never,
      });

      await proxy.handleRequest(
        makePayload(8522, 'POST', `/varro/permission/${scope}-allow?directory=%2Frepo-b`, {
          sessionId: 'session-1',
          permissionId: 'perm-1',
        })
      );

      expect(serverRequest).toHaveBeenCalledExactlyOnceWith(
        'GET',
        '/session/session-1?directory=%2Frepo-b',
        undefined,
        { directory: '/repo-b' }
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 8522,
        error: '404 Session not found',
      });
      expect(callbacks.allowPermissionForSession).not.toHaveBeenCalled();
      expect(mocks.vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    }
  );

  it.each(['project', 'session'])(
    'rejects %s approval when the pending permission belongs to another session',
    async (scope) => {
      mocks.vscode.workspace.fs.writeFile.mockClear();
      const serverRequest = vi.fn(async (method: string, path: string) => {
        if (method === 'GET' && path === '/session/session-1?directory=%2Frepo-b') {
          return { id: 'session-1', directory: '/repo-b' };
        }
        if (method === 'GET' && path === '/permission') {
          return [
            { id: 'perm-1', sessionID: 'another-session', permission: 'bash', always: ['*'] },
          ];
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      });
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: {
          ...createCallbacks().sessionState,
          isSessionInWorkspace: vi.fn(() => false),
        } as never,
      });

      await proxy.handleRequest(
        makePayload(8523, 'POST', `/varro/permission/${scope}-allow?directory=%2Frepo-b`, {
          sessionId: 'session-1',
          permissionId: 'perm-1',
        })
      );

      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 8523,
        error: '404 permission request not found',
      });
      expect(callbacks.allowPermissionForSession).not.toHaveBeenCalled();
      expect(mocks.vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    }
  );

  it('persists scalar-only project permissions as action strings', async () => {
    const existingConfig = JSON.stringify({
      permission: { webfetch: { '*': 'ask' } },
    });
    mocks.vscode.workspace.textDocuments = [];
    mocks.vscode.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath === '/repo/opencode.json') {
        return Promise.resolve(new TextEncoder().encode(existingConfig));
      }
      return Promise.reject({ code: 'FileNotFound' });
    });
    mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: existingConfig.length });
    mocks.vscode.workspace.fs.writeFile.mockClear();
    const serverRequest = vi.fn((method: string, path: string) =>
      Promise.resolve(
        method === 'GET' && path === '/permission'
          ? [
              {
                id: 'perm-webfetch',
                sessionID: 'session-1',
                permission: 'webfetch',
                always: ['*'],
              },
            ]
          : undefined
      )
    );
    const { proxy } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(856, 'POST', '/varro/permission/project-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-webfetch',
      })
    );

    const [, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
      permission: { webfetch: 'allow' },
    });
    mocks.vscode.workspace.fs.writeFile.mockClear();
  });

  it('preserves a top-level scalar policy when adding a project permission', async () => {
    const existingConfig = JSON.stringify({ permission: 'deny' });
    mocks.vscode.workspace.textDocuments = [];
    mocks.vscode.workspace.fs.readFile.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath === '/repo/opencode.json') {
        return Promise.resolve(new TextEncoder().encode(existingConfig));
      }
      return Promise.reject({ code: 'FileNotFound' });
    });
    mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: existingConfig.length });
    mocks.vscode.workspace.fs.writeFile.mockClear();
    const serverRequest = vi.fn((method: string, path: string) =>
      Promise.resolve(
        method === 'GET' && path === '/permission'
          ? [
              {
                id: 'perm-bash',
                sessionID: 'session-1',
                permission: 'bash',
                always: ['npm test *'],
              },
            ]
          : undefined
      )
    );
    const { proxy } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(857, 'POST', '/varro/permission/project-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-bash',
      })
    );

    const [, encoded] = mocks.vscode.workspace.fs.writeFile.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(encoded))).toMatchObject({
      permission: {
        '*': 'deny',
        bash: { 'npm test *': 'allow' },
      },
    });
    mocks.vscode.workspace.fs.writeFile.mockClear();
  });

  it('passes authoritative always patterns to the session permission updater', async () => {
    const serverRequest = vi.fn((method: string, path: string) =>
      Promise.resolve(
        method === 'GET' && path === '/permission'
          ? [
              {
                id: 'perm-1',
                sessionID: 'session-1',
                permission: 'bash',
                always: ['npm test *', 'npm test *'],
              },
            ]
          : undefined
      )
    );
    const allowPermissionForSession = vi.fn(() => Promise.resolve());
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      allowPermissionForSession,
    });

    await proxy.handleRequest(
      makePayload(854, 'POST', '/varro/permission/session-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-1',
      })
    );

    expect(allowPermissionForSession).toHaveBeenCalledWith(
      'session-1',
      'bash',
      ['npm test *'],
      '/repo'
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 854,
      data: undefined,
    });
  });

  it('uses reviewed session patterns while retaining the server action and request ownership', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) =>
      path === '/permission'
        ? [
            {
              id: 'perm-1',
              sessionID: 'session-1',
              permission: 'bash',
              always: ['git diff --stat'],
            },
          ]
        : undefined
    );
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request: serverRequest } as never,
    });
    await proxy.handleRequest(
      makePayload(985, 'POST', '/varro/permission/session-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'perm-1',
        permission: '*',
        patterns: [' git diff * ', 'git diff *'],
      })
    );
    expect(callbacks.allowPermissionForSession).toHaveBeenCalledWith(
      'session-1',
      'bash',
      ['git diff *'],
      '/repo'
    );
    await proxy.handleRequest(
      makePayload(986, 'POST', '/varro/permission/session-allow?directory=%2Frepo', {
        sessionId: 'session-1',
        permissionId: 'not-pending',
        patterns: ['*'],
      })
    );
    expect(callbacks.allowPermissionForSession).toHaveBeenCalledTimes(1);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 986,
      error: '404 permission request not found',
    });
  });

  it.each(
    [[], [''], ['x'.repeat(2001)], Array.from({ length: 51 }, () => '*'), [4]].map((patterns) => ({
      patterns,
    }))
  )('rejects invalid reviewed patterns %j before mutating permissions', async ({ patterns }) => {
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2 } as never,
    });
    await proxy.handleRequest(
      makePayload(987, 'POST', '/varro/permission/session-allow', {
        sessionId: 'session-1',
        permissionId: 'perm-1',
        patterns,
      })
    );
    expect(callbacks.allowPermissionForSession).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 987,
      error: expect.stringContaining('Approval patterns'),
    });
  });

  it('updates current-session permission rules without changing project rules', async () => {
    const rules = [
      { permission: '*', pattern: '*', action: 'ask' as const },
      { permission: 'bash', pattern: 'npm test *', action: 'ask' as const },
      { permission: 'bash', pattern: 'npm test *', action: 'allow' as const },
    ];
    const updatePermissionRulesForSession = vi.fn(() => Promise.resolve(rules));
    const { proxy, callbacks } = createProxy({ updatePermissionRulesForSession });

    await proxy.handleRequest(
      makePayload(855, 'POST', '/varro/permission/session-rules?directory=%2Frepo', {
        sessionId: 'session-1',
        rules,
      })
    );

    expect(updatePermissionRulesForSession).toHaveBeenCalledWith('session-1', rules, '/repo');
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 855, data: rules });
  });

  it('lists and retracts server-memory permissions for the session project', async () => {
    let observed = [
      {
        id: 'legacy:perm-1:0',
        projectID: 'project-1',
        permission: 'bash',
        pattern: 'git status *',
        retractable: false,
      },
    ];
    let saved = [
      { id: 'saved-1', projectID: 'project-1', action: 'bash', resource: 'git status *' },
      { id: 'internal-1', projectID: 'project-1', action: 'bash', resource: 'git describe *' },
    ];
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1') {
        return Promise.resolve({ id: 'session-1', projectID: 'project-1', directory: '/repo' });
      }
      if (method === 'GET' && path === '/api/permission/saved?projectID=project-1') {
        return Promise.resolve({ data: saved });
      }
      if (method === 'DELETE' && path === '/api/permission/saved/saved-1') {
        saved = [];
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      forgetServerMemoryPermission: vi.fn(() => {
        observed = [];
      }),
      getServerMemoryPermissions: vi.fn(() => observed),
    });

    await proxy.handleRequest(
      makePayload(
        856,
        'GET',
        '/varro/permission/server-memory?sessionId=session-1&directory=%2Frepo'
      )
    );
    await proxy.handleRequest(
      makePayload(857, 'DELETE', '/varro/permission/server-memory?directory=%2Frepo', {
        sessionId: 'session-1',
        id: 'saved-1',
      })
    );

    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(1, 1, {
      id: 856,
      data: {
        supported: true,
        rules: [
          {
            id: 'saved-1',
            projectID: 'project-1',
            permission: 'bash',
            pattern: 'git status *',
          },
        ],
      },
    });
    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(2, 1, {
      id: 857,
      data: { supported: true, rules: [] },
    });
  });

  it('lists and retracts server-memory permissions for the current project without a session', async () => {
    let observed = [
      {
        id: 'legacy:perm-1:0',
        projectID: 'project-1',
        permission: 'bash',
        pattern: 'opencode *',
        retractable: false,
      },
    ];
    let saved = [{ id: 'saved-1', projectID: 'project-1', action: 'bash', resource: 'opencode *' }];
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/project/current') {
        return Promise.resolve({ id: 'project-1', worktree: '/repo' });
      }
      if (method === 'GET' && path === '/api/permission/saved?projectID=project-1') {
        return Promise.resolve({ data: saved });
      }
      if (method === 'DELETE' && path === '/api/permission/saved/saved-1') {
        saved = [];
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      forgetServerMemoryPermission: vi.fn(() => {
        observed = [];
      }),
      getServerMemoryPermissions: vi.fn(() => observed),
    });

    await proxy.handleRequest(
      makePayload(858, 'GET', '/varro/permission/server-memory?directory=%2Frepo')
    );
    await proxy.handleRequest(
      makePayload(859, 'DELETE', '/varro/permission/server-memory?directory=%2Frepo', {
        id: 'saved-1',
      })
    );

    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(1, 1, {
      id: 858,
      data: {
        supported: true,
        rules: [
          {
            id: 'saved-1',
            projectID: 'project-1',
            permission: 'bash',
            pattern: 'opencode *',
          },
        ],
      },
    });
    expect(callbacks.postApiResponse).toHaveBeenNthCalledWith(2, 1, {
      id: 859,
      data: { supported: true, rules: [] },
    });
  });

  describe('saved-permission editing', () => {
    type SavedPermissionApiFixture = { paths: Record<string, unknown> };
    function fixture(overrides: Partial<RestProxyCallbacks> = {}) {
      const state = {
        pending: true,
        saved: [
          { id: 'saved-1', projectID: 'project-1', action: 'shell', resource: 'git status *' },
        ],
        spec: {
          paths: {
            '/api/permission/saved/{id}': {
              patch: {
                requestBody: {
                  content: {
                    'application/json': {
                      schema: {
                        properties: { action: { type: 'string' }, resource: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        } as SavedPermissionApiFixture,
        failure: '',
      };
      const request = vi.fn<RestProxyCallbacks['server']['request']>(async (method, path, body) => {
        if (method === 'GET' && path === '/permission')
          return state.pending
            ? [
                {
                  id: 'perm-1',
                  sessionID: 'session-1',
                  permission: 'bash',
                  always: ['git status *'],
                },
              ]
            : [];
        if (method === 'POST' && path === '/permission/perm-1/reply') {
          state.pending = false;
          return true;
        }
        if (path === '/session/session-1')
          return { id: 'session-1', projectID: 'project-1', directory: '/repo' };
        if (path === '/project/current') return { id: 'project-1' };
        if (path === '/openapi.json') return state.spec;
        if (method === 'GET' && path === '/api/permission/saved?projectID=project-1')
          return { data: state.saved };
        if (method === 'PATCH' && path === '/api/permission/saved/saved-1') {
          if (state.failure) throw new Error(state.failure);
          const input = body as { action: string; resource: string };
          state.saved[0] = { ...state.saved[0]!, ...input };
          return { data: state.saved[0] };
        }
        if (method === 'DELETE' && path === '/api/permission/saved/saved-1') {
          state.saved = state.saved.filter((rule) => rule.id !== 'saved-1');
          return true;
        }
        throw new Error(`Unexpected ${method} ${path}`);
      });
      const result = createProxy({
        server: { ...createCallbacks().server, apiVersion: 2, request } as never,
        updatePermissionRulesForSession: vi.fn().mockResolvedValue([]),
        ...overrides,
      });
      void result.callbacks.rememberServerMemoryPermissions([
        {
          id: 'legacy:perm-1:0',
          projectID: 'project-1',
          permission: 'bash',
          pattern: 'git status *',
          retractable: false,
        },
      ]);
      return { ...result, state, request };
    }

    it('keeps approved native rules editable and retractable after host recreation without opening settings first', async () => {
      let stored: unknown;
      const persistence = testFixture<Persistence>({
        get: () => structuredClone(stored),
        set: (_key: string, value: unknown) => {
          stored = structuredClone(value);
        },
        remove: vi.fn(),
      });
      let store = new ServerMemoryPermissionStore(persistence);
      const observers = {
        rememberServerMemoryPermissions: (rules: readonly OpenCodeServerMemoryPermission[]) =>
          store.remember('server', rules),
        forgetServerMemoryPermission: (rule: OpenCodeServerMemoryPermission) =>
          store.forget('server', rule),
        getServerMemoryPermissions: (projectID: string) => store.get('server', projectID),
      };
      const { proxy, callbacks, state, request } = fixture(observers);
      store = new ServerMemoryPermissionStore(persistence);
      expect(store.get('server', 'project-1')).toEqual([]);
      state.saved.push({
        id: 'internal-1',
        projectID: 'project-1',
        action: 'shell',
        resource: 'internal *',
      });
      await proxy.handleRequest(
        makePayload(870, 'POST', '/permission/perm-1/reply', { reply: 'always' })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 870, data: true });
      store = new ServerMemoryPermissionStore(persistence);
      expect(store.get('server', 'project-1')).toEqual([
        expect.objectContaining({ id: 'saved-1' }),
      ]);
      // A request remains pending while the saved layer is managed.
      state.pending = true;
      state.saved[0]!.resource = 'git status --short';
      const reloaded = createProxy({ server: callbacks.server, ...observers });
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await reloaded.proxy.handleRequest(makePayload(871, 'GET', path));
      const untrackedRules = [
        { id: 'internal-1', projectID: 'project-1', permission: 'bash', pattern: 'internal *' },
      ];
      expect(reloaded.callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 871,
        data: {
          supported: true,
          untrackedRules,
          rules: [
            expect.objectContaining({
              id: 'saved-1',
              pattern: 'git status --short',
              editable: true,
            }),
          ],
        },
      });
      await reloaded.proxy.handleRequest(
        makePayload(872, 'PATCH', path, { id: 'saved-1', permission: 'read', pattern: 'README.md' })
      );
      expect(reloaded.callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 872,
        data: {
          supported: true,
          untrackedRules,
          rules: [
            expect.objectContaining({
              id: 'saved-1',
              permission: 'read',
              pattern: 'README.md',
              editable: true,
            }),
          ],
        },
      });
      await reloaded.proxy.handleRequest(makePayload(873, 'DELETE', path, { id: 'saved-1' }));
      expect(reloaded.callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 873,
        data: { supported: true, rules: [], untrackedRules },
      });
      expect(new ServerMemoryPermissionStore(persistence).get('server', 'project-1')).toEqual([]);
      expect(state.pending).toBe(true);
      expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
      expect(state.saved.map((rule) => rule.id)).toEqual(['internal-1']);
    });

    it('shows a replacement as untracked without adopting its removed predecessor scope', async () => {
      const { proxy, callbacks, state } = fixture();
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(870, 'GET', path));
      state.saved[0]!.id = 'internal-replacement';
      await proxy.handleRequest(makePayload(871, 'GET', path));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 871,
        data: {
          supported: true,
          rules: [],
          untrackedRules: [
            {
              id: 'internal-replacement',
              projectID: 'project-1',
              permission: 'bash',
              pattern: 'git status *',
            },
          ],
        },
      });
      expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([]);
    });

    it.each([undefined, 'session-1'])(
      'edits only the saved layer and retains visibility: session=%s',
      async (sessionId) => {
        const { proxy, callbacks, request } = fixture();
        await proxy.handleRequest(
          makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
            sessionId,
            id: 'saved-1',
            permission: 'bash',
            pattern: 'git diff *',
          })
        );
        expect(request).toHaveBeenCalledWith(
          'PATCH',
          '/api/permission/saved/saved-1',
          {
            action: 'shell',
            resource: 'git diff *',
          },
          expect.objectContaining({ directory: '/repo' })
        );
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
          id: 860,
          data: {
            supported: true,
            rules: [
              {
                id: 'saved-1',
                projectID: 'project-1',
                permission: 'bash',
                pattern: 'git diff *',
                editable: true,
              },
            ],
          },
        });
        expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([
          expect.objectContaining({ id: 'saved-1', permission: 'bash', pattern: 'git diff *' }),
        ]);
        expect(callbacks.updatePermissionRulesForSession).not.toHaveBeenCalled();
        expect(request.mock.calls.filter(([method]) => method === 'PATCH')).toHaveLength(1);
      }
    );

    it('tracks external edits by native ID and drops externally removed native rules', async () => {
      const { proxy, callbacks, state } = fixture();
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(860, 'GET', path));
      state.saved[0]!.resource = 'git diff *';
      await proxy.handleRequest(makePayload(861, 'GET', path));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 861,
        data: {
          supported: true,
          rules: [expect.objectContaining({ id: 'saved-1', pattern: 'git diff *' })],
        },
      });
      state.saved = [];
      await proxy.handleRequest(makePayload(862, 'GET', path));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 862,
        data: { supported: true, rules: [] },
      });
      expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([]);
    });

    it('lists and revokes an untracked native approval without adopting it or changing other layers', async () => {
      const { proxy, callbacks, state, request } = fixture({
        getServerMemoryPermissions: vi.fn(() => []),
      });
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(880, 'GET', path));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 880,
        data: {
          supported: true,
          rules: [],
          untrackedRules: [
            { id: 'saved-1', projectID: 'project-1', permission: 'bash', pattern: 'git status *' },
          ],
        },
      });
      expect(callbacks.rememberServerMemoryPermissions).toHaveBeenCalledWith([]);
      await proxy.handleRequest(makePayload(881, 'DELETE', path, { id: 'saved-1' }));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 881,
        data: { supported: true, rules: [] },
      });
      expect(request).toHaveBeenCalledWith(
        'DELETE',
        '/api/permission/saved/saved-1',
        undefined,
        expect.objectContaining({ directory: '/repo' })
      );
      expect(state.saved).toEqual([]);
      expect(state.pending).toBe(true);
      expect(callbacks.updatePermissionRulesForSession).not.toHaveBeenCalled();
      expect(request.mock.calls.some(([method]) => method === 'POST' || method === 'PATCH')).toBe(
        false
      );
    });

    it.each(['address change', 'failed capture'] as const)(
      'keeps durable approvals visible as untracked after %s and host recreation',
      async (scenario) => {
        let stored: unknown;
        const persistence = testFixture<Persistence>({
          get: () => structuredClone(stored),
          set: (_key: string, value: unknown) => {
            stored = structuredClone(value);
          },
          remove: vi.fn(),
        });
        let store = new ServerMemoryPermissionStore(persistence);
        let identity = 'server-a';
        const { proxy, callbacks, request } = fixture({
          rememberServerMemoryPermissions: (rules) => store.remember(identity, rules),
          forgetServerMemoryPermission: (rule) => store.forget(identity, rule),
          getServerMemoryPermissions: (projectID) => store.get(identity, projectID),
        });
        const original = request.getMockImplementation()!;
        if (scenario === 'failed capture')
          request.mockImplementation(async (method, path, body) => {
            if (path.startsWith('/api/permission/saved?')) throw new Error('capture failed');
            return original(method, path, body);
          });
        await proxy.handleRequest(
          makePayload(882, 'POST', '/permission/perm-1/reply', { reply: 'always' })
        );
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 882, data: true });
        request.mockImplementation(original);
        if (scenario === 'address change') identity = 'server-b';
        store = new ServerMemoryPermissionStore(persistence);
        await proxy.handleRequest(
          makePayload(883, 'GET', '/varro/permission/server-memory?directory=%2Frepo')
        );
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
          id: 883,
          data: {
            supported: true,
            rules: [],
            untrackedRules: [
              {
                id: 'saved-1',
                projectID: 'project-1',
                permission: 'bash',
                pattern: 'git status *',
              },
            ],
          },
        });
        expect(store.get(identity, 'project-1')).toEqual([]);
      }
    );

    it.each(['PATCH', 'DELETE'] as const)(
      'blocks %s on a stale cached snapshot',
      async (method) => {
        const { proxy, callbacks, request } = fixture();
        const path = '/varro/permission/server-memory?directory=%2Frepo';
        await proxy.handleRequest(makePayload(884, 'GET', path));
        const original = request.getMockImplementation()!;
        request.mockImplementation(async (verb, route, body) => {
          if (route.startsWith('/api/permission/saved?')) throw new Error('401 Unauthorized');
          return original(verb, route, body);
        });
        await proxy.handleRequest(makePayload(885, 'GET', path));
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
          id: 885,
          data: {
            supported: true,
            rules: [expect.objectContaining({ id: 'saved-1' })],
            stale: '401 Unauthorized',
          },
        });
        await proxy.handleRequest(
          makePayload(886, method, path, { id: 'saved-1', permission: 'bash', pattern: '*' })
        );
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
          id: 886,
          error: 'Could not refresh saved permissions. Retry before changing approvals.',
        });
        expect(request.mock.calls.some(([verb]) => verb === 'PATCH' || verb === 'DELETE')).toBe(
          false
        );
      }
    );

    it.each(['no-op', 'delete failure', 'verification failure'] as const)(
      'does not falsely confirm removal after %s',
      async (failure) => {
        const { proxy, callbacks, request } = fixture();
        const path = '/varro/permission/server-memory?directory=%2Frepo';
        await proxy.handleRequest(makePayload(887, 'GET', path));
        const original = request.getMockImplementation()!;
        let deleted = false;
        request.mockImplementation(async (method, route, body) => {
          if (method === 'DELETE') {
            if (failure === 'delete failure') throw new Error('delete failed');
            deleted = true;
            if (failure === 'no-op') return true;
          }
          if (
            deleted &&
            failure === 'verification failure' &&
            route.startsWith('/api/permission/saved?')
          )
            throw new Error('verification failed');
          return original(method, route, body);
        });
        await proxy.handleRequest(makePayload(888, 'DELETE', path, { id: 'saved-1' }));
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
          id: 888,
          error:
            failure === 'no-op'
              ? 'OpenCode still reports this saved approval. Refresh before retrying.'
              : failure === 'delete failure'
                ? 'delete failed'
                : 'Removal was sent, but could not be verified. Refresh saved approvals to check.',
        });
        expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([
          expect.objectContaining({ id: 'saved-1' }),
        ]);
      }
    );

    it('rejects removal outside the current project even if the server returns a foreign saved ID', async () => {
      const { proxy, callbacks, state, request } = fixture();
      state.saved.push({ id: 'foreign', projectID: 'project-2', action: 'shell', resource: '*' });
      await proxy.handleRequest(
        makePayload(889, 'DELETE', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'foreign',
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 889,
        error: 'Saved permission not found for this project',
      });
      expect(request.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
    });

    it('does not treat malformed native records as proof that a deleted approval disappeared', async () => {
      const { proxy, callbacks, request } = fixture();
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(891, 'GET', path));
      const original = request.getMockImplementation()!;
      let deleted = false;
      request.mockImplementation(async (method, route, body) => {
        if (method === 'DELETE') {
          deleted = true;
          return true;
        }
        if (deleted && route.startsWith('/api/permission/saved?'))
          return { data: [{ id: 'saved-1', projectID: 'project-1' }] };
        return original(method, route, body);
      });
      await proxy.handleRequest(makePayload(892, 'DELETE', path, { id: 'saved-1' }));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 892,
        error: 'Removal was sent, but could not be verified. Refresh saved approvals to check.',
      });
      expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([
        expect.objectContaining({ id: 'saved-1' }),
      ]);
    });

    it('rejects removal when the authenticated server changes during its fresh snapshot', async () => {
      const { proxy, callbacks, request } = fixture();
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (method, route, body) => {
        const result = await original(method, route, body);
        if (route.startsWith('/api/permission/saved?'))
          Object.assign(callbacks.server, { url: 'http://other-server' });
        return result;
      });
      await proxy.handleRequest(
        makePayload(890, 'DELETE', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'saved-1',
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 890,
        error: 'OpenCode server changed. Refresh saved approvals before retrying.',
      });
      expect(request.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
    });

    it('keeps list/remove support but rejects edits when PATCH is absent', async () => {
      const { proxy, callbacks, state, request } = fixture();
      state.spec = { paths: {} };
      await proxy.handleRequest(
        makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'saved-1',
          permission: 'bash',
          pattern: 'git diff *',
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 860,
        error: 'Saved-permission editing is unavailable on this OpenCode server',
      });
      expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
    });

    it('does not reuse a cached editable flag when the current saved snapshot is unavailable', async () => {
      const { proxy, callbacks, request } = fixture();
      const path = '/varro/permission/server-memory?directory=%2Frepo';
      await proxy.handleRequest(makePayload(860, 'GET', path));
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (method, route, body) => {
        if (route === '/api/permission/saved?projectID=project-1')
          throw new Error('network failed');
        return original(method, route, body);
      });
      await proxy.handleRequest(
        makePayload(861, 'PATCH', path, { id: 'saved-1', permission: 'bash', pattern: '*' })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 861,
        error: 'Could not refresh saved permissions. Retry before changing approvals.',
      });
      expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
    });

    it.each(['internal-1', 'other-project', 'legacy:perm-1:0'])(
      'rejects edits to unmanaged or legacy rule %s',
      async (id) => {
        const { proxy, callbacks, state, request } = fixture();
        state.saved.push(
          { id: 'internal-1', projectID: 'project-1', action: 'shell', resource: 'internal *' },
          { id: 'other-project', projectID: 'project-2', action: 'shell', resource: 'git status *' }
        );
        await proxy.handleRequest(
          makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
            id,
            permission: 'bash',
            pattern: '*',
          })
        );
        expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
          id: 860,
          error: expect.any(String),
        });
        expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
      }
    );

    it.each([
      '409 duplicate saved allowance',
      '404 Saved permission not found',
      '401 Unauthorized',
      'network failed',
    ])('preserves the old scope after a failed edit: %s', async (failure) => {
      const { proxy, callbacks, state } = fixture();
      state.failure = failure;
      await proxy.handleRequest(
        makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'saved-1',
          permission: 'bash',
          pattern: 'git diff *',
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 860, error: failure });
      expect(callbacks.getServerMemoryPermissions('project-1')).toEqual([
        expect.objectContaining({ permission: 'bash', pattern: 'git status *' }),
      ]);
    });

    it.each([
      { permission: '', pattern: '*' },
      { permission: 'bash', pattern: '   ' },
      { permission: 'x'.repeat(201), pattern: '*' },
    ])('rejects invalid saved-rule input: %j', async (rule) => {
      const { proxy, callbacks, request } = fixture();
      await proxy.handleRequest(
        makePayload(860, 'PATCH', '/varro/permission/server-memory?directory=%2Frepo', {
          id: 'saved-1',
          ...rule,
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 860,
        error: 'Every saved rule needs a permission name and pattern',
      });
      expect(request).not.toHaveBeenCalled();
    });
  });

  it('rejects project permission persistence without a matching pending request', async () => {
    const serverRequest = vi.fn((method: string, path: string) =>
      Promise.resolve(method === 'GET' && path === '/permission' ? [] : undefined)
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(853, 'POST', '/varro/permission/project-allow', {
        sessionId: 'session-1',
        permissionId: 'perm-missing',
      })
    );

    expect(serverRequest).not.toHaveBeenCalledWith('PATCH', '/config', expect.anything());
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 853,
      error: '404 permission request not found',
    });
  });

  it('correlates preconfigured permission mode persistence without requesting another rule patch', async () => {
    const updatePermissionMode = vi.fn(() => Promise.resolve(undefined));
    const { proxy, callbacks } = createProxy({ updatePermissionMode });

    await proxy.handleRequest(
      makePayload(851, 'POST', '/varro/session/session-1/permission-mode', {
        mode: 'full',
        preconfigured: true,
      })
    );

    expect(updatePermissionMode).toHaveBeenCalledWith('session-1', 'full', '/repo', true);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 851, data: undefined });
  });

  it('does not judge a permission whose owning session belongs to another workspace', async () => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-foreign?directory=%2Frepo') {
        return Promise.resolve({ id: 'session-foreign', directory: '/other' });
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest({
      ...makePayload(83, 'POST', '/varro/permission/judge', {
        permission: { id: 'perm-foreign', type: 'edit', sessionID: 'session-foreign' },
      }),
      permissionAutomationLease: 0,
    });

    expect(callbacks.autoApproveJudge.judge).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 83,
      error: '404 Session not found',
    });
  });

  it('resolves the auto-approve judge model', async () => {
    const model = { providerID: 'openai', modelID: 'gpt-5.6', variant: 'low' };
    const { proxy, callbacks } = createProxy({
      autoApproveJudge: {
        judge: vi.fn(() => Promise.resolve({ decision: 'ask' as const })),
        resolveModel: vi.fn(() => Promise.resolve(model)),
      },
    });

    await proxy.handleRequest(
      makePayload(
        82,
        'GET',
        '/varro/permission/judge/model?providerID=openai&modelID=gpt-4.1&variant=low'
      )
    );

    expect(callbacks.autoApproveJudge.resolveModel).toHaveBeenCalledWith(
      {
        providerID: 'openai',
        modelID: 'gpt-4.1',
        variant: 'low',
      },
      '/repo'
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 82, data: model });
  });

  it.each(['', '?directory=%2Frepo'])(
    'routes session title fallback requests after server startup with query %s',
    async (query) => {
      const { proxy, callbacks } = createProxy({
        sessionTitleFallback: {
          renameIfUntitled: vi.fn(() => Promise.resolve({ id: 'session-1', title: 'Fix build' })),
        },
      });

      await proxy.handleRequest(
        makePayload(1, 'POST', `/varro/session/session-1/rename-if-untitled${query}`)
      );

      expect(callbacks.sessionTitleFallback.renameIfUntitled).toHaveBeenCalledWith(
        'session-1',
        '/repo'
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 1,
        data: { id: 'session-1', title: 'Fix build' },
      });
    }
  );

  it('returns only aggregate session edit and token data to the webview', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return Promise.resolve([
          { id: 'session-1', directory: '/repo' },
          {
            id: 'child-1',
            parentID: 'session-1',
            directory: '/repo',
            tokens: {
              input: 400,
              output: 100,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
          { id: 'grandchild-1', parentID: 'child-1', directory: '/repo' },
        ]);
      }
      if (path === '/session/grandchild-1/message') {
        return Promise.resolve([{ info: { role: 'assistant', tokens: { total: 200 } } }]);
      }
      return Promise.resolve(
        path.endsWith('/diff')
          ? [
              {
                file: 'src/a.ts',
                additions: 4,
                deletions: 1,
                before: 'FULL_BEFORE_TEXT',
                after: 'FULL_AFTER_TEXT',
                patch: 'FULL_PATCH_TEXT',
              },
              {
                file: 'src/b.ts',
                additions: 2,
                deletions: 3,
                before: 'OTHER_BEFORE_TEXT',
                after: 'OTHER_AFTER_TEXT',
              },
            ]
          : [
              { info: { role: 'user', time: { created: 1_000 } }, parts: [] },
              {
                info: {
                  role: 'assistant',
                  time: { created: 2_000, completed: 5_000 },
                  tokens: {
                    total: 1_000,
                    input: 900,
                    output: 200,
                    reasoning: 100,
                    cache: { read: 50, write: 25 },
                  },
                },
                parts: [{ type: 'text', text: 'FULL_ASSISTANT_TEXT' }],
              },
              {
                info: { role: 'user', time: { created: 6_000 } },
                parts: [],
              },
              {
                info: {
                  role: 'assistant',
                  time: { created: 7_000, completed: 12_000 },
                  tokens: {
                    input: 2_000,
                    output: 300,
                    reasoning: 50,
                    cache: { read: 100, write: 25 },
                  },
                },
                parts: [],
              },
              {
                info: {
                  role: 'assistant',
                  mode: 'subagent',
                  time: { created: 7_500, completed: 20_000 },
                },
                parts: [],
              },
              {
                info: { role: 'user', time: { created: 13_000 }, tokens: { total: 99_999 } },
                parts: [],
              },
              {
                info: {
                  role: 'assistant',
                  providerID: 'openai',
                  modelID: 'gpt-5.6-sol',
                  variant: 'high',
                  time: { created: 14_000 },
                  tokens: {},
                },
                parts: [],
              },
            ]
      );
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(82, 'GET', '/varro/session/session-1/diff-summary'));

    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/session-1/diff', undefined, { directory: '/repo' }],
      [
        'GET',
        '/session/session-1/message',
        undefined,
        {
          maxResponseBytes: 256 * 1024 * 1024,
          maxProjectedResponseBytes: 16 * 1024 * 1024,
          stripSummaryDiffs: true,
          directory: '/repo',
        },
      ],
      ['GET', '/session?limit=1000000', undefined, { directory: '/repo' }],
      ['GET', '/session/child-1/message', undefined, { directory: '/repo' }],
      ['GET', '/session/grandchild-1/message', undefined, { directory: '/repo' }],
    ]);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 82,
      data: {
        files: 2,
        additions: 6,
        deletions: 4,
        tokens: 4_025,
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
        tokenBreakdown: {
          session: {
            total: 3_475,
            input: 2_900,
            output: 500,
            reasoning: 150,
            cacheRead: 150,
            cacheWrite: 50,
          },
          subagents: {
            total: 700,
            input: 400,
            output: 100,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          subagentCount: 2,
        },
        nestedContextBreakdown: [
          { key: 'assistant', tokens: 10, percent: 0.3 },
          { key: 'other', tokens: 3_990, percent: 99.8 },
        ],
        durationMs: 10_000,
        activeStartedAt: 13_000,
      },
    });
    const response = (callbacks.postApiResponse as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect(JSON.stringify(response)).not.toContain('FULL_');
    expect(JSON.stringify(response)).not.toContain('OTHER_');
  });

  it.each([1, 2] as const)(
    'uses the local database summary without any v%s API requests',
    async (apiVersion) => {
      const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
      const readLocalSessionSummary = vi.fn(async () => ({
        contextCharacters: { system: 40, user: 40, assistant: 40, tool: 40 },
        messages: [
          { info: { role: 'user', time: { created: 1_000 } }, parts: [] },
          {
            info: {
              role: 'assistant',
              providerID: 'openai',
              modelID: 'gpt-5.6-sol',
              time: { created: 2_000, completed: 4_000 },
              tokens: {
                total: 130,
                input: 100,
                output: 20,
                reasoning: 0,
                cache: { read: 10, write: 0 },
              },
            },
            parts: [
              {
                type: 'tool',
                tool: 'apply_patch',
                state: {
                  status: 'completed',
                  input: {},
                  output: '',
                  metadata: {
                    files: [{ relativePath: 'src/a.ts', additions: 4, deletions: 1 }],
                  },
                },
              },
            ],
          },
        ],
        descendants: [
          {
            id: 'child-1',
            tokens: {
              input: 40,
              output: 5,
              reasoning: 0,
              cache: { read: 4, write: 0 },
            },
            messages: [],
          },
        ],
      }));
      const { proxy, callbacks } = createProxy({
        readLocalSessionSummary,
        server: { ...createCallbacks().server, apiVersion, request: serverRequest } as never,
      });

      await proxy.handleRequest(makePayload(822, 'GET', '/varro/session/session-1/diff-summary'));

      expect(readLocalSessionSummary).toHaveBeenCalledWith('session-1');
      expect(serverRequest).not.toHaveBeenCalled();
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 822,
        data: expect.objectContaining({
          files: 1,
          additions: 4,
          deletions: 1,
          tokens: 165,
          model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
          durationMs: 3_000,
          activeStartedAt: null,
          tokenBreakdown: {
            session: {
              total: 130,
              input: 100,
              output: 20,
              reasoning: 0,
              cacheRead: 10,
              cacheWrite: 0,
            },
            subagents: {
              total: 49,
              input: 40,
              output: 5,
              reasoning: 0,
              cacheRead: 4,
              cacheWrite: 0,
            },
            subagentCount: 1,
          },
          nestedContextBreakdown: [
            { key: 'system', tokens: 10, percent: 10 },
            { key: 'user', tokens: 10, percent: 10 },
            { key: 'assistant', tokens: 10, percent: 10 },
            { key: 'tool', tokens: 10, percent: 10 },
            { key: 'other', tokens: 60, percent: 60 },
          ],
        }),
      });
    }
  );

  it.each(['stored', 'malformed', 'fork', 'revert'])(
    'uses the real local v2 reader for %s parts and falls back only when required',
    async (scenario) => {
      const parent = resolvePath('artifacts/ai-test-data');
      await mkdir(parent, { recursive: true });
      const directory = await mkdtemp(join(parent, 'local-summary-proxy-'));
      try {
        const databasePath = join(directory, 'opencode.db');
        const database = new DatabaseSync(databasePath);
        try {
          database.exec(`
            CREATE TABLE session_v2 (
              id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, revert TEXT,
              tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
              tokens_cache_read INTEGER, tokens_cache_write INTEGER
            );
            CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
            CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
          `);
          database
            .prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(
              'session-1',
              null,
              scenario === 'fork' ? 'source' : null,
              scenario === 'revert' ? '{}' : null,
              10,
              3,
              0,
              0,
              0
            );
          database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
            'reply',
            'session-1',
            'assistant',
            1,
            JSON.stringify({
              time: { created: 1_000, completed: 4_000 },
              tokens: { input: 10, output: 3 },
              content: [],
            })
          );
          database.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)').run(
            'reply',
            'session-1',
            0,
            'tool',
            scenario === 'malformed'
              ? '{invalid'
              : JSON.stringify({
                  type: 'tool',
                  name: 'edit',
                  state: {
                    status: 'completed',
                    input: { filePath: 'src/probe.ts' },
                    metadata: { additions: 4, deletions: 1 },
                    content: [{ type: 'text', text: 'saved' }],
                  },
                })
          );
        } finally {
          database.close();
        }
        const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
          async (_method, path) =>
            path.endsWith('/message')
              ? [
                  {
                    info: {
                      role: 'assistant',
                      time: { created: 1_000, completed: 4_000 },
                      tokens: { total: 500 },
                    },
                    parts: [],
                  },
                ]
              : []
        );
        const localReader = vi.fn((sessionID: string) =>
          readLocalSummary(sessionID, databasePath, 2)
        );
        const { proxy, callbacks } = createProxy({
          server: { ...createCallbacks().server, apiVersion: 2, request: serverRequest } as never,
          readLocalSessionSummary: localReader,
        });

        await proxy.handleRequest(makePayload(829, 'GET', '/varro/session/session-1/diff-summary'));

        expect(localReader).toHaveBeenCalledExactlyOnceWith('session-1');
        if (scenario === 'stored') {
          expect(serverRequest).not.toHaveBeenCalled();
        } else {
          expect(serverRequest).toHaveBeenCalledTimes(4);
          expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1/diff', undefined, {
            directory: '/repo',
          });
          expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1', undefined, {
            directory: '/repo',
          });
        }
        expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
          id: 829,
          data: expect.objectContaining({
            files: scenario === 'stored' ? 1 : 0,
            additions: scenario === 'stored' ? 4 : 0,
            deletions: scenario === 'stored' ? 1 : 0,
            tokens: scenario === 'stored' ? 13 : 500,
            durationMs: 3_000,
          }),
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('uses local v2 pause metadata without fetching the session header', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => {
      throw new Error('API should not be used for a local summary');
    });
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request: serverRequest } as never,
      readLocalSessionSummary: vi.fn(async () => ({
        metadata: { varro: { pauses: [{ messageId: 'paused', pausedAt: 11_000 }] } },
        messages: [
          { info: { id: 'prompt', role: 'user', time: { created: 1_000 } }, parts: [] },
          { info: { id: 'paused', role: 'assistant', time: { created: 2_000 } }, parts: [] },
        ],
        descendants: [],
      })),
    });
    await proxy.handleRequest(makePayload(827, 'GET', '/varro/session/session-1/diff-summary'));
    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 827,
      data: expect.objectContaining({ durationMs: 10_000, activeStartedAt: null }),
    });
  });

  it('preserves v2 API pause metadata when SQLite is unavailable', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (_method, path) => {
      if (path === '/session/session-1')
        return { metadata: { varro: { pauses: [{ messageId: 'paused', pausedAt: 11_000 }] } } };
      if (path.endsWith('/message'))
        return [
          { info: { id: 'prompt', role: 'user', time: { created: 1_000 } }, parts: [] },
          { info: { id: 'paused', role: 'assistant', time: { created: 2_000 } }, parts: [] },
        ];
      return [];
    });
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request: serverRequest } as never,
      readLocalSessionSummary: vi.fn(async () => null),
    });
    await proxy.handleRequest(makePayload(828, 'GET', '/varro/session/session-1/diff-summary'));
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1', undefined, {
      directory: '/repo',
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 828,
      data: expect.objectContaining({ durationMs: 10_000, activeStartedAt: null }),
    });
  });

  it('falls back to API summaries when the local database read fails', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const readLocalSessionSummary = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    const { proxy } = createProxy({
      readLocalSessionSummary,
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(823, 'GET', '/varro/session/session-1/diff-summary'));

    expect(readLocalSessionSummary).toHaveBeenCalledWith('session-1');
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1/diff', undefined, {
      directory: '/repo',
    });
  });

  it.each([null, { messages: [], descendants: [] }])(
    'falls back to API history when the local database has no messages: %j',
    async (local) => {
      const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (_method, path) =>
        path.endsWith('/message')
          ? [
              {
                info: {
                  role: 'assistant',
                  time: { created: 1_000, completed: 4_000 },
                  tokens: { total: 500 },
                },
              },
            ]
          : []
      );
      const { proxy, callbacks } = createProxy({
        readLocalSessionSummary: vi.fn(async () => local),
        server: serverWith(serverRequest),
      });

      await proxy.handleRequest(makePayload(824, 'GET', '/varro/session/session-1/diff-summary'));

      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 824,
        data: expect.objectContaining({ tokens: 500, durationMs: 3_000 }),
      });
    }
  );

  it('preserves API history statistics and tool edits when snapshot diffs fail', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (_method, path) => {
      if (path.endsWith('/diff')) throw new Error('500 missing snapshot object');
      if (path.endsWith('/message')) {
        return [
          { info: { role: 'user', time: { created: 1_000 } }, parts: [] },
          {
            info: {
              role: 'assistant',
              providerID: 'openai',
              modelID: 'gpt-6-astra',
              time: { created: 2_000, completed: 4_000 },
              tokens: { total: 500 },
            },
            parts: [
              {
                type: 'tool',
                tool: 'apply_patch',
                state: {
                  metadata: { files: [{ relativePath: 'src/a.ts', additions: 4, deletions: 1 }] },
                },
              },
            ],
          },
        ];
      }
      return [];
    });
    const { proxy, callbacks } = createProxy({
      readLocalSessionSummary: vi.fn(async () => null),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(825, 'GET', '/varro/session/session-1/diff-summary'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 825,
      data: expect.objectContaining({
        files: 1,
        additions: 4,
        deletions: 1,
        tokens: 500,
        durationMs: 3_000,
        model: { providerID: 'openai', modelID: 'gpt-6-astra' },
      }),
    });
  });

  it('excludes generated dependency files from the session diff summary', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return Promise.resolve([{ id: 'session-1', directory: '/repo' }]);
      }
      if (path === '/session/session-1/diff') {
        return Promise.resolve([
          { file: 'node_modules/dep/index.js', additions: 40, deletions: 10 },
          { file: 'src/a.ts', additions: 4, deletions: 1 },
        ]);
      }
      return Promise.resolve([]);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(88, 'GET', '/varro/session/session-1/diff-summary'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 88,
      data: expect.objectContaining({ files: 1, additions: 4, deletions: 1 }),
    });
  });

  it('summarizes large unique diff lists without quadratic file deduplication', async () => {
    const fileCount = 20_000;
    const diffs = Array.from({ length: fileCount }, (_, index) => ({
      file: `/repo/src/file-${index}.ts`,
      additions: 1,
      deletions: 0,
    }));
    diffs.push({ file: 'src/file-0.ts', additions: 1, deletions: 0 });
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session/session-1/diff') return Promise.resolve(diffs);
      if (path === '/session?limit=1000000') {
        return Promise.resolve([{ id: 'session-1', directory: '/repo' }]);
      }
      return Promise.resolve([]);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(89, 'GET', '/varro/session/session-1/diff-summary'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 89,
      data: expect.objectContaining({
        files: fileCount,
        additions: fileCount + 1,
        deletions: 0,
      }),
    });
  });

  it('includes a descendant beyond OpenCode default session-list page in token totals', async () => {
    const fullSessionList = [
      { id: 'session-1', directory: '/repo' },
      ...Array.from({ length: 100 }, (_, index) => ({
        id: `unrelated-${index}`,
        directory: '/repo',
      })),
      {
        id: 'late-descendant',
        parentID: 'session-1',
        directory: '/repo',
        tokens: { total: 9 },
      },
    ];
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/session') return fullSessionList.slice(0, 100);
      if (path === '/session?limit=1000000') return fullSessionList;
      if (path === '/session/session-1/message') {
        return [{ info: { role: 'assistant', tokens: { total: 1 } } }];
      }
      return [];
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(821, 'GET', '/varro/session/session-1/diff-summary'));

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session?limit=1000000', undefined, {
      directory: '/repo',
    });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 821,
      data: expect.objectContaining({
        tokens: 10,
        tokenBreakdown: expect.objectContaining({
          subagents: expect.objectContaining({ total: 9 }),
          subagentCount: 1,
        }),
      }),
    });
  });

  it('falls back to message tool metadata when the session diff is empty', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') return Promise.resolve([]);
      return Promise.resolve(
        path.endsWith('/diff')
          ? []
          : [
              {
                info: {
                  role: 'assistant',
                  time: { created: 1_000, completed: 4_000 },
                  tokens: { total: 500 },
                },
                parts: [
                  {
                    type: 'tool',
                    tool: 'apply_patch',
                    state: {
                      status: 'completed',
                      metadata: {
                        files: [
                          {
                            filePath: '/repo/src/a.ts',
                            relativePath: 'src/a.ts',
                            type: 'update',
                            additions: 4,
                            deletions: 1,
                          },
                          {
                            filePath: '/repo/src/b.ts',
                            relativePath: 'src/b.ts',
                            type: 'add',
                            additions: 2,
                            deletions: 0,
                          },
                        ],
                      },
                    },
                  },
                  { type: 'patch', files: ['/repo/src/a.ts', '/repo/src/b.ts'] },
                ],
              },
            ]
      );
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(83, 'GET', '/varro/session/session-1/diff-summary'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 83,
      data: {
        files: 2,
        additions: 6,
        deletions: 1,
        tokens: 500,
        tokenBreakdown: {
          session: {
            total: 500,
            input: 0,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          subagents: {
            total: 0,
            input: 0,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          subagentCount: 0,
        },
        durationMs: 3_000,
        activeStartedAt: null,
      },
    });
  });

  it('marks file totals unknown without rereading oversized message histories', async () => {
    let messageAttempts = 0;
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000' || path.endsWith('/diff')) {
        return Promise.resolve([]);
      }
      if (path === '/session/session-1/message') {
        messageAttempts += 1;
        return Promise.reject(new OpenCodeResponseTooLargeError(16 * 1024 * 1024));
      }
      return Promise.resolve([]);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(831, 'GET', '/varro/session/session-1/diff-summary'));

    expect(messageAttempts).toBe(1);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 831,
      data: expect.objectContaining({
        files: 0,
        filesTruncated: true,
        historyStatsUnavailable: true,
        additions: 0,
        deletions: 0,
      }),
    });
  });

  it('recovers explicit file edits from an oversized message history', async () => {
    let messageAttempts = 0;
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return Promise.resolve([{ id: 'session-1' }]);
      }
      if (path.endsWith('/diff')) return Promise.resolve([]);
      if (path === '/session/session-1/message') {
        messageAttempts += 1;
        return Promise.resolve([
          {
            info: {
              role: 'user',
              time: { created: 1 },
              summary: { diffs: [], diffsOmitted: true, diffsTruncated: true },
            },
            parts: [
              {
                type: 'tool',
                tool: 'apply_patch',
                state: {
                  metadata: {
                    files: [
                      { relativePath: 'src/a.ts', additions: 4, deletions: 1 },
                      { relativePath: 'src/b.ts', additions: 2, deletions: 0 },
                      {
                        relativePath: 'node_modules/pkg/index.js',
                        additions: 100,
                        deletions: 0,
                      },
                    ],
                  },
                },
              },
            ],
          },
        ]);
      }
      return Promise.resolve([]);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(832, 'GET', '/varro/session/session-1/diff-summary'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 832,
      data: expect.objectContaining({
        files: 2,
        additions: 6,
        deletions: 1,
      }),
    });
    const response = (callbacks.postApiResponse as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as {
      data: Record<string, unknown>;
    };
    expect(response.data.filesTruncated).toBeUndefined();
    expect(messageAttempts).toBe(1);
  });

  it('shares the session list across concurrent diff summaries', async () => {
    const sessionList = deferred<unknown>();
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') return sessionList.promise;
      return Promise.resolve([]);
    });
    const { proxy } = createProxy({ server: serverWith(serverRequest) });

    const requests = [
      proxy.handleRequest(makePayload(84, 'GET', '/varro/session/session-1/diff-summary')),
      proxy.handleRequest(makePayload(85, 'GET', '/varro/session/session-2/diff-summary')),
    ];
    await vi.waitFor(() => {
      expect(
        serverRequest.mock.calls.filter(([, path]) => path === '/session?limit=1000000')
      ).toHaveLength(1);
    });
    sessionList.resolve([{ id: 'session-1' }, { id: 'session-2' }]);

    await Promise.all(requests);

    expect(
      serverRequest.mock.calls.filter(([, path]) => path === '/session?limit=1000000')
    ).toHaveLength(1);
  });

  it('reuses a completed diff summary for the same session revision', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const { proxy } = createProxy({ server: serverWith(serverRequest) });
    const path = '/varro/session/session-1/diff-summary?revision=123';

    await proxy.handleRequest(makePayload(84, 'GET', path));
    await proxy.handleRequest(makePayload(85, 'GET', path));

    expect(
      serverRequest.mock.calls.filter(([, requestPath]) => requestPath === '/session?limit=1000000')
    ).toHaveLength(1);
    expect(
      serverRequest.mock.calls.filter(
        ([, requestPath]) => requestPath === '/session/session-1/diff'
      )
    ).toHaveLength(1);
    expect(
      serverRequest.mock.calls.filter(
        ([, requestPath]) => requestPath === '/session/session-1/message'
      )
    ).toHaveLength(1);
  });

  it.each(['', '?revision=123'])(
    'shares a pending summary beyond its cache TTL (%s)',
    async (query) => {
      const summary = deferred<{ messages: unknown[]; descendants: [] }>();
      const readLocalSessionSummary = vi.fn(() => summary.promise);
      const { proxy } = createProxy({ readLocalSessionSummary });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      const path = `/varro/session/session-1/diff-summary${query}`;
      try {
        const first = proxy.handleRequest(makePayload(84, 'GET', path));
        await vi.waitFor(() => expect(readLocalSessionSummary).toHaveBeenCalledTimes(1));
        clock.mockReturnValue(4_000);
        const second = proxy.handleRequest(makePayload(85, 'GET', path));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        summary.resolve({ messages: [], descendants: [] });
        await Promise.all([first, second]);
        expect(readLocalSessionSummary).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('refreshes an unversioned diff summary after the previous request settles', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const { proxy } = createProxy({ server: serverWith(serverRequest) });
    const path = '/varro/session/session-1/diff-summary';

    await proxy.handleRequest(makePayload(84, 'GET', path));
    await proxy.handleRequest(makePayload(85, 'GET', path));

    expect(
      serverRequest.mock.calls.filter(
        ([, requestPath]) => requestPath === '/session/session-1/diff'
      )
    ).toHaveLength(2);
    expect(
      serverRequest.mock.calls.filter(
        ([, requestPath]) => requestPath === '/session/session-1/message'
      )
    ).toHaveLength(2);
  });

  it('globally bounds descendant history requests across concurrent diff summaries', async () => {
    const gate = deferred<void>();
    let activeDescendantRequests = 0;
    let peakDescendantRequests = 0;
    const descendants = ['session-1', 'session-2'].flatMap((parentID) =>
      Array.from({ length: 9 }, (_, index) => ({
        id: `${parentID}-child-${index}`,
        parentID,
      }))
    );
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return [{ id: 'session-1' }, { id: 'session-2' }, ...descendants];
      }
      if (/^\/session\/session-\d-child-\d+\/message$/.test(path)) {
        activeDescendantRequests += 1;
        peakDescendantRequests = Math.max(peakDescendantRequests, activeDescendantRequests);
        try {
          await gate.promise;
          return [];
        } finally {
          activeDescendantRequests -= 1;
        }
      }
      return [];
    });
    const { proxy } = createProxy({ server: serverWith(serverRequest) });

    const requests = [
      proxy.handleRequest(makePayload(86, 'GET', '/varro/session/session-1/diff-summary')),
      proxy.handleRequest(makePayload(87, 'GET', '/varro/session/session-2/diff-summary')),
    ];
    await vi.waitFor(() => expect(activeDescendantRequests).toBe(4));
    expect(
      serverRequest.mock.calls.filter(([, path]) => /\/session-\d-child-\d+\/message$/.test(path))
    ).toHaveLength(4);
    gate.resolve();
    await Promise.all(requests);

    expect(peakDescendantRequests).toBe(4);
    expect(
      serverRequest.mock.calls.filter(([, path]) => /\/session-\d-child-\d+\/message$/.test(path))
    ).toHaveLength(18);
  });

  it('simulates no providers when flag is set', async () => {
    const { proxy, callbacks } = createProxy({ simulateNoProviders: true });
    await proxy.handleRequest(makePayload(9, 'GET', '/config/providers'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 9,
      data: { providers: [], default: {} },
    });
  });

  it('uses the effective OpenCode config when the default model endpoint is unsupported', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/model/default') return Promise.resolve('<!doctype html>');
      if (path === '/config?directory=%2Frepo') {
        return Promise.resolve({
          model: 'openai/gpt-5.6-sol',
          provider: { secret: { options: { apiKey: 'not-for-webview' } } },
        });
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(901, 'GET', '/model/default'));

    expect(serverRequest).toHaveBeenNthCalledWith(
      1,
      'GET',
      '/model/default',
      undefined,
      withSignal()
    );
    expect(serverRequest).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/config?directory=%2Frepo',
      undefined,
      withSignal()
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 901,
      data: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    });
  });

  it('keeps a supported exact default model response without loading config', async () => {
    const serverRequest = vi.fn(() =>
      Promise.resolve({ providerID: 'anthropic', id: 'claude-current' })
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(902, 'GET', '/model/default'));

    expect(serverRequest).toHaveBeenCalledTimes(1);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 902,
      data: { providerID: 'anthropic', modelID: 'claude-current' },
    });
  });

  it('returns 404 error for hidden session', async () => {
    const { proxy, callbacks } = createProxy({
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        isHidden: vi.fn(() => true),
      } as never,
    });
    await proxy.handleRequest(makePayload(10, 'GET', '/session/hidden-id'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 10,
      error: '404 Session not found',
    });
  });

  it('returns 404 error for extension-hidden sessions', async () => {
    const { proxy, callbacks } = createProxy({
      hiddenSessions: {
        ...createCallbacks().hiddenSessions,
        isHidden: vi.fn(() => true),
      } as never,
    });
    await proxy.handleRequest(makePayload(101, 'GET', '/session/hidden-id'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 101,
      error: '404 Session not found',
    });
  });

  it('routes soft delete (DELETE /session/:id) to moveToTrash', async () => {
    const entry = { sessions: [{ id: 's1' }] };
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(path === '/session/status' ? {} : [])
    );
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        moveToTrash: vi.fn(() => Promise.resolve(entry)),
      } as never,
    });
    await proxy.handleRequest(makePayload(11, 'DELETE', '/session/some-id'));
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session?limit=1000000', undefined, {
      directory: '/repo',
    });
    expect(callbacks.sessionTrash.moveToTrash).toHaveBeenCalledWith('some-id', []);
    expect(callbacks.removeSessionImages).toHaveBeenCalledWith(['s1']);
    expect(callbacks.sessionState.removeSessions).toHaveBeenCalledWith(['s1']);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 11, data: true });
  });

  it('aborts a busy session before moving it to the recycle bin', async () => {
    const runningSession = {
      id: 'running-session',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Running session',
    };
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/status') {
        return { 'running-session': { type: 'busy' } };
      }
      if (method === 'GET' && path === '/session?limit=1000000') return [runningSession];
      if (method === 'POST' && path === '/session/running-session/abort') return true;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const sessionTrash = {
      ...createCallbacks().sessionTrash,
      moveToTrash: vi.fn(() => Promise.resolve({ sessions: [runningSession] })),
    };
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: sessionTrash as never,
    });

    await proxy.handleRequest(
      makePayload(116, 'DELETE', '/session/running-session?directory=%2Frepo')
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session/running-session/abort',
      undefined,
      expect.objectContaining({ directory: '/repo' })
    );
    expect(serverRequest.mock.invocationCallOrder.at(-1)).toBeLessThan(
      sessionTrash.moveToTrash.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER
    );
  });

  it.each([
    ['the request fails', new Error('status unavailable')],
    ['the response is malformed', []],
  ] as const)(
    'does not recycle a session when status loading fails because %s',
    async (_, result) => {
      const runningSession = {
        id: 'running-session',
        projectID: 'project-1',
        directory: '/repo',
        title: 'Running session',
      };
      const serverRequest = vi.fn(async (method: string, path: string) => {
        if (method === 'GET' && path === '/session?limit=1000000') return [runningSession];
        if (method === 'GET' && path === '/session/status') {
          if (result instanceof Error) throw result;
          return result;
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      });
      const sessionTrash = {
        ...createCallbacks().sessionTrash,
        moveToTrash: vi.fn(() => Promise.resolve({ sessions: [runningSession] })),
      };
      const { proxy } = createProxy({
        server: serverWith(serverRequest),
        sessionTrash: sessionTrash as never,
      });

      await proxy.handleRequest(
        makePayload(117, 'DELETE', '/session/running-session?directory=%2Frepo')
      );

      expect(sessionTrash.moveToTrash).not.toHaveBeenCalled();
    }
  );

  it('soft deletes a descendant session authorized by the Nested catalog', async () => {
    const descendant = {
      id: 'nested-session',
      directory: '/repo/packages/app',
      projectID: 'nested-project',
      title: 'Nested session',
    };
    const entry = { sessions: [descendant] };
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path.startsWith('/experimental/session')) return [descendant];
      if (path === '/session?limit=1000000') return [descendant];
      if (path === '/session/status') return {};
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'descendants',
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        moveToTrash: vi.fn(() => Promise.resolve(entry)),
      } as never,
    });
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(114, 'GET', '/session'));
    await proxy.handleRequest(
      makePayload(115, 'DELETE', '/session/nested-session?directory=%2Frepo%2Fpackages%2Fapp')
    );

    expect(callbacks.sessionTrash.moveToTrash).toHaveBeenCalledWith('nested-session', [
      expect.objectContaining({ id: 'nested-session', directory: '/repo/packages/app' }),
    ]);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 115, data: true });
  });

  it('routes varro permanent delete directly to the server without recycle bin', async () => {
    const serverRequest = vi
      .fn()
      .mockResolvedValueOnce({ id: 'some-id', directory: '/repo' })
      .mockResolvedValueOnce(true);
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(111, 'DELETE', '/varro/session/some-id/delete'));
    await proxy.handleRequest(makePayload(112, 'DELETE', '/varro/session/some-id/delete'));

    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/some-id'],
      ['DELETE', '/session/some-id?directory=%2Frepo'],
    ]);
    expect(callbacks.sessionTrash.moveToTrash).not.toHaveBeenCalled();
    expect(callbacks.removeSessionImages).toHaveBeenCalledWith(['some-id']);
    expect(callbacks.sessionState.removeSessions).toHaveBeenCalledWith(['some-id']);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 111, data: true });
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 112, data: true });
  });

  it('does not confirm permanent deletion while the session still exists', async () => {
    const serverRequest = vi.fn((method: string) =>
      Promise.resolve(method === 'DELETE' ? false : { id: 'some-id', directory: '/repo' })
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(113, 'DELETE', '/varro/session/some-id/delete'));

    expect(callbacks.removeSessionImages).not.toHaveBeenCalled();
    expect(callbacks.sessionState.removeSessions).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 113,
      error: 'OpenCode did not confirm session deletion',
    });
  });

  it('ignores workspace-specific directory scoping when looking up a session tree for soft delete', async () => {
    const entry = { sessions: [{ id: 's1' }] };
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(path === '/session/status' ? {} : [])
    );
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        ...createCallbacks().contextProvider,
        context: {
          workspacePath: 'C:\\Users\\Andrew\\Projects\\Varro',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      } as never,
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        moveToTrash: vi.fn(() => Promise.resolve(entry)),
      } as never,
    });

    await proxy.handleRequest(makePayload(12, 'DELETE', '/session/some-id'));

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session?limit=1000000', undefined, {
      directory: 'C:\\Users\\Andrew\\Projects\\Varro',
    });
    expect(callbacks.sessionTrash.moveToTrash).toHaveBeenCalledWith('some-id', []);
  });

  it('returns 404 error when moveToTrash returns null', async () => {
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(path === '/session/status' ? {} : [])
    );
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        moveToTrash: vi.fn(() => Promise.resolve(null)),
      } as never,
    });
    await proxy.handleRequest(makePayload(13, 'DELETE', '/session/nonexistent'));
    expect(callbacks.removeSessionImages).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 13,
      error: '404 Session not found',
    });
  });

  it('ensures server is started when status is not running', async () => {
    const { proxy, callbacks } = createProxy({
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
    });
    await proxy.handleRequest(makePayload(13, 'GET', '/session'));
    expect(callbacks.ensureServerStarted).toHaveBeenCalled();
    expect(callbacks.cleanupExpiredRecycleBin).toHaveBeenCalled();
  });

  it('skips server start when already running', async () => {
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(14, 'GET', '/session'));
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
  });

  it('loads the full session catalog for an unpaginated workspace request', async () => {
    const serverData = [{ id: 's1', directory: '/repo' }];
    const serverRequest = vi.fn(() => Promise.resolve(serverData));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(15, 'GET', '/session'));
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session?limit=1000000',
      undefined,
      withSignal({ directory: '/repo' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 15,
      data: serverData,
    });
  });

  it('overfetches paginated session lists to report whether more sessions exist', async () => {
    const sessions = [
      { id: 'newest', directory: '/repo' },
      { id: 'older', directory: '/repo' },
      { id: 'oldest', directory: '/repo' },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(sessions));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(151, 'GET', '/session?limit=2'));

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session?limit=3',
      undefined,
      withSignal({ directory: '/repo' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 151,
      data: {
        items: sessions.slice(0, 2),
        hasMore: true,
      },
    });
  });

  it('bounds diff details in paginated session summaries', async () => {
    const diffs = Array.from({ length: 101 }, (_, index) => ({
      file: `vendor/package-${index}/index.js`,
      additions: 1,
      deletions: 2,
      before: 'large before content',
      after: 'large after content',
      patch: 'large patch content',
    }));
    const serverRequest = vi.fn(() =>
      Promise.resolve([
        {
          id: 'large-session',
          directory: '/repo',
          summary: { files: 101, additions: 101, deletions: 202, diffs },
        },
      ])
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(1512, 'GET', '/session?limit=1'));

    const response = (callbacks.postApiResponse as Mock<RestProxyCallbacks['postApiResponse']>).mock
      .calls[0]![1] as { data: { items: Array<Record<string, unknown>> } };
    const session = response.data.items[0] as {
      summary: {
        diffs: Array<Record<string, unknown>>;
        diffsOmitted: boolean;
        diffsTruncated: boolean;
        diffCount: number;
      };
    };
    expect(session.summary.diffs).toEqual([]);
    expect(session.summary.diffsOmitted).toBe(true);
    expect(session.summary.diffsTruncated).toBe(true);
    expect(session.summary.diffCount).toBe(101);
  });

  it('forwards native session search while preserving its constraints', async () => {
    const sessions = [{ id: 'match', directory: '/repo', title: 'Dark mode' }];
    const serverRequest = vi.fn(() => Promise.resolve(sessions));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(1511, 'GET', '/session?limit=30&search=dark%20mode&roots=true')
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session?limit=31&search=dark+mode&roots=true',
      undefined,
      withSignal({ directory: '/repo' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1511,
      data: { items: sessions, hasMore: false },
    });
  });

  it('does not treat an exhausted native search as an authoritative directory snapshot', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=31&search=match&roots=true') {
        return Promise.resolve([{ id: 'match', directory: '/repo' }]);
      }
      if (path === '/session/status') {
        return Promise.resolve({ foreign: { type: 'busy' } });
      }
      if (path === '/session?limit=1000000') {
        return Promise.resolve([]);
      }
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      } as never,
    });

    await proxy.handleRequest(
      makePayload(1512, 'GET', '/session?limit=30&search=match&roots=true')
    );
    await proxy.handleRequest(makePayload(1513, 'GET', '/session/status'));

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session?limit=1000000', undefined, {
      directory: '/repo',
    });
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 1513,
      data: {},
    });
  });

  it('marks an exact paginated session response as exhausted', async () => {
    const sessions = [
      { id: 'newest', directory: '/repo' },
      { id: 'oldest', directory: '/repo' },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(sessions));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(152, 'GET', '/session?limit=2'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 152,
      data: { items: sessions, hasMore: false },
    });
  });

  it('bounds paginated multi-root requests when one root is unavailable', async () => {
    const healthySessions = [{ id: 'healthy', directory: '/repo-a' }];
    const serverRequest = vi.fn(
      (_method: string, _path: string, _body: unknown, options?: { directory?: string }) =>
        options?.directory === '/repo-b'
          ? Promise.reject(new Error('repo-b unavailable'))
          : Promise.resolve(healthySessions)
    );
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        ...createCallbacks().contextProvider,
        context: {
          workspacePath: '/repo-a',
          workspaceFolders: [
            { name: 'repo-a', path: '/repo-a' },
            { name: 'repo-b', path: '/repo-b' },
          ],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
        getOpenWorkspaceRoot: vi.fn((path: string) => path),
      } as never,
      server: {
        ...createCallbacks().server,
        getWorkspaceCwd: vi.fn(() => '/repo-a'),
        request: serverRequest,
      } as never,
    });

    await proxy.handleRequest(makePayload(1521, 'GET', '/session?limit=100'));

    expect(serverRequest).toHaveBeenCalledTimes(2);
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session?limit=101',
      undefined,
      withSignal({ directory: '/repo-a' })
    );
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session?limit=101',
      undefined,
      withSignal({ directory: '/repo-b' })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 1521,
      data: {
        items: healthySessions,
        hasMore: false,
        incomplete: true,
        unavailableDirectories: ['/repo-b'],
      },
    });
  });

  it('does not treat a partial session page as an authoritative directory snapshot', async () => {
    const partialPage = deferred<Array<{ id: string; directory: string }>>();
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=3') {
        return Promise.resolve([{ id: 'initial', directory: '/repo' }]);
      }
      if (path === '/session?limit=2') {
        return partialPage.promise;
      }
      if (path === '/session/status') {
        return Promise.resolve({ 'foreign-old': { type: 'busy' } });
      }
      if (path === '/session?limit=1000000') return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      } as never,
    });

    await proxy.handleRequest(makePayload(152, 'GET', '/session?limit=2'));
    const partialRequest = proxy.handleRequest(makePayload(153, 'GET', '/session?limit=1'));
    await vi.waitFor(() => {
      expect(serverRequest).toHaveBeenCalledWith(
        'GET',
        '/session?limit=2',
        undefined,
        withSignal({ directory: '/repo' })
      );
    });
    await proxy.handleRequest(makePayload(154, 'GET', '/session/status'));

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session?limit=1000000', undefined, {
      directory: '/repo',
    });
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 154,
      data: {},
    });
    partialPage.resolve([
      { id: 'recent', directory: '/repo' },
      { id: 'next', directory: '/repo' },
    ]);
    await partialRequest;
  });

  it('filters session list through sessionTrash', async () => {
    const sessions = [
      { id: 'visible', directory: '/repo' },
      { id: 'hidden', directory: '/repo' },
    ];
    const filtered = [{ id: 'visible', directory: '/repo' }];
    const serverRequest = vi.fn(() => Promise.resolve(sessions));
    const filterVisible = vi.fn(() => filtered);
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        filterVisibleSessions: filterVisible,
      } as never,
    });
    await proxy.handleRequest(makePayload(16, 'GET', '/session'));
    expect(filterVisible).toHaveBeenCalledWith([sessions[1], sessions[0]]);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 16, data: filtered });
  });

  it('hides and deletes orphaned permission judges discovered in session lists', async () => {
    const legacyJudgePermission = [
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'StructuredOutput', pattern: '*', action: 'allow' },
    ];
    const sessions = [
      { id: 'visible', directory: '/repo', title: 'Visible session' },
      {
        id: 'renamed-session',
        directory: '/repo',
        title: 'Varro permission judge: ordinary-session',
        permission: [{ permission: '*', pattern: '*', action: 'ask' }],
        time: { updated: Date.now() - 180_000 },
      },
      {
        id: 'legacy-judge',
        directory: '/repo',
        title: 'Varro permission judge: per_legacy',
        permission: legacyJudgePermission,
        time: { updated: Date.now() - 180_000 },
      },
      {
        id: 'marked-judge',
        directory: '/repo',
        title: 'Internal helper',
        metadata: { varroInternal: 'permission-judge' },
        time: { updated: Date.now() - 180_000 },
      },
    ];
    const serverRequest = vi.fn((method: string) =>
      Promise.resolve(method === 'GET' ? sessions : true)
    );
    const hiddenSessions = new HiddenSessionManager();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      hiddenSessions,
    });

    await proxy.handleRequest(makePayload(161, 'GET', '/session?limit=4'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 161,
      data: { items: [sessions[1], sessions[0]], hasMore: false },
    });
    await vi.waitFor(() => {
      expect(serverRequest).toHaveBeenCalledWith('DELETE', '/session/legacy-judge', undefined, {
        directory: '/repo',
      });
      expect(serverRequest).toHaveBeenCalledWith('DELETE', '/session/marked-judge', undefined, {
        directory: '/repo',
      });
    });
    expect(serverRequest).not.toHaveBeenCalledWith(
      'DELETE',
      '/session/renamed-session',
      undefined,
      expect.anything()
    );
  });

  it('does not retry a stale helper cleanup after the server reports it missing', async () => {
    const staleHelper = {
      id: 'missing-helper',
      directory: '/repo',
      title: 'Internal helper',
      metadata: { varroInternal: 'permission-judge' },
      time: { updated: Date.now() - 180_000 },
    };
    const serverRequest = vi.fn((method: string) =>
      method === 'GET'
        ? Promise.resolve([staleHelper])
        : Promise.reject(new Error('404 Session not found: missing-helper'))
    );
    const hiddenSessions = new HiddenSessionManager();
    const retainUntilDeleted = vi.spyOn(hiddenSessions, 'retainUntilDeleted');
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      hiddenSessions,
    });

    await proxy.handleRequest(makePayload(1611, 'GET', '/session?limit=1'));
    await vi.waitFor(() => {
      expect(serverRequest.mock.calls.filter(([method]) => method === 'DELETE')).toHaveLength(1);
    });
    await proxy.handleRequest(makePayload(1612, 'GET', '/session?limit=1'));

    expect(serverRequest.mock.calls.filter(([method]) => method === 'DELETE')).toHaveLength(1);
    expect(retainUntilDeleted).toHaveBeenCalledTimes(2);
    expect(hiddenSessions.isHidden(staleHelper.id)).toBe(true);
  });

  it('backs off transient stale helper cleanup failures before retrying', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const staleHelper = {
      id: 'retry-helper',
      directory: '/repo',
      title: 'Internal helper',
      metadata: { varroInternal: 'permission-judge' },
      time: { updated: 800_000 },
    };
    let deleteAttempts = 0;
    const serverRequest = vi.fn((method: string) => {
      if (method === 'GET') return Promise.resolve([staleHelper]);
      deleteAttempts += 1;
      return deleteAttempts === 1
        ? Promise.reject(new Error('server unavailable'))
        : Promise.resolve(true);
    });
    const hiddenSessions = new HiddenSessionManager();
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      hiddenSessions,
    });

    try {
      await proxy.handleRequest(makePayload(1613, 'GET', '/session?limit=1'));
      await vi.waitFor(() => expect(deleteAttempts).toBe(1));
      await proxy.handleRequest(makePayload(1614, 'GET', '/session?limit=1'));
      now.mockReturnValue(1_004_999);
      await proxy.handleRequest(makePayload(1615, 'GET', '/session?limit=1'));

      expect(deleteAttempts).toBe(1);

      now.mockReturnValue(1_005_000);
      await proxy.handleRequest(makePayload(1616, 'GET', '/session?limit=1'));
      await vi.waitFor(() => expect(deleteAttempts).toBe(2));
      await proxy.handleRequest(makePayload(1617, 'GET', '/session?limit=1'));

      expect(deleteAttempts).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('limits concurrent stale helper cleanup and admits later helpers after requests settle', async () => {
    const staleSessionIDs = Array.from({ length: 6 }, (_, index) => `helper-${index}`);
    const removals = Array.from({ length: 6 }, () => deferred<boolean>());
    let deleteAttempts = 0;
    const serverRequest = vi.fn((method: string) => {
      if (method === 'GET') return Promise.resolve([]);
      const removal = removals[deleteAttempts];
      deleteAttempts += 1;
      return removal?.promise ?? Promise.resolve(true);
    });
    const hiddenSessions = {
      ...createCallbacks().hiddenSessions,
      observeSessionList: vi.fn(() => staleSessionIDs),
      retainUntilDeleted: vi.fn(),
    };
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      hiddenSessions,
    });

    await proxy.handleRequest(makePayload(1618, 'GET', '/session'));
    expect(deleteAttempts).toBe(4);
    await proxy.handleRequest(makePayload(1619, 'GET', '/session'));
    expect(deleteAttempts).toBe(4);

    for (const removal of removals.slice(0, 4)) removal.resolve(true);
    await vi.waitFor(() => expect(deleteAttempts).toBe(6));
    for (const removal of removals.slice(4)) removal.resolve(true);
  });

  it('reclaims bounded stale helper cleanup state after terminal tombstones expire', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const coordinator = new InternalHelperCleanupCoordinator();
    const run = vi.fn(async () => 'settled' as const);
    try {
      coordinator.enqueue(
        Array.from({ length: 256 }, (_, index) => `helper-${index}`),
        run,
        vi.fn()
      );
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(256));
      await Promise.resolve();

      coordinator.enqueue(['overflow-helper'], run, vi.fn());
      await Promise.resolve();
      expect(run).toHaveBeenCalledTimes(256);

      now.mockReturnValue(1_030_000);
      coordinator.enqueue(['overflow-helper'], run, vi.fn());
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(257));
    } finally {
      now.mockRestore();
    }
  });

  it('expires abandoned transient cleanup failures from bounded state', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const coordinator = new InternalHelperCleanupCoordinator();
    const run = vi.fn(async () => 'deferred' as const);
    try {
      coordinator.enqueue(
        Array.from({ length: 256 }, (_, index) => `helper-${index}`),
        run,
        vi.fn()
      );
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(256));
      await Promise.resolve();

      coordinator.enqueue(['overflow-helper'], run, vi.fn());
      await Promise.resolve();
      expect(run).toHaveBeenCalledTimes(256);

      now.mockReturnValue(2_800_000);
      coordinator.enqueue(['overflow-helper'], run, vi.fn());
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(257));
    } finally {
      now.mockRestore();
    }
  });

  it('shares stale helper cleanup claims across webview proxies', async () => {
    const coordinator = new InternalHelperCleanupCoordinator();
    const serverRequest = vi.fn((method: string) =>
      method === 'GET' ? Promise.resolve([]) : Promise.reject(new Error('404 Session not found'))
    );
    const hiddenSessions = {
      ...createCallbacks().hiddenSessions,
      observeSessionList: vi.fn(() => ['shared-helper']),
      retainUntilDeleted: vi.fn(),
    };
    const overrides = {
      server: serverWith(serverRequest),
      hiddenSessions,
      internalHelperCleanupCoordinator: coordinator,
    };
    const first = createProxy(overrides);
    const second = createProxy(overrides);

    await Promise.all([
      first.proxy.handleRequest(makePayload(1621, 'GET', '/session')),
      second.proxy.handleRequest(makePayload(1622, 'GET', '/session')),
    ]);
    await vi.waitFor(() => expect(hiddenSessions.retainUntilDeleted).toHaveBeenCalledOnce());

    expect(serverRequest.mock.calls.filter(([method]) => method === 'DELETE')).toHaveLength(1);
  });

  it('hides restarted permission judges from sibling workspace catalogs', async () => {
    const visible = { id: 'visible', directory: '/repo-a', title: 'Visible session' };
    const siblingJudge = {
      id: 'sibling-judge',
      directory: '/repo-b',
      title: 'Internal helper',
      metadata: { varroInternal: 'permission-judge' },
      time: { updated: Date.now() - 180_000 },
    };
    const serverRequest = vi.fn(
      (method: string, _path: string, _body: unknown, options?: { directory?: string }) => {
        if (method === 'DELETE') return Promise.resolve(true);
        return Promise.resolve(options?.directory === '/repo-b' ? [siblingJudge] : [visible]);
      }
    );
    const hiddenSessions = new HiddenSessionManager();
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      hiddenSessions,
    });
    callbacks.contextProvider.context.workspacePath = '/repo-a';
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo-a', path: '/repo-a' },
      { name: 'repo-b', path: '/repo-b' },
    ];
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(162, 'GET', '/session?limit=2'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 162,
      data: { items: [visible], hasMore: false },
    });
    await vi.waitFor(() => {
      expect(serverRequest).toHaveBeenCalledWith('DELETE', '/session/sibling-judge', undefined, {
        directory: '/repo-b',
      });
    });
  });

  it('rejects a session list containing entries outside its requested root', async () => {
    const sessions = [
      { id: 'root', directory: '/repo' },
      { id: 'nested', directory: '/repo/project-a' },
      { id: 'other', directory: '/other' },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(sessions));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(116, 'GET', '/session'));

    expect(callbacks.sessionState.handleServerEvent).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 116,
      error: 'OpenCode returned a session outside workspace root /repo',
    });
  });

  it('skips malformed catalog rows while retaining exact-root sessions', async () => {
    const valid = { id: 'valid', directory: '/repo' };
    const { proxy, callbacks } = createProxy({
      server: {
        ...createCallbacks().server,
        request: vi.fn(() => Promise.resolve([{ directory: '/repo' }, valid, null])),
      } as never,
    });

    await proxy.handleRequest(makePayload(1161, 'GET', '/session'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 1161, data: [valid] });
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Skipped 2 malformed session catalog rows for /repo'
    );
  });

  it('filters UNC sessions using case-insensitive Windows identity', async () => {
    const sessions = [{ id: 'same', directory: '//buildserver/PROJECTS/varro/' }];
    const { proxy, callbacks } = createProxy({
      contextProvider: {
        ...createCallbacks().contextProvider,
        context: {
          workspacePath: '\\\\BuildServer\\Projects\\Varro',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      } as never,
      server: {
        ...createCallbacks().server,
        request: vi.fn(() => Promise.resolve(sessions)),
      } as never,
    });

    await proxy.handleRequest(makePayload(117, 'GET', '/session'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 117,
      data: [{ id: 'same', directory: '//buildserver/PROJECTS/varro/' }],
    });
  });

  it('sanitizes session messages', async () => {
    const messages = [
      {
        info: {
          id: 'm1',
          sessionID: 's1',
          role: 'user',
          time: { created: 1234567890 },
        },
        parts: [{ id: 'p1', messageID: 'm1', sessionID: 's1', type: 'text', text: 'hello' }],
      },
      {
        info: { id: '', sessionID: 's1', role: 'user', time: { created: 1 } },
        parts: [],
      },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(messages));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(17, 'GET', '/session/s1/message'));
    const response = (callbacks.postApiResponse as Mock<RestProxyCallbacks['postApiResponse']>).mock
      .calls[0]![1] as SanitizedMessageResponse;
    expect(response.id).toBe(17);
    expect(response.data).toHaveLength(1);
    expect(response.data[0]!.info.id).toBe('m1');
    expect(response.data[0]!.parts).toHaveLength(1);
  });

  it('filters generated dependencies from direct session diffs', async () => {
    const sourceDiff = { file: 'src/index.ts', additions: 1, deletions: 0 };
    const serverRequest = vi.fn(() =>
      Promise.resolve([
        sourceDiff,
        { file: 'node_modules/pkg/index.js', additions: 100, deletions: 0 },
      ])
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(171, 'GET', '/session/s1/diff'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 171,
      data: [sourceDiff],
    });
  });

  it('bounds diff details in message summaries', async () => {
    const message = makeSessionMessage('m1', 'p1');
    (message.info as Record<string, unknown>).summary = {
      diffs: Array.from({ length: 101 }, (_, index) => ({
        file: `vendor/package-${index}/index.js`,
        additions: 1,
        deletions: 2,
        before: 'large before content',
        after: 'large after content',
        patch: 'large patch content',
      })),
    };

    const items = await requestSanitizedMessagePage([message]);
    const summary = items[0]!.info.summary as {
      diffs: Array<Record<string, unknown>>;
      diffsOmitted: boolean;
      diffsTruncated: boolean;
      diffCount: number;
    };
    expect(summary.diffs).toEqual([]);
    expect(summary.diffsOmitted).toBe(true);
    expect(summary.diffsTruncated).toBe(true);
    expect(summary.diffCount).toBe(101);
  });

  it('preserves pagination cursors while sanitizing session messages', async () => {
    const messages = [
      {
        info: {
          id: 'm1',
          sessionID: 's1',
          role: 'user',
          time: { created: 1234567890 },
        },
        parts: [{ id: 'p1', messageID: 'm1', sessionID: 's1', type: 'text', text: 'hello' }],
      },
    ];
    const serverRequest = vi.fn(() => Promise.resolve({ data: messages, nextCursor: 'cursor-2' }));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(117, 'GET', '/session/s1/message?limit=200'));

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session/s1/message?limit=200',
      undefined,
      withSignal({
        captureNextCursor: true,
        maxResponseBytes: 256 * 1024 * 1024,
        maxProjectedResponseBytes: 256 * 1024 * 1024,
        stripSummaryDiffs: true,
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 117,
      data: { items: messages, nextCursor: 'cursor-2' },
    });
  });

  it.each(['image', 'pdf'])(
    'loads original %s attachment content only through the scoped detail request',
    async (kind) => {
      const part = {
        id: 'image-1',
        sessionID: 's1',
        messageID: 'm1',
        type: 'file',
        mime: kind === 'pdf' ? 'application/pdf' : 'image/png',
        filename: kind === 'pdf' ? 'document.pdf' : 'shot.png',
        url:
          kind === 'pdf'
            ? `data:application/pdf;base64,${Buffer.from('%PDF-1.7\n' + ' '.repeat(100_000)).toString('base64')}`
            : `data:image/png;base64,${'a'.repeat(100_000)}`,
      };
      const message = { ...makeSessionMessage('m1', 'image-1'), parts: [part] };
      const serverRequest = vi.fn(async (_method: string, path: string) =>
        path.includes('/message/m1') ? message : { data: [message] }
      );
      const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
      await proxy.handleRequest(makePayload(191, 'GET', '/session/s1/message?limit=200'));
      const response = vi.mocked(callbacks.postApiResponse).mock.calls.at(-1)?.[1];
      expect(JSON.stringify(response).length).toBeLessThan(1000);
      expect(JSON.stringify(response)).toContain('varro-content:');
      expect(JSON.stringify(response)).not.toContain(part.url);
      expect(serverRequest).toHaveBeenCalledTimes(1);

      await proxy.handleRequest(makePayload(192, 'GET', '/session/s1/message/m1/part/image-1'));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 192, data: part });
      expect(serverRequest).toHaveBeenLastCalledWith(
        'GET',
        '/session/s1/message/m1',
        undefined,
        withSignal({ maxResponseBytes: 256 * 1024 * 1024 })
      );
      await proxy.handleRequest(makePayload(193, 'GET', '/session/s1/message/m1/part/missing'));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 193,
        error: '404 Message content not found',
      });
    }
  );

  it('generates uncached external-session thumbnails and sends originals only on detail requests', async () => {
    const part = {
      id: 'image-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'file',
      mime: 'image/png',
      url: `data:image/png;base64,${Buffer.from('original image bytes').toString('base64')}`,
    };
    const message = { ...makeSessionMessage('m1', 'image-1'), parts: [part] };
    const serverRequest = vi.fn(async () => message);
    const thumbnail = 'data:image/webp;base64,dGh1bWJuYWls';
    const convert = vi
      .spyOn(SharedThumbnailClient.prototype, 'convert')
      .mockResolvedValue(thumbnail);
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    try {
      const path = '/session/s1/message/m1/part/image-1';
      await proxy.handleRequest(makePayload(194, 'GET', `${path}?view=thumbnail`));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 194,
        data: { url: thumbnail },
      });
      expect(convert).toHaveBeenCalledWith(
        Buffer.from('original image bytes').toString('base64'),
        'png',
        expect.any(AbortSignal)
      );
      expect(serverRequest).toHaveBeenCalledTimes(1);
      await proxy.handleRequest(makePayload(195, 'GET', `${path}?view=thumbnail`));
      expect(serverRequest).toHaveBeenCalledTimes(1);
      expect(convert).toHaveBeenCalledTimes(1);
      await proxy.handleRequest(makePayload(196, 'GET', path));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, { id: 196, data: part });
      expect(serverRequest).toHaveBeenCalledTimes(2);
    } finally {
      proxy.dispose();
      convert.mockRestore();
    }
  });

  it('applies the webview size limit after removing heavy attachment content', async () => {
    const url = `data:image/png;base64,${'a'.repeat(17 * 1024 * 1024)}`;
    const message = {
      ...makeSessionMessage('m1', 'p1'),
      parts: [{ id: 'p1', messageID: 'm1', sessionID: 's1', type: 'file', mime: 'image/png', url }],
    };
    const items = await requestSanitizedMessagePage([message]);
    expect(JSON.stringify(items).length).toBeLessThan(1000);
  });

  it('retries oversized message pages without tool attachments', async () => {
    const messages = [makeSessionMessage('m1', 'p1')];
    const serverRequest = vi
      .fn()
      .mockRejectedValueOnce(new OpenCodeResponseTooLargeError(16 * 1024 * 1024))
      .mockResolvedValueOnce({ data: messages, nextCursor: 'cursor-2' });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(118, 'GET', '/session/s1/message?limit=200'));

    expect(serverRequest).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/session/s1/message?limit=200',
      undefined,
      withSignal({
        captureNextCursor: true,
        maxResponseBytes: 256 * 1024 * 1024,
        maxProjectedResponseBytes: 256 * 1024 * 1024,
        stripSummaryDiffs: true,
        stripToolAttachments: true,
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 118,
      data: { items: messages, nextCursor: 'cursor-2' },
    });
  });

  it('fails when the message page without tool attachments is still oversized', async () => {
    const serverRequest = vi
      .fn()
      .mockRejectedValueOnce(new OpenCodeResponseTooLargeError(16 * 1024 * 1024))
      .mockRejectedValueOnce(new OpenCodeResponseTooLargeError(16 * 1024 * 1024));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(
      makePayload(119, 'GET', '/session/s1/message?limit=200&before=cursor-3')
    );

    expect(serverRequest).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/session/s1/message?limit=200&before=cursor-3',
      undefined,
      withSignal({
        captureNextCursor: true,
        maxResponseBytes: 256 * 1024 * 1024,
        maxProjectedResponseBytes: 256 * 1024 * 1024,
        stripSummaryDiffs: true,
        stripToolAttachments: true,
      })
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 119,
      error: 'OpenCode response exceeded the 16777216-byte safety limit',
    });
  });

  it('filters malformed parts within valid entries', async () => {
    const messages = [
      {
        info: {
          id: 'm1',
          sessionID: 's1',
          role: 'assistant',
          time: { created: 1234567890 },
        },
        parts: [
          { id: 'p1', messageID: 'm1', sessionID: 's1', type: 'text', text: 'ok' },
          { id: '', messageID: 'm1', sessionID: 's1', type: 'text' },
          { bad: true },
        ],
      },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(messages));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(18, 'GET', '/session/s1/message'));
    const response = (callbacks.postApiResponse as Mock<RestProxyCallbacks['postApiResponse']>).mock
      .calls[0]![1] as SanitizedMessageResponse;
    expect(response.data[0]!.parts).toHaveLength(1);
    expect(response.data[0]!.parts[0]!.id).toBe('p1');
    expect(mocks.logger.warn).toHaveBeenCalled();
  });

  it('filters messages belonging to a different session', async () => {
    const items = await requestSanitizedMessagePage([
      makeSessionMessage('foreign-message', 'foreign-part', 'other-session'),
    ]);

    expect(items).toEqual([]);
  });

  it('filters parts whose session or message identity does not match their owner', async () => {
    const message = makeSessionMessage('m1', 'valid-part');
    message.parts.push(
      { ...message.parts[0]!, id: 'foreign-session-part', sessionID: 'other-session' },
      { ...message.parts[0]!, id: 'foreign-message-part', messageID: 'other-message' }
    );

    const items = await requestSanitizedMessagePage([message]);

    expect(items[0]!.parts.map((part) => part.id)).toEqual(['valid-part']);
  });

  it('filters later messages with a duplicate message ID', async () => {
    const first = makeSessionMessage('duplicate-message', 'first-part');
    const duplicate = makeSessionMessage('duplicate-message', 'duplicate-part');

    const items = await requestSanitizedMessagePage([first, duplicate]);

    expect(items).toEqual([first]);
  });

  it('filters later parts with a duplicate part ID', async () => {
    const first = makeSessionMessage('m1', 'duplicate-part');
    const second = makeSessionMessage('m2', 'duplicate-part');

    const items = await requestSanitizedMessagePage([first, second]);

    expect(items.map((item) => item.parts.map((part) => part.id))).toEqual([
      ['duplicate-part'],
      [],
    ]);
  });

  it('catches thrown errors and posts error response', async () => {
    const { proxy, callbacks } = createProxy({
      server: {
        ...createCallbacks().server,
        request: vi.fn(() => Promise.reject(new Error('server down'))),
      } as never,
    });
    await proxy.handleRequest(makePayload(19, 'GET', '/session'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 19,
      error: 'server down',
    });
  });

  it('catches non-Error throws and converts to string', async () => {
    const { proxy, callbacks } = createProxy({
      server: {
        ...createCallbacks().server,
        request: vi.fn(() => Promise.reject('string error')),
      } as never,
    });
    await proxy.handleRequest(makePayload(20, 'GET', '/session'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 20,
      error: 'string error',
    });
  });

  it('uses current request generation in response', async () => {
    const { proxy, callbacks } = createProxy({
      getRequestGeneration: vi.fn(() => 42),
    });
    await proxy.handleRequest(makePayload(21, 'GET', '/varro/session-trash'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(42, expect.anything());
  });

  it('filters session status responses through sessionTrash', async () => {
    const statuses = { s1: { state: 'active' }, s2: { state: 'idle' } };
    const filtered = { s1: { state: 'active' } };
    const sessions = [
      { id: 's1', directory: '/repo' },
      { id: 's2', directory: '/repo' },
    ];
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(path === '/session/status' ? statuses : sessions)
    );
    const filterSessions = vi.fn(() => [sessions[0]]);
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        filterVisibleSessions: filterSessions,
      } as never,
    });
    await proxy.handleRequest(makePayload(22, 'GET', '/session/status'));
    expect(filterSessions).toHaveBeenCalledWith(sessions);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 22, data: filtered });
  });

  it.each(['/question', '/permission'])(
    'filters %s snapshots to sessions in the endpoint directory',
    async (path) => {
      const local = { sessionID: 'local' };
      const foreign = { sessionID: 'foreign' };
      const serverRequest = vi.fn(() => Promise.resolve([local, foreign]));
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: {
          ...createCallbacks().sessionState,
          getSessionWorkspaceMatch: vi.fn((sessionID: string) => sessionID === 'local'),
          isSessionInWorkspace: vi.fn((sessionID: string) => sessionID === 'local'),
        } as never,
      });

      await proxy.handleRequest(makePayload(221, 'GET', path));

      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 221,
        data: [local],
      });
    }
  );

  it.each(['/question', '/permission'])(
    'uses workspace scope metadata when %s snapshots share an unsaved workspace first root',
    async (path) => {
      const ordinary = { id: 'ordinary-request', sessionID: 'ordinary-session' };
      const workspace = { id: 'workspace-request', sessionID: 'workspace-session' };
      const serverRequest = vi.fn(async (_method: string, requestPath: string) => {
        if (requestPath === path) return [ordinary, workspace];
        if (requestPath === '/session?limit=1000000') {
          return [
            { id: 'ordinary-session', directory: '/repo-a' },
            {
              id: 'workspace-session',
              directory: '/repo-a',
              metadata: { varro: { workspaceScope: 'workspace', schemaVersion: 1 } },
            },
          ];
        }
        throw new Error(`Unexpected path: ${requestPath}`);
      });
      const callbacks = createCallbacks({
        getWorkspacePath: () => '/repo-b',
        server: serverWith(serverRequest),
        sessionState: {
          ...createCallbacks().sessionState,
          getSessionWorkspaceMatch: vi.fn(() => undefined),
        } as never,
      });
      callbacks.contextProvider.context.workspacePath = '/repo-b';
      callbacks.contextProvider.context.workspaceDirectory = '/repo-a';
      openSiblingRoots(callbacks);
      const { proxy } = createProxy(callbacks);

      await proxy.handleRequest(makePayload(221, 'GET', path));

      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 221,
        data: [workspace],
      });
    }
  );

  it('keeps pending requests visible from projected top-level workspace scope', async () => {
    const permission = { id: 'workspace-request', sessionID: 'workspace-session' };
    const serverRequest = vi.fn(async (_method: string, requestPath: string) => {
      if (requestPath === '/permission') return [permission];
      if (requestPath === '/session?limit=1000000') {
        return [
          {
            id: 'workspace-session',
            directory: '/repo-a',
            workspaceScope: 'workspace',
          },
        ];
      }
      throw new Error(`Unexpected path: ${requestPath}`);
    });
    const callbacks = createCallbacks({
      getWorkspacePath: () => '/repo-b',
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      } as never,
    });
    callbacks.contextProvider.context.workspacePath = '/repo-b';
    callbacks.contextProvider.context.workspaceDirectory = '/repo-a';
    openSiblingRoots(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(222, 'GET', '/permission'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 222,
      data: [permission],
    });
  });

  it.each(['/question', '/permission'] as const)(
    'aggregates %s snapshots across workspace roots before filtering',
    async (path) => {
      const ordinary = { id: 'ordinary-request', sessionID: 'ordinary-session' };
      const workspace = { id: 'workspace-request', sessionID: 'workspace-session' };
      const serverRequest = vi.fn(
        async (
          _method: string,
          requestPath: string,
          _body?: unknown,
          options?: { directory?: string }
        ) => {
          if (requestPath !== path) throw new Error(`Unexpected path: ${requestPath}`);
          if (options?.directory === '/repo-a') return [ordinary, workspace];
          if (options?.directory === '/repo-b') return [];
          throw new Error(`Unexpected directory: ${options?.directory}`);
        }
      );
      const callbacks = createCallbacks({
        getWorkspacePath: () => '/repo-b',
        server: serverWith(serverRequest),
        sessionState: {
          ...createCallbacks().sessionState,
          getSessionWorkspaceMatch: vi.fn(
            (sessionID: string, workspacePath: string | null | undefined) =>
              sessionID === 'workspace-session' && workspacePath === '/repo-a'
          ),
          workspaceScopeFor: vi.fn((sessionID: string) =>
            sessionID === 'workspace-session' ? 'workspace' : 'folder'
          ),
        } as never,
      });
      callbacks.contextProvider.context.workspacePath = '/repo-b';
      callbacks.contextProvider.context.workspaceDirectory = '/repo-a';
      openSiblingRoots(callbacks);
      const { proxy } = createProxy(callbacks);

      await proxy.handleRequest(makePayload(225, 'GET', path));

      expect(serverRequest).toHaveBeenCalledWith(
        'GET',
        path,
        undefined,
        withSignal({ directory: '/repo-a' })
      );
      expect(serverRequest).toHaveBeenCalledWith(
        'GET',
        path,
        undefined,
        withSignal({ directory: '/repo-b' })
      );
      expect(callbacks.sessionState.beginPendingAttentionReconciliation).toHaveBeenCalledWith(
        path === '/permission' ? 'permission' : 'question',
        '/repo-b',
        '/repo-a',
        true
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 225,
        data: [workspace],
      });
    }
  );

  it.each(['/permission', '/question'])(
    'refreshes a warm status catalog before aggregating pending %s',
    async (pendingPath) => {
      const permission = { id: 'nested-permission', sessionID: 'nested-session' };
      let childCreated = false;
      const serverRequest = vi.fn(
        async (
          _method: string,
          path: string,
          _body?: unknown,
          options?: { directory?: string }
        ) => {
          if (path === '/session/status') return {};
          if (path === '/experimental/session?limit=1000000') {
            return childCreated
              ? [
                  {
                    id: 'nested-session',
                    parentID: 'parent-session',
                    directory: '/repo/packages/nested',
                  },
                ]
              : [];
          }
          if (path === pendingPath && options?.directory === '/repo') return [];
          if (path === pendingPath && options?.directory === '/repo/packages/nested') {
            return [permission];
          }
          throw new Error(`Unexpected request: ${path} (${options?.directory})`);
        }
      );
      const { proxy, callbacks } = createProxy({
        getSessionHistoryScope: () => 'descendants',
        server: serverWith(serverRequest),
      });

      await proxy.handleRequest(makePayload(225, 'GET', '/session/status'));
      childCreated = true;
      await proxy.handleRequest(makePayload(226, 'GET', pendingPath));

      expect(serverRequest).toHaveBeenCalledWith(
        'GET',
        pendingPath,
        undefined,
        withSignal({ directory: '/repo/packages/nested' })
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 226,
        data: [permission],
      });
      expect(
        serverRequest.mock.calls.filter(
          ([, path]) => path === '/experimental/session?limit=1000000'
        )
      ).toHaveLength(2);
    }
  );

  it('rejects a partial aggregate permission snapshot without reconciling it', async () => {
    const serverRequest = vi.fn(
      async (_method: string, path: string, _body?: unknown, options?: { directory?: string }) => {
        if (path !== '/permission') throw new Error(`Unexpected path: ${path}`);
        if (options?.directory === '/repo-a') return [];
        throw new Error('repo-b unavailable');
      }
    );
    const callbacks = createCallbacks({
      getWorkspacePath: () => '/repo-b',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.context.workspacePath = '/repo-b';
    callbacks.contextProvider.context.workspaceDirectory = '/repo-a';
    openSiblingRoots(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(227, 'GET', '/permission'));

    expect(callbacks.sessionState.reconcilePendingAttention).not.toHaveBeenCalled();
    expect(callbacks.sessionState.finishPendingAttentionReconciliation).toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 227,
      error: 'repo-b unavailable',
    });
  });

  it.each(['/question', '/permission'])(
    'inherits parent workspace scope for child %s snapshots in an unsaved workspace',
    async (path) => {
      const request = { id: 'child-request', sessionID: 'child-session' };
      const manager = new SessionStateManager(
        {
          get: vi.fn(),
          set: vi.fn(() => Promise.resolve()),
          remove: vi.fn(() => Promise.resolve()),
        } as never,
        { onStatusChange: vi.fn() },
        { shouldShow: () => false }
      );
      const serverRequest = vi.fn(async (_method: string, requestPath: string) => {
        if (requestPath === path) return [request];
        if (requestPath === '/session?limit=1000000') {
          return [
            {
              id: 'parent-session',
              directory: '/repo-a',
              metadata: { varro: { workspaceScope: 'workspace', schemaVersion: 1 } },
            },
            {
              id: 'child-session',
              parentID: 'parent-session',
              directory: '/repo-a',
            },
          ];
        }
        throw new Error(`Unexpected path: ${requestPath}`);
      });
      const callbacks = createCallbacks({
        getWorkspacePath: () => '/repo-b',
        server: serverWith(serverRequest),
        sessionState: manager,
      });
      callbacks.contextProvider.context.workspacePath = '/repo-b';
      callbacks.contextProvider.context.workspaceDirectory = '/repo-a';
      openSiblingRoots(callbacks);
      const { proxy } = createProxy(callbacks);

      await proxy.handleRequest(makePayload(223, 'GET', path));

      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 223,
        data: [request],
      });
    }
  );

  it('keeps workspace-scoped permission snapshots visible outside a dedicated folder', async () => {
    const metadata = { varro: { workspaceScope: 'workspace', schemaVersion: 1 } };
    const permission = { id: 'permission-workspace', sessionID: 'session-workspace' };
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(path === '/permission' ? [permission] : undefined)
    );
    const activateSession = vi.fn(() =>
      Promise.resolve({ id: 'session-workspace', directory: '/workspaces', metadata })
    );
    const callbacks = createCallbacks({
      activateSession,
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        getSessionWorkspaceMatch: vi.fn(
          (_sessionID: string, workspacePath: string | null | undefined) =>
            workspacePath === '/workspaces'
        ),
      } as never,
    });
    callbacks.contextProvider.context.workspaceDirectory = '/workspaces';
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(
      makePayload(220, 'POST', '/varro/session/session-workspace/activate', {
        directory: '/workspaces',
      })
    );
    vi.mocked(callbacks.postApiResponse).mockClear();
    await proxy.handleRequest(makePayload(221, 'GET', '/permission'));

    expect(callbacks.sessionState.getSessionWorkspaceMatch).toHaveBeenCalledWith(
      'session-workspace',
      '/workspaces'
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 221,
      data: [permission],
    });
  });

  it('resolves a pending request missing from the session snapshot before admitting it', async () => {
    const permission = { id: 'permission-1', sessionID: 'early-child' };
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/permission') return [permission];
      if (path === '/session') return [];
      if (path === '/session/early-child?directory=%2Frepo') {
        return { id: 'early-child', directory: '/repo' };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      } as never,
    });

    await proxy.handleRequest(makePayload(222, 'GET', '/permission'));

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/early-child?directory=%2Frepo');
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 222,
      data: [permission],
    });
  });

  it.each(['/permission', '/question'])(
    'rejects an incomplete %s snapshot when an unknown session cannot be resolved',
    async (requestPath) => {
      const permission = { id: 'permission-1', sessionID: 'unknown-child' };
      const serverRequest = vi.fn(async (_method: string, path: string) => {
        if (path === requestPath) return [permission];
        if (path === '/session') return [];
        if (path === '/session/unknown-child?directory=%2Frepo') {
          throw new Error('404 Session not found');
        }
        throw new Error(`Unexpected path: ${path}`);
      });
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: {
          ...createCallbacks().sessionState,
          getSessionWorkspaceMatch: vi.fn(() => undefined),
        } as never,
      });

      await proxy.handleRequest(makePayload(223, 'GET', requestPath));

      expect(callbacks.sessionState.reconcilePendingAttention).not.toHaveBeenCalled();
      expect(callbacks.sessionState.finishPendingAttentionReconciliation).toHaveBeenCalled();
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 223,
        error: 'Could not resolve pending request session unknown-child',
      });
    }
  );

  it('bounds concurrent lookups for unknown permission sessions', async () => {
    const lookupGate = deferred<void>();
    const permissions = Array.from({ length: 12 }, (_, index) => ({
      id: `permission-${index}`,
      sessionID: `unknown-${index}`,
    }));
    let activeLookups = 0;
    let peakLookups = 0;
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/permission') return permissions;
      if (path === '/session') return [];
      if (path.startsWith('/session/unknown-')) {
        activeLookups += 1;
        peakLookups = Math.max(peakLookups, activeLookups);
        await lookupGate.promise;
        activeLookups -= 1;
        return { id: path.split(/[/?]/)[2], directory: '/repo' };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      } as never,
    });

    const request = proxy.handleRequest(makePayload(224, 'GET', '/permission'));
    await vi.waitFor(() => expect(peakLookups).toBe(4));
    expect(activeLookups).toBe(4);
    lookupGate.resolve();
    await request;

    expect(peakLookups).toBe(4);
  });

  it('uses each root session snapshot to filter aggregate statuses', async () => {
    const manager = new SessionStateManager(
      {
        get: vi.fn(),
        set: vi.fn(() => Promise.resolve()),
        remove: vi.fn(() => Promise.resolve()),
      } as never,
      { onStatusChange: vi.fn() },
      { shouldShow: () => false }
    );
    const sessions = Array.from({ length: 251 }, (_, index) => ({
      id: `local-${index}`,
      directory: '/repo',
    }));
    const statuses = {
      foreign: { type: 'idle' },
      'local-0': { type: 'busy' },
    };
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/session?limit=1000000') return sessions;
      if (path === '/session/status') return statuses;
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        handleServerEvent: (
          event: Parameters<RestProxyCallbacks['sessionState']['handleServerEvent']>[0]
        ) => manager.handleServerEvent(event),
        getSessionWorkspaceMatch: (sessionID: string, workspacePath: string | null | undefined) =>
          manager.getSessionWorkspaceMatch(sessionID, workspacePath),
        isSessionInWorkspace: (sessionID: string, workspacePath: string | null | undefined) =>
          manager.isSessionInWorkspace(sessionID, workspacePath),
      } as never,
    });

    await proxy.handleRequest(makePayload(222, 'GET', '/session'));
    expect(manager.getSessionWorkspaceMatch('local-0', '/repo')).toBeUndefined();
    await proxy.handleRequest(makePayload(223, 'GET', '/session/status'));

    expect(
      serverRequest.mock.calls.filter(([, path]) => path === '/session?limit=1000000')
    ).toHaveLength(2);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 223,
      data: { 'local-0': { type: 'busy' } },
    });
  });

  it('reuses the validated session catalog while polling fresh statuses', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const serverRequest = vi.fn(async (_method: string, path: string) => {
        if (path === '/session?limit=1000000') return [{ id: 'session-1', directory: '/repo' }];
        if (path === '/session/status') return { 'session-1': { type: 'busy' } };
        throw new Error(`Unexpected path: ${path}`);
      });
      const { proxy } = createProxy({ server: serverWith(serverRequest) });

      for (let poll = 0; poll < 5; poll += 1) {
        now.mockReturnValue(1_000 + poll * 1_000);
        await proxy.handleRequest(makePayload(226 + poll, 'GET', '/session/status'));
      }

      expect(
        serverRequest.mock.calls.filter(([, path]) => path === '/session?limit=1000000')
      ).toHaveLength(1);
      expect(
        serverRequest.mock.calls.filter(([, path]) => path === '/session/status')
      ).toHaveLength(5);
    } finally {
      now.mockRestore();
    }
  });

  it('refreshes a stale status catalog when a new session appears', async () => {
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let catalogRequestCount = 0;
    let statusRequestCount = 0;
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        catalogRequestCount += 1;
        return catalogRequestCount === 1
          ? [{ id: 'session-1', directory: '/repo' }]
          : [
              { id: 'session-1', directory: '/repo' },
              { id: 'session-2', directory: '/repo' },
            ];
      }
      if (path === '/session/status') {
        statusRequestCount += 1;
        return statusRequestCount === 1
          ? { 'session-1': { type: 'busy' } }
          : { 'session-1': { type: 'busy' }, 'session-2': { type: 'busy' } };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(228, 'GET', '/session/status'));
    now += 5_000;
    await proxy.handleRequest(makePayload(229, 'GET', '/session/status'));

    expect(catalogRequestCount).toBe(2);
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 229,
      data: {
        'session-1': { type: 'busy' },
        'session-2': { type: 'busy' },
      },
    });
    nowSpy.mockRestore();
  });

  it('invalidates a warm status catalog after creating a session', async () => {
    const sessions = [{ id: 'session-1', directory: '/repo' }];
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (path === '/session?limit=1000000') return [...sessions];
      if (path === '/session/status') {
        return Object.fromEntries(sessions.map((session) => [session.id, { type: 'busy' }]));
      }
      if (method === 'POST' && path === '/session') {
        const session = { id: 'session-2', directory: '/repo' };
        sessions.push(session);
        return session;
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(230, 'GET', '/session/status'));
    await proxy.handleRequest(makePayload(231, 'POST', '/session', {}));
    await proxy.handleRequest(makePayload(232, 'GET', '/session/status'));

    expect(
      serverRequest.mock.calls.filter(([, path]) => path === '/session?limit=1000000')
    ).toHaveLength(2);
    expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
      id: 232,
      data: { 'session-1': { type: 'busy' }, 'session-2': { type: 'busy' } },
    });
  });

  it('loads sessions from a workspace folder and its descendants', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/experimental/session?limit=1000000') {
        return [
          {
            id: 'nested',
            projectID: 'nested-project',
            directory: '/repo/packages/app/src',
            title: 'Nested session',
          },
          {
            id: 'sibling',
            projectID: 'project-1',
            directory: '/repo/packages/other',
            title: 'Sibling session',
          },
        ];
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      getSessionHistoryScope: () => 'descendants',
    });
    callbacks.contextProvider.context.workspacePath = '/repo/packages/app';
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'app', path: '/repo/packages/app' },
    ];
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo/packages/app' ? path : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(2241, 'GET', '/session'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2241,
      data: [expect.objectContaining({ id: 'nested', directory: '/repo/packages/app/src' })],
    });
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/experimental/session?limit=1000000',
      undefined,
      expect.objectContaining({ unscoped: true })
    );
  });

  it('applies descendants scope before slicing a machine-wide page', async () => {
    const rows = [
      { id: 'foreign', directory: '/other' },
      { id: 'nested-new', directory: '/repo/new', time: { updated: 3 } },
      { id: 'nested-old', directory: '/repo/old', time: { updated: 2 } },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(rows));
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'descendants',
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(22411, 'GET', '/session?limit=1'));

    expect(serverRequest).toHaveBeenCalledOnce();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 22411,
      data: {
        items: [expect.objectContaining({ id: 'nested-new' })],
        hasMore: true,
      },
    });
  });

  it('reports a machine-wide descendants page as incomplete at the hard cap', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      const limit = Number(new URL(path, 'http://localhost').searchParams.get('limit'));
      const rows: unknown[] = [];
      rows.length = limit;
      return Promise.resolve(rows);
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'descendants',
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(22412, 'GET', '/session?limit=1'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 22412,
      data: { items: [], hasMore: true, incomplete: true },
    });
    expect(serverRequest).toHaveBeenLastCalledWith(
      'GET',
      '/experimental/session?limit=1000000',
      undefined,
      expect.objectContaining({ unscoped: true })
    );
  });

  it('reads and updates the persisted scope by OpenCode project', async () => {
    let persisted: 'directory' | 'descendants' | 'project' = 'directory';
    const getSessionHistoryScope = vi.fn(() => persisted);
    const updateSessionHistoryScope = vi.fn(
      (_key: string, scope: 'directory' | 'descendants' | 'project') => {
        persisted = scope;
        return Promise.resolve();
      }
    );
    const callbacks = createCallbacks({
      server: {
        ...createCallbacks().server,
        request: vi.fn(() => Promise.resolve({ id: 'project-1', worktree: '/repo', vcs: 'git' })),
      } as never,
      getSessionHistoryScope,
      getSessionHistoryScopeByKey: getSessionHistoryScope,
      associateSessionHistoryScope: vi.fn(() => Promise.resolve()),
      updateSessionHistoryScope,
    });
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(
      makePayload(2247, 'POST', '/varro/session-history-scope?directory=%2Frepo', {
        scope: 'project',
      })
    );

    expect(updateSessionHistoryScope).toHaveBeenCalledWith('project:project-1', 'project');
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2247,
      data: { scope: 'project', git: true },
    });
  });

  it('deduplicates normalized current-project requests and invalidates the cache safely', async () => {
    const currentProject = deferred<{ id: string; worktree: string; vcs: string }>();
    const serverRequest = vi.fn(() => currentProject.promise);
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      associateSessionHistoryScope: vi.fn(() => Promise.resolve()),
    });
    const { proxy } = createProxy(callbacks);

    const first = proxy.handleRequest(
      makePayload(22471, 'GET', '/varro/session-history-scope?directory=%2Frepo')
    );
    const second = proxy.handleRequest(
      makePayload(22472, 'GET', '/varro/session-history-scope?directory=%2Frepo%2F')
    );
    await vi.waitFor(() => expect(serverRequest).toHaveBeenCalledOnce());
    currentProject.resolve({ id: 'project-1', worktree: '/repo', vcs: 'git' });
    await Promise.all([first, second]);

    proxy.invalidateSessionCatalog();
    await proxy.handleRequest(
      makePayload(22473, 'GET', '/varro/session-history-scope?directory=%2Frepo')
    );

    expect(serverRequest).toHaveBeenCalledTimes(2);
  });

  it('scopes status catalogs and skips malformed rows', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') {
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      }
      if (path === '/session?limit=1000000&scope=project') {
        return [
          { directory: '/missing-id', projectID: 'project-1' },
          { id: 'foreign', directory: '/foreign', projectID: 'project-2' },
          { id: 'visible', directory: '/worktrees/feature', projectID: 'project-1' },
        ];
      }
      if (path === '/session/status') {
        return {
          foreign: { type: 'busy' },
          visible: { type: 'busy' },
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'project',
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(22474, 'GET', '/session/status'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 22474,
      data: { visible: { type: 'busy' } },
    });
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Skipped 1 malformed session catalog row for /repo'
    );
  });

  it('hydrates project-catalog statuses from each session instance', async () => {
    const nestedDirectory = '/worktrees/feature';
    const serverRequest = vi.fn(
      async (_method: string, path: string, _body?: unknown, options?: { directory?: string }) => {
        if (path === '/project/current') {
          return { id: 'project-1', worktree: '/repo', vcs: 'git' };
        }
        if (path === '/session?limit=1000000&scope=project') {
          return [
            {
              id: 'nested-session',
              projectID: 'project-1',
              directory: nestedDirectory,
              title: 'Nested session',
            },
          ];
        }
        if (path === '/session/status') {
          return options?.directory === nestedDirectory
            ? { 'nested-session': { type: 'busy' } }
            : {};
        }
        throw new Error(`Unexpected path: ${path}`);
      }
    );
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'project',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(22475, 'GET', '/session/status'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 22475,
      data: { 'nested-session': { type: 'busy' } },
    });
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/status', undefined, {
      directory: nestedDirectory,
    });
  });

  it('sanitizes project-catalog statuses per session directory', async () => {
    const nestedDirectory = '/worktrees/feature';
    const localStatus = {
      type: 'retry',
      attempt: 1,
      next: 2,
      message: 'Local retry details',
    };
    const nestedStatus = {
      type: 'retry',
      attempt: 3,
      next: 4,
      message: 'Sensitive sibling worktree details',
    };
    const serverRequest = vi.fn(
      async (_method: string, path: string, _body?: unknown, options?: { directory?: string }) => {
        if (path === '/project/current') {
          return { id: 'project-1', worktree: '/repo', vcs: 'git' };
        }
        if (path === '/session?limit=1000000&scope=project') {
          return [
            { id: 'local-session', projectID: 'project-1', directory: '/repo' },
            { id: 'nested-session', projectID: 'project-1', directory: nestedDirectory },
          ];
        }
        if (path === '/session/status') {
          return options?.directory === nestedDirectory
            ? { 'nested-session': nestedStatus }
            : { 'local-session': localStatus };
        }
        throw new Error(`Unexpected path: ${path}`);
      }
    );
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'project',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(22478, 'GET', '/session/status'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 22478,
      data: {
        'local-session': localStatus,
        'nested-session': {
          type: 'retry',
          attempt: 3,
          next: 4,
          message: 'Session is retrying',
        },
      },
    });
  });

  it('authorizes a project worktree directory only when the fresh catalog matches', async () => {
    const nestedDirectory = '/worktrees/feature';
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') {
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      }
      if (path === '/session?limit=1000000&scope=project') {
        return [{ id: 'nested-session', projectID: 'project-1', directory: nestedDirectory }];
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'project',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await expect(proxy.authorizeSessionDirectory('nested-session', nestedDirectory)).resolves.toBe(
      true
    );
    await expect(
      proxy.authorizeSessionDirectory('nested-session', '/worktrees/other')
    ).resolves.toBe(false);
  });

  it.each(['invalidation', 'expiry', 'event authorization'])(
    'discovers new project status directories after catalog %s',
    async (recovery) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      try {
        const nestedDirectory = '/worktrees/feature';
        let catalog: Array<{
          id: string;
          projectID: string;
          directory: string;
          title: string;
        }> = [];
        const serverRequest = vi.fn(
          async (
            _method: string,
            path: string,
            _body?: unknown,
            options?: { directory?: string }
          ) => {
            if (path === '/project/current') {
              return { id: 'project-1', worktree: '/repo', vcs: 'git' };
            }
            if (path === '/session?limit=1000000&scope=project') return catalog;
            if (path === '/session/status') {
              return options?.directory === nestedDirectory
                ? { 'nested-session': { type: 'busy' } }
                : {};
            }
            throw new Error(`Unexpected path: ${path}`);
          }
        );
        const callbacks = createCallbacks({
          getSessionHistoryScope: () => 'project',
          server: serverWith(serverRequest),
        });
        callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
          path === '/repo' ? '/repo' : null
        );
        const { proxy } = createProxy(callbacks);

        await proxy.handleRequest(makePayload(22476, 'GET', '/session/status'));
        expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 22476, data: {} });

        catalog = [
          {
            id: 'nested-session',
            projectID: 'project-1',
            directory: nestedDirectory,
            title: 'Nested session',
          },
        ];
        vi.mocked(callbacks.postApiResponse).mockClear();
        serverRequest.mockClear();

        if (recovery === 'invalidation') proxy.invalidateSessionCatalog();
        else if (recovery === 'expiry') now.mockReturnValue(6_000);
        else
          await proxy.refreshSessionCatalogEventAuthorization(['nested-session'], nestedDirectory);
        await proxy.handleRequest(makePayload(22477, 'GET', '/session/status'));

        expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
          id: 22477,
          data: { 'nested-session': { type: 'busy' } },
        });
        expect(serverRequest).toHaveBeenCalledWith('GET', '/session/status', undefined, {
          directory: nestedDirectory,
        });
      } finally {
        now.mockRestore();
      }
    }
  );

  it('loads and activates sessions from the entire OpenCode project', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') {
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      }
      if (path === '/session/status') return { 'project-session': { type: 'busy' } };
      const url = new URL(path, 'http://localhost');
      if (
        url.pathname === '/session' &&
        url.searchParams.get('scope') === 'project' &&
        url.searchParams.get('limit') === '1000000'
      ) {
        return [
          {
            id: 'project-session',
            projectID: 'project-1',
            directory: '/repo/packages/other',
            title: 'Project session',
          },
        ];
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      getSessionHistoryScope: () => 'project',
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? path : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(2242, 'GET', '/session'));
    await proxy.handleRequest(makePayload(2244, 'GET', '/session/status'));
    await proxy.handleRequest(
      makePayload(2243, 'POST', '/varro/session/project-session/activate', {
        directory: '/repo/packages/other',
      })
    );

    expect(callbacks.activateSession).toHaveBeenCalledWith(
      'project-session',
      '/repo/packages/other',
      '/repo',
      expect.any(AbortSignal)
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2244,
      data: { 'project-session': { type: 'busy' } },
    });
  });

  it('replaces stale project catalog authorization after a complete refresh', async () => {
    let catalog = [{ id: 'stale', projectID: 'project-1', directory: '/worktrees/stale' }];
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') {
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      }
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/session' && url.searchParams.get('scope') === 'project') {
        return catalog;
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'project',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(22431, 'GET', '/session'));
    catalog = [{ id: 'current', projectID: 'project-1', directory: '/worktrees/current' }];
    await proxy.refreshSessionCatalogEventAuthorization(['current']);
    await proxy.handleRequest(
      makePayload(22432, 'POST', '/varro/session/stale/activate', {
        directory: '/worktrees/stale',
      })
    );
    await proxy.handleRequest(
      makePayload(22433, 'POST', '/varro/session/current/activate', {
        directory: '/worktrees/current',
      })
    );

    expect(callbacks.activateSession).toHaveBeenCalledOnce();
    expect(callbacks.activateSession).toHaveBeenCalledWith(
      'current',
      '/worktrees/current',
      '/repo',
      expect.any(AbortSignal)
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 22432,
      error: 'Workspace directory is not an open workspace folder',
    });
  });

  it('refreshes project authorization when a known session event changes directory', async () => {
    let catalog = [
      { id: 'moved-session', projectID: 'project-1', directory: '/worktrees/original' },
    ];
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') {
        return { id: 'project-1', worktree: '/repo', vcs: 'git' };
      }
      if (path === '/session?limit=1000000&scope=project') return catalog;
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'project',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(22434, 'GET', '/session'));
    expect(proxy.isSessionCatalogEventAuthorized('moved-session', '/outside')).toBe(false);
    catalog = [];

    await expect(
      proxy.refreshSessionCatalogEventAuthorization(['moved-session'], '/outside')
    ).resolves.toBe(false);
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session?limit=1000000&scope=project',
      undefined,
      { directory: '/repo' }
    );
    expect(
      serverRequest.mock.calls.filter(([, path]) => {
        const url = new URL(path, 'http://localhost');
        return url.pathname === '/session' && url.searchParams.get('scope') === 'project';
      })
    ).toHaveLength(2);
  });

  it('refreshes descendant authorization after directory drift and activates the moved session', async () => {
    let catalog = [{ id: 'moved-session', directory: '/repo/packages/old' }];
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/experimental/session?limit=1000000') return catalog;
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'descendants',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(22437, 'GET', '/session'));
    catalog = [{ id: 'moved-session', directory: '/repo/packages/new' }];

    await expect(
      proxy.refreshSessionCatalogEventAuthorization(['moved-session'], '/repo/packages/new')
    ).resolves.toBe(true);
    await proxy.handleRequest(
      makePayload(22438, 'POST', '/varro/session/moved-session/activate', {
        directory: '/repo/packages/new',
      })
    );

    expect(serverRequest).toHaveBeenCalledTimes(2);
    expect(callbacks.activateSession).toHaveBeenCalledWith(
      'moved-session',
      '/repo/packages/new',
      '/repo',
      expect.any(AbortSignal)
    );
  });

  it('rejects descendant authorization after a known session moves outside the root', async () => {
    let catalog = [{ id: 'moved-session', directory: '/repo/packages/old' }];
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/experimental/session?limit=1000000') return catalog;
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'descendants',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(22439, 'GET', '/session'));
    catalog = [{ id: 'moved-session', directory: '/outside' }];

    await expect(
      proxy.refreshSessionCatalogEventAuthorization(['moved-session'], '/outside')
    ).resolves.toBe(false);
    await proxy.handleRequest(
      makePayload(22440, 'POST', '/varro/session/moved-session/activate', {
        directory: '/outside',
      })
    );

    expect(serverRequest).toHaveBeenCalledTimes(2);
    expect(callbacks.activateSession).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 22440,
      error: 'Workspace directory is not an open workspace folder',
    });
  });

  it('drops authorization from a previous project identity', async () => {
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let projectID = 'project-1';
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') {
        return { id: projectID, worktree: '/repo', vcs: 'git' };
      }
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/session' && url.searchParams.get('scope') === 'project') {
        return projectID === 'project-1'
          ? [{ id: 'old-project-session', projectID, directory: '/worktrees/old' }]
          : [{ id: 'new-project-session', projectID, directory: '/worktrees/new' }];
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'project',
      server: serverWith(serverRequest),
    });
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(22434, 'GET', '/session'));
    now += 2_001;
    projectID = 'project-2';
    await proxy.loadPermissionModeRecoveryCatalog();
    await proxy.handleRequest(
      makePayload(22435, 'POST', '/varro/session/old-project-session/activate', {
        directory: '/worktrees/old',
      })
    );
    await proxy.handleRequest(
      makePayload(22436, 'POST', '/varro/session/new-project-session/activate', {
        directory: '/worktrees/new',
      })
    );

    expect(callbacks.activateSession).toHaveBeenCalledOnce();
    expect(callbacks.activateSession).toHaveBeenCalledWith(
      'new-project-session',
      '/worktrees/new',
      '/repo',
      expect.any(AbortSignal)
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 22435,
      error: 'Workspace directory is not an open workspace folder',
    });
    nowSpy.mockRestore();
  });

  it('limits project scope to descendants for a non-Git folder', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', worktree: '/' };
      if (path === '/experimental/session?limit=1000000') {
        return [
          {
            id: 'nested',
            projectID: 'global',
            directory: '/repo/nested',
            title: 'Nested session',
          },
        ];
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      getSessionHistoryScope: () => 'project',
    });
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(2245, 'GET', '/session'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2245,
      data: [expect.objectContaining({ id: 'nested', directory: '/repo/nested' })],
    });
  });

  it('resolves a different session scope for each open workspace root', async () => {
    const getSessionHistoryScope = vi.fn((root: string) =>
      root === '/repo-a' ? ('project' as const) : ('descendants' as const)
    );
    const serverRequest = vi.fn(
      async (_method: string, path: string, _body: unknown, options?: { directory?: string }) => {
        if (path === '/project/current') {
          return options?.directory === '/repo-a'
            ? { id: 'project-a', worktree: '/repo-a', vcs: 'git' }
            : { id: 'project-b', worktree: '/repo-b', vcs: 'git' };
        }
        const url = new URL(path, 'http://localhost');
        if (url.pathname === '/experimental/session') {
          return [{ id: 'b', projectID: 'nested-project', directory: '/repo-b/nested/child' }];
        }
        if (url.searchParams.get('scope') === 'project') {
          return [{ id: 'a', projectID: 'project-a', directory: '/repo-a' }];
        }
        throw new Error(`Unexpected path: ${path}`);
      }
    );
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      getSessionHistoryScope,
    });
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo-a', path: '/repo-a' },
      { name: 'nested', path: '/repo-b/nested' },
    ];
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(2246, 'GET', '/session'));

    expect(getSessionHistoryScope).toHaveBeenCalledWith('/repo-a');
    expect(getSessionHistoryScope).toHaveBeenCalledWith('/repo-b/nested');
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2246,
      data: [expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'b' })],
    });
  });

  it('marks a paginated session list with its unavailable workspace roots', async () => {
    const serverRequest = vi.fn(
      async (_method: string, _path: string, _body: unknown, options?: { directory?: string }) => {
        if (options?.directory === '/repo-b') throw new Error('repo-b unavailable');
        return [{ id: 'session-a', directory: '/repo-a' }];
      }
    );
    const callbacks = createCallbacks({ server: serverWith(serverRequest) });
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo-a', path: '/repo-a' },
      { name: 'repo-b', path: '/repo-b' },
    ];
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(224, 'GET', '/session?limit=100'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 224,
      data: {
        items: [{ id: 'session-a', directory: '/repo-a' }],
        hasMore: false,
        incomplete: true,
        unavailableDirectories: ['/repo-b'],
      },
    });
  });

  it('retains healthy-root sessions and marks a deleted sibling folder incomplete', async () => {
    const serverRequest = vi.fn(
      async (_method: string, _path: string, _body: unknown, options?: { directory?: string }) => {
        if (options?.directory === '/repo-b') throw new Error('404 Location not found');
        return [{ id: 'healthy', directory: '/repo-a' }];
      }
    );
    const callbacks = createCallbacks({ server: serverWith(serverRequest) });
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'a', path: '/repo-a' },
      { name: 'b', path: '/repo-b' },
    ];
    const { proxy } = createProxy(callbacks);
    await proxy.handleRequest(makePayload(2247, 'GET', '/session?limit=100'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2247,
      data: {
        items: [{ id: 'healthy', directory: '/repo-a' }],
        hasMore: false,
        incomplete: true,
        unavailableDirectories: ['/repo-b'],
      },
    });
  });

  it.each(['directory', 'project'] as const)(
    'returns an incomplete page when every %s-scoped folder is missing',
    async (scope) => {
      const serverRequest = vi.fn(async () => {
        throw new Error('404 Location not found');
      });
      const callbacks = createCallbacks({
        server: serverWith(serverRequest),
        getSessionHistoryScope: () => scope,
      });
      const { proxy } = createProxy(callbacks);
      await proxy.handleRequest(makePayload(2248, 'GET', '/session?limit=100'));
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 2248,
        data: { items: [], hasMore: false, incomplete: true, unavailableDirectories: ['/repo'] },
      });
    }
  );

  it.each(['404 route not found', '401 unauthorized', '500 Location not found'])(
    'does not reinterpret %s as an empty missing-folder page',
    async (message) => {
      const serverRequest = vi.fn(async () => {
        throw new Error(message);
      });
      const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
      await proxy.handleRequest(makePayload(2249, 'GET', '/session?limit=100'));
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 2249, error: message });
    }
  );

  it('explains missing folders instead of returning an authoritative empty unpaginated history', async () => {
    const serverRequest = vi.fn(async () => {
      throw new Error('404 Location not found');
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(2250, 'GET', '/session'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2250,
      error: expect.stringContaining('Workspace folder unavailable: /repo'),
    });
  });

  it.each(['/permission', '/question'])(
    'preserves pending requests when a required folder disappears during %s reconciliation',
    async (path) => {
      const serverRequest = vi.fn(async () => {
        throw new Error('404 Location not found');
      });
      const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
      await proxy.handleRequest(makePayload(2251, 'GET', path));
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
        id: 2251,
        error: '404 Location not found',
      });
      expect(callbacks.sessionState.reconcilePendingAttention).not.toHaveBeenCalled();
    }
  );

  it('preserves status snapshots and reports recovery when a required folder disappears', async () => {
    const serverRequest = vi.fn(async () => {
      throw new Error('404 Location not found');
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(2252, 'GET', '/session/status'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 2252,
      error: expect.stringContaining('Workspace folder unavailable: /repo'),
    });
  });

  it('rejects partial status snapshots when one workspace root fails', async () => {
    const serverRequest = vi.fn(
      async (_method: string, path: string, _body: unknown, options?: { directory?: string }) => {
        if (options?.directory === '/repo-b') throw new Error('repo-b unavailable');
        return path === '/session/status'
          ? { 'session-a': { type: 'busy' } }
          : [{ id: 'session-a', directory: '/repo-a' }];
      }
    );
    const callbacks = createCallbacks({ server: serverWith(serverRequest) });
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo-a', path: '/repo-a' },
      { name: 'repo-b', path: '/repo-b' },
    ];
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(225, 'GET', '/session/status'));

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 225,
      error: 'Could not load session statuses from: /repo-b',
    });
  });

  it('sanitizes sibling-root catalog sessions and statuses', async () => {
    const localSession = {
      id: 'local',
      directory: '/repo-a',
      permission: { edit: 'allow' },
      revert: { messageID: 'message-local' },
      metadata: { secret: true },
      path: { cwd: '/repo-a', root: '/repo-a' },
      summary: {
        additions: 1,
        deletions: 2,
        files: 1,
        diffs: [{ file: 'local.ts', before: '', after: 'secret' }],
      },
    };
    const siblingSession = {
      id: 'sibling',
      directory: '/repo-b',
      permission: { edit: 'allow' },
      revert: { messageID: 'message-sibling' },
      metadata: { secret: true },
      path: { cwd: '/repo-b', root: '/repo-b' },
      summary: {
        additions: 3,
        deletions: 4,
        files: 2,
        diffs: [{ file: 'sibling.ts', before: '', after: 'secret' }],
      },
    };
    const localStatus = {
      type: 'busy',
      metadata: { secret: true },
      summary: { diffs: [{ file: 'local.ts', before: '', after: 'secret' }] },
    };
    const siblingStatus = {
      type: 'busy',
      metadata: { secret: true },
      summary: { diffs: [{ file: 'sibling.ts', before: '', after: 'secret' }] },
    };
    const serverRequest = vi.fn(
      async (_method: string, path: string, _body: unknown, options?: { directory?: string }) => {
        if (path === '/session?limit=1000000') {
          return options?.directory === '/repo-b' ? [siblingSession] : [localSession];
        }
        if (path === '/session/status') {
          return options?.directory === '/repo-b'
            ? { sibling: siblingStatus }
            : { local: localStatus };
        }
        throw new Error(`Unexpected path: ${path}`);
      }
    );
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider: {
        ...createCallbacks().contextProvider,
        context: {
          workspacePath: '/repo-a',
          workspaceFolders: [
            { name: 'repo-a', path: '/repo-a' },
            { name: 'repo-b', path: '/repo-b' },
          ],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      } as never,
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(224, 'GET', '/session'));
    const sessionResponse = vi
      .mocked(callbacks.postApiResponse)
      .mock.calls.find(([, response]) => response.id === 224)?.[1];
    const sessions = sessionResponse && 'data' in sessionResponse ? sessionResponse.data : null;
    expect(sessions).toEqual(expect.any(Array));
    const [projectedLocal, projectedSibling] = sessions as Array<Record<string, unknown>>;
    expect(projectedLocal).toMatchObject({
      id: 'local',
      permission: { edit: 'allow' },
      metadata: { secret: true },
    });
    expect(projectedLocal?.summary).toMatchObject({
      diffs: [{ file: 'local.ts', additions: 0, deletions: 0 }],
    });
    expect(projectedSibling).toMatchObject({
      id: 'sibling',
      directory: '/repo-b',
      summary: { additions: 3, deletions: 4, files: 2 },
    });
    expect(projectedSibling).not.toHaveProperty('permission');
    expect(projectedSibling).not.toHaveProperty('revert');
    expect(projectedSibling).not.toHaveProperty('metadata');
    expect(projectedSibling).not.toHaveProperty('path');
    expect(projectedSibling?.summary).not.toHaveProperty('diffs');

    await proxy.handleRequest(makePayload(225, 'GET', '/session/status'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 225,
      data: {
        local: localStatus,
        sibling: { type: 'busy' },
      },
    });
  });

  it('filters question responses through sessionTrash', async () => {
    const questions = [{ sessionID: 's1' }, { sessionID: 's2' }];
    const filtered = [{ sessionID: 's1' }];
    const serverRequest = vi.fn(() => Promise.resolve(questions));
    const filterQuestions = vi.fn(() => filtered);
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: {
        ...createCallbacks().sessionTrash,
        filterVisibleSessionRequests: filterQuestions,
      } as never,
    });
    await proxy.handleRequest(makePayload(23, 'GET', '/question'));
    expect(filterQuestions).toHaveBeenCalledWith(questions);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 23, data: filtered });
  });

  it.each([
    ['permission', '/permission'],
    ['question', '/question'],
  ] as const)(
    'reconciles each filtered %s snapshot into host attention state',
    async (kind, path) => {
      const visible = { id: `${kind}-visible`, sessionID: 'local' };
      const foreign = { id: `${kind}-foreign`, sessionID: 'foreign' };
      const extensionHidden = { id: `${kind}-extension-hidden`, sessionID: 'hidden' };
      const trashed = { id: `${kind}-trashed`, sessionID: 'trashed' };
      const reconcilePendingAttention = vi.fn();
      const { proxy, callbacks } = createProxy({
        server: {
          ...createCallbacks().server,
          request: vi.fn(() => Promise.resolve([visible, foreign, extensionHidden, trashed])),
        } as never,
        sessionState: {
          ...createCallbacks().sessionState,
          getSessionWorkspaceMatch: vi.fn((sessionID: string) => sessionID !== 'foreign'),
          reconcilePendingAttention,
        } as never,
        hiddenSessions: {
          ...createCallbacks().hiddenSessions,
          filterVisibleSessionRequests: vi.fn(<T extends { sessionID: string }>(items: T[]) =>
            items.filter((item) => item.sessionID !== 'hidden')
          ) as never,
        },
        sessionTrash: {
          ...createCallbacks().sessionTrash,
          filterVisibleSessionRequests: vi.fn(<T extends { sessionID: string }>(items: T[]) =>
            items.filter((item) => item.sessionID !== 'trashed')
          ) as never,
        },
      });

      await proxy.handleRequest(makePayload(231, 'GET', path));

      expect(reconcilePendingAttention).toHaveBeenCalledWith(
        kind,
        [visible],
        { kind, mutationRevision: 0, requestGeneration: 1 },
        new Set()
      );
      expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 231, data: [visible] });
    }
  );

  it.each([
    ['permission', '/permission'],
    ['question', '/question'],
  ] as const)(
    'keeps the newer %s snapshot when concurrent requests complete in reverse order',
    async (kind, path) => {
      const firstResponse = deferred<unknown[]>();
      const secondResponse = deferred<unknown[]>();
      let requestCount = 0;
      const manager = new SessionStateManager(
        {
          get: vi.fn(),
          set: vi.fn(() => Promise.resolve()),
          remove: vi.fn(() => Promise.resolve()),
        } as never,
        { onStatusChange: vi.fn() },
        { shouldShow: () => false }
      );
      for (const id of ['session-old', 'session-new']) {
        manager.handleServerEvent({
          type: 'session.updated',
          properties: { info: { id, directory: '/repo' } },
        });
      }
      const { proxy } = createProxy({
        server: {
          ...createCallbacks().server,
          request: vi.fn((_method: string, requestPath: string) => {
            if (requestPath !== path) throw new Error(`Unexpected request: ${requestPath}`);
            requestCount += 1;
            return requestCount === 1 ? firstResponse.promise : secondResponse.promise;
          }),
        } as never,
        sessionState: manager,
      });
      const request = (id: string, sessionID: string) => ({
        id,
        sessionID,
        ...(kind === 'permission' ? { title: id } : { questions: [] }),
      });

      const first = proxy.handleRequest(makePayload(232, 'GET', path));
      const second = proxy.handleRequest(makePayload(233, 'GET', path));
      secondResponse.resolve([request(`${kind}-new`, 'session-new')]);
      await second;
      firstResponse.resolve([request(`${kind}-old`, 'session-old')]);
      await first;

      expect([...manager.pending.keys()]).toEqual([`${kind}-new`]);
    }
  );

  it('passes through non-session responses without filtering', async () => {
    const configData = { providers: [{ id: 'openai' }] };
    const serverRequest = vi.fn(() => Promise.resolve(configData));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(24, 'GET', '/config/providers'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 24,
      data: configData,
    });
  });

  it('serves model catalog pricing through the host without forwarding to OpenCode', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        openai: { models: { 'gpt-6-astra': { cost: { input: 10, output: 50 } } } },
      })
    );
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(
      makePayload(25, 'GET', '/varro/model-pricing?providerID=openai&modelID=gpt-6-astra')
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 25,
      data: { input: 10, output: 50 },
    });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('optimistically marks a session busy before forwarding prompt_async', async () => {
    const order: string[] = [];
    const serverRequest = vi.fn(() => {
      order.push('request');
      return Promise.resolve({ ok: true });
    });
    const markSessionBusy = vi.fn(() => {
      order.push('markBusy');
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: { ...createCallbacks().sessionState, markSessionBusy } as never,
    });

    await proxy.handleRequest(
      makePayload(30, 'POST', '/session/session-1/prompt_async', { parts: [] })
    );

    expect(markSessionBusy).toHaveBeenCalledWith('session-1');
    // The busy marker must be recorded before the request is forwarded so a
    // finish event that lands during admission cannot be dropped.
    expect(order).toEqual(['markBusy', 'request']);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 30,
      data: { ok: true },
    });
  });

  it('leaves V2 restart recovery to the server even when its active snapshot is empty', async () => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'GET' && path === '/session/status') return Promise.resolve({});
      if (method === 'GET' && (path === '/permission' || path === '/question'))
        return Promise.resolve([]);
      return Promise.resolve({ ok: true });
    });
    const { proxy, callbacks } = createProxy({
      server: { ...createCallbacks().server, apiVersion: 2, request: serverRequest },
    });

    await proxy.handleRequest({
      ...makePayload(309, 'POST', '/session/session-1/prompt_async', {
        messageID: 'msg_recovery',
        parts: [{ type: 'text', text: 'Do not replay this interrupted turn' }],
      }),
      interruptedRecovery: true,
    });

    expect(serverRequest.mock.calls.filter(([method]) => method !== 'GET')).toEqual([]);
    expect(callbacks.sessionState.markSessionBusy).not.toHaveBeenCalled();
    expect(callbacks.confirmPromptAdmission).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 309,
      data: { skipped: true },
    });
  });

  it('revalidates interrupted recovery immediately before prompt admission', async () => {
    const order: string[] = [];
    const serverRequest = vi.fn((method: string, path: string) => {
      order.push(path);
      if (method === 'GET' && path === '/session/status') {
        return Promise.resolve({ 'session-1': { type: 'idle' } });
      }
      if (method === 'GET' && (path === '/permission' || path === '/question')) {
        return Promise.resolve([]);
      }
      return Promise.resolve({ ok: true });
    });
    const markSessionBusy = vi.fn(() => {
      order.push('markBusy');
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: { ...createCallbacks().sessionState, markSessionBusy } as never,
    });

    await proxy.handleRequest({
      ...makePayload(310, 'POST', '/session/session-1/prompt_async?directory=%2Frepo', {
        messageID: 'msg_recovery',
        parts: [],
      }),
      interruptedRecovery: true,
    });

    expect(serverRequest.mock.calls.slice(0, 3)).toEqual([
      ['GET', '/session/status', undefined, withSignal({ directory: '/repo' })],
      ['GET', '/permission', undefined, withSignal({ directory: '/repo' })],
      ['GET', '/question', undefined, withSignal({ directory: '/repo' })],
    ]);
    expect(order).toEqual([
      '/session/status',
      '/permission',
      '/question',
      'markBusy',
      '/session/session-1/prompt_async?directory=%2Frepo',
    ]);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 310,
      data: { ok: true },
    });
  });

  it.each([
    [
      'busy status',
      { statuses: { 'session-1': { type: 'busy' } }, permissions: [], questions: [] },
    ],
    [
      'pending permission',
      {
        statuses: { 'session-1': { type: 'idle' } },
        permissions: [{ id: 'permission-1', sessionID: 'session-1' }],
        questions: [],
      },
    ],
    [
      'pending question',
      {
        statuses: { 'session-1': { type: 'idle' } },
        permissions: [],
        questions: [{ id: 'question-1', sessionID: 'session-1' }],
      },
    ],
  ])('skips interrupted recovery after detecting %s', async (_label, state) => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method !== 'GET') return Promise.resolve({ ok: true });
      if (path === '/session/status') return Promise.resolve(state.statuses);
      if (path === '/permission') return Promise.resolve(state.permissions);
      if (path === '/question') return Promise.resolve(state.questions);
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const markSessionBusy = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: { ...createCallbacks().sessionState, markSessionBusy } as never,
    });

    await proxy.handleRequest({
      ...makePayload(311, 'POST', '/session/session-1/prompt_async', {
        messageID: 'msg_recovery',
        parts: [],
      }),
      interruptedRecovery: true,
    });

    expect(markSessionBusy).not.toHaveBeenCalled();
    expect(serverRequest).toHaveBeenCalledTimes(3);
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 311,
      data: { skipped: true },
    });
  });

  it('fails closed when interrupted recovery state is malformed', async () => {
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method !== 'GET') return Promise.resolve({ ok: true });
      if (path === '/session/status') return Promise.resolve([]);
      return Promise.resolve([]);
    });
    const markSessionBusy = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: { ...createCallbacks().sessionState, markSessionBusy } as never,
    });

    await proxy.handleRequest({
      ...makePayload(312, 'POST', '/session/session-1/prompt_async', { parts: [] }),
      interruptedRecovery: true,
    });

    expect(markSessionBusy).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 312,
      error: 'Cannot safely resume interrupted session: malformed server state',
    });
  });

  it('authorizes a queued history check for its open session workspace', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1?directory=%2Frepo-a') {
        return { id: 'session-1', directory: '/repo-a' };
      }
      if (method === 'GET' && path === '/session/session-1/message?limit=200&directory=%2Frepo-a') {
        return { data: [], nextCursor: undefined };
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const beginQueuedMessageDispatchClaim = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-b',
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        isSessionInWorkspace: vi.fn(() => false),
      } as never,
      beginQueuedMessageDispatchClaim,
    });

    await proxy.handleRequest({
      ...makePayload(309, 'GET', '/session/session-1/message?limit=200', {
        messageID: 'message-1',
        workspaceDirectory: '/repo-a',
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 12 },
    });

    expect(beginQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      12,
      309,
      'message-1'
    );
    expect(serverRequest).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/session/session-1/message?limit=200&directory=%2Frepo-a',
      undefined,
      expect.objectContaining({ directory: '/repo-a' })
    );
    expect(callbacks.completeQueuedMessageDispatchClaim).not.toHaveBeenCalled();
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      12,
      309
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 309,
      data: { items: [], nextCursor: undefined },
    });
  });

  it('rejects a queued prompt whose dispatch lease is stale', async () => {
    const beginQueuedMessageDispatchClaim = vi.fn(() => Promise.resolve(false));
    const { proxy, callbacks } = createProxy({ beginQueuedMessageDispatchClaim });

    await proxy.handleRequest({
      ...makePayload(302, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-302',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 9 },
    });

    expect(beginQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      9,
      302,
      'message-302'
    );
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 302,
      error: 'Queued message dispatch lease is no longer current',
    });
  });

  it('revalidates a queued dispatch immediately before the server request', async () => {
    const serverRequest = vi.fn();
    const isQueuedMessageDispatchClaimCurrent = vi.fn(() => false);
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      isQueuedMessageDispatchClaimCurrent,
    });

    await proxy.handleRequest({
      ...makePayload(305, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-305',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 10 },
    });

    expect(isQueuedMessageDispatchClaimCurrent).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      10,
      305
    );
    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      10,
      305
    );
  });

  it('holds a queued dispatch claim through preparation and server admission', async () => {
    const persistence = {
      get: vi.fn(),
      set: vi.fn(() => Promise.resolve()),
      remove: vi.fn(() => Promise.resolve()),
    };
    const queue = new QueuedMessageStore(persistence);
    await queue.update([
      {
        id: 'queue-1',
        sessionId: 'session-1',
        text: 'first',
        ownerViewId: 'view-a',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
      {
        id: 'queue-2',
        sessionId: 'session-1',
        text: 'second',
        ownerViewId: 'view-b',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    const firstClaim = queue.claimDispatch('view-a', 'session-1', 'queue-1', allViewsEligible)!;
    const admission = deferred<boolean>();
    const serverResponse = deferred<unknown>();
    const serverRequest = vi.fn(() => serverResponse.promise);
    const confirmPromptAdmission = vi.fn(() => admission.promise);
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      confirmPromptAdmission,
      beginQueuedMessageDispatchClaim: (sessionId, itemId, lease, requestId, messageId) =>
        queue.beginDispatchAdmission('view-a', sessionId, itemId, lease, requestId, messageId),
      isQueuedMessageDispatchClaimCurrent: (sessionId, itemId, lease, requestId) =>
        queue.isDispatchAdmissionCurrent('view-a', sessionId, itemId, lease, requestId),
      completeQueuedMessageDispatchClaim: async (sessionId, itemId, lease, requestId) => {
        const persisted = queue.completeDispatchAdmission(
          'view-a',
          sessionId,
          itemId,
          lease,
          requestId
        );
        if (!persisted) return false;
        await persisted;
        return true;
      },
      releaseQueuedMessageDispatchClaim: (sessionId, itemId, lease, requestId) =>
        queue.releaseDispatchAdmission('view-a', sessionId, itemId, lease, requestId),
    });

    const firstDispatch = proxy.handleRequest({
      ...makePayload(303, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-303',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: firstClaim.lease },
    });
    await vi.waitFor(() => expect(confirmPromptAdmission).toHaveBeenCalledOnce());

    expect(queue.claimDispatch('view-b', 'session-1', 'queue-2', allViewsEligible)).toBeNull();
    admission.resolve(true);
    await vi.waitFor(() => expect(serverRequest).toHaveBeenCalledOnce());
    expect(queue.claimDispatch('view-b', 'session-1', 'queue-2', allViewsEligible)).toBeNull();

    serverResponse.resolve({ ok: true });
    await firstDispatch;
    expect(queue.list()?.map((message) => message.id)).toEqual(['queue-2']);
    expect(queue.claimDispatch('view-b', 'session-1', 'queue-2', allViewsEligible)).not.toBeNull();
  });

  it('persists accepted queue completion before restart can admit it again', async () => {
    const storage = new Map<string, unknown>();
    let rejectCompletionWrite = true;
    const persistence: Persistence = {
      get: <T>(key: string) => storage.get(key) as T | undefined,
      set: vi.fn((key: string, value: unknown) => {
        if (rejectCompletionWrite && Array.isArray(value) && value.length === 0) {
          rejectCompletionWrite = false;
          return Promise.reject(new Error('transient completion failure'));
        }
        storage.set(key, value);
        return Promise.resolve();
      }),
      remove: vi.fn(() => Promise.resolve()),
    };
    const queue = new QueuedMessageStore(persistence);
    await queue.update([
      {
        id: 'queue-1',
        messageId: 'message-1',
        sessionId: 'session-1',
        text: 'first',
        ownerViewId: 'view-a',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    const claim = queue.claimDispatch('view-a', 'session-1', 'queue-1', allViewsEligible)!;
    const serverRequest = vi.fn(() => Promise.resolve({ ok: true }));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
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
    });

    await proxy.handleRequest({
      ...makePayload(306, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-1',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: claim.lease },
    });

    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 306,
      data: { ok: true },
    });
    const restartedQueue = new QueuedMessageStore(persistence);
    expect(restartedQueue.list()).toEqual([]);
    expect(
      restartedQueue.claimDispatch('view-a', 'session-1', 'queue-1', allViewsEligible)
    ).toBeNull();
    expect(serverRequest).toHaveBeenCalledOnce();
  });

  it('reports exhausted completion persistence without resending accepted work', async () => {
    const serverRequest = vi.fn(() => Promise.resolve({ ok: true }));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      completeQueuedMessageDispatchClaim: vi.fn(() =>
        Promise.reject(new Error('Memento unavailable'))
      ),
    });

    await proxy.handleRequest({
      ...makePayload(307, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-307',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 11 },
    });

    expect(serverRequest).toHaveBeenCalledOnce();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 307,
      data: { ok: true },
    });
    expect(callbacks.releaseQueuedMessageDispatchClaim).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Accepted queued message could not be durably removed: Memento unavailable'
    );
  });

  it('releases a queued dispatch cancelled during preparation before calling the server', async () => {
    const admission = deferred<boolean>();
    const confirmPromptAdmission = vi.fn(() => admission.promise);
    const serverRequest = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      confirmPromptAdmission,
    });
    const operation = proxy.handleRequest({
      id: 304,
      cancelKey: 'queued-prompt',
      method: 'POST',
      path: '/session/session-1/prompt_async',
      body: { messageID: 'message-304', parts: [] },
      queuedMessageDispatch: { itemId: 'queue-1', lease: 6 },
    });
    await vi.waitFor(() => expect(confirmPromptAdmission).toHaveBeenCalledOnce());

    proxy.cancelRequest({ id: 304, cancelKey: 'queued-prompt' });
    await operation;

    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.isQueuedMessageDispatchClaimCurrent).not.toHaveBeenCalled();
    expect(callbacks.completeQueuedMessageDispatchClaim).not.toHaveBeenCalled();
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      6,
      304
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 304,
      error: 'API call aborted',
    });
  });

  it('cancels prompt admission before marking busy when generated dependencies are unignored', async () => {
    const serverRequest = vi.fn();
    const markSessionBusy = vi.fn();
    const confirmPromptAdmission = vi.fn(() => Promise.resolve(false));
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: { ...createCallbacks().sessionState, markSessionBusy } as never,
      confirmPromptAdmission,
    });

    await proxy.handleRequest({
      ...makePayload(301, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-301',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 4 },
    });

    expect(confirmPromptAdmission).toHaveBeenCalledWith('/repo');
    expect(markSessionBusy).not.toHaveBeenCalled();
    expect(serverRequest).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 301,
      error: 'Prompt cancelled because generated dependencies are not ignored by Git',
    });
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      4,
      301
    );
  });

  it('does not run generated dependency admission for non-prompt requests', async () => {
    const confirmPromptAdmission = vi.fn(() => Promise.resolve(true));
    const { proxy } = createProxy({ confirmPromptAdmission });

    await proxy.handleRequest(makePayload(302, 'GET', '/session'));

    expect(confirmPromptAdmission).not.toHaveBeenCalled();
  });

  it.each(['idle', 'busy', 'permission', 'question', 'admission-denied'])(
    'guards steering resume against authoritative %s state',
    async (scenario) => {
      const serverRequest = vi.fn(async (method: string, path: string) => {
        if (method === 'POST') return true;
        if (path === '/session/status')
          return scenario === 'busy' ? { 'session-1': { type: 'busy' } } : {};
        if (path === '/permission')
          return scenario === 'permission' ? [{ id: 'perm-1', sessionID: 'session-1' }] : [];
        if (path === '/question')
          return scenario === 'question' ? [{ id: 'question-1', sessionID: 'session-1' }] : [];
        return undefined;
      });
      const confirmPromptAdmission = vi.fn(async () => scenario !== 'admission-denied');
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        confirmPromptAdmission,
      });
      await proxy.handleRequest(makePayload(303, 'POST', '/session/session-1/resume-steering'));
      expect(serverRequest.mock.calls.some(([method]) => method === 'POST')).toBe(
        scenario === 'idle'
      );
      if (scenario === 'idle')
        expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 303, data: true });
      else if (scenario !== 'admission-denied')
        expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, { id: 303, data: false });
      else
        expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
          id: 303,
          error: 'Resume cancelled because generated dependencies are not ignored by Git',
        });
    }
  );

  it('extracts the session id from a prompt_async path', async () => {
    const markSessionBusy = vi.fn();
    const { proxy } = createProxy({
      sessionState: { ...createCallbacks().sessionState, markSessionBusy } as never,
    });

    await proxy.handleRequest(
      makePayload(31, 'POST', '/session/01J6XQT8HM2N1V9K6Q3B7Y4C0P/prompt_async')
    );

    expect(markSessionBusy).toHaveBeenCalledWith('01J6XQT8HM2N1V9K6Q3B7Y4C0P');
  });

  it('reconciles a failed prompt against authoritative session status', async () => {
    const attempt = { sessionID: 'session-1', id: 17 };
    const serverRequest = vi.fn((method: string, path: string) => {
      if (method === 'POST') return Promise.reject(new Error('prompt rejected'));
      if (path === '/session/status') return Promise.resolve({});
      return Promise.resolve(undefined);
    });
    const markSessionBusy = vi.fn(() => attempt);
    const reconcilePromptFailure = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        markSessionBusy,
        reconcilePromptFailure,
      } as never,
    });

    await proxy.handleRequest({
      ...makePayload(32, 'POST', '/session/session-1/prompt_async', {
        messageID: 'message-32',
        parts: [],
      }),
      queuedMessageDispatch: { itemId: 'queue-1', lease: 7 },
    });

    expect(serverRequest.mock.calls).toEqual([
      [
        'POST',
        '/session/session-1/prompt_async',
        {
          messageID: 'message-32',
          parts: [],
          system: expect.stringContaining('folder selected for this session'),
        },
        withSignal(),
      ],
      ['GET', '/session/status', undefined, { directory: '/repo' }],
    ]);
    expect(reconcilePromptFailure).toHaveBeenCalledWith(attempt, undefined);
    expect(callbacks.releaseQueuedMessageDispatchClaim).toHaveBeenCalledWith(
      'session-1',
      'queue-1',
      7,
      32
    );
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 32,
      error: 'prompt rejected',
    });
  });

  it('immediately rolls back known pre-admission prompt failures', async () => {
    const attempt = { sessionID: 'session-1', id: 18 };
    const serverRequest = vi.fn(() => Promise.reject(new Error('422 Invalid prompt body')));
    const reconcilePromptFailure = vi.fn();
    const deferPromptFailure = vi.fn();
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        markSessionBusy: vi.fn(() => attempt),
        deferPromptFailure,
        reconcilePromptFailure,
      } as never,
    });

    await proxy.handleRequest(makePayload(33, 'POST', '/session/session-1/prompt_async'));

    expect(serverRequest).toHaveBeenCalledOnce();
    expect(reconcilePromptFailure).toHaveBeenCalledWith(attempt, undefined);
    expect(deferPromptFailure).not.toHaveBeenCalled();
  });

  it('defers rollback when prompt and restart-time status reconciliation both fail', async () => {
    const attempt = { sessionID: 'session-1', id: 19 };
    const serverRequest = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('OpenCode server is restarting'));
    const reconcilePromptFailure = vi.fn();
    const deferPromptFailure = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: {
        ...createCallbacks().sessionState,
        markSessionBusy: vi.fn(() => attempt),
        deferPromptFailure,
        reconcilePromptFailure,
      } as never,
    });

    await proxy.handleRequest(makePayload(34, 'POST', '/session/session-1/prompt_async'));

    expect(serverRequest.mock.calls).toEqual([
      ['POST', '/session/session-1/prompt_async', undefined, withSignal()],
      ['GET', '/session/status', undefined, { directory: '/repo' }],
    ]);
    expect(deferPromptFailure).toHaveBeenCalledWith(attempt);
    expect(reconcilePromptFailure).not.toHaveBeenCalled();
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(1, {
      id: 34,
      error: 'fetch failed',
    });
  });

  it('does not optimistically mark busy for non-prompt requests', async () => {
    const markSessionBusy = vi.fn();
    const { proxy } = createProxy({
      sessionState: { ...createCallbacks().sessionState, markSessionBusy } as never,
    });

    await proxy.handleRequest(makePayload(35, 'POST', '/session/session-1/abort'));

    expect(markSessionBusy).not.toHaveBeenCalled();
  });

  it('reads and updates native v2 permission rules without adding a shadowed v1 key', async () => {
    let raw = JSON.stringify({
      permissions: [{ action: 'shell', resource: '*', effect: 'ask' }],
      agents: { review: { model: 'openai/model#high' } },
    });
    mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath !== '/repo/opencode.json') throw { code: 'FileNotFound' };
      return new TextEncoder().encode(raw);
    });
    mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 3, type: 0, ctime: 1 });
    mocks.vscode.workspace.fs.writeFile.mockImplementation(
      async (_uri: { fsPath: string }, encoded: Uint8Array) => {
        raw = new TextDecoder().decode(encoded);
      }
    );
    const { proxy, callbacks } = createProxy();
    await proxy.handleRequest(makePayload(403, 'GET', '/varro/opencode-config/permissions'));
    expect(callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        id: 403,
        data: expect.objectContaining({
          projectRules: [{ permission: 'bash', pattern: '*', action: 'ask' }],
        }),
      })
    );
    await proxy.handleRequest(
      makePayload(404, 'POST', '/varro/opencode-config/permissions', {
        rules: [
          { permission: '*', pattern: '*', action: 'ask' },
          { permission: 'bash', pattern: 'npm test', action: 'allow' },
        ],
      })
    );
    expect(JSON.parse(raw)).toMatchObject({
      permissions: [
        { action: '*', resource: '*', effect: 'ask' },
        { action: 'shell', resource: 'npm test', effect: 'allow' },
      ],
      agents: { review: { model: 'openai/model#high' } },
    });
    expect(JSON.parse(raw).permission).toBeUndefined();
  });

  it.each([false, true])(
    'writes v2 model routing after inherited .opencode configs (local=%s)',
    async (local) => {
      const files = new Map([
        ['/opencode.json', JSON.stringify({ agents: { review: { model: 'openai/ancestor' } } })],
        ['/repo/opencode.json', JSON.stringify({ agents: { review: { model: 'openai/direct' } } })],
        [
          '/.opencode/opencode.json',
          JSON.stringify({ agents: { review: { model: 'openai/hidden' } } }),
        ],
      ]);
      const target = '/repo/.opencode/opencode.json';
      if (local)
        files.set(
          target,
          JSON.stringify({
            agents: { review: { model: 'openai/local', system: 'Keep this prompt' } },
          })
        );
      const original = new Map(files);
      mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
        const raw = files.get(uri.fsPath);
        if (raw === undefined) throw { code: 'FileNotFound' };
        return new TextEncoder().encode(raw);
      });
      mocks.vscode.workspace.fs.stat.mockImplementation(async (uri: { fsPath: string }) => {
        const raw = files.get(uri.fsPath);
        if (raw === undefined) throw { code: 'FileNotFound' };
        return { mtime: 1, size: raw.length, type: 0, ctime: 1 };
      });
      mocks.vscode.workspace.fs.writeFile.mockImplementation(
        async (uri: { fsPath: string }, encoded: Uint8Array) => {
          files.set(uri.fsPath, new TextDecoder().decode(encoded));
        }
      );
      const { proxy, callbacks } = createProxy({
        server: { ...createCallbacks().server, apiVersion: 2 },
      });
      await proxy.handleRequest(makePayload(403, 'GET', '/varro/opencode-config'));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(
        1,
        expect.objectContaining({
          id: 403,
          data: expect.objectContaining({
            agentModels: { review: { providerID: 'openai', modelID: local ? 'local' : 'hidden' } },
          }),
        })
      );
      await proxy.handleRequest(
        makePayload(404, 'POST', '/varro/opencode-config/model-routing', {
          target: 'agent',
          agentName: 'review',
          providerID: 'openai',
          modelID: 'new',
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(
        1,
        expect.objectContaining({
          id: 404,
          data: expect.objectContaining({
            agentModels: { review: { providerID: 'openai', modelID: 'new' } },
          }),
        })
      );
      const written = JSON.parse(files.get(target)!);
      expect(written.agents.review.model).toBe('openai/new');
      if (local) expect(written.agents.review.system).toBe('Keep this prompt');
      for (const [path, raw] of original) if (path !== target) expect(files.get(path)).toBe(raw);
      if (!local)
        expect(mocks.vscode.workspace.fs.createDirectory).toHaveBeenCalledWith(
          expect.objectContaining({ fsPath: '/repo/.opencode' })
        );
    }
  );

  it('updates model routing in the existing native v2 agent map', async () => {
    let raw = JSON.stringify({
      agents: {
        review: { model: { providerID: 'openai', model: 'old' }, system: 'Keep this prompt' },
      },
    });
    mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath !== '/repo/opencode.json') throw { code: 'FileNotFound' };
      return new TextEncoder().encode(raw);
    });
    mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 3, type: 0, ctime: 1 });
    mocks.vscode.workspace.fs.writeFile.mockImplementation(
      async (_uri: { fsPath: string }, encoded: Uint8Array) => {
        raw = new TextDecoder().decode(encoded);
      }
    );
    const { proxy } = createProxy({ server: { ...createCallbacks().server, apiVersion: 2 } });
    await proxy.handleRequest(
      makePayload(405, 'POST', '/varro/opencode-config/model-routing', {
        target: 'agent',
        agentName: 'review',
        providerID: 'openai',
        modelID: 'new',
      })
    );
    await proxy.handleRequest(
      makePayload(406, 'POST', '/varro/opencode-config/model-routing', {
        target: 'small_model',
        providerID: 'openai',
        modelID: 'small',
      })
    );
    expect(JSON.parse(raw)).toMatchObject({
      agents: {
        review: { model: 'openai/new', system: 'Keep this prompt' },
        title: { model: 'openai/small' },
      },
    });
    expect(JSON.parse(raw).agent).toBeUndefined();
    expect(JSON.parse(raw).small_model).toBeUndefined();
  });

  it.each([
    {
      version: 1,
      config: { small_model: 'p/small', agents: { title: { model: 'p/title' } } },
      old: 'small',
      assigned: { small_model: 'p/new', agents: { title: { model: 'p/title' } } },
      cleared: { agents: { title: { model: 'p/title' } } },
    },
    {
      version: 2,
      config: { small_model: 'p/small', agents: { title: { model: 'p/title' } } },
      old: 'title',
      assigned: { small_model: 'p/small', agents: { title: { model: 'p/new' } } },
      cleared: { small_model: 'p/small', agents: { title: {} } },
    },
    {
      version: 2,
      config: { small_model: 'p/small' },
      old: 'small',
      assigned: { small_model: 'p/new' },
      cleared: {},
    },
    {
      version: 2,
      config: { agent: { title: { model: 'p/title', prompt: 'Keep' } } },
      old: 'title',
      assigned: { agent: { title: { model: 'p/new', prompt: 'Keep' } } },
      cleared: { agent: { title: { prompt: 'Keep' } } },
    },
    {
      version: 2,
      config: {},
      old: null,
      assigned: { agents: { title: { model: 'p/new' } } },
      cleared: {},
    },
  ] as const)(
    'reads, assigns, and clears the model on V$version with $config',
    async ({ version, config, old, assigned, cleared }) => {
      const schema = { $schema: 'https://opencode.ai/config.json' };
      let raw = JSON.stringify({ ...schema, ...config });
      mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
        if (uri.fsPath !== '/repo/opencode.json') throw { code: 'FileNotFound' };
        return new TextEncoder().encode(raw);
      });
      mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 3, type: 0, ctime: 1 });
      mocks.vscode.workspace.fs.writeFile.mockImplementation(async (_uri, bytes) => {
        raw = new TextDecoder().decode(bytes);
      });
      const { proxy, callbacks } = createProxy({
        server: { ...createCallbacks().server, apiVersion: version },
      });
      await proxy.handleRequest(makePayload(405, 'GET', '/varro/opencode-config'));
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 405,
        data: expect.objectContaining({ smallModel: old && { providerID: 'p', modelID: old } }),
      });
      const body = { target: 'small_model', providerID: 'p', modelID: 'new' };
      await proxy.handleRequest(
        makePayload(406, 'POST', '/varro/opencode-config/model-routing', body)
      );
      expect(JSON.parse(raw)).toEqual({ ...schema, ...assigned });
      await proxy.handleRequest(
        makePayload(407, 'POST', '/varro/opencode-config/model-routing', { ...body, unset: true })
      );
      expect(JSON.parse(raw)).toEqual({ ...schema, ...cleared });
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 407,
        data: expect.objectContaining({ smallModel: null, agentModels: {} }),
      });
    }
  );

  it.each([
    {
      target: 'small_model',
      config: { small_model: 'openai/small', agents: { build: { system: 'Keep this prompt' } } },
      expected: { agents: { build: { system: 'Keep this prompt' } } },
    },
    {
      target: 'agent',
      config: {
        agent: { review: { model: 'openai/small', prompt: 'Keep review' } },
        agents: { build: { system: 'Keep this prompt' } },
      },
      expected: {
        agent: { review: { prompt: 'Keep review' } },
        agents: { build: { system: 'Keep this prompt' } },
      },
    },
    {
      target: 'small_model',
      config: {
        agents: { title: { model: 'openai/small' } },
        agent: { build: { prompt: 'Keep' } },
      },
      expected: { agent: { build: { prompt: 'Keep' } } },
    },
  ])(
    'unsets $target from its original property in mixed-format model routing',
    async ({ target, config, expected }) => {
      let raw = JSON.stringify(config);
      mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
        if (uri.fsPath !== '/repo/opencode.json') throw { code: 'FileNotFound' };
        return new TextEncoder().encode(raw);
      });
      mocks.vscode.workspace.fs.stat.mockResolvedValue({ mtime: 1, size: 3, type: 0, ctime: 1 });
      mocks.vscode.workspace.fs.writeFile.mockImplementation(async (_uri, encoded) => {
        raw = new TextDecoder().decode(encoded);
      });
      const { proxy, callbacks } = createProxy({
        server: { ...createCallbacks().server, apiVersion: 2 },
      });
      await proxy.handleRequest(
        makePayload(407, 'POST', '/varro/opencode-config/model-routing', {
          target,
          agentName: 'review',
          providerID: 'openai',
          modelID: 'small',
          unset: true,
        })
      );
      expect(callbacks.postApiResponse).toHaveBeenLastCalledWith(1, {
        id: 407,
        data: expect.objectContaining({ smallModel: null, agentModels: {} }),
      });
      expect(JSON.parse(raw)).toEqual(expected);
    }
  );

  it('serializes concurrent project model routing updates across proxy instances', async () => {
    let raw = '{}\n';
    let synchronizedReads = 0;
    const initialReads = deferred<void>();
    mocks.vscode.workspace.fs.readFile.mockImplementation(async (uri: { fsPath: string }) => {
      if (uri.fsPath !== '/repo/opencode.json') throw { code: 'FileNotFound' };
      const snapshot = raw;
      if (synchronizedReads < 2) {
        synchronizedReads += 1;
        if (synchronizedReads === 2) initialReads.resolve();
        await initialReads.promise;
      }
      return new TextEncoder().encode(snapshot);
    });
    mocks.vscode.workspace.fs.stat.mockResolvedValue({
      mtime: 1,
      size: 3,
      type: 0,
      ctime: 1,
    });
    mocks.vscode.workspace.fs.writeFile.mockImplementation(
      async (_uri: { fsPath: string }, encoded: Uint8Array) => {
        raw = new TextDecoder().decode(encoded);
      }
    );
    const first = createProxy();
    const second = createProxy();

    await Promise.all([
      first.proxy.handleRequest(
        makePayload(401, 'POST', '/varro/opencode-config/model-routing', {
          target: 'small_model',
          providerID: 'openai',
          modelID: 'gpt-5-mini',
        })
      ),
      second.proxy.handleRequest(
        makePayload(402, 'POST', '/varro/opencode-config/model-routing', {
          target: 'agent',
          agentName: 'review',
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
        })
      ),
    ]);

    expect(JSON.parse(raw)).toEqual({
      $schema: 'https://opencode.ai/config.json',
      small_model: 'openai/gpt-5-mini',
      agent: { review: { model: 'anthropic/claude-sonnet-4' } },
    });
    expect(mocks.vscode.workspace.fs.writeFile).toHaveBeenCalledTimes(2);
    expect(first.callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 401, data: expect.any(Object) })
    );
    expect(second.callbacks.postApiResponse).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ id: 402, data: expect.any(Object) })
    );
  });
});

describe('RestProxy session owning root', () => {
  it('assigns a nested open root to itself even when a parent catalog contains it', () => {
    const roots = ['/repo', '/repo/sub'];
    const base = createCallbacks().contextProvider;
    const { proxy } = createProxy({
      getSessionHistoryScope: () => 'descendants',
      contextProvider: {
        ...base,
        context: {
          ...base.context,
          workspaceFolders: roots.map((path) => ({ name: path, path })),
        },
        getOpenWorkspaceRoot: vi.fn((path: string) => (roots.includes(path) ? path : null)),
      },
    });

    // `/repo`'s descendants catalog admits both sessions.
    expect(proxy.isSessionCatalogEventAuthorized('nested-root', '/repo/sub')).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('nested-folder', '/repo/other')).toBe(true);

    expect(proxy.getAuthorizedSessionOwningRoot('nested-root')).toBe('/repo/sub');
    expect(proxy.getAuthorizedSessionOwningRoot('nested-folder')).toBe('/repo');
    proxy.dispose();
  });
});
