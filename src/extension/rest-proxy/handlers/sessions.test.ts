/* oxlint-disable anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  deferred,
  settle,
  workspaceContext,
  createCallbacks,
  serverWith,
  callbackPart,
  createProxy,
  expectApiResponse,
  makePayload,
  requestsTo,
  recycleBinEntry,
} from '../../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';
import type { RestProxyCallbacks } from '../types';

describe('RestProxy sessions', () => {
  it('updates pinned sessions without starting OpenCode', async () => {
    const setPinned = vi.fn(() => Promise.resolve(['session-1']));
    const { proxy, callbacks } = createProxy({
      pinnedSessions: callbackPart('pinnedSessions', { setPinned }),
    });

    await proxy.handleRequest(
      makePayload(8, 'POST', '/varro/session/session-1/pin', { pinned: true })
    );

    expect(setPinned).toHaveBeenCalledWith('session-1', true);
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 8, data: ['session-1'] });
  });

  it('updates todo sessions and rejects malformed todo requests', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(
      makePayload(10, 'POST', '/varro/session/session-1/todo', { todo: true })
    );
    expect(callbacks.todoSessions.setTodo).toHaveBeenCalledWith('session-1', true);
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 10, data: ['session-1'] });

    await proxy.handleRequest(
      makePayload(11, 'POST', '/varro/session/session-1/todo', { todo: 'yes' })
    );
    expect(callbacks.todoSessions.setTodo).toHaveBeenCalledTimes(1);
    expectApiResponse(callbacks, { id: 11, error: 'Invalid todo request' });
  });

  it('reserves and claims retries for the last message the server knows', async () => {
    const reserveRetry = vi.fn(async () => ({
      state: 'scheduled' as const,
      messageId: 'msg_failed',
      attempt: 2,
      at: 5,
    }));
    const claimRetry = vi.fn(async () => true);
    const { proxy, callbacks } = createProxy({
      continuations: { ...createCallbacks().continuations, reserveRetry, claimRetry },
      server: serverWith(vi.fn(async () => [{ info: { id: 'msg_failed' }, parts: [] }])),
    });
    const retry = (
      id: number,
      body: { unsent?: string; claim?: string | number; failed?: string }
    ) => proxy.handleRequest(makePayload(id, 'POST', '/varro/session/session-1/retry', body));

    await retry(20, {});
    expect(reserveRetry).toHaveBeenCalledWith('session-1', 'msg_failed', { unsent: undefined });
    expectApiResponse(callbacks, { id: 20, data: await reserveRetry() });
    await retry(21, { unsent: 'msg_retry' });
    expect(reserveRetry).toHaveBeenLastCalledWith('session-1', 'msg_failed', {
      unsent: 'msg_retry',
    });
    // The view reserved a retry for a failure that is no longer the last one.
    await retry(26, { claim: 'msg_retry', failed: 'msg_older' });
    expect(claimRetry).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 26, data: false });
    await retry(22, { claim: 'msg_retry', failed: 'msg_failed' });
    expect(claimRetry).toHaveBeenCalledWith('session-1', 'msg_failed', 'msg_retry');
    expectApiResponse(callbacks, { id: 22, data: true });
    await retry(23, { claim: 7 });
    expectApiResponse(callbacks, { id: 23, error: 'Invalid retry request' });
    await retry(27, { claim: 'msg_retry' });
    expectApiResponse(callbacks, { id: 27, error: 'Invalid retry request' });
  });

  describe('an automatic retry that a Stop overtakes', () => {
    const send = (
      request: Parameters<typeof serverWith>[0],
      pool: Partial<RestProxyCallbacks['continuations']>
    ) => {
      const proxy = createProxy({
        continuations: { ...createCallbacks().continuations, isClaimed: () => true, ...pool },
        onPromptAdmitted: vi.fn(),
        server: serverWith(request),
      });
      return proxy.proxy
        .handleRequest(
          makePayload(30, 'POST', '/session/session-1/prompt_async', {
            messageID: 'msg_retry',
            parts: [],
          })
        )
        .then(() => proxy.callbacks);
    };
    const paths = (request: { mock: { calls: [string, string, ...unknown[]][] } }) =>
      request.mock.calls.map(([, path]) => path).filter((path) => /prompt_async|abort/.test(path));

    it('is not sent when the Stop came first', async () => {
      const request = vi.fn(async (_method: string, _path: string) => ({}));
      const callbacks = await send(request, { mayContinue: () => false });
      expect(paths(request)).toEqual([]);
      expect(callbacks.onPromptAdmitted).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'is interrupted by a Stop while it was sent (hold: %s)',
      async (hold) => {
        const request = vi.fn(
          async (_method: string, _path: string, _body?: { hold?: true }) => ({})
        );
        const callbacks = await send(request, { stopSince: () => ({ at: 1, hold }) });
        expect(paths(request)).toEqual([
          '/session/session-1/prompt_async',
          '/session/session-1/abort',
        ]);
        // Varro's own interrupt must not become a Stop of the whole chat.
        expect(request.mock.calls.at(-1)?.[2]).toEqual(hold ? { hold: true } : undefined);
        expect(callbacks.onPromptAdmitted).not.toHaveBeenCalled();
      }
    );
  });

  it('a Stop by a person does not get lost in an interrupt by Varro', async () => {
    const bodies: ({ hold?: boolean } | undefined)[] = [];
    let release!: () => void;
    const first = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onStopRequested = vi.fn(async () => {});
    const { proxy } = createProxy({
      onStopRequested,
      server: serverWith(
        vi.fn(async (_method: string, path: string, body?: { hold?: boolean }) => {
          if (!path.endsWith('/abort')) return true;
          bodies.push(body);
          if (bodies.length === 1) await first;
          return true;
        })
      ),
    });
    const internal = proxy.handleRequest(makePayload(31, 'POST', '/session/session-1/abort'));
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    const person = proxy.handleRequest(
      makePayload(32, 'POST', '/session/session-1/abort', { hold: true })
    );
    await vi.waitFor(() => expect(onStopRequested).toHaveBeenLastCalledWith('session-1', true));
    release();
    await Promise.all([internal, person]);
    expect(bodies).toEqual([undefined, { hold: true }]);
  });

  it('shares a Stop before it interrupts the agent', async () => {
    const order: string[] = [];
    const { proxy } = createProxy({
      onStopRequested: async (sessionId, hold) => {
        order.push(`${sessionId} ${String(hold)}`);
      },
      server: serverWith(
        vi.fn(async (_method: string, path: string) => {
          order.push(path);
          return true;
        })
      ),
    });
    await proxy.handleRequest(makePayload(24, 'POST', '/session/session-1/abort', { hold: true }));
    await proxy.handleRequest(makePayload(25, 'POST', '/session/session-1/abort'));
    expect(order).toEqual([
      'session-1 true',
      '/session/session-1/abort',
      'session-1 false',
      '/session/session-1/abort',
    ]);
  });

  it('reorders pinned sessions without starting OpenCode', async () => {
    const reorder = vi.fn(() => Promise.resolve(['session-2', 'session-1']));
    const { proxy, callbacks } = createProxy({
      pinnedSessions: callbackPart('pinnedSessions', { reorder }),
    });

    await proxy.handleRequest(
      makePayload(93, 'POST', '/varro/session/session-1/reorder-pin?directory=%2Frepo', {
        targetSessionID: 'session-2',
        targetDirectory: '/repo',
      })
    );

    expect(reorder).toHaveBeenCalledWith('session-1', 'session-2');
    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 93, data: ['session-2', 'session-1'] });
  });

  it.each([
    ['pin', 9, { pinned: 'yes' }, 'setPinned', 'Invalid pin request'],
    [
      'reorder-pin',
      94,
      { targetSessionID: '' },
      'reorder',
      'Invalid pinned session reorder request',
    ],
  ] as const)('rejects malformed %s requests', async (action, id, body, handler, error) => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(id, 'POST', `/varro/session/session-1/${action}`, body));

    expect(callbacks.pinnedSessions[handler]).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id, error });
  });

  it('routes recycle bin list request', async () => {
    const trashList = [recycleBinEntry('abc', '/repo')];
    const { proxy, callbacks } = createProxy({
      sessionTrash: callbackPart('sessionTrash', { list: vi.fn(() => trashList) }),
    });
    await proxy.handleRequest(makePayload(2, 'GET', '/varro/session-trash'));
    expect(callbacks.sessionTrash.list).toHaveBeenCalledWith();
    expectApiResponse(callbacks, { id: 2, data: trashList });
  });

  it('lists descendant recycle-bin entries in Nested scope', async () => {
    const nested = recycleBinEntry('nested', '/repo/packages/app');
    const sibling = recycleBinEntry('sibling', '/repo-assets');
    const callbacks = createCallbacks({
      getSessionHistoryScope: () => 'descendants',
      contextProvider: callbackPart('contextProvider', {
        getOpenWorkspaceRoot: vi.fn((path: string) => (path === '/repo' ? '/repo' : null)),
      }),
      sessionTrash: callbackPart('sessionTrash', { list: vi.fn(() => [nested, sibling]) }),
    });
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(21, 'GET', '/varro/session-trash'));

    expectApiResponse(callbacks, { id: 21, data: [nested] });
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
      sessionTrash: callbackPart('sessionTrash', {
        list: vi.fn(() => [sibling, foreign]),
        restore: restore as never,
        deletePermanently: deletePermanently as never,
        empty,
      }),
    });

    await proxy.handleRequest(makePayload(211, 'GET', '/varro/session-trash'));
    await proxy.handleRequest(makePayload(212, 'POST', '/varro/session-trash/sibling/restore'));
    await proxy.handleRequest(
      makePayload(213, 'DELETE', '/varro/session-trash/sibling/delete', { deletedAt: 1 })
    );
    await proxy.handleRequest(
      makePayload(214, 'DELETE', '/varro/session-trash', { deletedAt: { sibling: 1, foreign: 1 } })
    );

    expectApiResponse(callbacks, { id: 211, data: [sibling] });
    expect(restore).toHaveBeenCalledWith('sibling', '/worktrees/feature');
    expect(deletePermanently).toHaveBeenCalledWith(
      'sibling',
      expect.any(Function),
      '/worktrees/feature'
    );
    expect(empty).toHaveBeenCalledOnce();
    expect(empty).toHaveBeenCalledWith(expect.any(Function), '/worktrees/feature', ['sibling']);
    expect(requestsTo(serverRequest, '/project/current')).toBe(1);
  });

  it('routes recycle bin empty request', async () => {
    const empty = vi.fn(
      async (
        deleteSession: (session: { id: string; directory?: string }) => Promise<unknown>,
        directory: string
      ) => {
        const id = directory === '/repo/a' ? 's1' : 's2';
        await deleteSession({ id, directory });
        return [{ rootID: id, sessions: [{ id }] } as never];
      }
    );
    const serverRequest = vi.fn(() => Promise.resolve(true));
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'descendants',
      server: serverWith(serverRequest),
      sessionTrash: callbackPart('sessionTrash', {
        empty,
        list: vi.fn(() => [recycleBinEntry('s1', '/repo/a'), recycleBinEntry('s2', '/repo/b')]),
      }),
    });
    await proxy.handleRequest(
      makePayload(3, 'DELETE', '/varro/session-trash', { deletedAt: { s1: 1, s2: 1 } })
    );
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
    expectApiResponse(callbacks, { id: 3, data: ['s1', 's2'] });
  });

  it('reports a failed empty only after every folder has finished', async () => {
    let finishSecond: (() => void) | undefined;
    const empty = vi.fn(async (_deleteSession: () => void, directory: string) => {
      if (directory === '/repo/a') throw new Error('busy');
      await new Promise<void>((resolve) => (finishSecond = resolve));
      return [recycleBinEntry('s2', '/repo/b')];
    });
    const { proxy, callbacks } = createProxy({
      getSessionHistoryScope: () => 'descendants',
      sessionTrash: callbackPart('sessionTrash', {
        empty: empty as never,
        list: vi.fn(() => [recycleBinEntry('s1', '/repo/a'), recycleBinEntry('s2', '/repo/b')]),
      }),
    });

    const request = proxy.handleRequest(
      makePayload(3, 'DELETE', '/varro/session-trash', { deletedAt: { s1: 1, s2: 1 } })
    );
    await vi.waitFor(() => expect(finishSecond).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(callbacks.postApiResponse).not.toHaveBeenCalled();
    finishSecond?.();
    await request;

    expect(callbacks.sessionState.removeSessions).toHaveBeenCalledExactlyOnceWith(['s2']);
    expectApiResponse(callbacks, { id: 3, error: 'busy' });
  });

  it('permanently deletes only the entries the view showed', async () => {
    const deletePermanently = vi.fn();
    const empty = vi.fn(async () => []);
    // The view showed "rebinned" before it was restored and moved to the bin again, and never
    // showed "omitted".
    const { proxy, callbacks } = createProxy({
      sessionTrash: callbackPart('sessionTrash', {
        list: vi.fn(() => [
          { ...recycleBinEntry('rebinned', '/repo'), deletedAt: 2 },
          recycleBinEntry('shown', '/repo'),
          recycleBinEntry('omitted', '/repo'),
        ]),
        deletePermanently,
        empty,
      }),
    });
    const path = '/varro/session-trash';

    await proxy.handleRequest(
      makePayload(1, 'DELETE', `${path}/rebinned/delete`, { deletedAt: 1 })
    );
    await proxy.handleRequest(makePayload(2, 'DELETE', `${path}/rebinned/delete`));
    await proxy.handleRequest(
      makePayload(3, 'DELETE', path, { deletedAt: { rebinned: 1, shown: 1 } })
    );
    await proxy.handleRequest(makePayload(4, 'DELETE', path));

    expectApiResponse(callbacks, { id: 1, data: false });
    expectApiResponse(callbacks, { id: 2, error: 'Missing recycle bin entry time' });
    expectApiResponse(callbacks, { id: 4, data: [] });
    expect(deletePermanently).not.toHaveBeenCalled();
    expect(empty).toHaveBeenCalledExactlyOnceWith(expect.any(Function), '/repo', ['shown']);
  });

  it('routes recycle bin restore request', async () => {
    const restored = { rootID: 'abc', sessions: [{ id: 's1' }] };
    const { proxy, callbacks } = createProxy({
      sessionTrash: callbackPart('sessionTrash', {
        restore: vi.fn(() => Promise.resolve(restored)) as never,
        list: vi.fn(() => [recycleBinEntry('abc', '/repo')]),
      }),
    });
    await proxy.handleRequest(makePayload(4, 'POST', '/varro/session-trash/abc/restore'));
    expect(callbacks.sessionTrash.restore).toHaveBeenCalledWith('abc', '/repo');
    expectApiResponse(callbacks, { id: 4, data: true });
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
      sessionTrash: callbackPart('sessionTrash', {
        deletePermanently: deletePermanently as never,
        list: vi.fn(() => [recycleBinEntry('abc', '/repo', ['s1', 's2'])]),
      }),
    });
    await proxy.handleRequest(
      makePayload(5, 'DELETE', '/varro/session-trash/abc/delete', { deletedAt: 1 })
    );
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
    expectApiResponse(callbacks, { id: 5, data: true });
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
      sessionTrash: callbackPart('sessionTrash', {
        deletePermanently: deletePermanently as never,
        list: vi.fn(() => [recycleBinEntry('legacy-1', '/repo')]),
      }),
    });
    await proxy.handleRequest(
      makePayload(6, 'DELETE', '/varro/session-trash/legacy-1/delete', { deletedAt: 1 })
    );
    expect(callbacks.sessionState.removeSessions).toHaveBeenCalledWith(['legacy-1']);
    expectApiResponse(callbacks, { id: 6, data: true });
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
      sessionTrash: callbackPart('sessionTrash', {
        deletePermanently: deletePermanently as never,
        list: vi.fn(() => [recycleBinEntry('busy-1', '/repo')]),
      }),
    });
    await proxy.handleRequest(
      makePayload(7, 'DELETE', '/varro/session-trash/busy-1/delete', { deletedAt: 1 })
    );
    expectApiResponse(callbacks, { id: 7, error: '500 Unexpected server error' });
  });

  it('tracks untitled creations and protects explicit titles from image fallback', async () => {
    const { proxy, callbacks } = createProxy();
    const session = { id: 'session-1', directory: '/repo', title: 'New session' };
    vi.mocked(callbacks.server.request).mockResolvedValue(session);
    await proxy.handleRequest(makePayload(1, 'POST', '/session', {}));
    await proxy.handleRequest(makePayload(2, 'POST', '/session', { title: 'Screenshots' }));
    await proxy.handleRequest(makePayload(3, 'PATCH', '/session/session-1', { metadata: {} }));
    expect(callbacks.sessionTitleFallback.trackUntitledCreation).toHaveBeenCalledExactlyOnceWith(
      'session-1'
    );
    expect(callbacks.sessionTitleFallback.onExplicitRename).not.toHaveBeenCalled();
    await proxy.handleRequest(
      makePayload(4, 'PATCH', '/session/session-1?directory=%2Frepo', { title: 'Check this' })
    );
    expect(callbacks.sessionTitleFallback.onExplicitRename).toHaveBeenCalledExactlyOnceWith(
      'session-1'
    );
  });

  it.each(['', '?directory=%2Frepo'])(
    'routes session title fallback requests after server startup with query %s',
    async (query) => {
      const { proxy, callbacks } = createProxy({
        sessionTitleFallback: {
          trackUntitledCreation: vi.fn(),
          onExplicitRename: vi.fn(),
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
      expectApiResponse(callbacks, { id: 1, data: { id: 'session-1', title: 'Fix build' } });
    }
  );

  it.each([
    ['sessionTrash', 10],
    ['hiddenSessions', 101],
  ] as const)('returns 404 error for a session hidden by %s', async (hider, id) => {
    const { proxy, callbacks } = createProxy({
      [hider]: { ...createCallbacks()[hider], isHidden: vi.fn(() => true) },
    });
    await proxy.handleRequest(makePayload(id, 'GET', '/session/hidden-id'));
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id, error: '404 Session not found' });
  });

  it('routes soft delete (DELETE /session/:id) to moveToTrash', async () => {
    const entry = { sessions: [{ id: 's1' }] };
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(path === '/session/status' ? {} : [])
    );
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: callbackPart('sessionTrash', {
        moveToTrash: vi.fn(() => Promise.resolve(entry)) as never,
      }),
    });
    await proxy.handleRequest(makePayload(11, 'DELETE', '/session/some-id'));
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session?limit=1000000', undefined, {
      directory: '/repo',
    });
    expect(callbacks.sessionTrash.moveToTrash).toHaveBeenCalledWith('some-id', []);
    expect(callbacks.removeSessionImages).toHaveBeenCalledWith(['s1']);
    expect(callbacks.sessionState.removeSessions).toHaveBeenCalledWith(['s1']);
    expectApiResponse(callbacks, { id: 11, data: true });
  });

  it('aborts a busy session before moving it to the recycle bin', async () => {
    const runningSession = {
      id: 'running-session',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Running session',
    };
    const abort = deferred<boolean>();
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/status') {
        return { 'running-session': { type: 'busy' } };
      }
      if (method === 'GET' && path === '/session?limit=1000000') return [runningSession];
      if (method === 'POST' && path === '/session/running-session/abort') return abort.promise;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const sessionTrash = {
      ...createCallbacks().sessionTrash,
      moveToTrash: vi.fn(() => Promise.resolve({ sessions: [runningSession] })),
    };
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionTrash: sessionTrash as never,
    });

    const recycled = proxy.handleRequest(
      makePayload(116, 'DELETE', '/session/running-session?directory=%2Frepo')
    );

    await settle(() =>
      expect(serverRequest).toHaveBeenCalledWith(
        'POST',
        '/session/running-session/abort',
        { hold: true },
        expect.objectContaining({ directory: '/repo' })
      )
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(sessionTrash.moveToTrash).not.toHaveBeenCalled();

    abort.resolve(true);
    await recycled;
    expect(sessionTrash.moveToTrash).toHaveBeenCalledWith('running-session', [runningSession]);
    expectApiResponse(callbacks, { id: 116, data: true });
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
      sessionTrash: callbackPart('sessionTrash', {
        moveToTrash: vi.fn(() => Promise.resolve(entry)) as never,
      }),
    });
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(114, 'GET', '/session'));
    await proxy.handleRequest(
      makePayload(115, 'DELETE', '/session/nested-session?directory=%2Frepo%2Fpackages%2Fapp')
    );

    expect(callbacks.sessionTrash.moveToTrash).toHaveBeenCalledWith('nested-session', [
      expect.objectContaining({ id: 'nested-session', directory: '/repo/packages/app' }),
    ]);
    expectApiResponse(callbacks, { id: 115, data: true });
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
    expectApiResponse(callbacks, { id: 111, data: true });
    expectApiResponse(callbacks, { id: 112, data: true });
  });

  it('does not confirm permanent deletion while the session still exists', async () => {
    const serverRequest = vi.fn((method: string) =>
      Promise.resolve(method === 'DELETE' ? false : { id: 'some-id', directory: '/repo' })
    );
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(113, 'DELETE', '/varro/session/some-id/delete'));

    expect(callbacks.removeSessionImages).not.toHaveBeenCalled();
    expect(callbacks.sessionState.removeSessions).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 113, error: 'OpenCode did not confirm session deletion' });
  });

  it('ignores workspace-specific directory scoping when looking up a session tree for soft delete', async () => {
    const entry = { sessions: [{ id: 's1' }] };
    const serverRequest = vi.fn((_method: string, path: string) =>
      Promise.resolve(path === '/session/status' ? {} : [])
    );
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({ workspacePath: 'C:\\Users\\Andrew\\Projects\\Varro' }),
      }),
      server: serverWith(serverRequest),
      sessionTrash: callbackPart('sessionTrash', {
        moveToTrash: vi.fn(() => Promise.resolve(entry)) as never,
      }),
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
      sessionTrash: callbackPart('sessionTrash', {
        moveToTrash: vi.fn(() => Promise.resolve(null)),
      }),
    });
    await proxy.handleRequest(makePayload(13, 'DELETE', '/session/nonexistent'));
    expect(callbacks.removeSessionImages).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 13, error: '404 Session not found' });
  });
});
