/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These tests deliberately model malformed permission events and inspect controlled provider internals. */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { PermissionRule, Session } from '../shared/opencode-types';
import { HELD_BEFORE_ADMISSION } from '../shared/opencode-endpoints';
import { getSessionPermissionRulesForMode } from '../shared/permission-rules';
import { asRecord } from '../shared/type-utils';
import type { PermissionMode } from '../shared/protocol';
import { readMaximumTestedOpenCodeVersion } from './extension-manifest';
import {
  attachTestView,
  createContextProvider,
  createServer,
  createSidebarProviderInstance,
  getServerListener,
  getStatusBarItem,
  getVscodeMock,
  waitFor,
} from './sidebar-provider.test-support';

const PROJECT_ROOT = '/repo';
const PROJECT_SESSION_DIRECTORY = '/worktrees/feature';
const projectAttentionCases = [
  {
    kind: 'permission',
    event: {
      type: 'permission.asked',
      properties: {
        id: 'project-permission',
        sessionID: 'project-session',
        permission: 'bash',
        title: 'Run command',
        always: [],
      },
    },
    replyPath: '/permission/project-permission/reply',
    replyBody: { reply: 'once' },
  },
  {
    kind: 'question',
    event: {
      type: 'question.asked',
      properties: {
        id: 'project-question',
        sessionID: 'project-session',
        questions: [],
      },
    },
    replyPath: '/question/project-question/reply',
    replyBody: { answers: [['Yes']] },
  },
] as const;

function embeddedPermission() {
  return {
    id: 'perm-1',
    sessionID: 'session-1',
    permission: 'bash',
    title: 'Run Bash command',
    tool: { messageID: 'msg-1', callID: 'call-1' },
  };
}

async function createProviderWithEmbeddedPermission() {
  const { provider } = await createSidebarProviderInstance({
    server: createServer({ request: undefined as never }),
  });
  const { posted, view } = attachTestView(provider);
  const providerState = provider as unknown as {
    view: typeof view;
    blockingRequestsForWebview: Array<{
      id: string;
      sessionID: string;
      kind: 'permission' | 'question';
      props: Record<string, unknown>;
    }>;
    sessionState: { handleServerEvent(event: unknown): void };
  };
  providerState.blockingRequestsForWebview = [
    { id: 'perm-1', sessionID: 'session-1', kind: 'permission', props: embeddedPermission() },
  ];
  // These tests start from a view whose HTML already embedded the recovered request.
  (
    provider as unknown as { webviewSession: { embeddedBlockingRequests: unknown[] } }
  ).webviewSession.embeddedBlockingRequests = providerState.blockingRequestsForWebview;
  return { provider, posted, providerState };
}

function lastPermissionAutomationLease(posted: unknown[]) {
  return posted
    .filter(
      (message): message is { type: 'permission-automation/update'; payload: { lease: number } } =>
        (message as { type?: string }).type === 'permission-automation/update'
    )
    .at(-1)?.payload.lease;
}

async function createProjectAttentionHarness() {
  const values = new Map<string, unknown>([
    ['varro.sessionHistoryScopes', { 'project:project-1': 'project' }],
    ['varro.sessionHistoryScopeProjects', { [PROJECT_ROOT]: 'project:project-1' }],
  ]);
  const workspaceState = {
    get: vi.fn((key: string, fallback?: unknown) => values.get(key) ?? fallback),
    update: vi.fn(() => Promise.resolve()),
  };
  const contextProvider = createContextProvider();
  contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
    path === PROJECT_ROOT ? PROJECT_ROOT : null
  );
  const server = createServer({
    request: vi.fn(async (method: string, path: string, _body?: unknown, options?: unknown) => {
      if (path === '/project/current') {
        return { id: 'project-1', worktree: PROJECT_ROOT, vcs: 'git' };
      }
      if (method === 'GET' && (path === '/permission' || path === '/question')) {
        const directory = (options as { directory?: string } | undefined)?.directory;
        const kind = path === '/permission' ? 'permission' : 'question';
        const pending = projectAttentionCases.find((entry) => entry.kind === kind)!;
        return directory === PROJECT_SESSION_DIRECTORY ? [pending.event.properties] : [];
      }
      const url = new URL(path, 'http://localhost');
      if (
        url.pathname === '/session' &&
        url.searchParams.get('limit') === '1000000' &&
        url.searchParams.get('scope') === 'project'
      ) {
        return [
          {
            id: 'project-session',
            projectID: 'project-1',
            directory: PROJECT_SESSION_DIRECTORY,
            title: 'Project session',
          },
        ];
      }
      if (method === 'GET' && url.pathname === '/session/project-session') {
        const directory = (options as { directory?: string } | undefined)?.directory;
        if (directory !== PROJECT_SESSION_DIRECTORY) throw new Error('404 Session not found');
        return {
          id: 'project-session',
          projectID: 'project-1',
          directory: PROJECT_SESSION_DIRECTORY,
          title: 'Project session',
        };
      }
      if (
        method === 'POST' &&
        (path === '/permission/project-permission/reply' ||
          path === '/question/project-question/reply')
      ) {
        return true;
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }),
  });
  const { provider } = await createSidebarProviderInstance({
    contextProvider,
    server,
    workspaceState: workspaceState as never,
  });
  const { posted } = attachTestView(provider);
  await provider.handleMessage({ type: 'ready' });
  await provider.handleMessage({
    type: 'api/request',
    payload: { id: 300, method: 'GET', path: '/session' },
  });
  const eventHandler = server.on.mock.calls.find(([event]) => event === 'event')?.[1] as
    | ((event: unknown) => void)
    | undefined;
  if (!eventHandler) throw new Error('Expected the server event bridge to be attached');
  return { eventHandler, posted, provider, server };
}

/**
 * Opens `/repo` and moves `moved-session` (plus `laterMoves`) into worktrees under it.
 * `children` are subagent sessions the server reports under their parent, in the moved
 * conversation's worktree unless a directory is given.
 */
async function createMovedConversationHarness(
  options: {
    laterMoves?: readonly string[];
    roots?: readonly string[];
    workspacePath?: string;
    children?: Readonly<
      Record<
        string,
        {
          parentID: string;
          directory?: string;
          metadata?: Record<string, unknown>;
          /** Answers canonical reads with another session's record. */
          malformed?: boolean;
          /** Holds canonical reads until it settles. */
          gate?: Promise<void>;
        }
      >
    >;
  } = {}
) {
  let canonicalLookupError: Error | undefined;
  const worktreeFor = (sessionID: string) => `/repo/.worktrees/${sessionID}`;
  const worktree = worktreeFor('moved-session');
  let pendingQuestions: unknown[] = [];
  const permission = {
    id: 'moved-permission',
    sessionID: 'moved-session',
    permission: 'external_directory',
    title: 'Access external directory',
    always: [],
  };
  let pending: unknown[] = [permission];
  const roots = options.roots ?? ['/repo'];
  const contextProvider = createContextProvider();
  contextProvider.context.workspaceFolders = roots.map((path) => ({ name: path, path }));
  if (options.workspacePath) contextProvider.context.workspacePath = options.workspacePath;
  contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
    roots.includes(path) ? path : null
  );
  const server = createServer({
    request: vi.fn(
      async (method: string, path: string, _body?: unknown, requestOptions?: unknown) => {
        const directory = (requestOptions as { directory?: string } | undefined)?.directory;
        const sessionMatch = path.match(/^\/session\/([^/?]+)(?:\?.*)?$/);
        if (method === 'GET' && sessionMatch) {
          if (canonicalLookupError) throw canonicalLookupError;
          const sessionID = decodeURIComponent(sessionMatch[1]!);
          const child = options.children?.[sessionID];
          await child?.gate;
          const session = {
            id: child?.malformed ? 'unrelated-session' : sessionID,
            directory: child ? (child.directory ?? worktree) : worktreeFor(sessionID),
            projectID: 'project-1',
            title: child ? 'Subagent' : 'Moved chat',
            version: '2',
            time: { created: 1, updated: 2 },
          };
          return child
            ? { ...session, parentID: child.parentID, metadata: child.metadata ?? {} }
            : session;
        }
        if (method === 'GET' && path === '/permission')
          return directory === worktree ? pending : [];
        if (method === 'GET' && path === '/question')
          return directory === worktree ? pendingQuestions : [];
        return [];
      }
    ),
  });
  const { provider } = await createSidebarProviderInstance({ contextProvider, server });
  const { posted } = attachTestView(provider);
  await provider.handleMessage({ type: 'ready' });
  const lease = lastPermissionAutomationLease(posted);
  if (lease === undefined) throw new Error('Expected a permission automation lease');
  const providerState = provider as unknown as {
    sessionState: { handleServerEvent(event: unknown): void };
  };
  for (const sessionID of ['moved-session', ...(options.laterMoves ?? [])]) {
    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: sessionID, directory: '/repo', projectID: 'project-1' } },
    });
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.next.moved',
        workspaceDirectory: '/repo',
        properties: { sessionID, location: { directory: worktreeFor(sessionID) } },
      },
    });
    await waitFor(() =>
      expect(posted).toContainEqual({
        type: 'session/transferred',
        payload: { sessionId: sessionID, directory: worktreeFor(sessionID), available: true },
      })
    );
  }
  const eventHandler = server.on.mock.calls.find(([event]) => event === 'event')?.[1] as
    | ((event: unknown) => void)
    | undefined;
  if (!eventHandler) throw new Error('Expected the server event bridge to be attached');
  return {
    eventHandler,
    lease,
    permission,
    posted,
    provider,
    server,
    worktree,
    setPending: (requests: unknown[]) => {
      pending = requests;
    },
    setPendingQuestions: (requests: unknown[]) => {
      pendingQuestions = requests;
    },
    failCanonicalLookups: (error: Error | undefined) => {
      canonicalLookupError = error;
    },
    invalidateCatalogs: () => {
      const { endpoints } = provider as unknown as {
        endpoints: Set<{ restProxy: { invalidateSessionCatalog(): void } }>;
      };
      for (const endpoint of endpoints) endpoint.restProxy.invalidateSessionCatalog();
    },
  };
}
describe('External session permissions', () => {
  type SessionResponse = Pick<Session, 'id' | 'directory' | 'metadata' | 'permission'>;

  function deferredResponse() {
    let resolve!: (value: SessionResponse) => void;
    const promise = new Promise<SessionResponse>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function setup(setting?: PermissionMode | 'inherit', apiVersion: 1 | 2 = 2) {
    const config = getVscodeMock().workspace.getConfiguration('varro');
    await config.update('permissions.externalMode', setting);
    const root = { id: 'handoff', directory: '/repo', metadata: { plugin: 'handoff' } };
    const read = vi.fn(async (): Promise<SessionResponse> => root);
    const patch = vi.fn(async (body: unknown): Promise<SessionResponse> => ({
      ...root,
      ...asRecord(body),
    }));
    const request = async (method: string, path: string, body?: unknown) => {
      if (path !== '/session/handoff') return [];
      if (method === 'GET') return read();
      if (method === 'PATCH') return patch(body);
      throw new Error(`Unexpected request: ${method} ${path}`);
    };
    const server = createServer({ apiVersion, request: vi.fn(request) });
    const { provider } = await createSidebarProviderInstance({ server });
    onTestFinished(() => provider.dispose());
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const emit = server.on.mock.calls.find(([event]) => event === 'event')?.[1] as
      | ((event: unknown) => void)
      | undefined;
    if (!emit) throw new Error('Missing server event listener');
    const initialize = vi.spyOn(
      provider as unknown as { initializeExternalPermissionMode(): Promise<void> },
      'initializeExternalPermissionMode'
    );
    const create = async (info: Record<string, unknown> = root) => {
      const start = initialize.mock.calls.length;
      emit({ type: 'session.created', properties: { info } });
      await Promise.all(initialize.mock.results.slice(start).map((result) => result.value));
    };
    const select = (sessionId: string | null) =>
      provider.handleMessage({
        type: 'commands/state',
        payload: { sessionId, canAbort: false, canSwitchSessions: true, model: null },
      });
    return { config, root, posted, read, patch, server, emit, create, select, provider, request };
  }

  it('uses OpenCode policy in Default mode and ignores ordinary history updates', async () => {
    const { create, config, emit, root, read, patch, select } = await setup('default');
    await config.update('permissions.defaultMode', 'full');
    emit({
      type: 'session.updated',
      properties: {
        info: { id: 'source', directory: '/repo', metadata: { varro: { permissionMode: 'full' } } },
      },
    });
    await select('source');
    await create();
    await config.update('permissions.externalMode', 'auto');
    emit({ type: 'session.updated', properties: { info: root } });
    emit({ type: 'session.created', properties: { info: root }, sequenceOnly: true });
    expect(read).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it('applies explicit Full access even when the configured default is OpenCode policy', async () => {
    const { create, config, patch, posted } = await setup('full');
    await config.update('permissions.defaultMode', 'default');
    await create();
    expect(patch).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: getSessionPermissionRulesForMode('full', 'update'),
      })
    );
    expect(posted).toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { handoff: 'full' } },
    });
  });

  it.each([1, 2] as const)(
    'installs Auto once and publishes it after confirmation on V%i',
    async (version) => {
      const { create, emit, root, patch, server, posted } = await setup('auto', version);
      const confirmation = deferredResponse();
      patch.mockReturnValueOnce(confirmation.promise);
      const creating = create();
      await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
      const permission = getSessionPermissionRulesForMode('auto', 'update');
      const metadata = {
        plugin: 'handoff',
        varro: {
          schemaVersion: 1,
          permissionMode: 'auto',
          permissionRulesStart: { sessionID: root.id, index: permission.length },
        },
      };
      expect(server.request).toHaveBeenCalledWith(
        'PATCH',
        '/session/handoff',
        { permission, metadata },
        { directory: '/repo' }
      );
      const confirmed = { type: 'permission-modes/sync', payload: { modes: { handoff: 'auto' } } };
      emit({
        type: 'permission.asked',
        properties: { ...embeddedPermission(), sessionID: root.id },
      });
      expect(posted).not.toContainEqual(confirmed);
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: 'server/event',
          payload: expect.objectContaining({ type: 'permission.asked' }),
        })
      );
      confirmation.resolve({ ...root, permission, metadata });
      await creating;
      expect(posted).toContainEqual(confirmed);
      await create();
      expect(patch).toHaveBeenCalledTimes(1);
    }
  );

  it('inherits the current chat mode through ancestry by default, before a tab change', async () => {
    const { create, emit, patch, select, read, root } = await setup();
    emit({
      type: 'session.updated',
      properties: {
        info: {
          id: 'source',
          directory: '/repo',
          metadata: { varro: { permissionMode: 'full' } },
        },
      },
    });
    emit({
      type: 'session.updated',
      properties: {
        info: {
          id: 'child',
          directory: '/repo',
          parentID: 'source',
        },
      },
    });
    await select('child');
    const lookup = deferredResponse();
    read.mockReturnValueOnce(lookup.promise);
    const creating = create();
    await select(null);
    lookup.resolve(root);
    await creating;
    expect(patch).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: getSessionPermissionRulesForMode('full', 'update'),
      })
    );
  });

  it('uses the configured default only without a current chat', async () => {
    const { create, config, emit, patch, select } = await setup('inherit');
    await config.update('permissions.defaultMode', 'full');
    emit({
      type: 'session.updated',
      properties: {
        info: {
          id: 'source',
          directory: '/repo',
          metadata: { varro: { permissionMode: 'default' } },
        },
      },
    });
    await select('source');
    await create();
    expect(patch).not.toHaveBeenCalled();
    await select(null);
    await create();
    expect(patch).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: getSessionPermissionRulesForMode('full', 'update'),
      })
    );
  });

  it('skips Varro chats, helpers, children, other workspaces and existing selections', async () => {
    const { create, emit, root, patch, server } = await setup('auto');
    server.request.mockClear();
    await create({ ...root, id: 'varro', metadata: { varro: { workspaceScope: 'folder' } } });
    await create({ ...root, id: 'helper', metadata: { varroInternal: 'permission-judge' } });
    await create({ ...root, id: 'child', parentID: 'parent' });
    await create({ ...root, id: 'unrelated', directory: '/other' });
    const selected = { ...root, id: 'selected' };
    emit({
      type: 'session.updated',
      properties: {
        info: {
          ...selected,
          metadata: { varro: { permissionMode: 'default' } },
        },
      },
    });
    await create(selected);
    const paths = server.request.mock.calls.map(([, path]) => String(path));
    expect(paths.filter((path) => path.startsWith('/session/'))).toEqual([]);

    // The same event for a plain session of this workspace installs the rules.
    await create();
    expect(patch).toHaveBeenCalledOnce();
  });

  it('checks the canonical record before changing a session with a partial creation event', async () => {
    const { create, read, patch, root } = await setup('auto');
    for (const fields of [
      { id: 'different' },
      { directory: '/elsewhere' },
      { parentID: 'parent' },
      { fork: { sessionID: 'source' } },
      { metadata: { varro: { workspaceScope: 'folder' } } },
      { permission: [{ permission: 'bash', pattern: '*', action: 'deny' as const }] },
      { metadata: { varro: { permissionMode: 'default' } } },
    ]) {
      read.mockResolvedValueOnce({ ...root, ...fields });
      await create();
    }
    expect(read).toHaveBeenCalledTimes(7);
    expect(patch).not.toHaveBeenCalled();
  });

  it('respects switching to OpenCode policy while verification is in flight', async () => {
    const { create, read, root, patch, config } = await setup('auto');
    const lookup = deferredResponse();
    read.mockReturnValueOnce(lookup.promise);
    const creating = create();
    await config.update('permissions.externalMode', 'default');
    lookup.resolve(root);
    await creating;
    expect(read).toHaveBeenCalledOnce();
    expect(patch).not.toHaveBeenCalled();
  });

  it('keeps an explicit selection that arrives during the external session read', async () => {
    const { create, read, root, emit, patch } = await setup('auto');
    const lookup = deferredResponse();
    read.mockReturnValueOnce(lookup.promise);
    const creating = create();
    emit({
      type: 'session.updated',
      properties: { info: { ...root, metadata: { varro: { permissionMode: 'default' } } } },
    });
    lookup.resolve(root);
    await creating;
    expect(patch).not.toHaveBeenCalled();
  });

  it('leaves an unmarked V1 fork to the Varro view that created it', async () => {
    const { create, emit, root, server, provider, read, patch, request } = await setup('auto', 1);
    const fork = deferredResponse();
    const source = { id: 'source', directory: root.directory };
    emit({ type: 'session.updated', properties: { info: source } });
    const forkRequest = vi.fn(() => fork.promise);
    server.request.mockImplementation((method: string, path: string, body?: unknown) => {
      const pathname = new URL(path, 'http://localhost').pathname;
      if (method === 'POST' && pathname === '/session/source/fork') return forkRequest();
      if (method === 'GET' && pathname === '/session/source') return Promise.resolve(source);
      if (method === 'PATCH' && pathname === '/session/handoff' && !asRecord(body)?.permission)
        return Promise.resolve({ ...root, ...asRecord(body) });
      return request(method, path, body);
    });
    const response = provider.handleMessage({
      type: 'api/request',
      payload: { id: 1, method: 'POST', path: '/session/source/fork?directory=%2Frepo', body: {} },
    });
    await waitFor(() => expect(forkRequest).toHaveBeenCalledOnce());
    const creation = create();
    fork.resolve(root);
    await Promise.all([creation, response]);
    expect(read).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it('keeps the manual fallback when OpenCode does not confirm Full rules', async () => {
    const { config, root, patch, posted, create } = await setup('inherit');
    await config.update('permissions.defaultMode', 'full');
    patch.mockResolvedValueOnce({ ...root, metadata: { varro: { permissionMode: 'full' } } });
    await expect(create()).rejects.toThrow('did not confirm');
    expect(posted).toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { handoff: 'default' }, recoveringSessionIds: ['handoff'] },
    });
    expect(posted).not.toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { handoff: 'full' } },
    });
  });
});

describe('SidebarProvider permission replay', () => {
  it.each(projectAttentionCases)(
    'forwards nested project-catalog $kind events to the owning endpoint',
    async ({ event }) => {
      const { eventHandler, posted } = await createProjectAttentionHarness();
      posted.length = 0;

      eventHandler({ directory: PROJECT_SESSION_DIRECTORY, payload: event });

      expect(posted).toContainEqual({
        type: 'server/event',
        payload: { ...event, workspaceDirectory: PROJECT_SESSION_DIRECTORY },
      });
    }
  );

  it.each(projectAttentionCases)(
    'sends nested project-catalog $kind replies to the exact session instance',
    async ({ event, replyBody, replyPath }) => {
      const { eventHandler, provider, server } = await createProjectAttentionHarness();
      eventHandler({ directory: PROJECT_SESSION_DIRECTORY, payload: event });
      server.request.mockClear();

      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 301, method: 'POST', path: replyPath, body: replyBody },
      });

      expect(server.request).toHaveBeenCalledWith(
        'POST',
        replyPath,
        replyBody,
        expect.objectContaining({
          directory: PROJECT_SESSION_DIRECTORY,
          signal: expect.any(AbortSignal),
        })
      );
    }
  );

  it.each(projectAttentionCases)(
    'keeps nested project-catalog $kind requests in the pending snapshot',
    async ({ event, kind }) => {
      const { eventHandler, posted, provider } = await createProjectAttentionHarness();
      eventHandler({ directory: PROJECT_SESSION_DIRECTORY, payload: event });
      posted.length = 0;

      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 302,
          method: 'GET',
          path: kind === 'permission' ? '/permission' : '/question',
        },
      });

      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 302, data: [expect.objectContaining({ id: event.properties.id })] },
      });
    }
  );

  it('routes a project worktree permission outside the folder to the catalog root owner', async () => {
    const { eventHandler, posted, provider } = await createProjectAttentionHarness();
    eventHandler({ directory: PROJECT_SESSION_DIRECTORY, payload: projectAttentionCases[0].event });
    posted.length = 0;

    await provider.handleMessage({
      type: 'permission/reveal',
      payload: { permissionId: 'project-permission' },
    });

    expect(posted).toContainEqual({
      type: 'permission/actionable',
      payload: { permissionId: 'project-permission' },
    });
  });

  it.each([
    ['alone', [], false, true],
    ['after another conversation moves', ['second-session'], false, true],
    ['after the session catalog is invalidated', [], true, true],
    ['after its verification is dropped with no new ask', [], true, false],
  ] as const)(
    'keeps a moved conversation permission actionable %s',
    async (_label, laterMoves, invalidate, askAgain) => {
      const harness = await createMovedConversationHarness({ laterMoves });
      const { eventHandler, lease, permission, posted, provider, server, worktree } = harness;
      eventHandler({
        directory: worktree,
        payload: { type: 'permission.asked', properties: permission },
      });
      // A reload drops in-memory catalog and transfer verification but keeps the retained link.
      if (invalidate) harness.invalidateCatalogs();
      posted.length = 0;

      if (askAgain) {
        eventHandler({
          directory: worktree,
          payload: { type: 'permission.asked', properties: permission },
        });
        await waitFor(() =>
          expect(posted).toContainEqual({
            type: 'server/event',
            payload: {
              type: 'permission.asked',
              properties: permission,
              workspaceDirectory: worktree,
            },
          })
        );
      }
      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 303, method: 'GET', path: '/permission' },
      });

      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 303, data: [expect.objectContaining({ id: 'moved-permission' })] },
      });

      posted.length = 0;
      await provider.handleMessage({
        type: 'permission/reveal',
        payload: { permissionId: 'moved-permission' },
      });
      expect(posted).toContainEqual({
        type: 'permission/actionable',
        payload: { permissionId: 'moved-permission' },
      });
      // The visible sidebar suppresses the status item itself, so check the computed attention.
      const attention = provider as unknown as { getCurrentStatusBarState(): { text?: string } };
      expect(attention.getCurrentStatusBarState().text).toBe('$(bell-dot) Varro: 1 waiting');

      server.request.mockClear();
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 304,
          method: 'POST',
          path: '/permission/moved-permission/reply',
          body: { reply: 'once' },
          permissionAutomationLease: lease,
          permissionAutomationSessionID: 'moved-session',
        },
      });
      expect(server.request).toHaveBeenCalledWith(
        'POST',
        '/permission/moved-permission/reply',
        { reply: 'once' },
        expect.objectContaining({ directory: worktree })
      );
    }
  );

  it('verifies a moved conversation through the folder it moved out of', async () => {
    const harness = await createMovedConversationHarness({ roots: ['/other', '/repo'] });

    const { endpoints } = harness.provider as unknown as {
      endpoints: Set<{
        restProxy: { getAuthorizedSessionOwningRoot(id: string): string | undefined };
      }>;
    };
    for (const endpoint of endpoints) {
      expect(endpoint.restProxy.getAuthorizedSessionOwningRoot('moved-session')).toBe('/repo');
    }
  });

  it('clears host attention for a moved conversation once its snapshot omits the request', async () => {
    const harness = await createMovedConversationHarness();
    const { eventHandler, permission, provider, worktree } = harness;
    eventHandler({
      directory: worktree,
      payload: { type: 'permission.asked', properties: permission },
    });
    const { sessionState } = provider as unknown as {
      sessionState: { pending: ReadonlyMap<string, unknown> };
    };
    expect(sessionState.pending.has('moved-permission')).toBe(true);

    // The reply event was missed; the destination no longer lists the request.
    harness.setPending([]);
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 305, method: 'GET', path: '/permission' },
    });

    expect(sessionState.pending.has('moved-permission')).toBe(false);
  });

  it('does not deliver a late moved-conversation ask after its reply', async () => {
    const harness = await createMovedConversationHarness();
    const { eventHandler, permission, posted, worktree } = harness;
    harness.invalidateCatalogs();
    posted.length = 0;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      eventHandler({
        directory: worktree,
        payload: { type: 'permission.asked', properties: permission },
      });
      eventHandler({
        directory: worktree,
        payload: {
          type: 'permission.replied',
          properties: { sessionID: 'moved-session', requestID: 'moved-permission', reply: 'once' },
        },
      });

      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(posted).toContainEqual(
          expect.objectContaining({
            type: 'server/event',
            payload: expect.objectContaining({ type: 'permission.replied' }),
          })
        )
      );
      // Let time pass after the reply, so a late ask delivery would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(posted).not.toContainEqual(
      expect.objectContaining({
        type: 'server/event',
        payload: expect.objectContaining({ type: 'permission.asked' }),
      })
    );
  });

  it('rejects a cold snapshot only while a moved conversation cannot be verified', async () => {
    const harness = await createMovedConversationHarness();
    const { posted, provider } = harness;
    harness.invalidateCatalogs();
    harness.failCanonicalLookups(new Error('503 Service Unavailable'));

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 306, method: 'GET', path: '/permission' },
    });
    // An unverified conversation must not look resolved to the webview.
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 306, error: expect.stringContaining('503') },
    });

    // A missing origin location says nothing about the destination conversation.
    harness.failCanonicalLookups(new Error('404 Location not found'));
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 309, method: 'GET', path: '/permission' },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 309, error: expect.stringContaining('Location not found') },
    });

    harness.failCanonicalLookups(new Error('404 Session not found'));
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 307, method: 'GET', path: '/permission' },
    });
    expect(posted).toContainEqual({ type: 'api/response', payload: { id: 307, data: [] } });
  });

  it('keeps moved-conversation attention when the selected folder changes', async () => {
    const harness = await createMovedConversationHarness({ roots: ['/repo', '/other'] });
    const { eventHandler, permission, provider, worktree } = harness;
    eventHandler({
      directory: worktree,
      payload: { type: 'permission.asked', properties: permission },
    });
    const access = provider as unknown as {
      sessionState: { pending: ReadonlyMap<string, unknown> };
      reconcileWorkspaceMembership(context: unknown): void;
    };

    access.reconcileWorkspaceMembership({
      workspacePath: '/other',
      workspaceFolders: [
        { name: 'repo', path: '/repo' },
        { name: 'other', path: '/other' },
      ],
    });

    expect(access.sessionState.pending.has('moved-permission')).toBe(true);
  });

  it('routes moved-conversation attention only to the view of its catalog root', async () => {
    const harness = await createMovedConversationHarness({
      roots: ['/repo', '/other'],
      workspacePath: '/other',
    });
    const { eventHandler, permission, posted, provider, worktree } = harness;
    posted.length = 0;

    eventHandler({
      directory: worktree,
      payload: { type: 'permission.asked', properties: permission },
    });
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 308, method: 'GET', path: '/permission' },
    });

    // The `/other` view neither shows the prompt nor lists it, so it cannot flash there.
    expect(posted).not.toContainEqual(
      expect.objectContaining({
        type: 'server/event',
        payload: expect.objectContaining({ type: 'permission.asked' }),
      })
    );
    expect(posted).toContainEqual({ type: 'api/response', payload: { id: 308, data: [] } });
  });

  it.each([
    ['after its creation event', true],
    ['before the host knows its ancestry', false],
  ])('keeps a moved conversation subagent question actionable %s', async (_label, created) => {
    const harness = await createMovedConversationHarness({
      children: { 'child-session': { parentID: 'moved-session' } },
    });
    const { eventHandler, posted, provider, server, worktree } = harness;
    if (created) {
      eventHandler({
        directory: worktree,
        payload: {
          type: 'session.created',
          properties: {
            info: {
              id: 'child-session',
              parentID: 'moved-session',
              directory: worktree,
              projectID: 'project-1',
              title: 'Subagent',
              time: { created: 3, updated: 3 },
            },
          },
        },
      });
    }
    posted.length = 0;
    const question = { id: 'child-question', sessionID: 'child-session', questions: [] };

    eventHandler({
      directory: worktree,
      payload: { type: 'question.asked', properties: question },
    });
    await waitFor(() =>
      expect(posted).toContainEqual({
        type: 'server/event',
        payload: { type: 'question.asked', properties: question, workspaceDirectory: worktree },
      })
    );

    // A cold view has not loaded the subagent, so it reads it without a directory to place it
    // in the conversation tree before the prompt can render.
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 309, method: 'GET', path: '/session/child-session' },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 309,
        data: expect.objectContaining({ id: 'child-session', parentID: 'moved-session' }),
      },
    });

    // The snapshot must keep it too, or the webview would read the omission as resolution.
    harness.setPendingQuestions([question]);
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 310, method: 'GET', path: '/question' },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 310, data: [expect.objectContaining({ id: 'child-question' })] },
    });

    server.request.mockClear();
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 311,
        method: 'POST',
        path: '/question/child-question/reply',
        body: { answers: [['Yes']] },
      },
    });
    expect(server.request).toHaveBeenCalledWith(
      'POST',
      '/question/child-question/reply',
      { answers: [['Yes']] },
      expect.objectContaining({ directory: worktree })
    );
  });

  it('streams and loads a moved conversation subagent transcript in its origin view', async () => {
    const harness = await createMovedConversationHarness();
    const { eventHandler, posted, provider, worktree } = harness;
    eventHandler({
      directory: worktree,
      payload: {
        type: 'session.created',
        properties: {
          info: { id: 'child-session', parentID: 'moved-session', directory: worktree },
        },
      },
    });
    posted.length = 0;
    const message = {
      type: 'message.updated',
      properties: {
        info: { id: 'child-message', sessionID: 'child-session', role: 'assistant' },
      },
    };

    eventHandler({ directory: worktree, payload: message });
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 312,
        method: 'GET',
        path: `/session/child-session/message?directory=${encodeURIComponent(worktree)}`,
      },
    });

    expect(posted).toContainEqual({
      type: 'server/event',
      payload: { ...message, workspaceDirectory: worktree },
    });
    expect(posted).toContainEqual({ type: 'api/response', payload: { id: 312, data: [] } });
  });

  it('does not extend a moved conversation grant to a child in another directory', async () => {
    const harness = await createMovedConversationHarness({
      children: { 'stray-session': { parentID: 'moved-session', directory: '/elsewhere' } },
    });
    const { eventHandler, posted, provider } = harness;
    eventHandler({
      directory: '/elsewhere',
      payload: {
        type: 'session.created',
        properties: {
          info: { id: 'stray-session', parentID: 'moved-session', directory: '/elsewhere' },
        },
      },
    });
    posted.length = 0;

    eventHandler({
      directory: '/elsewhere',
      payload: {
        type: 'permission.asked',
        properties: { id: 'stray-permission', sessionID: 'stray-session', permission: 'bash' },
      },
    });
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 313,
        method: 'GET',
        path: `/session/stray-session/message?directory=${encodeURIComponent('/elsewhere')}`,
      },
    });

    expect(posted).not.toContainEqual(
      expect.objectContaining({
        type: 'server/event',
        payload: expect.objectContaining({ type: 'permission.asked' }),
      })
    );
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 313, error: expect.any(String) },
    });
  });

  it('drops a cold subagent ask once its ancestry reveals an internal helper session', async () => {
    const harness = await createMovedConversationHarness({
      children: {
        'judge-session': {
          parentID: 'moved-session',
          metadata: { varroInternal: 'permission-judge' },
        },
      },
    });
    const { eventHandler, posted, server, worktree } = harness;
    posted.length = 0;

    eventHandler({
      directory: worktree,
      payload: {
        type: 'question.asked',
        properties: { id: 'judge-question', sessionID: 'judge-session', questions: [] },
      },
    });
    await waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/session/judge-session',
        undefined,
        expect.objectContaining({ directory: '/repo' })
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(posted).not.toContainEqual(
      expect.objectContaining({
        type: 'server/event',
        payload: expect.objectContaining({ type: 'question.asked' }),
      })
    );
  });

  it('rejects a snapshot whose subagent ancestry cannot be confirmed', async () => {
    const harness = await createMovedConversationHarness({
      children: { 'child-session': { parentID: 'moved-session', malformed: true } },
    });
    const { eventHandler, posted, provider, worktree } = harness;
    const question = { id: 'child-question', sessionID: 'child-session', questions: [] };
    // The host has seen the child in the conversation's directory but not its parent.
    eventHandler({
      directory: worktree,
      payload: { type: 'question.asked', properties: question },
    });
    harness.setPendingQuestions([question]);

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 314, method: 'GET', path: '/question' },
    });

    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 314, error: expect.stringContaining('ancestry') },
    });
  });

  it('rejects a snapshot-only subagent request whose first lookup returns another session', async () => {
    const harness = await createMovedConversationHarness({
      children: { 'child-session': { parentID: 'moved-session', malformed: true } },
    });
    const { posted, provider } = harness;
    harness.setPendingQuestions([
      { id: 'child-question', sessionID: 'child-session', questions: [] },
    ]);

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 315, method: 'GET', path: '/question' },
    });

    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 315, error: expect.stringContaining('child-session') },
    });
  });

  it('reads an unloaded project worktree session without a directory from its owning view', async () => {
    const { posted, provider, server } = await createProjectAttentionHarness();
    posted.length = 0;

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 316, method: 'GET', path: '/session/project-session' },
    });

    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 316, data: expect.objectContaining({ id: 'project-session' }) },
    });
    expect(server.request).toHaveBeenCalledWith(
      'GET',
      expect.stringContaining('/session/project-session'),
      undefined,
      expect.objectContaining({ directory: PROJECT_SESSION_DIRECTORY })
    );
  });

  it.each([
    ['', false],
    [' when the chain above it cannot be read', true],
  ])(
    're-verifies a separately moved parent before routing its subagent question%s',
    async (_label, unreadableTop) => {
      const parentWorktree = '/repo/.worktrees/parent-session';
      const children = {
        'parent-session': { parentID: 'top-session', directory: parentWorktree },
        'child-session': { parentID: 'parent-session', directory: parentWorktree },
      };
      const harness = await createMovedConversationHarness({
        laterMoves: ['parent-session'],
        children: unreadableTop
          ? { ...children, 'top-session': { parentID: 'unknown-session', malformed: true } }
          : children,
      });
      const { eventHandler, posted } = harness;
      // A reload drops transfer verification but keeps the retained link.
      harness.invalidateCatalogs();
      posted.length = 0;
      const question = { id: 'child-question', sessionID: 'child-session', questions: [] };

      eventHandler({
        directory: parentWorktree,
        payload: { type: 'question.asked', properties: question },
      });

      await waitFor(() =>
        expect(posted).toContainEqual({
          type: 'server/event',
          payload: {
            type: 'question.asked',
            properties: question,
            workspaceDirectory: parentWorktree,
          },
        })
      );
    }
  );

  it('discards a subagent ancestry read that lands after its origin folder closes', async () => {
    const roots = ['/repo', '/other'];
    let openGate = () => {};
    const gate = { promise: new Promise<void>((resolve) => (openGate = resolve)) };
    const harness = await createMovedConversationHarness({
      roots,
      children: { 'child-session': { parentID: 'moved-session', gate: gate.promise } },
    });
    const { eventHandler, provider, server, worktree } = harness;
    eventHandler({
      directory: worktree,
      payload: {
        type: 'question.asked',
        properties: { id: 'child-question', sessionID: 'child-session', questions: [] },
      },
    });
    await waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/session/child-session',
        undefined,
        expect.objectContaining({ directory: '/repo' })
      )
    );

    roots.splice(roots.indexOf('/repo'), 1);
    openGate();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const { sessionState } = provider as unknown as {
      sessionState: { sessionLineageFor(id: string): string[] };
    };
    expect(sessionState.sessionLineageFor('child-session')).toEqual(['child-session']);
  });

  it('streams a moved conversation subagent transcript only into its origin view', async () => {
    const harness = await createMovedConversationHarness({
      roots: ['/repo', '/other'],
      workspacePath: '/other',
    });
    const { eventHandler, posted, worktree } = harness;
    eventHandler({
      directory: worktree,
      payload: {
        type: 'session.created',
        properties: {
          info: { id: 'child-session', parentID: 'moved-session', directory: worktree },
        },
      },
    });
    posted.length = 0;

    eventHandler({
      directory: worktree,
      payload: {
        type: 'session.next.agent.switched',
        properties: { sessionID: 'child-session', agent: 'build' },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The `/other` view does not own the conversation, unlike the moved root's own events.
    expect(posted).not.toContainEqual(
      expect.objectContaining({
        type: 'server/event',
        payload: expect.objectContaining({ type: 'session.next.agent.switched' }),
      })
    );
  });

  it('streams a subagent agent switch into the view that owns the moved conversation', async () => {
    const harness = await createMovedConversationHarness();
    const { eventHandler, posted, worktree } = harness;
    eventHandler({
      directory: worktree,
      payload: {
        type: 'session.created',
        properties: {
          info: { id: 'child-session', parentID: 'moved-session', directory: worktree },
        },
      },
    });
    posted.length = 0;
    const switched = {
      type: 'session.next.agent.switched',
      properties: { sessionID: 'child-session', agent: 'build' },
    };

    eventHandler({ directory: worktree, payload: switched });

    expect(posted).toContainEqual({
      type: 'server/event',
      payload: { ...switched, workspaceDirectory: worktree },
    });
  });

  it('streams a project worktree transcript only into the view whose catalog lists it', async () => {
    const { eventHandler, posted } = await createProjectAttentionHarness();
    posted.length = 0;
    const listed = {
      type: 'message.part.updated',
      properties: {
        part: { id: 'part-1', sessionID: 'project-session', messageID: 'msg-1', type: 'text' },
      },
    };
    const unlisted = {
      type: 'message.part.updated',
      properties: {
        part: { id: 'part-2', sessionID: 'unlisted-session', messageID: 'msg-2', type: 'text' },
      },
    };

    eventHandler({ directory: PROJECT_SESSION_DIRECTORY, payload: listed });
    eventHandler({ directory: '/repo/packages/unlisted', payload: unlisted });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(posted).toContainEqual({
      type: 'server/event',
      payload: { ...listed, workspaceDirectory: PROJECT_SESSION_DIRECTORY },
    });
    expect(posted).not.toContainEqual(
      expect.objectContaining({
        type: 'server/event',
        payload: expect.objectContaining({ properties: unlisted.properties }),
      })
    );
  });

  it('replays pending permission requests after the webview becomes ready', async () => {
    const { provider, posted, providerState } = await createProviderWithEmbeddedPermission();

    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', directory: '/repo' } },
    });
    providerState.sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: embeddedPermission(),
    });

    await provider.handleMessage({ type: 'ready' });

    expect(posted).toContainEqual({
      type: 'server/event',
      payload: {
        type: 'permission.asked',
        properties: embeddedPermission(),
      },
    });
  });

  it('clears resolved embedded permission requests before replay on ready', async () => {
    const { provider, posted, providerState } = await createProviderWithEmbeddedPermission();

    providerState.sessionState.handleServerEvent({
      type: 'permission.replied',
      properties: {
        permissionID: 'perm-1',
        sessionID: 'session-1',
      },
    });

    await provider.handleMessage({ type: 'ready' });

    expect(posted).toContainEqual({
      type: 'server/event',
      payload: {
        type: 'permission.replied',
        properties: {
          id: 'perm-1',
          permissionID: 'perm-1',
          requestID: 'perm-1',
          sessionID: 'session-1',
        },
      },
    });
    expect(posted).not.toContainEqual({
      type: 'server/event',
      payload: {
        type: 'permission.asked',
        properties: embeddedPermission(),
      },
    });
  });

  it('only shows waiting status for permission requests in the current workspace', async () => {
    const { provider } = await createSidebarProviderInstance();
    const createStatusBarItem = getVscodeMock().window.createStatusBarItem;
    const statusBarItem = createStatusBarItem.mock.results.at(-1)?.value;
    const openCodeItemIndex = createStatusBarItem.mock.calls.findIndex(
      ([id]) => id === 'varro.opencode-version'
    );
    const openCodeStatusBarItem = createStatusBarItem.mock.results[openCodeItemIndex]?.value;
    if (!statusBarItem) throw new Error('Expected status bar item to exist');
    if (!openCodeStatusBarItem) throw new Error('Expected OpenCode status bar item to exist');
    expect(statusBarItem.hide).not.toHaveBeenCalled();
    expect(openCodeStatusBarItem.show).toHaveBeenCalled();

    statusBarItem.show.mockClear();
    statusBarItem.hide.mockClear();

    const providerState = provider as unknown as {
      sessionState: {
        handleServerEvent(event: unknown): void;
        revealPermission(permissionId: string): void;
      };
    };

    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-other', title: 'Other repo', directory: '/other' } },
    });
    providerState.sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: {
        id: 'perm-other',
        sessionID: 'session-other',
        permission: 'bash',
        title: 'Run Bash command',
      },
    });

    expect(statusBarItem.show).not.toHaveBeenCalled();
    expect(openCodeStatusBarItem.text).toBe('$(robot) OpenCode');
    expect(provider.getStatusBarClickAction()).toBe('focus');

    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-local', title: 'Current repo', directory: '/repo' } },
    });
    providerState.sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: {
        id: 'perm-local',
        sessionID: 'session-local',
        permission: 'bash',
        title: 'Run Bash command',
      },
    });

    expect(statusBarItem.show).not.toHaveBeenCalled();
    providerState.sessionState.revealPermission('perm-local');

    expect(statusBarItem.show).toHaveBeenCalled();
    expect(statusBarItem.text).toBe('$(bell-dot) Varro: 1 waiting');
    expect(statusBarItem.tooltip).toContain('Current repo: Run Bash command');
    expect(provider.getStatusBarClickAction()).toBe('attention');
  });

  it('badges the sidebar view with waiting requests until they are answered', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { view } = attachTestView(provider);
    const badgedView = Object.assign(view, {
      visible: false,
      badge: undefined as { value: number; tooltip: string } | undefined,
    });
    const providerState = provider as unknown as {
      sessionState: {
        handleServerEvent(event: unknown): void;
        revealPermission(permissionId: string): void;
      };
    };
    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-local', title: 'Current repo', directory: '/repo' } },
    });
    for (const id of ['perm-one', 'perm-two']) {
      providerState.sessionState.handleServerEvent({
        type: 'permission.asked',
        properties: { id, sessionID: 'session-local', permission: 'bash', title: 'Run' },
      });
    }
    expect(badgedView.badge).toBeUndefined();

    providerState.sessionState.revealPermission('perm-one');
    expect(badgedView.badge).toEqual({
      value: 1,
      tooltip: '1 request waiting for your input',
    });
    providerState.sessionState.revealPermission('perm-two');
    expect(badgedView.badge?.value).toBe(2);

    for (const requestID of ['perm-one', 'perm-two']) {
      providerState.sessionState.handleServerEvent({
        type: 'permission.replied',
        properties: { sessionID: 'session-local', requestID, reply: 'once' },
      });
    }
    expect(badgedView.badge).toBeUndefined();
  });

  it('accepts an automatic reply with a known session when host pending state is missing', async () => {
    const server = createServer({ request: vi.fn(() => Promise.resolve(true)) });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const lease = lastPermissionAutomationLease(posted);
    expect(lease).toBeTypeOf('number');
    const providerState = provider as unknown as {
      sessionState: { handleServerEvent(event: unknown): void };
    };
    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'restored-session', directory: '/repo' } },
    });
    server.request.mockClear();

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 199,
        method: 'POST',
        path: '/permission/restored-permission/reply',
        body: { reply: 'once' },
        permissionAutomationLease: lease!,
        permissionAutomationSessionID: 'restored-session',
      },
    });

    expect(server.request).toHaveBeenCalledWith(
      'POST',
      '/permission/restored-permission/reply',
      { reply: 'once' },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 199, data: true },
    });
  });

  describe.each([1, 2] as const)('session approvals on OpenCode V%i', (apiVersion) => {
    const approval: PermissionRule = { permission: 'bash', pattern: 'npm test *', action: 'allow' };
    const denial: PermissionRule = { permission: 'bash', pattern: 'npm run db *', action: 'deny' };
    const agentRules: PermissionRule[] = [
      { permission: '*', pattern: '*', action: 'allow' },
      { permission: 'edit', pattern: '*', action: 'deny' },
    ];
    const responseWith = (data: PermissionRule[]) =>
      expect.objectContaining({ payload: expect.objectContaining({ data }) });

    /** Stores session rules as the server does: V1 appends an update and V2 replaces the list. */
    async function createSessionRules(
      initial: PermissionRule[],
      {
        metadata = {},
        always = [approval.pattern],
        agents = [agentRules],
        otherSessions = [],
      }: {
        metadata?: object;
        always?: string[];
        agents?: PermissionRule[][];
        otherSessions?: { id: string; title: string; permission: PermissionRule[] }[];
      } = {}
    ) {
      let rules = initial;
      let sessionMetadata = metadata;
      let requestID = 300;
      let status = 'idle';
      let agent = 'build';
      let revert: { messageID: string } | undefined;
      const messages = new Set<string>();
      const requests: string[] = [];
      /** Requests that fail. A lost one is applied first. */
      const faults: { request: string; lost: boolean; times: number }[] = [];
      let afterRequest = (_request: string): void => {};
      const patches: PermissionRule[][] = [];
      /** The denials in force when each message or slash command arrived. */
      const denialsWhenSent: PermissionRule[][] = [];
      const server = createServer({
        apiVersion,
        request: vi.fn(
          (
            method: string,
            path: string,
            body?: {
              permission?: PermissionRule[];
              metadata?: object;
              messageID?: string;
              tools?: Record<string, boolean>;
              reply?: string;
              agent?: string;
            }
          ) => {
            if (path.startsWith('/session/session-1/prompt_async')) agent = body?.agent ?? agent;
            const name = body?.reply ? `${method} ${path} ${body.reply}` : `${method} ${path}`;
            requests.push(name);
            if (/\/(?:prompt_async|command)(?:\?|$)/.test(path))
              denialsWhenSent.push(rules.filter((rule) => rule.action === 'deny'));
            const fault = faults.find(({ request, times }) => request === name && times > 0);
            if (fault) fault.times -= 1;
            if (fault && !fault.lost) return Promise.reject(new Error('socket closed'));
            if (path === '/session/session-1/abort') status = 'idle';
            if (path === '/session/status') {
              return Promise.resolve(status === 'idle' ? {} : { 'session-1': { type: status } });
            }
            if (path === '/agent') {
              return Promise.resolve(
                agents.map((permission, index) => ({ name: ['build', 'ask'][index], permission }))
              );
            }
            if (path.startsWith('/session?')) return Promise.resolve(otherSessions);
            if (method === 'POST' && path === '/session/session-1/message' && body?.messageID) {
              messages.add(body.messageID);
              // V1 replaces the list with one rule for each `tools` entry.
              rules = Object.entries(body.tools ?? {}).map(([permission, enabled]) => ({
                permission,
                pattern: '*',
                action: enabled ? 'allow' : 'deny',
              }));
              afterRequest(name);
              if (fault) return Promise.reject(new Error('timed out'));
            }
            if (method === 'DELETE') messages.delete(path.split('/').at(-1)!);
            if (method === 'GET' && path === '/permission') {
              return Promise.resolve([
                {
                  id: 'permission-1',
                  sessionID: 'session-1',
                  permission: approval.permission,
                  always,
                },
              ]);
            }
            if (path !== '/session/session-1') return Promise.resolve(undefined);
            if (method === 'PATCH' && body?.permission) {
              patches.push(body.permission);
              rules = apiVersion === 1 ? [...rules, ...body.permission] : body.permission;
            }
            if (method === 'PATCH' && body?.metadata) sessionMetadata = body.metadata;
            return Promise.resolve({
              id: 'session-1',
              projectID: 'project-1',
              directory: '/repo',
              permission: rules,
              metadata: sessionMetadata,
              agent,
              model: { id: 'model-1', providerID: 'provider-1' },
              revert,
            });
          }
        ),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      const { posted } = attachTestView(provider);
      const providerState = provider as unknown as {
        sessionState: { handleServerEvent(event: unknown): void };
        sessionTrash: { isHidden(sessionID: string): boolean };
      };
      providerState.sessionState.handleServerEvent({
        type: 'session.updated',
        properties: { info: { id: 'session-1', directory: '/repo' } },
      });
      const post = async (
        path: string,
        body?:
          | { sessionId: string; permissionId: string }
          | { mode: PermissionMode; defaultPermission?: PermissionRule[] }
          | { sessionId: string; rules: PermissionRule[]; defaultPermission: PermissionRule[] }
          | { reply: string }
          | { messageID?: string; agent: string; parts: { type: string; text: string }[] }
          | { command: string; arguments: string; agent: string },
        fails = false
      ) => {
        const id = requestID++;
        await provider.handleMessage({
          type: 'api/request',
          payload: {
            id,
            method: body ? 'POST' : 'GET',
            path: path.startsWith('/permission/')
              ? path
              : `${path}${path.includes('?') ? '&' : '?'}directory=%2Frepo`,
            body,
          },
        });
        const failure = expect.objectContaining({
          type: 'api/response',
          payload: expect.objectContaining({ id, error: expect.anything() }),
        });
        if (fails) expect(posted).toContainEqual(failure);
        else expect(posted).not.toContainEqual(failure);
        return posted.find((message) => {
          const response = asRecord(message);
          return response?.type === 'api/response' && asRecord(response.payload)?.id === id;
        });
      };
      return {
        patches,
        denialsWhenSent,
        messages,
        requests,
        faults,
        metadata: () => sessionMetadata,
        rules: () => rules,
        onRequest: (listener: typeof afterRequest) => {
          afterRequest = listener;
        },
        moveToBin: (sessionID: string) =>
          vi
            .spyOn(providerState.sessionTrash, 'isHidden')
            .mockImplementation((candidate) => candidate === sessionID),
        setStatus: (next: string) => {
          status = next;
        },
        finishTurn: () => {
          status = 'idle';
          providerState.sessionState.handleServerEvent({
            type: 'session.idle',
            properties: { sessionID: 'session-1' },
          });
        },
        /** V1 copies each of these into a new subagent session. */
        denials: () => rules.filter((rule) => rule.action === 'deny'),
        undoMessages: () => {
          revert = { messageID: 'message-1' };
        },
        send: (fails = false, sender = 'build', messageID?: string) =>
          post(
            '/session/session-1/prompt_async',
            { messageID, agent: sender, parts: [{ type: 'text', text: 'Continue' }] },
            fails
          ),
        runCommand: (fails = false) =>
          post(
            '/session/session-1/command',
            { command: 'review', arguments: '', agent: 'build' },
            fails
          ),
        sent: () => requests.filter((name) => /\/(?:prompt_async|command)(?:\?|$)/.test(name)),
        approveForServer: () => post('/permission/permission-1/reply', { reply: 'always' }),
        /** The action for a concrete command, from the rules that name it, its script, or all. */
        actionFor: (command: string) =>
          rules.findLast(
            (rule) =>
              ['*', 'bash'].includes(rule.permission) &&
              (rule.pattern.endsWith('*')
                ? `${command} `.startsWith(rule.pattern.slice(0, -1))
                : rule.pattern === command)
          )?.action,
        selectModeWithoutAgent: () =>
          post('/varro/session/session-1/permission-mode', { mode: 'default' }),
        listOwn: () => post('/varro/permission/session-rules?sessionId=session-1'),
        saveOwn: (own: PermissionRule[], fails = false) =>
          post(
            '/varro/permission/session-rules',
            { sessionId: 'session-1', rules: own, defaultPermission: agentRules },
            fails
          ),
        /** OpenCode uses the last rule that matches. */
        action: () =>
          rules.findLast(
            (rule) =>
              ['*', approval.permission].includes(rule.permission) &&
              ['*', approval.pattern].includes(rule.pattern)
          )?.action,
        approve: () =>
          post('/varro/permission/session-allow', {
            sessionId: 'session-1',
            permissionId: 'permission-1',
          }),
        selectMode: (mode: PermissionMode, defaultPermission = agentRules) =>
          post(
            '/varro/session/session-1/permission-mode',
            mode === 'default' ? { mode, defaultPermission } : { mode }
          ),
      };
    }

    it('adds an authoritative allow rule only to the permission-owning session', async () => {
      const ask: PermissionRule = { permission: '*', pattern: '*', action: 'ask' };
      const session = await createSessionRules([ask]);

      await session.approve();

      expect(session.patches).toEqual([apiVersion === 1 ? [approval] : [ask, approval]]);
      expect(session.rules()).toEqual([ask, approval]);
    });

    it('does not repeat an approval that is still in force', async () => {
      const session = await createSessionRules(getSessionPermissionRulesForMode('auto', 'update'));

      await session.approve();
      const approved = session.rules();
      await session.approve();

      expect(session.patches).toHaveLength(1);
      expect(session.rules()).toEqual(approved);
      expect(session.action()).toBe('allow');
    });

    it('restores an approval that repeated mode rules override, #94', async () => {
      const auto = getSessionPermissionRulesForMode('auto', 'update');
      const session = await createSessionRules([...auto, approval, ...auto]);
      expect(session.action()).toBe('ask');

      await session.approve();

      expect(session.action()).toBe('allow');
      expect(session.rules()).toEqual([...auto, approval, ...auto, approval]);
    });

    it.each(['full', 'default'] as const)(
      'restores an approval after switching to %s and back to auto',
      async (mode) => {
        const session = await createSessionRules(
          getSessionPermissionRulesForMode('auto', 'update')
        );
        await session.approve();
        expect(session.action()).toBe('allow');

        await session.selectMode(mode);
        await session.selectMode('auto');
        expect(session.action()).toBe('ask');

        await session.approve();
        expect(session.action()).toBe('allow');
      }
    );

    it('does not let a broader approval override a session denial, #94', async () => {
      const session = await createSessionRules(
        [...getSessionPermissionRulesForMode('auto', 'update'), denial],
        { always: ['npm run *'] }
      );

      await session.approve();
      expect(session.actionFor('npm run lint')).toBe('allow');
      expect(session.actionFor('npm run db drop')).toBe('deny');
      expect(await session.listOwn()).toEqual(
        responseWith([{ permission: 'bash', pattern: 'npm run *', action: 'allow' }, denial])
      );

      const approved = session.rules();
      await session.approve();
      expect(session.rules()).toEqual(approved);
    });

    it('keeps session denials through every mode change, #94', async () => {
      const session = await createSessionRules([denial]);

      for (const mode of ['auto', 'full', 'default', 'full', 'auto', 'default'] as const) {
        await session.selectMode(mode);
        expect(session.actionFor('npm run db drop')).toBe('deny');
        // Neither the mode rules nor the agent's own denials become the user's rules.
        expect(await session.listOwn()).toEqual(responseWith([denial]));
        const edit = session.rules().findLast((rule) => ['*', 'edit'].includes(rule.permission));
        expect(edit?.action).toBe(
          mode === 'full'
            ? 'allow'
            : mode === 'auto'
              ? 'ask'
              : apiVersion === 1
                ? 'deny'
                : undefined
        );
      }
    });

    it('saves the Auto rules again before a send, so V2 applies current denials, #97', async () => {
      const auto = getSessionPermissionRulesForMode('auto', 'update');
      const session = await createSessionRules([...auto, approval]);

      await session.send();

      expect(session.patches).toEqual(apiVersion === 2 ? [[...auto, approval]] : []);
      expect(session.rules()).toEqual([...auto, approval]);
      expect(session.sent()).toHaveLength(1);
    });

    it.each(['full', 'default'] as const)('leaves %s rules alone before a send', async (mode) => {
      const rules = getSessionPermissionRulesForMode(mode, 'update');
      const session = await createSessionRules(rules);

      await session.send();

      expect(session.patches).toEqual([]);
      expect(session.sent()).toHaveLength(1);
    });

    it('clears session approvals when the mode changes', async () => {
      const session = await createSessionRules([]);
      await session.selectMode('auto');
      await session.approve();
      await session.selectMode('full');
      await session.selectMode('auto');

      expect(session.action()).toBe('ask');
      expect(await session.listOwn()).toEqual(responseWith([]));
    });

    it('does not carry agent denials from sessions without a recorded boundary', async () => {
      const session = await createSessionRules(
        [...getSessionPermissionRulesForMode('auto', 'update'), ...agentRules],
        { metadata: { varro: { permissionMode: 'default' } } }
      );

      await session.selectMode('full');

      expect(await session.listOwn()).toEqual(responseWith([]));
      expect(session.rules().at(-1)).toEqual({ permission: '*', pattern: '*', action: 'allow' });
    });

    it.each([
      ['its current rules', agentRules],
      ['changed rules', [...agentRules, { permission: 'webfetch', pattern: '*', action: 'ask' }]],
    ] as [string, PermissionRule[]][])(
      'keeps denials from an older session whose agent has %s',
      async (_name, current) => {
        const session = await createSessionRules(
          [...getSessionPermissionRulesForMode('auto', 'update'), ...agentRules, denial],
          { metadata: { varro: { permissionMode: 'default' } }, agents: [[], current] }
        );

        await session.selectMode('full');

        expect(await session.listOwn()).toEqual(responseWith([denial]));
        expect(session.actionFor('npm run db drop')).toBe('deny');
      }
    );

    it.each(['auto', 'full', 'default'] as const)(
      'removes a session rule in %s mode, #94',
      async (mode) => {
        const session = await createSessionRules([]);
        await session.selectMode(mode);
        const before = session.actionFor('npm run db drop');
        await session.saveOwn([denial, approval]);
        expect(session.actionFor('npm run db drop')).toBe('deny');

        expect(await session.saveOwn([approval])).toEqual(responseWith([approval]));

        // In Default, OpenCode's own configuration decides again.
        expect(session.actionFor('npm run db drop')).toBe(mode === 'default' ? undefined : before);
        expect(session.action()).toBe('allow');
        expect(await session.listOwn()).toEqual(responseWith([approval]));
      }
    );

    it('adds and edits session rules without repeating the ones in force', async () => {
      const session = await createSessionRules([]);
      await session.saveOwn([denial]);
      await session.saveOwn([denial, approval]);
      const edited: PermissionRule = { ...approval, action: 'ask' };
      expect(await session.saveOwn([denial, edited])).toEqual(responseWith([denial, edited]));

      expect(session.patches).toEqual(
        apiVersion === 1
          ? [[denial], [approval], [edited]]
          : [[denial], [denial, approval], [denial, edited]]
      );
    });

    if (apiVersion === 1) {
      const removed: PermissionRule = { permission: 'bash', pattern: 'git push *', action: 'deny' };

      it.each(['auto', 'full', 'default', null] as const)(
        'does not leave a removed denial for new subagents in %s mode, #94',
        async (mode) => {
          const session = await createSessionRules([]);
          if (mode) await session.selectMode(mode);
          await session.saveOwn([denial, removed]);

          expect(await session.saveOwn([denial])).toEqual(responseWith([denial]));

          expect(session.denials()).toEqual([denial]);
          expect(session.messages.size).toBe(0);
          expect(await session.listOwn()).toEqual(responseWith([denial]));
          expect(session.actionFor('npm run lint')).toBe(
            mode === 'auto' ? 'ask' : mode === 'full' ? 'allow' : undefined
          );

          await session.selectMode('full');
          expect(await session.listOwn()).toEqual(responseWith([denial]));
        }
      );

      it('does not leave a denial that became an approval for new subagents', async () => {
        const session = await createSessionRules([denial, removed]);
        await session.saveOwn([denial, { ...removed, action: 'allow' }]);
        expect(session.denials()).toEqual([denial]);
      });

      describe('agent rules that a change to Default saved', () => {
        const build: PermissionRule[] = [
          { permission: '*', pattern: '*', action: 'allow' },
          { permission: 'question', pattern: '*', action: 'allow' },
        ];
        const ask: PermissionRule[] = [
          { permission: '*', pattern: '*', action: 'allow' },
          { permission: '*', pattern: '*', action: 'deny' },
          { permission: 'read', pattern: '*', action: 'allow' },
        ];
        const agents = [build, ask];
        const placeholder = 'POST /session/session-1/message';
        /** Each attempt to settle the rules of a held message reads the session once. */
        const waitForRetry = (requests: string[]) => {
          const start = requests.length;
          return vi.waitFor(
            () =>
              expect(
                requests.slice(start).filter((name) => name === 'GET /session/session-1').length
              ).toBeGreaterThan(1),
            { timeout: 5000 }
          );
        };
        /** The list that decides, without the rule that starts every replaced list. */
        const inForce = (rules: PermissionRule[]) =>
          rules.filter((rule) => !rule.permission.startsWith('varro-rule-reset'));

        it.each([
          { from: 'build', saved: build, to: 'ask' },
          { from: 'ask', saved: ask, to: 'build' },
        ])('do not apply after switching from $from to $to', async ({ saved, to }) => {
          const session = await createSessionRules([], { agents });
          await session.selectMode('full');
          await session.selectMode('default', saved);
          await session.saveOwn([denial, approval]);

          await session.send(false, to);

          // OpenCode applies the selected agent's own rules below these.
          expect(inForce(session.rules())).toEqual([denial, approval]);
          expect(await session.listOwn()).toEqual(responseWith([denial, approval]));
          expect(session.messages.size).toBe(0);
          expect(session.requests.lastIndexOf(placeholder)).toBeLessThan(
            session.requests.findLastIndex((request) => request.includes('/prompt_async'))
          );

          session.finishTurn();
          await session.send(false, to);
          expect(session.requests.filter((request) => request === placeholder)).toHaveLength(1);
        });

        it.each(['auto', 'full'] as const)(
          'do not reach subagents after a change to %s',
          async (mode) => {
            const session = await createSessionRules([], { agents });
            await session.selectMode('default', ask);
            await session.selectMode(mode);
            await session.saveOwn([denial]);

            await session.send();

            expect(session.denials()).toEqual([denial]);
            expect(inForce(session.rules())).toEqual([
              ...getSessionPermissionRulesForMode(mode, 'update'),
              denial,
            ]);
          }
        );

        it('are found in a chat from an older version without a recorded end', async () => {
          const session = await createSessionRules(
            [...getSessionPermissionRulesForMode('full', 'update'), ...build, approval],
            { agents, metadata: { varro: { permissionMode: 'default' } } }
          );
          await session.send(false, 'ask');
          expect(inForce(session.rules())).toEqual([approval]);
        });

        it('keep only denials of an older chat when the agent changed since', async () => {
          const session = await createSessionRules(
            [{ permission: '*', pattern: '*', action: 'allow' }, { ...approval }, denial],
            { agents: [ask, ask], metadata: { varro: { permissionMode: 'default' } } }
          );
          await session.send(false, 'ask');
          expect(inForce(session.rules())).toEqual([denial]);
        });

        it('hold a message of another agent until the running turn ends', async () => {
          const session = await createSessionRules([], { agents });
          await session.send();
          await session.selectMode('default', build);

          const sending = session.send(false, 'ask');
          await waitForRetry(session.requests);
          // The running turn can still get an approval meanwhile.
          await session.approve();
          expect(session.sent()).toHaveLength(1);

          session.finishTurn();
          await sending;
          expect(session.sent()).toHaveLength(2);
          expect(inForce(session.rules())).toEqual([approval]);
        });

        it('return a held message to its sender for a new ID', async () => {
          const session = await createSessionRules([], { agents });
          await session.send();
          await session.selectMode('default', build);
          await session.approve();

          const sending = session.send(true, 'ask', 'msg_before');
          await waitForRetry(session.requests);
          session.finishTurn();
          expect(await sending).toMatchObject({ payload: { error: HELD_BEFORE_ADMISSION } });
          // The rules are settled, but V1 would not answer the old ID.
          expect(session.sent()).toHaveLength(1);
          expect(inForce(session.rules())).toEqual([approval]);

          await session.send(false, 'ask', 'msg_after');
          expect(session.sent()).toHaveLength(2);
          expect(inForce(session.rules())).toEqual([approval]);
        });

        it('stop a message when the running turn does not end in time', async () => {
          const session = await createSessionRules([], { agents });
          session.setStatus('busy');
          await session.selectMode('default', build);
          const now = Date.now();
          let calls = 0;
          const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 20_000 * calls++);
          try {
            await session.send(true, 'ask');
          } finally {
            clock.mockRestore();
          }
          expect(session.sent()).toEqual([]);
          expect(session.requests).not.toContain(placeholder);
        });

        it('hold a message whose agent has the saved rules but not the running turn', async () => {
          const session = await createSessionRules([], { agents });
          await session.send(false, 'ask');
          await session.selectMode('default', build);
          const sending = session.send();
          await waitForRetry(session.requests);
          expect(session.sent()).toHaveLength(1);
          session.finishTurn();
          await sending;
          expect(session.sent()).toHaveLength(2);
          expect(inForce(session.rules())).toEqual([]);
        });

        it('let a message of the same agent join the running turn', async () => {
          const session = await createSessionRules([], { agents });
          await session.send();
          await session.selectMode('default', build);
          await session.send();
          expect(session.sent()).toHaveLength(2);
          expect(session.requests).not.toContain(placeholder);
        });

        it('stop a message of another agent while messages are undone', async () => {
          const session = await createSessionRules([], { agents });
          await session.selectMode('default', build);
          session.undoMessages();

          await session.send(true, 'ask');
          expect(session.sent()).toEqual([]);
          expect(session.requests).not.toContain(placeholder);

          // Their own rules change nothing, so this agent can continue.
          await session.send();
          expect(session.sent()).toHaveLength(1);
        });

        it('stop a message whose subagents would get denials of another agent', async () => {
          const session = await createSessionRules([], { agents });
          await session.selectMode('default', ask);
          await session.selectMode('default', build);
          session.undoMessages();
          await session.send(true);
          expect(session.sent()).toEqual([]);
        });

        it('stop a slash command while messages are undone, since it can select an agent', async () => {
          const session = await createSessionRules([], { agents });
          await session.selectMode('default', build);
          session.undoMessages();
          await session.runCommand(true);
          expect(session.sent()).toEqual([]);
        });

        it('stop a message when a replacement is not confirmed', async () => {
          const session = await createSessionRules([], { agents });
          await session.selectMode('default', build);
          session.faults.push({ request: 'PATCH /session/session-1', lost: false, times: 0 });
          session.onRequest(() => (session.faults[0]!.times = 9));
          await session.send(true, 'ask');
          expect(session.sent()).toEqual([]);
        });
      });

      it('finishes a removal from a running turn before the next message', async () => {
        const session = await createSessionRules([denial, removed]);
        session.setStatus('busy');
        await session.saveOwn([denial]);
        await session.send();

        const placeholder = 'POST /session/session-1/message';
        expect(session.actionFor('git push origin')).toBe('allow');
        expect(session.denials()).toContainEqual(removed);
        expect(session.requests).not.toContain(placeholder);

        session.finishTurn();
        await session.send();
        expect(session.denials()).toEqual([denial]);
        expect(session.messages.size).toBe(0);
        expect(session.requests.lastIndexOf(placeholder)).toBeLessThan(
          session.requests.findLastIndex((request) => request.includes('/prompt_async'))
        );

        await session.send();
        expect(session.requests.filter((request) => request === placeholder)).toHaveLength(1);
      });

      it.each(['send', 'runCommand'] as const)(
        'holds messages until the rules of a failed replacement are back (%s)',
        async (send) => {
          const session = await createSessionRules([denial, removed]);
          session.faults.push({ request: 'PATCH /session/session-1', lost: false, times: 0 });
          session.onRequest(() => (session.faults[0]!.times = 4));

          await session.saveOwn([denial], true);
          expect(session.denials()).toEqual([]);

          await session[send](true);
          expect(session.sent()).toEqual([]);

          await session[send]();
          expect(session.sent()).toHaveLength(1);
          expect(session.denials()).toEqual([denial]);
          expect(await session.listOwn()).toEqual(responseWith([denial]));
        }
      );

      it.each([
        ['a message', 'send'],
        ['the Permissions screen', 'listOwn'],
      ] as const)('restores the rules after a restart, before %s', async (_name, action) => {
        const interrupted = await createSessionRules([denial, removed]);
        interrupted.faults.push({ request: 'PATCH /session/session-1', lost: false, times: 0 });
        interrupted.onRequest(() => (interrupted.faults[0]!.times = 9));
        await interrupted.saveOwn([denial], true);
        expect(interrupted.denials()).toEqual([]);

        const session = await createSessionRules(interrupted.rules(), {
          metadata: interrupted.metadata(),
        });
        const response = await session[action]();
        if (action === 'send') expect(session.denialsWhenSent).toEqual([[denial]]);
        else expect(response).toEqual(responseWith([denial]));
        expect(session.denials()).toEqual([denial]);
        expect(await session.listOwn()).toEqual(responseWith([denial]));
      });

      it('keeps the rules of a failed replacement when the mode changes', async () => {
        const session = await createSessionRules([]);
        await session.selectMode('auto');
        await session.saveOwn([denial, removed]);
        session.faults.push({ request: 'PATCH /session/session-1', lost: false, times: 0 });
        session.onRequest(() => (session.faults[0]!.times = 2));
        await session.saveOwn([denial], true);

        await session.selectMode('full');
        await session.send();
        expect(session.actionFor('npm run lint')).toBe('allow');
        expect(session.actionFor('npm run db drop')).toBe('deny');
      });

      it.each(['save', 'message'])(
        'keeps every denial when the reply to a replacement is lost during a %s',
        async (during) => {
          const session = await createSessionRules([denial, removed]);
          const next: PermissionRule[] = [denial, { ...removed, action: 'allow' }];
          session.faults.push({
            request: 'POST /session/session-1/message',
            lost: true,
            times: 1,
          });
          if (during === 'message') {
            session.setStatus('busy');
            await session.saveOwn(next);
            session.setStatus('idle');
            await session.send();
          } else {
            expect(await session.saveOwn(next)).toEqual(responseWith(next));
          }
          expect(session.denials()).toEqual([denial]);
          expect(await session.listOwn()).toEqual(responseWith(next));
        }
      );

      it('stops a turn that another client starts during a replacement', async () => {
        const session = await createSessionRules([denial, removed]);
        session.onRequest(() => session.setStatus('busy'));

        expect(await session.saveOwn([denial])).toEqual(responseWith([denial]));

        expect(session.requests).toContain('POST /session/session-1/abort');
        expect(session.messages.size).toBe(0);
        expect(getVscodeMock().window.showWarningMessage).toHaveBeenCalledWith(
          expect.stringContaining('Varro stopped a turn')
        );
      });

      it('does not replace rules while the turn of a sent message is about to start', async () => {
        const session = await createSessionRules([denial, removed]);
        await session.send();

        // V1 still reports the session as idle.
        await session.saveOwn([denial]);
        expect(session.requests).not.toContain('POST /session/session-1/message');
        expect(session.denials()).toContainEqual(removed);

        session.finishTurn();
        await session.send();
        expect(session.denials()).toEqual([denial]);
      });

      it('sends a message only after a replacement that already started', async () => {
        const session = await createSessionRules([denial, removed]);
        const saved = session.saveOwn([denial]);
        await Promise.all([saved, session.send()]);

        const [sent] = session.sent();
        expect(session.requests.indexOf(sent!)).toBeGreaterThan(
          session.requests.findLastIndex((name) => name.startsWith('PATCH'))
        );
        expect(session.requests).not.toContain('POST /session/session-1/abort');
        expect(session.denials()).toEqual([denial]);
      });

      it.each([
        ['the same session', [denial], []],
        ['another session', [], [{ id: 'session-2', title: 'Release', permission: [denial] }]],
      ])(
        'does not let a server-wide approval override a denial of %s',
        async (_name, own, others) => {
          const session = await createSessionRules(own, {
            always: ['npm run *'],
            otherSessions: others,
          });

          await session.approveForServer();

          expect(session.requests).toContain('POST /permission/permission-1/reply once');
          expect(session.requests).not.toContain('POST /permission/permission-1/reply always');
          expect(session.actionFor('npm run lint')).toBe('allow');
          expect(session.actionFor('npm run db drop')).toBe(own.length ? 'deny' : 'allow');
          expect(getVscodeMock().window.showInformationMessage).toHaveBeenCalledWith(
            expect.stringContaining(own.length ? 'rule in this session' : 'the session "Release"')
          );
        }
      );

      it('sends a server-wide approval that no denial overlaps, and reports a later one', async () => {
        const session = await createSessionRules([removed], {
          always: ['npm run *'],
          otherSessions: [{ id: 'binned', title: 'Deleted', permission: [denial] }],
        });
        session.moveToBin('binned');

        await session.approveForServer();
        expect(session.requests).toContain('POST /permission/permission-1/reply always');
        expect(session.rules()).toEqual([removed]);

        await session.saveOwn([removed, denial]);
        expect(getVscodeMock().window.showWarningMessage).toHaveBeenCalledWith(
          expect.stringContaining('"bash npm run *" overrides the new deny rule')
        );
      });
    }

    it('asks for everything in default mode when the agent rules are unknown', async () => {
      const session = await createSessionRules([]);
      await session.selectMode('full');
      await session.selectModeWithoutAgent();
      expect(session.action()).toBe('ask');
    });
  });

  it('accepts a project-catalog permission reply through the catalog root workspace', async () => {
    const values = new Map<string, unknown>([
      ['varro.sessionHistoryScopes', { 'project:project-1': 'project' }],
      ['varro.sessionHistoryScopeProjects', { '/repo': 'project:project-1' }],
    ]);
    const workspaceState = {
      get: vi.fn((key: string, fallback?: unknown) => values.get(key) ?? fallback),
      update: vi.fn(() => Promise.resolve()),
    };
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot = vi.fn((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const server = createServer({
      request: vi.fn(async (method: string, path: string) => {
        if (path === '/project/current') {
          return { id: 'project-1', worktree: '/repo', vcs: 'git' };
        }
        const url = new URL(path, 'http://localhost');
        if (
          url.pathname === '/session' &&
          url.searchParams.get('limit') === '1000000' &&
          url.searchParams.get('scope') === 'project'
        ) {
          return [
            {
              id: 'project-session',
              projectID: 'project-1',
              directory: '/worktrees/feature',
            },
          ];
        }
        if (method === 'POST' && path === '/permission/project-permission/reply') return true;
        throw new Error(`Unexpected request: ${method} ${path}`);
      }),
    });
    const { provider } = await createSidebarProviderInstance({
      contextProvider,
      server,
      workspaceState: workspaceState as never,
    });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const lease = lastPermissionAutomationLease(posted);
    expect(lease).toBeTypeOf('number');
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 198, method: 'GET', path: '/session' },
    });
    server.request.mockClear();

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 197,
        method: 'POST',
        path: '/permission/project-permission/reply',
        body: { reply: 'once' },
        permissionAutomationLease: lease!,
        permissionAutomationSessionID: 'project-session',
      },
    });

    expect(server.request).toHaveBeenCalledWith(
      'POST',
      '/permission/project-permission/reply',
      { reply: 'once' },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 197, data: true },
    });
  });

  it('rejects automatic reply metadata that conflicts with host pending ownership', async () => {
    const server = createServer({ request: vi.fn(() => Promise.resolve(true)) });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const lease = lastPermissionAutomationLease(posted);
    expect(lease).toBeTypeOf('number');
    const providerState = provider as unknown as {
      sessionState: { handleServerEvent(event: unknown): void };
    };
    for (const sessionID of ['session-a', 'session-b']) {
      providerState.sessionState.handleServerEvent({
        type: 'session.updated',
        properties: { info: { id: sessionID, directory: '/repo' } },
      });
    }
    providerState.sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: { id: 'permission-a', sessionID: 'session-a', permission: 'bash' },
    });
    server.request.mockClear();

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 200,
        method: 'POST',
        path: '/permission/permission-a/reply',
        body: { reply: 'once' },
        permissionAutomationLease: lease!,
        permissionAutomationSessionID: 'session-b',
      },
    });

    expect(server.request).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 200, error: 'Permission automation ownership changed' },
    });
  });

  it('rejects automatic judge and reply requests for another workspace before OpenCode', async () => {
    const server = createServer({ request: vi.fn() });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const lease = lastPermissionAutomationLease(posted);
    expect(lease).toBeTypeOf('number');
    const providerState = provider as unknown as {
      sessionState: { handleServerEvent(event: unknown): void };
    };
    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });
    providerState.sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: {
        id: 'permission-b',
        sessionID: 'session-b',
        permission: 'bash',
        title: 'Run command',
      },
    });
    server.request.mockClear();

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 201,
        method: 'POST',
        path: '/varro/permission/judge',
        body: {
          permission: { id: 'permission-b', sessionID: 'session-b', type: 'bash' },
        },
        permissionAutomationLease: lease!,
      },
    });
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 202,
        method: 'POST',
        path: '/permission/permission-b/reply',
        body: { reply: 'once' },
        permissionAutomationLease: lease!,
        permissionAutomationSessionID: 'session-b',
      },
    });

    expect(server.request).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 201, error: 'Permission automation ownership changed' },
    });
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: { id: 202, error: 'Permission automation ownership changed' },
    });
  });

  it.each([1, 2] as const)(
    'shows the external v%s server address before versions without local CLI details',
    async (apiVersion) => {
      const version = readMaximumTestedOpenCodeVersion(undefined, apiVersion);
      const server = createServer({
        isAttachOnly: true,
        apiVersion,
        url: 'http://127.0.0.1:4097',
        status: { state: 'stopped' },
        readServerInfo: vi.fn(async () => ({
          managedProcess: false,
          cliVersion: '0.0.1',
          health: { healthy: true, version },
        })),
      });
      await createSidebarProviderInstance({ server });
      const item = getStatusBarItem('varro.opencode-version');
      const address = 'Server address: http://127.0.0.1:4097\nServer IP: 127.0.0.1';
      expect(item.tooltip).toBe(
        `${address}\nOpenCode Server: unknown\nServer port: 4097\n\nVarro extension: 0.26.4`
      );

      const statusHandler = getServerListener(server, 'status');
      statusHandler?.({ state: 'running', url: server.url });

      await waitFor(() => expect(item.text).toBe(`$(robot) OpenCode ${version}`));
      expect(item.tooltip).toBe(
        `${address}\nOpenCode Server: ${version}\nServer port: 4097\n\nVarro extension: 0.26.4`
      );
    }
  );

  it.each([
    { isAttachOnly: false, url: 'http://127.0.0.1:54321', port: '54321' },
    { isAttachOnly: true, url: 'http://opencode.example', port: '80' },
    { isAttachOnly: true, url: 'https://opencode.example', port: '443' },
  ])(
    'shows the effective server port for $url and refreshes it after restart',
    async (testCase) => {
      const version = readMaximumTestedOpenCodeVersion(undefined, 2);
      const server = createServer({
        isAttachOnly: testCase.isAttachOnly,
        url: testCase.url,
        apiVersion: 2,
        readServerInfo: vi.fn(async () => ({
          managedProcess: !testCase.isAttachOnly,
          cliVersion: version,
          health: { healthy: true, version },
        })),
      });
      await createSidebarProviderInstance({ server });
      const statusHandler = getServerListener(server, 'status');
      const item = getStatusBarItem('varro.opencode-version');
      statusHandler?.({ state: 'running', url: server.url });
      await waitFor(() => expect(item.text).toBe(`$(robot) OpenCode ${version}`));
      expect(item.tooltip).toContain(`OpenCode Server: ${version}\nServer port: ${testCase.port}`);

      statusHandler?.({ state: 'starting' });
      server.url = 'http://127.0.0.1:54322';
      statusHandler?.({ state: 'running', url: server.url });
      await waitFor(() => expect(item.text).toBe(`$(robot) OpenCode ${version}`));
      expect(item.tooltip).toContain('Server port: 54322');
      expect(item.tooltip).not.toContain(`Server port: ${testCase.port}\n`);
    }
  );

  it('marks the OpenCode version when the running server trails the installed CLI', async () => {
    const server = createServer({
      readServerInfo: vi.fn(async () => ({
        managedProcess: true,
        cliVersion: readMaximumTestedOpenCodeVersion(),
        health: { healthy: true, version: '1.17.0' },
      })),
    });
    await createSidebarProviderInstance({ server });
    const statusHandler = getServerListener(server, 'status');
    statusHandler?.({ state: 'running', url: 'http://127.0.0.1:4096' });

    const item = getStatusBarItem('varro.opencode-version');
    await waitFor(() => expect(item.text).toBe('$(robot) OpenCode 1.17.0*'));
    expect(item.tooltip).toBe(
      `OpenCode CLI: ${readMaximumTestedOpenCodeVersion()}\nOpenCode Server: 1.17.0\nServer port: 4096\n\nCLI updated to OpenCode ${readMaximumTestedOpenCodeVersion()}; server 1.17.0 is stale.\n\nVarro extension: 0.26.4\nVerified w/ OpenCode ${readMaximumTestedOpenCodeVersion()}`
    );
  });

  it.each([
    { previousVersion: '1.18.31', updatedVersion: '1.19.0' },
    { previousVersion: '1.19.0', updatedVersion: '1.19.1' },
  ])(
    'refreshes the displayed OpenCode version after a background update restart to $updatedVersion',
    async ({ previousVersion, updatedVersion }) => {
      const extensionManifest = await import('./extension-manifest');
      const testedVersion = vi
        .spyOn(extensionManifest, 'readMaximumTestedOpenCodeVersion')
        .mockReturnValue(updatedVersion);
      onTestFinished(() => testedVersion.mockRestore());
      const readServerInfo = vi
        .fn()
        .mockResolvedValueOnce({
          managedProcess: true,
          cliVersion: previousVersion,
          health: { healthy: true, version: previousVersion },
        })
        .mockResolvedValueOnce({
          managedProcess: true,
          cliVersion: updatedVersion,
          health: { healthy: true, version: updatedVersion },
        });
      const server = createServer({ readServerInfo });
      await createSidebarProviderInstance({ server });
      const statusHandler = getServerListener(server, 'status');
      const item = getStatusBarItem('varro.opencode-version');

      statusHandler?.({ state: 'running', url: 'http://127.0.0.1:4096' });
      await waitFor(() => expect(item.text).toBe(`$(robot) OpenCode ${previousVersion}*`));

      statusHandler?.({ state: 'starting' });
      statusHandler?.({ state: 'running', url: 'http://127.0.0.1:4096' });
      await waitFor(() => expect(item.text).toBe(`$(robot) OpenCode ${updatedVersion}`));
      expect(readServerInfo).toHaveBeenCalledTimes(2);
    }
  );

  it('shows no guessed version during startup and ignores version reads from before a restart', async () => {
    const v2Version = readMaximumTestedOpenCodeVersion(undefined, 2);
    let resolveOldInfo!: (info: {
      cliVersion: string;
      health: { healthy: boolean; version: string };
    }) => void;
    const oldInfo = new Promise<{
      cliVersion: string;
      health: { healthy: boolean; version: string };
    }>((resolve) => {
      resolveOldInfo = resolve;
    });
    const readServerInfo = vi
      .fn()
      .mockReturnValueOnce(oldInfo)
      .mockResolvedValueOnce({
        cliVersion: v2Version,
        health: { healthy: true, version: v2Version },
      });
    const server = createServer({ readServerInfo });
    await createSidebarProviderInstance({ server });
    const statusHandler = getServerListener(server, 'status');
    const item = getStatusBarItem('varro.opencode-version');
    expect(item.text).toBe('$(robot) OpenCode');
    statusHandler?.({ state: 'running', url: 'http://127.0.0.1:4096' });
    statusHandler?.({ state: 'stopped' });
    expect(item.text).toBe('$(robot) OpenCode');
    statusHandler?.({ state: 'running', url: 'http://127.0.0.1:4096' });
    await waitFor(() => expect(item.text).toBe(`$(robot) OpenCode ${v2Version}`));
    resolveOldInfo({ cliVersion: '1.18.31', health: { healthy: true, version: '1.18.31' } });
    await oldInfo;
    await Promise.resolve();
    expect(item.text).toBe(`$(robot) OpenCode ${v2Version}`);
    expect(item.tooltip).not.toContain('1.18.31');
  });

  it('describes an uninstalled patch update without repeating the verified version', async () => {
    await getVscodeMock().workspace.getConfiguration().update('server.autoUpdate', false);
    const maximumTestedVersion = '1.19.1';
    const installedVersion = '1.19.0';
    const extensionManifest = await import('./extension-manifest');
    const testedVersion = vi
      .spyOn(extensionManifest, 'readMaximumTestedOpenCodeVersion')
      .mockReturnValue(maximumTestedVersion);
    onTestFinished(() => testedVersion.mockRestore());
    const server = createServer({
      readServerInfo: vi.fn(async () => ({
        managedProcess: true,
        cliVersion: installedVersion,
        health: { healthy: true, version: installedVersion },
      })),
    });
    await createSidebarProviderInstance({ server });
    const statusHandler = getServerListener(server, 'status');
    statusHandler?.({ state: 'running', url: 'http://127.0.0.1:4096' });

    const item = getStatusBarItem('varro.opencode-version');
    await waitFor(() => expect(item.text).toBe(`$(robot) OpenCode ${installedVersion}*`));
    expect(item.tooltip).toBe(
      `OpenCode CLI: ${installedVersion}\nOpenCode Server: ${installedVersion}\nServer port: 4096\n\nNew CLI version: OpenCode ${maximumTestedVersion} is not installed yet.\nAuto-updates are off.\n\nVarro extension: 0.26.4`
    );
  });

  it('does not show a status item for an ordinary completion', async () => {
    const { provider } = await createSidebarProviderInstance();
    const providerState = provider as unknown as {
      sessionState: { handleServerEvent(event: unknown): void };
    };
    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', title: 'Completed work', directory: '/repo' } },
    });
    providerState.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    providerState.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-1', status: { type: 'idle' } },
    });

    expect(provider.getStatusBarClickAction()).toBe('focus');
  });

  it('shows plan-ready sessions as actionable status items', async () => {
    const { provider } = await createSidebarProviderInstance();
    const providerState = provider as unknown as {
      sessionState: { handleServerEvent(event: unknown): void };
    };
    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: {
        info: { id: 'session-1', title: 'Review plan', directory: '/repo', agent: 'plan' },
      },
    });
    providerState.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    providerState.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-1', status: { type: 'idle' } },
    });

    expect(provider.getStatusBarClickAction()).toBe('attention');
    const statusItem = getVscodeMock().window.createStatusBarItem.mock.results.find(
      (result) => result.value.name === 'Varro Attention'
    )?.value;
    expect(statusItem?.text).toBe('$(bell-dot) Varro: 1 needs attention');
    expect(statusItem?.tooltip).toContain('Review plan: Plan ready');
  });

  it('shows failed sessions as actionable status items', async () => {
    const { provider } = await createSidebarProviderInstance();
    const providerState = provider as unknown as {
      sessionState: { handleServerEvent(event: unknown): void };
    };
    providerState.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', title: 'Failed work', directory: '/repo' } },
    });
    providerState.sessionState.handleServerEvent({
      type: 'session.error',
      properties: { sessionID: 'session-1', error: { name: 'UnknownError' } },
    });

    expect(provider.getStatusBarClickAction()).toBe('attention');
    const statusItem = getVscodeMock().window.createStatusBarItem.mock.results.find(
      (result) => result.value.name === 'Varro Attention'
    )?.value;
    expect(statusItem?.tooltip).toContain('Failed work: Error');
  });
});
