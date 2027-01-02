/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  mocks,
  deferred,
  settle,
  withSignal,
  workspaceContext,
  createCallbacks,
  serverWith,
  callbackPart,
  createSessionStateManager,
  createProjectScopeProxy,
  openUnsavedSiblingWorkspace,
  createProxy,
  expectApiResponse,
  expectLastApiResponse,
  makePayload,
  requestsTo,
  transferredToOutside,
  siblingRootsContextProvider,
} from '../rest-proxy.test-support';
import { describe, expect, it, vi, type Mock } from 'vitest';

import { asRecord } from '../../shared/type-utils';
import type { RestProxyCallbacks } from './types';
import type { OpenCodeRequestOptions } from '../open-code-transport';
import { nextReadOrder } from '../read-order';
import { OpenCodeResponseTooLargeError } from '../opencode-response-error';
import * as localDirectories from '../local-session-directories';

describe('RestProxy session-catalog', () => {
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
    expectApiResponse(callbacks, { id: 15, data: serverData });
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
    expectApiResponse(callbacks, {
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
    expectApiResponse(callbacks, { id: 1511, data: { items: sessions, hasMore: false } });
  });

  it('requests just the selected folder archive without adding ordinary transfer links', async () => {
    const archived = { id: 'archived', directory: '/repo-b', time: { archived: 5 } };
    const request = vi.fn(async () => [archived]);
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request }),
      getTransferredSessions: () => [transferredToOutside()],
    });
    openUnsavedSiblingWorkspace(callbacks);
    await proxy.handleRequest(
      makePayload(1, 'GET', '/session?limit=100&roots=true&archivedOnly=true&directory=%2Frepo-b')
    );
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'GET',
      '/session?limit=101&roots=true&archivedOnly=true',
      undefined,
      withSignal({ directory: '/repo-b' })
    );
    expectApiResponse(callbacks, { id: 1, data: { items: [archived], hasMore: false } });
  });

  it('filters sparse legacy archive pages before pagination and preserves ordinary session access', async () => {
    const older = { id: 'older', directory: '/repo', time: { updated: 10 } };
    const archived = { id: 'archived', directory: '/repo', time: { updated: 1, archived: 5 } };
    const rows = [older, { ...older, id: 'other' }, archived];
    const serverRequest = vi.fn((_method: string, path: string) => {
      const params = new URL(path, 'http://localhost').searchParams;
      expect(params.has('archivedOnly')).toBe(false);
      return Promise.resolve(rows.slice(0, Number(params.get('limit'))));
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(1, 'GET', '/session?limit=1'));
    await proxy.handleRequest(
      makePayload(2, 'GET', '/session?limit=1&roots=true&archivedOnly=true')
    );
    expectLastApiResponse(callbacks, { id: 2, data: { items: [archived], hasMore: false } });
    expect(proxy.isSessionCatalogInventoryAuthorized(older.id, older.directory)).toBe(true);
    expect(proxy.isSessionCatalogInventoryAuthorized('other', older.directory)).toBe(false);
    expect(proxy.isSessionCatalogInventoryAuthorized(archived.id, archived.directory)).toBe(true);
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
      sessionState: callbackPart('sessionState', {
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      }),
    });

    await proxy.handleRequest(
      makePayload(1512, 'GET', '/session?limit=30&search=match&roots=true')
    );
    await proxy.handleRequest(makePayload(1513, 'GET', '/session/status'));

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session?limit=1000000', undefined, {
      directory: '/repo',
    });
    expectLastApiResponse(callbacks, { id: 1513, data: {} });
  });

  it('marks an exact paginated session response as exhausted', async () => {
    const sessions = [
      { id: 'newest', directory: '/repo' },
      { id: 'oldest', directory: '/repo' },
    ];
    const serverRequest = vi.fn(() => Promise.resolve(sessions));
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(152, 'GET', '/session?limit=2'));

    expectApiResponse(callbacks, { id: 152, data: { items: sessions, hasMore: false } });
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
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({
          workspacePath: '/repo-a',
          workspaceFolders: [
            { name: 'repo-a', path: '/repo-a' },
            { name: 'repo-b', path: '/repo-b' },
          ],
        }),
        getOpenWorkspaceRoot: vi.fn((path: string) => path),
      }),
      server: callbackPart('server', {
        getWorkspaceCwd: vi.fn(() => '/repo-a'),
        request: serverRequest,
      }),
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
    expectApiResponse(callbacks, {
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
      sessionState: callbackPart('sessionState', {
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      }),
    });

    await proxy.handleRequest(makePayload(152, 'GET', '/session?limit=2'));
    const partialRequest = proxy.handleRequest(makePayload(153, 'GET', '/session?limit=1'));
    await settle(() => {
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
    expectLastApiResponse(callbacks, { id: 154, data: {} });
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
      sessionTrash: callbackPart('sessionTrash', { filterVisibleSessions: filterVisible as never }),
    });
    await proxy.handleRequest(makePayload(16, 'GET', '/session'));
    expect(filterVisible).toHaveBeenCalledWith([sessions[1], sessions[0]]);
    expectApiResponse(callbacks, { id: 16, data: filtered });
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
    expectApiResponse(callbacks, {
      id: 116,
      error: 'OpenCode returned a session outside workspace root /repo',
    });
  });

  it('skips malformed catalog rows while retaining exact-root sessions', async () => {
    const valid = { id: 'valid', directory: '/repo' };
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', {
        request: vi.fn(() => Promise.resolve([{ directory: '/repo' }, valid, null])),
      }),
    });

    await proxy.handleRequest(makePayload(1161, 'GET', '/session'));

    expectApiResponse(callbacks, { id: 1161, data: [valid] });
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Skipped 2 malformed session catalog rows for /repo'
    );
  });

  it('filters UNC sessions using case-insensitive Windows identity', async () => {
    const sessions = [{ id: 'same', directory: '//buildserver/PROJECTS/varro/' }];
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({ workspacePath: '\\\\BuildServer\\Projects\\Varro' }),
      }),
      server: callbackPart('server', { request: vi.fn(() => Promise.resolve(sessions)) }),
    });

    await proxy.handleRequest(makePayload(117, 'GET', '/session'));

    expectApiResponse(callbacks, {
      id: 117,
      data: [{ id: 'same', directory: '//buildserver/PROJECTS/varro/' }],
    });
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
      sessionTrash: callbackPart('sessionTrash', {
        filterVisibleSessions: filterSessions as never,
      }),
    });
    await proxy.handleRequest(makePayload(22, 'GET', '/session/status'));
    expect(filterSessions).toHaveBeenCalledWith(sessions);
    expectApiResponse(callbacks, { id: 22, data: filtered });
  });

  it.each(['/question', '/permission'])(
    'filters %s snapshots to sessions in the endpoint directory',
    async (path) => {
      const local = { sessionID: 'local' };
      const foreign = { sessionID: 'foreign' };
      const serverRequest = vi.fn(() => Promise.resolve([local, foreign]));
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: callbackPart('sessionState', {
          getSessionWorkspaceMatch: vi.fn((sessionID: string) => sessionID === 'local'),
          isSessionInWorkspace: vi.fn((sessionID: string) => sessionID === 'local'),
        }),
      });

      await proxy.handleRequest(makePayload(221, 'GET', path));

      expectApiResponse(callbacks, { id: 221, data: [local] });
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
        sessionState: callbackPart('sessionState', {
          getSessionWorkspaceMatch: vi.fn(() => undefined),
        }),
      });
      openUnsavedSiblingWorkspace(callbacks);
      const { proxy } = createProxy(callbacks);

      await proxy.handleRequest(makePayload(221, 'GET', path));

      expectApiResponse(callbacks, { id: 221, data: [workspace] });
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
      sessionState: callbackPart('sessionState', {
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      }),
    });
    openUnsavedSiblingWorkspace(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(222, 'GET', '/permission'));

    expectApiResponse(callbacks, { id: 222, data: [permission] });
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
        sessionState: callbackPart('sessionState', {
          getSessionWorkspaceMatch: vi.fn(
            (sessionID: string, workspacePath: string | null | undefined) =>
              sessionID === 'workspace-session' && workspacePath === '/repo-a'
          ),
          workspaceScopeFor: vi.fn((sessionID: string) =>
            sessionID === 'workspace-session' ? 'workspace' : 'folder'
          ),
        }),
      });
      openUnsavedSiblingWorkspace(callbacks);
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
      expectApiResponse(callbacks, { id: 225, data: [workspace] });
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
      expectApiResponse(callbacks, { id: 226, data: [permission] });
      expect(requestsTo(serverRequest, '/experimental/session?limit=1000000')).toBe(2);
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
    openUnsavedSiblingWorkspace(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(227, 'GET', '/permission'));

    expect(callbacks.sessionState.reconcilePendingAttention).not.toHaveBeenCalled();
    expect(callbacks.sessionState.finishPendingAttentionReconciliation).toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 227, error: 'repo-b unavailable' });
  });

  it.each(['/question', '/permission'])(
    'inherits parent workspace scope for child %s snapshots in an unsaved workspace',
    async (path) => {
      const request = { id: 'child-request', sessionID: 'child-session' };
      const manager = createSessionStateManager();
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
      openUnsavedSiblingWorkspace(callbacks);
      const { proxy } = createProxy(callbacks);

      await proxy.handleRequest(makePayload(223, 'GET', path));

      expectApiResponse(callbacks, { id: 223, data: [request] });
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
      sessionState: callbackPart('sessionState', {
        getSessionWorkspaceMatch: vi.fn(
          (_sessionID: string, workspacePath: string | null | undefined) =>
            workspacePath === '/workspaces'
        ),
      }),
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
    expectApiResponse(callbacks, { id: 221, data: [permission] });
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
      sessionState: callbackPart('sessionState', {
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      }),
    });

    await proxy.handleRequest(makePayload(222, 'GET', '/permission'));

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/early-child?directory=%2Frepo');
    expectApiResponse(callbacks, { id: 222, data: [permission] });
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
        sessionState: callbackPart('sessionState', {
          getSessionWorkspaceMatch: vi.fn(() => undefined),
        }),
      });

      await proxy.handleRequest(makePayload(223, 'GET', requestPath));

      expect(callbacks.sessionState.reconcilePendingAttention).not.toHaveBeenCalled();
      expect(callbacks.sessionState.finishPendingAttentionReconciliation).toHaveBeenCalled();
      expectApiResponse(callbacks, {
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
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', {
        getSessionWorkspaceMatch: vi.fn(() => undefined),
      }),
    });

    const request = proxy.handleRequest(makePayload(224, 'GET', '/permission'));
    await settle(() => expect(peakLookups).toBe(4));
    expect(activeLookups).toBe(4);
    lookupGate.resolve();
    await request;

    expect(peakLookups).toBe(4);
    expectApiResponse(callbacks, { id: 224, data: permissions });
  });

  it('uses each root session snapshot to filter aggregate statuses', async () => {
    const manager = createSessionStateManager();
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
      sessionState: callbackPart('sessionState', {
        handleServerEvent: (
          ...args: Parameters<RestProxyCallbacks['sessionState']['handleServerEvent']>
        ) => manager.handleServerEvent(...args),
        getSessionWorkspaceMatch: (sessionID: string, workspacePath: string | null | undefined) =>
          manager.getSessionWorkspaceMatch(sessionID, workspacePath),
        isSessionInWorkspace: (sessionID: string, workspacePath: string | null | undefined) =>
          manager.isSessionInWorkspace(sessionID, workspacePath),
      }),
    });

    await proxy.handleRequest(makePayload(222, 'GET', '/session'));
    expect(manager.getSessionWorkspaceMatch('local-0', '/repo')).toBeUndefined();
    await proxy.handleRequest(makePayload(223, 'GET', '/session/status'));

    expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(2);
    expectApiResponse(callbacks, { id: 223, data: { 'local-0': { type: 'busy' } } });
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

      expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(1);
      expect(requestsTo(serverRequest, '/session/status')).toBe(5);
    } finally {
      now.mockRestore();
    }
  });

  it('lists a v2 history again only after the server reports a change', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const rows = [{ id: 'session-1', directory: '/repo' }];
      const serverRequest = vi.fn(async (_method: string, path: string) => {
        if (path === '/session?limit=1000000') return [...rows];
        if (path === '/session/status')
          return { 'session-1': { type: 'busy' }, 'session-2': { type: 'busy' } };
        throw new Error(`Unexpected path: ${path}`);
      });
      const server = {
        ...createCallbacks().server,
        apiVersion: 2 as const,
        request: serverRequest,
        sessionListRevision: 1,
      };
      const handleServerEvent = vi.fn();
      const { proxy, callbacks } = createProxy({
        server: server as never,
        sessionState: callbackPart('sessionState', { handleServerEvent }),
      });
      const poll = async (id: number, at: number) => {
        now.mockReturnValue(at);
        await proxy.handleRequest(makePayload(id, 'GET', '/session/status'));
      };

      for (let second = 1; second <= 30; second += 1) await poll(400 + second, second * 1_000);
      expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(1);
      expect(requestsTo(serverRequest, '/session/status')).toBe(30);
      // The unchanged list is also processed only once.
      expect(handleServerEvent).toHaveBeenCalledOnce();
      expectLastApiResponse(callbacks, { id: 430, data: { 'session-1': { type: 'busy' } } });

      rows.push({ id: 'session-2', directory: '/repo' });
      server.sessionListRevision = 2;
      await poll(431, 31_000);
      expectLastApiResponse(callbacks, {
        id: 431,
        data: { 'session-1': { type: 'busy' }, 'session-2': { type: 'busy' } },
      });
      expect(proxy.getAuthorizedSessionOwningRoot('session-2')).toBe('/repo');
    } finally {
      now.mockRestore();
    }
  });

  it('answers a retried status check while an older session list read is stuck', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      let lists = 0;
      const serverRequest = vi.fn((_method: string, path: string) => {
        if (path === '/session?limit=1000000') {
          lists += 1;
          if (lists === 1) return new Promise(() => {});
          return Promise.resolve([{ id: 'session-1', directory: '/repo' }]);
        }
        if (path === '/session/status') return Promise.resolve({ 'session-1': { type: 'busy' } });
        return Promise.reject(new Error(`Unexpected path: ${path}`));
      });
      const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
      void proxy.handleRequest(makePayload(326, 'GET', '/session/status'));
      await vi.waitFor(() => expect(lists).toBe(1));
      now.mockReturnValue(11_000);
      void proxy.handleRequest(makePayload(327, 'GET', '/session/status'));
      await vi.waitFor(() =>
        expectLastApiResponse(callbacks, { id: 327, data: { 'session-1': { type: 'busy' } } })
      );
      expect(lists).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('keeps a session authorized when an older session list arrives late', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      let lists = 0;
      let finishOld!: (rows: object[]) => void;
      const old = { id: 'session-1', directory: '/repo' };
      const serverRequest = vi.fn((_method: string, path: string) => {
        if (path !== '/session?limit=1000000') return Promise.resolve({});
        lists += 1;
        if (lists > 1) return Promise.resolve([old, { id: 'session-2', directory: '/repo' }]);
        return new Promise<object[]>((resolve) => {
          finishOld = resolve;
        });
      });
      const { proxy } = createProxy({ server: serverWith(serverRequest) });
      const slow = proxy.handleRequest(makePayload(328, 'GET', '/session/status'));
      await vi.waitFor(() => expect(lists).toBe(1));
      now.mockReturnValue(11_000);
      await proxy.handleRequest(makePayload(329, 'GET', '/session/status'));
      expect(proxy.getAuthorizedSessionOwningRoot('session-2')).toBe('/repo');
      finishOld([old]);
      await slow;
      expect(proxy.getAuthorizedSessionOwningRoot('session-2')).toBe('/repo');
    } finally {
      now.mockRestore();
    }
  });

  it('merges an older complete session list into a newer partial page', async () => {
    let finishOld!: (rows: object[]) => void;
    const old = { id: 'session-1', directory: '/repo/sub' };
    const recent = { id: 'session-2', directory: '/repo/sub' };
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session/status') return Promise.resolve({});
      if (!path.includes('limit=1000000')) return Promise.resolve([recent, old]);
      return new Promise<object[]>((resolve) => {
        finishOld = resolve;
      });
    });
    const { proxy } = createProxy({
      server: serverWith(serverRequest),
      getSessionHistoryScope: () => 'descendants',
    });
    const slow = proxy.handleRequest(makePayload(330, 'GET', '/session/status'));
    await vi.waitFor(() => expect(finishOld).toBeDefined());
    await proxy.handleRequest(makePayload(331, 'GET', '/session?limit=1&directory=%2Frepo'));
    expect(proxy.isSessionCatalogInventoryAuthorized('session-2')).toBe(true);
    expect(proxy.isSessionCatalogInventoryAuthorized('session-1')).toBe(false);
    finishOld([old]);
    await slow;
    expect(proxy.isSessionCatalogInventoryAuthorized('session-2')).toBe(true);
    expect(proxy.isSessionCatalogInventoryAuthorized('session-1')).toBe(true);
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
    expectLastApiResponse(callbacks, {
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

    expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(2);
    expectLastApiResponse(callbacks, {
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

    expectApiResponse(callbacks, {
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
    expectApiResponse(callbacks, {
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

    expectApiResponse(callbacks, {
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

  it.each([
    { directories: ['/repo', '/repo/'], nested: false, worktree: false },
    { directories: ['/repo/app'], nested: true, worktree: false },
    { directories: ['/linked'], nested: false, worktree: true },
    { directories: ['/repo/.trees/topic/src'], nested: false, worktree: true },
    { directories: ['/linked', '/repo/app'], nested: true, worktree: true },
  ])(
    'discovers scope options from visible sessions in $directories without authorizing them',
    async ({ directories, nested, worktree }) => {
      const serverRequest = vi.fn(async (_method: string, path: string) => {
        if (path === '/project/current') return { id: 'project', worktree: '/repo', vcs: 'git' };
        if (path === '/experimental/worktree?projectID=project')
          return [
            { strategy: 'git', directory: '/linked' },
            { strategy: 'git', directory: '/repo/.trees/topic' },
          ];
        if (path.startsWith('/experimental/session?'))
          return {
            data: [
              { id: 'hidden', directory: '/repo/hidden', projectID: 'project' },
              {
                id: 'helper',
                directory: '/repo/helper',
                metadata: { varroInternal: 'commit-message' },
              },
              { id: 'unregistered', directory: '/copy', projectID: 'project' },
              { id: 'trashed', directory: '/linked', projectID: 'project' },
              { id: 'child', parentID: 'root', directory: '/repo/sub', projectID: 'project' },
              { id: 'unrelated', directory: '/repo-other', projectID: 'foreign' },
              ...directories.map((directory, i) => ({
                id: `s${i}`,
                directory,
                projectID: 'project',
              })),
            ],
          };
        throw new Error(`Unexpected path: ${path}`);
      });
      const { proxy, callbacks } = createProxy({
        server: callbackPart('server', {
          apiVersion: 2,
          isAttachOnly: true,
          request: serverRequest,
        }),
      });
      vi.mocked(callbacks.hiddenSessions.isHidden).mockImplementation((id) => id === 'hidden');
      vi.mocked(callbacks.sessionTrash.isHidden).mockImplementation((id) => id === 'trashed');
      const request = (id: number) =>
        proxy.handleRequest(
          makePayload(id, 'GET', '/varro/session-history-scope?directory=%2Frepo&options=true')
        );
      await Promise.all([request(801), request(802)]);
      await request(803);
      expectApiResponse(callbacks, {
        id: 803,
        data: { nested, worktree, worktrees: ['/linked', '/repo/.trees/topic'] },
      });
      expect(
        serverRequest.mock.calls.filter(([, path]) => path.startsWith('/experimental/session?'))
      ).toHaveLength(1);
      expect(proxy.isSessionCatalogInventoryAuthorized('s0', directories[0])).toBe(false);
      proxy.invalidateSessionCatalog();
      await request(804);
      expect(
        serverRequest.mock.calls.filter(([, path]) => path.startsWith('/experimental/session?'))
      ).toHaveLength(2);
    }
  );

  it('lists other Git worktrees without the current checkout', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'project', worktree: '/repo', vcs: 'git' };
      if (path === '/experimental/worktree?projectID=project')
        return [
          { strategy: 'git', directory: '/linked' },
          { strategy: 'git', directory: '/linked-other' },
        ];
      if (path.startsWith('/experimental/session?')) return { data: [] };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'project',
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({
          workspacePath: '/linked',
          workspaceFolders: [{ name: 'linked', path: '/linked' }],
        }),
        getOpenWorkspaceRoot: vi.fn((path: string) => (path === '/linked' ? '/linked' : null)),
      }),
      server: callbackPart('server', {
        apiVersion: 2,
        isAttachOnly: true,
        request: serverRequest,
      }),
    });
    await proxy.handleRequest(
      makePayload(806, 'GET', '/varro/session-history-scope?directory=%2Flinked&options=true')
    );
    expectApiResponse(callbacks, {
      id: 806,
      data: { nested: false, worktree: false, worktrees: ['/linked-other'] },
    });
  });

  it('reloads worktree options after the inventory is invalidated within the cache window', async () => {
    let directories = ['/first'];
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'project', worktree: '/repo', vcs: 'git' };
      if (path === '/experimental/worktree?projectID=project')
        return directories.map((directory) => ({ strategy: 'git', directory }));
      if (path.startsWith('/experimental/session?')) return { data: [] };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, isAttachOnly: true, request: serverRequest }),
    });
    const read = (id: number) =>
      proxy.handleRequest(
        makePayload(id, 'GET', '/varro/session-history-scope?directory=%2Frepo&options=true')
      );
    await read(807);
    expectApiResponse(callbacks, {
      id: 807,
      data: { nested: false, worktree: false, worktrees: ['/first'] },
    });
    directories = ['/second'];
    proxy.invalidateProjectWorktreeLabels('project');
    await read(808);
    expectApiResponse(callbacks, {
      id: 808,
      data: { nested: false, worktree: false, worktrees: ['/second'] },
    });
  });

  it('shares one local directory read without loading another session list', async () => {
    const read = vi.spyOn(localDirectories, 'readLocalSessionDirectories').mockResolvedValue([
      { id: 'nested', directory: '/repo/subrepo', projectID: 'other' },
      { id: 'linked', directory: '/branch/app', projectID: 'project' },
    ]);
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'project', worktree: '/repo', vcs: 'git' };
      if (path.startsWith('/experimental/worktree'))
        return [{ strategy: 'git', directory: '/branch' }];
      if (path.startsWith('/session?'))
        return { data: [{ id: 'older', directory: '/branch/app', projectID: 'project' }] };
      throw new Error(`Unexpected request: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'project',
      server: callbackPart('server', {
        apiVersion: 2,
        isAttachOnly: false,
        request: serverRequest,
      }),
    });
    const path = '/varro/session-history-scope?directory=%2Frepo';
    await proxy.handleRequest(makePayload(810, 'GET', path));
    expect(serverRequest).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    const request = (id: number) =>
      proxy.handleRequest(makePayload(id, 'GET', `${path}&options=true`));
    await Promise.all([request(811), request(812)]);
    await request(813);
    expectApiResponse(callbacks, {
      id: 813,
      data: { nested: true, worktree: true, worktrees: ['/branch'] },
    });
    expect(serverRequest).toHaveBeenCalledTimes(2);
    proxy.invalidateSessionCatalog({ scopeChanged: true });
    await proxy.handleRequest(
      makePayload(815, 'GET', '/session?limit=30&search=*&roots=true&directory=%2Frepo')
    );
    expectApiResponse(callbacks, {
      id: 815,
      data: { items: [expect.objectContaining({ id: 'older' })], hasMore: false },
    });
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/session?roots=true&archived=true&limit=31',
      undefined,
      expect.objectContaining({ directory: '/branch/app', captureNextCursor: true })
    );
    expect(
      serverRequest.mock.calls.some(([, route]) => route.startsWith('/experimental/session?'))
    ).toBe(false);
    expect(read).toHaveBeenCalledExactlyOnceWith('/repo', 'project', 2, []);
    read.mockRestore();
  });

  it.each([
    { scope: 'descendants', expected: ['nested', 'subrepo'] },
    { scope: 'project', expected: ['other-checkout', 'inside-checkout'] },
  ] as const)(
    'searches * only in $scope, before paging and without appending moved links',
    async ({ scope, expected }) => {
      const serverRequest = vi.fn(async (_method: string, path: string) => {
        const url = new URL(path, 'http://localhost');
        if (url.pathname === '/project/current')
          return { id: 'project', worktree: '/repo', vcs: 'git' };
        if (url.pathname === '/experimental/worktree')
          return [
            { strategy: 'git', directory: '/linked' },
            { strategy: 'git', directory: '/repo/.trees/topic' },
          ];
        if (url.pathname === '/experimental/session' && !url.searchParams.has('search')) {
          if (!url.searchParams.has('cursor'))
            return {
              data: [
                { id: 'root', directory: '/repo', projectID: 'project' },
                { id: 'unrelated', directory: '/foreign', projectID: 'foreign' },
                { id: 'child', directory: '/repo/app', parentID: 'root', projectID: 'project' },
                { id: 'hidden', directory: '/linked', projectID: 'project' },
              ],
              nextCursor: 'older',
            };
          return {
            data: [
              { id: 'nested', directory: '/repo/app', projectID: 'project', time: { updated: 4 } },
              {
                id: 'subrepo',
                directory: '/repo/subrepo',
                projectID: 'other',
                time: { updated: 3 },
              },
              {
                id: 'other-checkout',
                directory: '/linked',
                projectID: 'project',
                time: { updated: 2 },
              },
              {
                id: 'inside-checkout',
                directory: '/repo/.trees/topic/src',
                projectID: 'project',
                time: { updated: 1 },
              },
            ],
          };
        }
        throw new Error(`Unexpected request: ${path}`);
      });
      const { proxy, callbacks } = createProxy({
        getSessionHistoryScope: () => scope,
        getTransferredSessions: () => [{ ...transferredToOutside(), title: '*' }],
        hiddenTransferIds: () => new Set(['hidden']),
        server: callbackPart('server', {
          apiVersion: 2,
          isAttachOnly: true,
          request: serverRequest,
        }),
      });
      await proxy.handleRequest(
        makePayload(816, 'GET', '/session?limit=2&search=*&roots=true&directory=%2Frepo')
      );
      expectApiResponse(callbacks, {
        id: 816,
        data: { items: expected.map((id) => expect.objectContaining({ id })), hasMore: false },
      });
      expect(proxy.isSessionCatalogInventoryAuthorized(expected[0])).toBe(true);
      expect(proxy.isSessionCatalogInventoryAuthorized('unrelated')).toBe(false);
      expect(proxy.isSessionCatalogInventoryAuthorized('root')).toBe(false);
      expect(serverRequest).toHaveBeenCalledWith(
        'GET',
        expect.stringContaining('cursor=older'),
        undefined,
        expect.objectContaining({ sessionProjectID: scope === 'project' ? 'project' : undefined })
      );
    }
  );

  it('bounds remote inventory work and only offers confirmed options', async () => {
    let pages = 0;
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'project', worktree: '/repo', vcs: 'git' };
      if (path.startsWith('/experimental/worktree')) return [];
      if (path.startsWith('/experimental/session?')) {
        const query = new URL(path, 'http://localhost').searchParams;
        expect(query.get('cursor')).toBe(pages ? `next-${pages}` : null);
        expect(query.get('limit')).toBe('250');
        if (++pages === 15)
          return { data: [{ id: 'deep', directory: '/repo/sub', projectID: 'other' }] };
        return { data: [], nextCursor: `next-${pages}` };
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, isAttachOnly: true, request: serverRequest }),
    });
    await proxy.handleRequest(
      makePayload(814, 'GET', '/varro/session-history-scope?directory=%2Frepo&options=true')
    );
    expectApiResponse(callbacks, { id: 814, data: { nested: null, worktree: false } });
    expect(pages).toBe(4);
    const older = '/varro/session-history-scope?directory=%2Frepo&options=true&older=true';
    await Promise.all([817, 818].map((id) => proxy.handleRequest(makePayload(id, 'GET', older))));
    expectApiResponse(callbacks, { id: 817, data: { nested: null, worktree: false } });
    expect(pages).toBe(14);
    await proxy.handleRequest(makePayload(819, 'GET', older));
    expectApiResponse(callbacks, { id: 819, data: { nested: true, worktree: false } });
    expect(pages).toBe(15);
    expect(proxy.isSessionCatalogInventoryAuthorized('deep')).toBe(false);
  });

  it('checks only the Git project when Worktree is still unknown, with an independent cursor', async () => {
    let globalPages = 0;
    const request = vi.fn(
      async (_method: string, path: string, _body?: unknown, options?: OpenCodeRequestOptions) => {
        if (path === '/project/current') return { id: 'p', vcs: 'git', worktree: '/repo' };
        if (path.startsWith('/experimental/worktree'))
          return [{ strategy: 'git', directory: '/linked' }];
        if (!options?.sessionProjectID)
          return {
            data: [{ id: 'nested', directory: '/repo/sub' }],
            nextCursor: `global-${++globalPages}`,
          };
        expect(options.sessionProjectID).toBe('p');
        expect(path).not.toContain('global-');
        if (!path.includes('cursor=')) return { data: [], nextCursor: 'project-next' };
        return { data: [{ id: 'old', directory: '/linked/src', projectID: 'p' }] };
      }
    );
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, isAttachOnly: true, request }),
    });
    const path = '/varro/session-history-scope?directory=%2Frepo&options=true';
    await proxy.handleRequest(makePayload(820, 'GET', path));
    expectApiResponse(callbacks, {
      id: 820,
      data: { nested: true, worktree: null, worktrees: ['/linked'] },
    });
    await proxy.handleRequest(makePayload(821, 'GET', `${path}&older=true`));
    expectApiResponse(callbacks, {
      id: 821,
      data: { nested: true, worktree: true, worktrees: ['/linked'] },
    });
    expect(globalPages).toBe(4);
    expect(proxy.isSessionCatalogInventoryAuthorized('old')).toBe(false);
  });

  it('keeps an older wildcard page available when a new session is created', async () => {
    const request = vi.fn(async (method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', vcs: 'none', worktree: '/' };
      if (method === 'POST' && path === '/session') return { id: 'new', directory: '/repo' };
      if (path.startsWith('/experimental/session?'))
        return { data: ['first', 'second'].map((id) => ({ id, directory: '/repo/sub' })) };
      throw new Error(`Unexpected request: ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(request),
      getSessionHistoryScope: () => 'descendants',
    });
    const path = '/session?directory=%2Frepo&search=*&roots=true&limit=1';
    await proxy.handleRequest(makePayload(1, 'GET', path));
    expectApiResponse(callbacks, {
      id: 1,
      data: { items: [{ id: 'first', directory: '/repo/sub' }], hasMore: true, continuation: 1 },
    });
    await proxy.handleRequest(makePayload(2, 'POST', '/session', {}));
    expectApiResponse(callbacks, { id: 2, data: expect.objectContaining({ id: 'new' }) });
    await proxy.handleRequest(makePayload(3, 'GET', `${path}&continuation=1`));
    expectApiResponse(callbacks, {
      id: 3,
      data: { items: [{ id: 'second', directory: '/repo/sub' }], hasMore: false },
    });
  });

  it('reports rows buffered for a later wildcard page with the order of their original read', async () => {
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', vcs: 'none', worktree: '/' };
      return path.includes('cursor=next')
        ? { data: [{ id: 'third', directory: '/repo/sub' }] }
        : {
            data: ['first', 'second'].map((id) => ({ id, directory: '/repo/sub' })),
            nextCursor: 'next',
          };
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(request),
      getSessionHistoryScope: () => 'descendants',
    });
    const orderOf = (id: string) =>
      vi
        .mocked(callbacks.sessionState.handleServerEvent)
        .mock.calls.find(([event]) => asRecord(asRecord(event.properties)?.info)?.id === id)?.[1];
    const path = '/session?directory=%2Frepo&search=*&roots=true&limit=1';
    await proxy.handleRequest(makePayload(1, 'GET', path));
    const between = nextReadOrder();
    await proxy.handleRequest(makePayload(2, 'GET', `${path}&continuation=1`));
    await proxy.handleRequest(makePayload(3, 'GET', `${path}&continuation=2`));
    expect(orderOf('first')).toBeLessThan(between);
    expect(orderOf('second')).toBe(orderOf('first'));
    expect(orderOf('third')).toBeGreaterThan(between);
  });

  it('resumes sparse wildcard searches and drains overflow without skipping rows or authorizing them early', async () => {
    const cursors: (string | null)[] = [];
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', vcs: 'none', worktree: '/' };
      const cursor = new URL(path, 'http://localhost').searchParams.get('cursor');
      cursors.push(cursor);
      if (cursor === 'c10')
        return {
          data: ['a', 'b', 'c'].map((id) => ({ id, directory: '/repo/sub' })),
          nextCursor: 'last',
        };
      if (cursor === 'last') return { data: [{ id: 'd', directory: '/repo/sub' }] };
      return {
        data: cursors.length === 1 ? [{ id: 'recent', directory: '/repo/sub' }] : [],
        nextCursor: `c${cursors.length}`,
      };
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(request),
      getSessionHistoryScope: () => 'descendants',
    });
    const path = '/session?directory=%2Frepo&search=*&roots=true&limit=2';
    await proxy.handleRequest(makePayload(822, 'GET', path));
    expect(cursors).toHaveLength(10);
    expectApiResponse(callbacks, {
      id: 822,
      data: { items: [{ id: 'recent', directory: '/repo/sub' }], hasMore: false, continuation: 1 },
    });
    await proxy.handleRequest(makePayload(823, 'GET', `${path}&continuation=1`));
    expectApiResponse(callbacks, {
      id: 823,
      data: {
        items: ['a', 'b'].map((id) => ({ id, directory: '/repo/sub' })),
        hasMore: true,
        continuation: 2,
      },
    });
    expect(proxy.isSessionCatalogInventoryAuthorized('c')).toBe(false);
    await proxy.handleRequest(makePayload(824, 'GET', `${path}&continuation=2`));
    expectApiResponse(callbacks, {
      id: 824,
      data: { items: ['c', 'd'].map((id) => ({ id, directory: '/repo/sub' })), hasMore: false },
    });
    expect(cursors).toEqual([null, ...Array.from({ length: 10 }, (_, i) => `c${i + 1}`), 'last']);
  });

  it('preserves the last complete cursor when the wire budget is spent and rejects invalidated continuations', async () => {
    let pages = 0;
    const request = vi.fn(
      async (_method: string, path: string, _body?: unknown, options?: OpenCodeRequestOptions) => {
        if (path === '/project/current') return { id: 'global', vcs: 'none', worktree: '/' };
        const budget = options!.responseBudget!;
        expect(options?.maxResponseBytes).toBe(4 * 1024 * 1024);
        expect(budget.bytes).toBe((16 - (pages % 4) * 4) * 1024 * 1024);
        budget.bytes -= 4 * 1024 * 1024;
        return { data: [], nextCursor: `page-${++pages}` };
      }
    );
    const { proxy, callbacks } = createProxy({
      server: serverWith(request),
      getSessionHistoryScope: () => 'descendants',
    });
    const path = '/session?directory=%2Frepo&search=*&roots=true&limit=30';
    await proxy.handleRequest(makePayload(825, 'GET', path));
    expectApiResponse(callbacks, { id: 825, data: { items: [], hasMore: false, continuation: 1 } });
    expect(pages).toBe(4);
    await proxy.handleRequest(makePayload(826, 'GET', `${path}&continuation=1`));
    expect(request.mock.calls[5]?.[1]).toContain('cursor=page-4');
    expect(pages).toBe(8);
    proxy.invalidateSessionCatalog({ movedSessionID: 'moved' });
    await proxy.handleRequest(makePayload(827, 'GET', `${path}&continuation=2`));
    expectApiResponse(callbacks, {
      id: 827,
      error: expect.stringContaining('Session history changed'),
    });
    expect(pages).toBe(8);
  });

  it('pauses instead of reporting absence when project resolution spends the deadline', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const project = deferred<unknown>();
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return project.promise;
      return { data: [{ id: 'older', directory: '/repo/sub' }] };
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(request),
      getSessionHistoryScope: () => 'descendants',
    });
    const path = '/session?directory=%2Frepo&search=*&roots=true&limit=30';
    const search = proxy.handleRequest(makePayload(831, 'GET', path));
    await settle(() => expect(request).toHaveBeenCalledOnce());
    timeout.mockRestore();
    deadline.abort();
    await search;
    expectApiResponse(callbacks, { id: 831, data: { items: [], hasMore: false, continuation: 1 } });
    project.resolve({ id: 'global', worktree: '/', vcs: 'none' });
    await proxy.handleRequest(makePayload(832, 'GET', `${path}&continuation=1`));
    expectApiResponse(callbacks, {
      id: 832,
      data: { items: [{ id: 'older', directory: '/repo/sub' }], hasMore: false },
    });
  });

  it('pauses a search when reading the project list spends the deadline', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    let listing = false;
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'project-1', worktree: '/repo' };
      if (path !== '/project') return { data: [] };
      if (!listing) {
        listing = true;
        return new Promise((_resolve, reject) => {
          deadline.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return [{ id: 'project-1', vcs: 'git' }];
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(request),
      getSessionHistoryScope: () => 'project',
    });
    const search = proxy.handleRequest(
      makePayload(833, 'GET', '/session?directory=%2Frepo&search=*&roots=true&limit=30')
    );
    await settle(() => expect(listing).toBe(true));
    timeout.mockRestore();
    deadline.abort();
    await search;
    expectApiResponse(callbacks, { id: 833, data: { items: [], hasMore: false, continuation: 1 } });
    // The unidentified project is not cached as non-Git.
    await proxy.handleRequest(
      makePayload(834, 'GET', '/varro/session-history-scope?directory=%2Frepo')
    );
    expectApiResponse(callbacks, {
      id: 834,
      data: { scope: 'directory', git: true, projectID: 'project-1' },
    });
  });

  it('charges fallback discovery and wildcard pages to one batch when local SQLite is unavailable', async () => {
    const read = vi
      .spyOn(localDirectories, 'readLocalSessionDirectories')
      .mockRejectedValue(new Error('unavailable'));
    let pages = 0;
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', worktree: '/', vcs: 'none' };
      return { data: [], nextCursor: `page-${++pages}` };
    });
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, isAttachOnly: false, request }),
      getSessionHistoryScope: () => 'descendants',
    });
    await proxy.handleRequest(
      makePayload(833, 'GET', '/session?directory=%2Frepo&search=*&roots=true&limit=30')
    );
    expectApiResponse(callbacks, { id: 833, data: { items: [], hasMore: false, continuation: 1 } });
    expect(pages).toBe(10);
    read.mockRestore();
  });

  it('merges local directory results in order across continuations without re-reading buffered pages', async () => {
    const read = vi.spyOn(localDirectories, 'readLocalSessionDirectories').mockResolvedValue([
      { id: 'new', directory: '/repo/a' },
      { id: 'middle', directory: '/repo/b' },
    ]);
    const request = vi.fn(
      async (_method: string, path: string, _body?: unknown, options?: OpenCodeRequestOptions) => {
        if (path === '/project/current') return { id: 'global', worktree: '/', vcs: 'none' };
        const directory = options?.directory;
        return {
          data:
            directory === '/repo/a'
              ? [
                  { id: 'new', directory, time: { updated: 3 } },
                  { id: 'old', directory, time: { updated: 1 } },
                ]
              : [{ id: 'middle', directory, time: { updated: 2 } }],
        };
      }
    );
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, isAttachOnly: false, request }),
      getSessionHistoryScope: () => 'descendants',
    });
    const path = '/session?directory=%2Frepo&search=*&roots=true&limit=2';
    await proxy.handleRequest(makePayload(834, 'GET', path));
    expectApiResponse(callbacks, {
      id: 834,
      data: {
        items: ['new', 'middle'].map((id) => expect.objectContaining({ id })),
        hasMore: true,
        continuation: 1,
      },
    });
    await proxy.handleRequest(makePayload(835, 'GET', `${path}&continuation=1`));
    expectApiResponse(callbacks, {
      id: 835,
      data: { items: [expect.objectContaining({ id: 'old' })], hasMore: false },
    });
    expect(request).toHaveBeenCalledTimes(3);
    read.mockRestore();
  });

  it('retries oversized pages at the same cursor and resumes a timed out read', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const pending = deferred<unknown>();
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', vcs: 'none', worktree: '/' };
      if (!path.includes('cursor=')) return { data: [], nextCursor: 'retry' };
      if (path.includes('limit=250')) throw new OpenCodeResponseTooLargeError(4 * 1024 * 1024);
      if (!deadline.signal.aborted) return pending.promise;
      return { data: [{ id: 'found', directory: '/repo/sub' }] };
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(request),
      getSessionHistoryScope: () => 'descendants',
    });
    const path = '/session?directory=%2Frepo&search=*&roots=true&limit=30';
    const search = proxy.handleRequest(makePayload(828, 'GET', path));
    await settle(() => expect(request).toHaveBeenCalledTimes(4));
    expect(timeout).toHaveBeenCalledWith(5000);
    timeout.mockRestore();
    deadline.abort();
    await search;
    expectApiResponse(callbacks, { id: 828, data: { items: [], hasMore: false, continuation: 1 } });
    await proxy.handleRequest(makePayload(829, 'GET', `${path}&continuation=1`));
    expect(request.mock.calls[4]?.[1]).toContain('limit=125&cursor=retry');
    expectApiResponse(callbacks, {
      id: 829,
      data: { items: [{ id: 'found', directory: '/repo/sub' }], hasMore: false },
    });
    pending.resolve({ data: [] });
  });

  it.each([
    '/varro/session-history-scope?directory=%2Frepo&options=true',
    '/session?directory=%2Frepo&search=*&roots=true&limit=30',
  ])('aborts pending history reads for %s', async (path) => {
    const pending = deferred<unknown>();
    let signal: AbortSignal | undefined;
    const request = vi.fn(
      async (_method: string, route: string, _body?: unknown, options?: OpenCodeRequestOptions) => {
        if (route === '/project/current') return { id: 'global', vcs: 'none', worktree: '/' };
        signal = options?.signal;
        return pending.promise;
      }
    );
    const { proxy } = createProxy({
      server: serverWith(request),
      getSessionHistoryScope: () => 'descendants',
    });
    const task = proxy.handleRequest({ ...makePayload(830, 'GET', path), cancelKey: 'history' });
    await settle(() => expect(signal).toBeDefined());
    proxy.cancelRequest({ id: 830, cancelKey: 'history' });
    await task;
    expect(signal?.aborted).toBe(true);
    pending.resolve({ data: [{ id: 'late', directory: '/repo/sub' }] });
    expect(proxy.isSessionCatalogInventoryAuthorized('late')).toBe(false);
  });

  it('pages past unrelated non-Git folders and stops at the first visible descendant', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', worktree: '/', vcs: 'none' };
      if (path.startsWith('/experimental/session?'))
        return path.includes('cursor=next')
          ? { data: [{ id: 'inside', directory: '/repo/child' }], nextCursor: 'unused' }
          : { data: [{ id: 'outside', directory: '/repo-old' }], nextCursor: 'next' };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(
      makePayload(805, 'GET', '/varro/session-history-scope?directory=%2Frepo&options=true')
    );
    expectApiResponse(callbacks, { id: 805, data: { nested: true, worktree: false } });
    expect(serverRequest).toHaveBeenCalledTimes(3);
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
      server: callbackPart('server', {
        request: vi.fn(() => Promise.resolve({ id: 'project-1', worktree: '/repo', vcs: 'git' })),
      }),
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
    expectApiResponse(callbacks, {
      id: 2247,
      data: { scope: 'project', git: true, projectID: 'project-1' },
    });
  });

  it('resolves project VCS from the project list when the current project omits it', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'project-1', worktree: '/repo' };
      if (path === '/project') return [{ id: 'project-1', canonical: '/repo', vcs: 'git' }];
      throw new Error(`Unexpected path: ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      associateSessionHistoryScope: vi.fn(() => Promise.resolve()),
    });
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(
      makePayload(2248, 'GET', '/varro/session-history-scope?directory=%2Frepo')
    );

    expectApiResponse(callbacks, {
      id: 2248,
      data: { scope: 'directory', git: true, projectID: 'project-1' },
    });
  });

  describe('when the project list needed to identify Git cannot be read', () => {
    const failure = new Error('OpenCode request timed out');

    /** `/project/current` omits VCS, as OpenCode V2 does, so each lookup also reads `/project`. */
    function createUnidentifiedProject() {
      const state = { failing: true };
      const serverRequest = vi.fn(async (_method: string, path: string) => {
        if (path === '/project/current') return { id: 'project-1', worktree: '/repo' };
        if (path === '/project') {
          if (state.failing) throw failure;
          return [{ id: 'project-1', canonical: '/repo', vcs: 'git' }];
        }
        if (path === '/session/status') return { 'other-worktree': { type: 'busy' } };
        return [{ id: 'other-worktree', directory: '/worktrees/other', projectID: 'project-1' }];
      });
      const associateSessionHistoryScope = vi.fn(() => Promise.resolve());
      const updateSessionHistoryScope = vi.fn(() => Promise.resolve());
      const sessionHistoryRestored = vi.fn();
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        getSessionHistoryScope: () => 'project',
        getSessionHistoryScopeByKey: () => 'project',
        associateSessionHistoryScope,
        updateSessionHistoryScope,
        sessionHistoryRestored,
      });
      return {
        state,
        sessionHistoryRestored,
        serverRequest,
        proxy,
        callbacks,
        associateSessionHistoryScope,
        updateSessionHistoryScope,
      };
    }

    it('fails the status check instead of reading subfolder history, then recovers', async () => {
      const { state, serverRequest, proxy, callbacks } = createUnidentifiedProject();
      await proxy.handleRequest(makePayload(22486, 'GET', '/session/status'));
      expectApiResponse(callbacks, {
        id: 22486,
        error: 'Could not load session statuses from: /repo',
      });
      expect(serverRequest.mock.calls.map(([, path]) => path)).toEqual([
        '/project/current',
        '/project',
      ]);

      state.failing = false;
      await proxy.handleRequest(makePayload(22487, 'GET', '/session/status'));
      expectApiResponse(callbacks, { id: 22487, data: { 'other-worktree': { type: 'busy' } } });
    });

    it('fails the session list instead of listing subfolder sessions', async () => {
      const { serverRequest, proxy, callbacks } = createUnidentifiedProject();
      await proxy.handleRequest(makePayload(22488, 'GET', '/session?limit=20&directory=%2Frepo'));
      expectApiResponse(callbacks, { id: 22488, error: failure.message });
      expect(serverRequest).toHaveBeenCalledTimes(2);
    });

    it('lists only the folder once startup asks for it, until the project can be read', async () => {
      const fixture = createUnidentifiedProject();
      const { proxy, callbacks, state } = fixture;
      const own = { id: 'own', directory: '/repo', projectID: 'project-1' };
      const other = { id: 'other-worktree', directory: '/worktrees/other', projectID: 'project-1' };
      const respond = async (_method: string, path: string) => {
        if (path === '/project/current') return { id: 'project-1', worktree: '/repo' };
        if (path === '/project') {
          if (state.failing) throw failure;
          return [{ id: 'project-1', canonical: '/repo', vcs: 'git' }];
        }
        if (path === '/session/status') return { own: { type: 'busy' } };
        if (path === '/question' || path === '/permission') return [];
        return path.includes('scope=project') ? [own, other] : [own];
      };
      vi.mocked(callbacks.server.request).mockImplementation(respond as never);
      const read = async (id: number, method: string, path: string) => {
        await proxy.handleRequest(makePayload(id, method, path));
        const response = vi
          .mocked(callbacks.postApiResponse)
          .mock.calls.find(([, payload]) => payload.id === id)?.[1];
        return response && 'error' in response && response.error ? response.error : response?.data;
      };
      const listed = async (id: number) => {
        const page = (await read(id, 'GET', '/session?limit=20')) as {
          items: Array<{ id: string }>;
          folderOnly?: boolean;
        };
        return [page.items.map((item) => item.id), page.folderOnly];
      };
      const folderOnly = '/varro/session-history-folder-only';

      // Without a failed lookup there is nothing to work around.
      await expect(read(1, 'POST', folderOnly)).resolves.toBe(false);
      await expect(read(2, 'GET', '/session?limit=20')).resolves.toBe(failure.message);
      await expect(read(3, 'POST', folderOnly)).resolves.toBe(true);

      await expect(listed(4)).resolves.toEqual([['own'], true]);
      await expect(read(5, 'GET', '/session/status')).resolves.toEqual({ own: { type: 'busy' } });
      await expect(read(6, 'GET', '/question')).resolves.toEqual([]);
      await expect(read(7, 'GET', '/permission')).resolves.toEqual([]);
      expect(proxy.isSessionCatalogEventAuthorized('new', '/repo')).toBe(true);
      expect(proxy.isSessionCatalogEventAuthorized('other-worktree', '/worktrees/other')).toBe(
        false
      );
      // Absence from a folder-only list must not clear another worktree's permission mode.
      await expect(proxy.loadPermissionModeRecoveryCatalog()).resolves.toMatchObject({
        complete: false,
      });

      const historyMode = '/varro/session-history-scope?directory=%2Frepo';
      await expect(read(8, 'GET', historyMode)).resolves.toBe(failure.message);
      await expect(listed(9)).resolves.toEqual([['own'], true]);
      expect(fixture.sessionHistoryRestored).not.toHaveBeenCalled();

      state.failing = false;
      await expect(read(10, 'GET', historyMode)).resolves.toMatchObject({ scope: 'project' });
      expect(fixture.sessionHistoryRestored).toHaveBeenCalledOnce();
      await expect(listed(11)).resolves.toEqual([['other-worktree', 'own'], undefined]);
      expect(fixture.updateSessionHistoryScope).not.toHaveBeenCalled();
    });

    describe('with several folders open', () => {
      const folderOnly = '/varro/session-history-folder-only';

      /** Both folders saved Worktree. Each has one chat of its own and one in a worktree. */
      function createUnidentifiedFolders() {
        const failing = new Set(['/repo-a', '/repo-b']);
        const lookups: string[] = [];
        const held = new Map<string, Promise<void>>();
        const respond = async (
          _method: string,
          path: string,
          _body: unknown,
          options?: { directory?: string }
        ) => {
          const root = options?.directory ?? '';
          const project = root.slice(1);
          if (path === '/project/current') return { id: project, worktree: root };
          if (path === '/project') {
            lookups.push(root);
            await held.get(root);
            if (failing.has(root)) throw failure;
            return [{ id: project, canonical: root, vcs: 'git' }];
          }
          if (path === '/session/status') return {};
          const own = { id: `${project}-own`, directory: root, projectID: project };
          return path.includes('scope=project')
            ? [own, { ...own, id: `${project}-feature`, directory: `/worktrees${root}` }]
            : [own];
        };
        const updateSessionHistoryScope = vi.fn(() => Promise.resolve());
        const sessionHistoryRestored = vi.fn();
        const { proxy, callbacks } = createProxy({
          contextProvider: siblingRootsContextProvider('/repo-a'),
          server: serverWith(vi.fn(respond)),
          getSessionHistoryScope: () => 'project',
          getSessionHistoryScopeByKey: () => 'project',
          associateSessionHistoryScope: vi.fn(() => Promise.resolve()),
          updateSessionHistoryScope,
          sessionHistoryRestored,
        });
        let id = 0;
        const read = async (method: string, path: string) => {
          id += 1;
          await proxy.handleRequest(makePayload(id, method, path));
          return vi.mocked(callbacks.postApiResponse).mock.calls.at(-1)![1] as {
            data?: unknown;
            error?: string;
          };
        };
        const listed = async () => {
          const { data } = await read('GET', '/session?limit=20');
          const page = data as { items: Array<{ id: string }>; folderOnly?: true };
          return { ids: page.items.map((item) => item.id).toSorted(), folderOnly: page.folderOnly };
        };
        /** Fails startup's first reads, as the view does before it asks for folder chats only. */
        const start = async () => {
          await expect(read('GET', '/session/status')).resolves.toHaveProperty(
            'error',
            'Could not load session statuses from: /repo-a, /repo-b'
          );
          await expect(read('POST', folderOnly)).resolves.toHaveProperty('data', true);
          await expect(listed()).resolves.toEqual({
            ids: ['repo-a-own', 'repo-b-own'],
            folderOnly: true,
          });
        };
        return {
          failing,
          held,
          lookups,
          read,
          listed,
          start,
          updateSessionHistoryScope,
          sessionHistoryRestored,
        };
      }

      it('recovers each folder in the background, without a selected folder', async () => {
        vi.useFakeTimers();
        try {
          const fixture = createUnidentifiedFolders();
          await fixture.start();
          fixture.failing.delete('/repo-a');
          await vi.advanceTimersByTimeAsync(30_000);
          await fixture.read('GET', '/session/status');
          await vi.advanceTimersByTimeAsync(0);
          expect(fixture.sessionHistoryRestored).toHaveBeenCalledOnce();
          await expect(fixture.listed()).resolves.toEqual({
            ids: ['repo-a-feature', 'repo-a-own', 'repo-b-own'],
            folderOnly: true,
          });

          fixture.failing.clear();
          await vi.advanceTimersByTimeAsync(30_000);
          await fixture.read('GET', '/session/status');
          await vi.advanceTimersByTimeAsync(0);
          expect(fixture.sessionHistoryRestored).toHaveBeenCalledTimes(2);
          await expect(fixture.listed()).resolves.toEqual({
            ids: ['repo-a-feature', 'repo-a-own', 'repo-b-feature', 'repo-b-own'],
            folderOnly: undefined,
          });
          expect(fixture.updateSessionHistoryScope).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it.each(['fails', 'succeeds'])(
        'covers a folder whose slower lookup %s after another folder failed',
        async (outcome) => {
          const fixture = createUnidentifiedFolders();
          const slow = deferred<void>();
          fixture.held.set('/repo-b', slow.promise);
          // Pending requests need every folder, so they fail with the first one.
          await expect(fixture.read('GET', '/question')).resolves.toHaveProperty(
            'error',
            failure.message
          );
          await expect(fixture.read('POST', folderOnly)).resolves.toHaveProperty('data', true);
          if (outcome === 'succeeds') fixture.failing.delete('/repo-b');
          slow.resolve();
          await vi.waitFor(() =>
            expect(fixture.sessionHistoryRestored).toHaveBeenCalledTimes(
              outcome === 'succeeds' ? 1 : 0
            )
          );
          await expect(fixture.listed()).resolves.toEqual({
            ids:
              outcome === 'succeeds'
                ? ['repo-a-own', 'repo-b-feature', 'repo-b-own']
                : ['repo-a-own', 'repo-b-own'],
            folderOnly: true,
          });
          await expect(fixture.read('GET', '/session/status')).resolves.toHaveProperty('data', {});
        }
      );

      it('restores only the selected folder when its Retry succeeds', async () => {
        const fixture = createUnidentifiedFolders();
        await fixture.start();
        const mode = '/varro/session-history-scope?directory=%2Frepo-b';
        await expect(fixture.read('GET', mode)).resolves.toHaveProperty('error', failure.message);
        expect(fixture.sessionHistoryRestored).not.toHaveBeenCalled();

        fixture.failing.delete('/repo-b');
        fixture.lookups.length = 0;
        await expect(fixture.read('GET', mode)).resolves.toMatchObject({
          data: { scope: 'project', git: true },
        });
        expect(fixture.lookups).toEqual(['/repo-b']);
        expect(fixture.sessionHistoryRestored).toHaveBeenCalledOnce();
        await expect(fixture.listed()).resolves.toEqual({
          ids: ['repo-a-own', 'repo-b-feature', 'repo-b-own'],
          folderOnly: true,
        });
        expect(fixture.updateSessionHistoryScope).not.toHaveBeenCalled();
      });
    });

    it('rechecks the project in the background while it lists only the folder', async () => {
      vi.useFakeTimers();
      try {
        const { proxy, state, serverRequest, sessionHistoryRestored } = createUnidentifiedProject();
        const status = (id: number) =>
          proxy.handleRequest(makePayload(id, 'GET', '/session/status'));
        const lookups = () => serverRequest.mock.calls.filter(([, path]) => path === '/project');
        await status(1);
        await proxy.handleRequest(makePayload(2, 'POST', '/varro/session-history-folder-only'));
        state.failing = false;
        await status(3);
        expect(lookups()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(30_000);
        await status(4);
        await vi.advanceTimersByTimeAsync(0);
        expect(lookups()).toHaveLength(2);
        expect(sessionHistoryRestored).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['reading', 'GET', '/varro/session-history-scope?directory=%2Frepo', undefined],
      ['saving', 'POST', '/varro/session-history-scope?directory=%2Frepo', { scope: 'project' }],
    ])(
      'reports the failure when %s the history mode, and keeps the saved one',
      async (_name, method, path, body) => {
        const fixture = createUnidentifiedProject();
        await fixture.proxy.handleRequest(makePayload(22489, method, path, body));
        expectApiResponse(fixture.callbacks, { id: 22489, error: failure.message });
        expect(fixture.associateSessionHistoryScope).not.toHaveBeenCalled();
        expect(fixture.updateSessionHistoryScope).not.toHaveBeenCalled();
      }
    );
  });

  it('treats a project that the project list does not mark as Git as non-Git', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', worktree: '/' };
      return [{ id: 'global', canonical: '/' }];
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(
      makePayload(22490, 'GET', '/varro/session-history-scope?directory=%2Frepo')
    );
    expectApiResponse(callbacks, {
      id: 22490,
      data: { scope: 'directory', git: false, projectID: undefined },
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
    await settle(() => expect(serverRequest).toHaveBeenCalledOnce());
    currentProject.resolve({ id: 'project-1', worktree: '/repo', vcs: 'git' });
    await Promise.all([first, second]);

    proxy.invalidateSessionCatalog();
    await proxy.handleRequest(
      makePayload(22473, 'GET', '/varro/session-history-scope?directory=%2Frepo')
    );

    expect(serverRequest).toHaveBeenCalledTimes(2);
  });

  it('answers a retried status check while an older project lookup is stuck', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      let lookups = 0;
      const serverRequest = vi.fn((_method: string, path: string) => {
        if (path === '/session/status') return Promise.resolve({ 'session-1': { type: 'busy' } });
        if (path !== '/project/current')
          return Promise.resolve([{ id: 'session-1', directory: '/repo', projectID: 'project-1' }]);
        lookups += 1;
        return lookups === 1
          ? new Promise(() => {})
          : Promise.resolve({ id: 'project-1', worktree: '/repo', vcs: 'git' });
      });
      const { proxy, callbacks } = createProxy({
        getSessionHistoryScope: () => 'project',
        server: serverWith(serverRequest),
      });
      void proxy.handleRequest(makePayload(22476, 'GET', '/session/status'));
      await vi.waitFor(() => expect(lookups).toBe(1));
      now.mockReturnValue(5_999);
      void proxy.handleRequest(makePayload(22477, 'GET', '/session/status'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lookups).toBe(1);
      expect(callbacks.postApiResponse).not.toHaveBeenCalled();

      now.mockReturnValue(6_000);
      await proxy.handleRequest(makePayload(22478, 'GET', '/session/status'));
      expect(lookups).toBe(2);
      expectApiResponse(callbacks, { id: 22478, data: { 'session-1': { type: 'busy' } } });
    } finally {
      now.mockRestore();
    }
  });

  it('reuses a slow project lookup once it has answered', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const lookup = deferred<{ id: string; worktree: string; vcs: string }>();
      const serverRequest = vi.fn((_method: string, path: string) =>
        path === '/project/current' ? lookup.promise : Promise.resolve([])
      );
      const { proxy } = createProxy({ server: serverWith(serverRequest) });
      const path = '/varro/session-history-scope?directory=%2Frepo';
      const slow = proxy.handleRequest(makePayload(22482, 'GET', path));
      await vi.waitFor(() => expect(requestsTo(serverRequest, '/project/current')).toBe(1));
      now.mockReturnValue(9_000);
      lookup.resolve({ id: 'project-1', worktree: '/repo', vcs: 'git' });
      await slow;
      now.mockReturnValue(10_999);
      await proxy.handleRequest(makePayload(22483, 'GET', path));
      expect(requestsTo(serverRequest, '/project/current')).toBe(1);
      now.mockReturnValue(11_000);
      await proxy.handleRequest(makePayload(22484, 'GET', path));
      expect(requestsTo(serverRequest, '/project/current')).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  describe('late project lookups', () => {
    type Project = { id: string; worktree: string; vcs: string };
    const rows = [
      { id: 'old', directory: '/worktrees/old', projectID: 'project-1' },
      { id: 'new', directory: '/worktrees/new', projectID: 'project-2' },
    ];

    /** The first lookup waits for `finish`; later ones answer with the current project. */
    function createLateLookup() {
      const state = { scope: 'project' as 'project' | 'directory', projectID: 'project-1' };
      const late = deferred<Project>();
      let lookups = 0;
      const serverRequest = vi.fn((_method: string, path: string) => {
        if (path === '/project/current') {
          lookups += 1;
          if (lookups === 1) return late.promise;
          return Promise.resolve({ id: state.projectID, worktree: '/repo', vcs: 'git' });
        }
        if (path === '/session/status') return Promise.resolve({});
        // Only a project-wide list includes other worktrees.
        return Promise.resolve(path.includes('scope=project') ? rows : []);
      });
      const { proxy, callbacks } = createProxy({
        getSessionHistoryScope: () => state.scope,
        server: serverWith(serverRequest),
      });
      vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
        path === '/repo' ? '/repo' : null
      );
      return {
        proxy,
        serverRequest,
        state,
        started: () => vi.waitFor(() => expect(lookups).toBe(1)),
        finish: () => late.resolve({ id: 'project-1', worktree: '/repo', vcs: 'git' }),
        narrow: () => {
          state.scope = 'directory';
          proxy.invalidateSessionCatalog({ scopeChanged: true });
        },
        authorized: () =>
          rows.map((row) => row.id).filter((id) => proxy.isSessionCatalogInventoryAuthorized(id)),
      };
    }

    it.each([
      ['a status check', 'GET', '/session/status'],
      ['a pending permission read', 'GET', '/permission'],
    ])('does not restore access revoked during %s', async (_name, method, path) => {
      const { proxy, started, finish, narrow, authorized } = createLateLookup();
      const slow = proxy.handleRequest(makePayload(22479, method, path));
      await started();
      narrow();
      finish();
      await slow;
      expect(authorized()).toEqual([]);
    });

    it('does not restore access revoked during permission recovery', async () => {
      const { proxy, started, finish, narrow, authorized } = createLateLookup();
      const slow = proxy.loadPermissionModeRecoveryCatalog();
      await started();
      narrow();
      finish();
      await expect(slow).resolves.toMatchObject({ complete: false });
      expect(authorized()).toEqual([]);
    });

    it('decides a session check again when access changed during its lookup', async () => {
      const { proxy, started, finish, narrow, authorized } = createLateLookup();
      const slow = proxy.authorizeSessionDirectory('old', '/worktrees/old');
      await started();
      narrow();
      finish();
      await expect(slow).resolves.toBe(false);
      expect(authorized()).toEqual([]);
    });

    it('keeps a session check valid when access is still granted after its lookup', async () => {
      const { proxy, started, finish } = createLateLookup();
      const slow = proxy.authorizeSessionDirectory('old', '/worktrees/old');
      await started();
      proxy.invalidateSessionCatalog();
      finish();
      await expect(slow).resolves.toBe(true);
    });

    it('does not restore access revoked while a session event waited for a slow list', async () => {
      const { proxy, serverRequest, finish, narrow, authorized } = createLateLookup();
      finish();
      await proxy.handleRequest(makePayload(22485, 'GET', '/session/status'));
      expect(authorized()).toEqual(['old']);
      const list = deferred<object[]>();
      const isList = (path: string) => path.includes('scope=project');
      const lists = () => serverRequest.mock.calls.filter(([, path]) => isList(path)).length;
      const before = lists();
      const answer = serverRequest.getMockImplementation()!;
      serverRequest.mockImplementation((method, path) =>
        isList(path) && lists() === before + 1 ? list.promise : answer(method, path)
      );
      // Both events report a new directory, so the second waits to refresh after the first.
      const events = ['/worktrees/a', '/worktrees/b'].map((directory) =>
        proxy.refreshSessionCatalogEventAuthorization(['old'], directory)
      );
      await vi.waitFor(() => expect(lists()).toBe(before + 1));
      narrow();
      list.resolve(rows);
      await expect(Promise.all(events)).resolves.toEqual([false, false]);
      expect(authorized()).toEqual([]);
    });

    it('uses the newer project when a replaced lookup answers late', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      try {
        const { proxy, state, started, finish, authorized } = createLateLookup();
        const slow = proxy.handleRequest(makePayload(22480, 'GET', '/session/status'));
        await started();
        now.mockReturnValue(6_000);
        state.projectID = 'project-2';
        await proxy.handleRequest(makePayload(22481, 'GET', '/session/status'));
        expect(authorized()).toEqual(['new']);
        finish();
        await slow;
        expect(authorized()).toEqual(['new']);
      } finally {
        now.mockRestore();
      }
    });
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

    expectApiResponse(callbacks, { id: 22474, data: { visible: { type: 'busy' } } });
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
    const { proxy, callbacks } = createProjectScopeProxy(serverRequest);

    await proxy.handleRequest(makePayload(22475, 'GET', '/session/status'));

    expectApiResponse(callbacks, { id: 22475, data: { 'nested-session': { type: 'busy' } } });
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/status', undefined, {
      directory: nestedDirectory,
    });
  });

  it('keeps project-catalog statuses when a worktree directory was deleted', async () => {
    const serverRequest = vi.fn(
      async (_method: string, path: string, _body?: unknown, options?: { directory?: string }) => {
        if (path === '/project/current') {
          return { id: 'project-1', worktree: '/repo', vcs: 'git' };
        }
        if (path === '/session?limit=1000000&scope=project') {
          return [
            { id: 'local-session', projectID: 'project-1', directory: '/repo' },
            {
              id: 'deleted-worktree-session',
              projectID: 'project-1',
              directory: '/worktrees/deleted',
            },
          ];
        }
        if (path === '/session/status') {
          if (options?.directory === '/worktrees/deleted') {
            throw new Error('404 Location not found');
          }
          return options?.directory === '/repo' ? { 'local-session': { type: 'busy' } } : {};
        }
        throw new Error(`Unexpected path: ${path}`);
      }
    );
    const { proxy, callbacks } = createProjectScopeProxy(serverRequest);

    await proxy.handleRequest(makePayload(22475, 'GET', '/session/status'));

    expectApiResponse(callbacks, { id: 22475, data: { 'local-session': { type: 'busy' } } });

    // Later polls keep the same answer without asking about the removed folder again.
    await proxy.handleRequest(makePayload(22477, 'GET', '/session/status'));
    expectApiResponse(callbacks, { id: 22477, data: { 'local-session': { type: 'busy' } } });
    expect(
      serverRequest.mock.calls.filter(
        ([, path, , options]) =>
          path === '/session/status' && options?.directory === '/worktrees/deleted'
      )
    ).toHaveLength(1);
  });

  it.each(['/permission', '/question'])(
    'reports partial %s coverage when a worktree directory was deleted',
    async (endpoint) => {
      const request = { id: 'request-local', sessionID: 'local-session' };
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
          if (path === '/session?limit=1000000&scope=project') {
            return [
              { id: 'local-session', projectID: 'project-1', directory: '/repo' },
              {
                id: 'deleted-worktree-session',
                projectID: 'project-1',
                directory: '/worktrees/deleted',
              },
            ];
          }
          if (path === endpoint) {
            if (options?.directory === '/worktrees/deleted') {
              throw new Error('404 Location not found');
            }
            return options?.directory === '/repo' ? [request] : [];
          }
          throw new Error(`Unexpected path: ${path}`);
        }
      );
      const { proxy, callbacks } = createProjectScopeProxy(serverRequest);

      await proxy.handleRequest(makePayload(22476, 'GET', endpoint));

      expectApiResponse(callbacks, {
        id: 22476,
        data: { items: [request], unavailableSessionIDs: ['deleted-worktree-session'] },
      });
      expect(callbacks.sessionState.reconcilePendingAttention).toHaveBeenCalledWith(
        endpoint.slice(1),
        [request],
        expect.anything(),
        new Set(['local-session'])
      );

      // A skipped folder must still count as unavailable, or its pending requests would resolve.
      await proxy.handleRequest(makePayload(22478, 'GET', endpoint));
      expectApiResponse(callbacks, {
        id: 22478,
        data: { items: [request], unavailableSessionIDs: ['deleted-worktree-session'] },
      });
      expect(
        serverRequest.mock.calls.filter(
          ([, path, , options]) => path === endpoint && options?.directory === '/worktrees/deleted'
        )
      ).toHaveLength(1);
    }
  );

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
    const { proxy, callbacks } = createProjectScopeProxy(serverRequest);

    await proxy.handleRequest(makePayload(22478, 'GET', '/session/status'));

    expectApiResponse(callbacks, {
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
    const { proxy } = createProjectScopeProxy(serverRequest);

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
        const { proxy, callbacks } = createProjectScopeProxy(serverRequest);

        await proxy.handleRequest(makePayload(22476, 'GET', '/session/status'));
        expectApiResponse(callbacks, { id: 22476, data: {} });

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

        expectApiResponse(callbacks, { id: 22477, data: { 'nested-session': { type: 'busy' } } });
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
    expectApiResponse(callbacks, { id: 2244, data: { 'project-session': { type: 'busy' } } });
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
    const { proxy, callbacks } = createProjectScopeProxy(serverRequest);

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
    expectApiResponse(callbacks, {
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
    const { proxy } = createProjectScopeProxy(serverRequest);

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
    const { proxy, callbacks } = createProjectScopeProxy(serverRequest, 'descendants');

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
    const { proxy, callbacks } = createProjectScopeProxy(serverRequest, 'descendants');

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
    expectApiResponse(callbacks, {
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
    const { proxy, callbacks } = createProjectScopeProxy(serverRequest);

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
    expectApiResponse(callbacks, {
      id: 22435,
      error: 'Workspace directory is not an open workspace folder',
    });
    nowSpy.mockRestore();
  });

  it('limits project scope to descendants for a non-Git folder', async () => {
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/project/current') return { id: 'global', worktree: '/' };
      if (path === '/project') return [{ id: 'global', canonical: '/' }];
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

    expectApiResponse(callbacks, {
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
    expectApiResponse(callbacks, {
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

    expectApiResponse(callbacks, {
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
    expectApiResponse(callbacks, {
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
      expectApiResponse(callbacks, {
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
      expectApiResponse(callbacks, { id: 2249, error: message });
    }
  );

  it('explains missing folders instead of returning an authoritative empty unpaginated history', async () => {
    const serverRequest = vi.fn(async () => {
      throw new Error('404 Location not found');
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(2250, 'GET', '/session'));
    expectApiResponse(callbacks, {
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
      expectApiResponse(callbacks, { id: 2251, error: '404 Location not found' });
      expect(callbacks.sessionState.reconcilePendingAttention).not.toHaveBeenCalled();
    }
  );

  it('preserves status snapshots and reports recovery when a required folder disappears', async () => {
    const serverRequest = vi.fn(async () => {
      throw new Error('404 Location not found');
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });
    await proxy.handleRequest(makePayload(2252, 'GET', '/session/status'));
    expectApiResponse(callbacks, {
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

    expectApiResponse(callbacks, {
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
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({
          workspacePath: '/repo-a',
          workspaceFolders: [
            { name: 'repo-a', path: '/repo-a' },
            { name: 'repo-b', path: '/repo-b' },
          ],
        }),
      }),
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
      metadata: { secret: true },
    });
    expect(projectedLocal).not.toHaveProperty('permission');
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
    expectApiResponse(callbacks, {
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
      sessionTrash: callbackPart('sessionTrash', {
        filterVisibleSessionRequests: filterQuestions as never,
      }),
    });
    await proxy.handleRequest(makePayload(23, 'GET', '/question'));
    expect(filterQuestions).toHaveBeenCalledWith(questions);
    expectApiResponse(callbacks, { id: 23, data: filtered });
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
        server: callbackPart('server', {
          request: vi.fn(() => Promise.resolve([visible, foreign, extensionHidden, trashed])),
        }),
        sessionState: callbackPart('sessionState', {
          getSessionWorkspaceMatch: vi.fn((sessionID: string) => sessionID !== 'foreign'),
          reconcilePendingAttention,
        }),
        hiddenSessions: callbackPart('hiddenSessions', {
          filterVisibleSessionRequests: vi.fn(<T extends { sessionID: string }>(items: T[]) =>
            items.filter((item) => item.sessionID !== 'hidden')
          ) as never,
        }),
        sessionTrash: callbackPart('sessionTrash', {
          filterVisibleSessionRequests: vi.fn(<T extends { sessionID: string }>(items: T[]) =>
            items.filter((item) => item.sessionID !== 'trashed')
          ) as never,
        }),
      });

      await proxy.handleRequest(makePayload(231, 'GET', path));

      expect(reconcilePendingAttention).toHaveBeenCalledWith(
        kind,
        [visible],
        { kind, mutationRevision: 0, requestGeneration: 1 },
        new Set()
      );
      expectApiResponse(callbacks, { id: 231, data: [visible] });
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
      const manager = createSessionStateManager();
      for (const id of ['session-old', 'session-new']) {
        manager.handleServerEvent({
          type: 'session.updated',
          properties: { info: { id, directory: '/repo' } },
        });
      }
      const { proxy } = createProxy({
        server: callbackPart('server', {
          request: vi.fn((_method: string, requestPath: string) => {
            if (requestPath !== path) throw new Error(`Unexpected request: ${requestPath}`);
            requestCount += 1;
            return requestCount === 1 ? firstResponse.promise : secondResponse.promise;
          }),
        }),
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
});
