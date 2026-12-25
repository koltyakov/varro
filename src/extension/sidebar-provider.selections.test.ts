/* oxlint-disable anti-slop/no-unknown-parameters -- Fake OpenCode requests decode protocol-shaped test bodies. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../shared/opencode-types';
import { asRecord } from '../shared/type-utils';
import { acquireFileLock } from './file-lock';
import type { SessionStateManager } from './session-state-manager';
import { createWorkspacePersistence } from './shared-marks.test-support';
import {
  attachTestView,
  createServer,
  createSidebarProviderInstance,
  getServerListener,
  waitFor,
} from './sidebar-provider.test-support';
import { getVarroStateDirectory } from './varro-state-paths';

describe('session selection metadata', () => {
  it('broadcasts a committed pin after its API caller cancels', async () => {
    const server = createServer({
      request: vi.fn(async () => ({ id: 'session-1', directory: '/repo' })),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    const pinSyncs = () =>
      posted.filter((message) => asRecord(message)?.type === 'pinned-sessions/sync');
    // Hold the shared file as another window would, so the change cannot be saved yet.
    const release = await acquireFileLock(
      join(getVarroStateDirectory('session-marks'), 'pins.json.lock')
    );
    const pending = provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 1,
        cancelKey: 'pin-request',
        method: 'POST',
        path: '/varro/session/session-1/pin',
        body: { pinned: true },
      },
    });
    await waitFor(() => expect(server.request).toHaveBeenCalled());
    expect(pinSyncs()).toEqual([]);
    await provider.handleMessage({
      type: 'api/cancel',
      payload: { id: 1, cancelKey: 'pin-request' },
    });
    await release();
    await pending;
    await waitFor(() =>
      expect(pinSyncs()).toEqual([
        { type: 'pinned-sessions/sync', payload: { sessionIds: ['session-1'] } },
      ])
    );
    await provider.dispose();
  });

  it('applies pins, ToDo marks and recycle bin changes from another window', async () => {
    const chat = {
      id: 'session-1',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Chat',
      version: '1',
      time: { created: 1, updated: 2 },
    };
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    // SAFETY: SidebarProvider owns this private SessionStateManager for its whole lifetime.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- The test observes private state.
    const state = (provider as unknown as { sessionState: SessionStateManager }).sessionState;
    state.setSessionUnreadState('session-1', 'completed', true, '/repo', 200);
    // Imported here because the provider fixture replaces the logger these modules load.
    const { SessionTrashManager } = await import('./session-trash-manager');
    const { PinnedSessionManager } = await import('./pinned-session-manager');
    const { TodoSessionManager } = await import('./todo-session-manager');
    const other = createWorkspacePersistence().persistence;
    const trash = new SessionTrashManager(other, async () => chat);
    const pins = new PinnedSessionManager(other);
    const todos = new TodoSessionManager(other);
    try {
      await pins.setPinned('session-1', true);
      await todos.setTodo('session-1', true);
      await trash.moveToTrash('session-1', [chat]);

      await waitFor(() => {
        expect(posted).toContainEqual({
          type: 'pinned-sessions/sync',
          payload: { sessionIds: ['session-1'] },
        });
        expect(posted).toContainEqual({
          type: 'todo-sessions/sync',
          payload: { sessionIds: ['session-1'] },
        });
        expect(posted).toContainEqual({ type: 'session/catalog-invalidated' });
      });
      expect(state.completed.has('session-1')).toBe(false);
    } finally {
      await provider.dispose();
    }
  });

  it('answers requests while expired chats are still being deleted', async () => {
    const chat = {
      id: 'expired',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Chat',
      version: '1',
      time: { created: 1, updated: 2 },
    };
    const { SessionTrashManager } = await import('./session-trash-manager');
    const trash = new SessionTrashManager(
      createWorkspacePersistence().persistence,
      async () => chat
    );
    await trash.moveToTrash('expired', [chat], 1_000);
    const { TodoSessionManager } = await import('./todo-session-manager');
    const todos = new TodoSessionManager(createWorkspacePersistence().persistence);
    await todos.setTodo('expired', true);
    let finishDelete: ((deleted: boolean) => void) | undefined;
    const server = createServer({
      request: vi.fn((method: string, path: string) =>
        path.startsWith('/session/expired?') && method === 'GET'
          ? Promise.resolve(chat)
          : method === 'DELETE'
            ? new Promise<boolean>((resolve) => (finishDelete = resolve))
            : Promise.resolve({ id: 'session-1', directory: '/repo' })
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    const request = (id: number) =>
      provider.handleMessage({
        type: 'api/request',
        payload: { id, method: 'GET', path: '/session/session-1' },
      });
    try {
      getServerListener(server, 'status')?.({ state: 'running', url: server.url });
      // The first request starts the cleanup pass and must not wait for it.
      await request(1);
      await waitFor(() => expect(finishDelete).toBeDefined());
      expect(posted.some((message) => asRecord(message)?.type === 'api/response')).toBe(true);
      expect(posted).not.toContainEqual({ type: 'session/catalog-invalidated' });
      // The chat is still hidden when OpenCode reports its deletion.
      const eventHandler = server.on.mock.calls.find(([event]) => event === 'event')?.[1];
      eventHandler?.({ type: 'session.deleted', properties: { info: { id: 'expired' } } });
      await waitFor(async () => {
        await todos.refresh();
        expect(todos.list()).toEqual([]);
      });
      // No view asked for this deletion, so all of them must be told to reload the bin.
      finishDelete?.(true);
      await waitFor(() => expect(posted).toContainEqual({ type: 'session/catalog-invalidated' }));
    } finally {
      finishDelete?.(true);
      await provider.dispose();
    }
  });

  it('keeps a todo mark until a later prompt reaches the session', async () => {
    const server = createServer({
      request: vi.fn(async () => ({ id: 'session-1', directory: '/repo' })),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 1,
        method: 'POST',
        path: '/varro/session/session-1/todo',
        body: { todo: true },
      },
    });
    const todoSyncs = () =>
      posted.filter((message) => asRecord(message)?.type === 'todo-sessions/sync');
    await waitFor(() =>
      expect(todoSyncs()).toEqual([
        { type: 'todo-sessions/sync', payload: { sessionIds: ['session-1'] } },
      ])
    );
    const readMarks = () =>
      asRecord(
        JSON.parse(
          readFileSync(join(getVarroStateDirectory('session-marks'), 'todos.json'), 'utf8')
        )
      )?.marked;
    const markedAt = asRecord(readMarks())?.['session-1'];
    expect(markedAt).toEqual(expect.any(Number));

    const eventHandler = server.on.mock.calls.find(([event]) => event === 'event')?.[1];
    const userMessage = (created: number) => ({
      type: 'message.updated',
      properties: {
        info: { id: `msg-${created}`, sessionID: 'session-1', role: 'user', time: { created } },
      },
    });
    // Replayed history from before the mark must not clear it.
    eventHandler?.(userMessage(Number(markedAt) - 1));
    await Promise.resolve();
    expect(todoSyncs()).toHaveLength(1);

    eventHandler?.(userMessage(Number(markedAt) + 1));
    await waitFor(() =>
      expect(todoSyncs().at(-1)).toEqual({
        type: 'todo-sessions/sync',
        payload: { sessionIds: [] },
      })
    );
    expect(readMarks()).toEqual({});
  });

  it('acknowledges each rapid agent switch with its originating selection id', async () => {
    let metadata = {};
    const request = vi.fn(async (method: string, _path: string, body?: unknown) => {
      if (method === 'PATCH') metadata = asRecord(asRecord(body)?.metadata) ?? {};
      return { id: 'session-1', directory: '/repo', metadata };
    });
    const { provider } = await createSidebarProviderInstance({ server: createServer({ request }) });
    const { posted } = attachTestView(provider);
    const selections = ['ask', 'build', 'ask', 'build'].map((agent, index) => ({
      sessionId: 'session-1',
      agent,
      selectionId: `selection-${index}`,
    }));
    await Promise.all(
      selections.map((payload) =>
        provider.handleMessage({ type: 'session-plan-state/update', payload })
      )
    );
    expect(
      posted.filter((message) => asRecord(message)?.type === 'session-plan-state/update')
    ).toEqual(selections.map((payload) => ({ type: 'session-plan-state/update', payload })));
    expect(asRecord(asRecord(metadata)?.varro)?.agent).toBe('build');
  });

  it('settles a failed agent selection without publishing it as confirmed', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'PATCH') throw new Error('metadata unavailable');
      return { id: 'session-1', directory: '/repo' };
    });
    const { provider } = await createSidebarProviderInstance({ server: createServer({ request }) });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', agent: 'build', selectionId: 'selection-4' },
    });
    expect(
      posted.filter((message) => asRecord(message)?.type === 'session-plan-state/update')
    ).toEqual([
      {
        type: 'session-plan-state/update',
        payload: { sessionId: 'session-1', selectionId: 'selection-4' },
      },
    ]);
  });

  it.each([
    ['advances', 3],
    ['keeps', 2],
  ])(
    'does not restore an older in-flight read when the model write %s the session time',
    async (_, updated) => {
      let session: Session = {
        id: 'session-1',
        projectID: 'project-1',
        directory: '/repo',
        title: 'Shared session',
        version: '1',
        time: { created: 1, updated: 2 },
        metadata: { varro: { model: { provider: 'openai', model: 'old-model' } } },
      };
      const oldSession = session;
      let finishRead: ((value: Session) => void) | undefined;
      const delayedRead = new Promise<Session>((resolve) => {
        finishRead = resolve;
      });
      let delayNextRead = true;
      const request = vi.fn(async (method: string, _path: string, body?: unknown) => {
        if (method === 'GET' && delayNextRead) {
          delayNextRead = false;
          return delayedRead;
        }
        if (method === 'PATCH')
          session = {
            ...session,
            metadata: asRecord(asRecord(body)?.metadata) ?? {},
            time: { created: 1, updated },
          };
        return session;
      });
      const server = createServer({ request });
      const { provider } = await createSidebarProviderInstance({ server });
      const { posted } = attachTestView(provider);
      const pending = provider.handleMessage({
        type: 'api/request',
        payload: { id: 1, method: 'GET', path: '/session/session-1' },
      });
      await waitFor(() => expect(request).toHaveBeenCalled());
      const model = { providerID: 'openai', modelID: 'new-model' };
      await provider.handleMessage({
        type: 'session-model/update',
        payload: { sessionId: 'session-1', model, selectionId: 'model-selection-1' },
      });
      finishRead?.(oldSession);
      await pending;
      expect(
        posted.filter((message) => asRecord(message)?.type === 'session-models/sync').at(-1)
      ).toEqual({
        type: 'session-models/sync',
        payload: {
          models: { 'session-1': model },
          acknowledgement: { sessionId: 'session-1', selectionId: 'model-selection-1' },
        },
      });
      // A later authoritative change from another client must still be restored.
      session = { ...oldSession, time: { created: 1, updated: 4 } };
      const eventHandler = server.on.mock.calls.find(([event]) => event === 'event')?.[1];
      eventHandler?.({ type: 'session.updated', properties: { info: session } });
      expect(
        posted.filter((message) => asRecord(message)?.type === 'session-models/sync').at(-1)
      ).toEqual({
        type: 'session-models/sync',
        payload: { models: { 'session-1': { providerID: 'openai', modelID: 'old-model' } } },
      });
    }
  );

  // Status polls replay a session list cached for up to five seconds. OpenCode V2 does not advance
  // `updated` for metadata writes, so the cached row ties with the confirmed selection.
  describe('with a session list cached before the switch', () => {
    const model = { providerID: 'openai', modelID: 'new-model' };
    const varroMetadata = (modelID: string, agent: string) => ({
      varro: { model: { provider: 'openai', model: modelID }, agent },
    });

    async function pollBeforeSwitch() {
      let session: Session = {
        id: 'session-1',
        projectID: 'project-1',
        directory: '/repo',
        title: 'Shared session',
        version: '1',
        time: { created: 1, updated: 2 },
        metadata: varroMetadata('old-model', 'build'),
      };
      const writeMetadata = (metadata: Session['metadata']) => {
        session = { ...session, metadata };
      };
      const request = vi.fn(async (method: string, path: string, body?: unknown) => {
        const { pathname } = new URL(path, 'http://localhost');
        if (pathname === '/session/status') return {};
        if (method === 'PATCH') writeMetadata(asRecord(asRecord(body)?.metadata) ?? {});
        return pathname === '/session' ? [session] : session;
      });
      const { provider } = await createSidebarProviderInstance({
        server: createServer({ request }),
      });
      const { posted } = attachTestView(provider);
      let requestId = 0;
      const get = (path: string) =>
        provider.handleMessage({
          type: 'api/request',
          payload: { id: ++requestId, method: 'GET', path },
        });
      const payloads = (type: string) =>
        posted.flatMap((message) => {
          const record = asRecord(message);
          return record?.type === type ? [asRecord(record.payload)] : [];
        });
      const current = () => ({
        model: asRecord(payloads('session-models/sync').at(-1)?.models)?.['session-1'],
        agent: payloads('session-plan-state/update').at(-1)?.agent,
      });

      await get('/session/status');
      expect(current()).toEqual({
        model: { providerID: 'openai', modelID: 'old-model' },
        agent: 'build',
      });
      return { writeMetadata, request, provider, get, current };
    }

    it('keeps a confirmed model and agent, then restores a fresh read with an equal timestamp', async () => {
      const { writeMetadata, provider, get, current } = await pollBeforeSwitch();
      await provider.handleMessage({
        type: 'session-model/update',
        payload: { sessionId: 'session-1', model, selectionId: 'model-selection-1' },
      });
      await get('/session/status');
      expect(current()).toEqual({ model, agent: 'build' });

      await provider.handleMessage({
        type: 'session-plan-state/update',
        payload: { sessionId: 'session-1', agent: 'plan', selectionId: 'agent-selection-1' },
      });
      await get('/session/status');
      expect(current()).toEqual({ model, agent: 'plan' });

      // Another client's later change also keeps `updated`, but this read starts after it.
      writeMetadata(varroMetadata('other-model', 'build'));
      await get('/session?limit=20');
      expect(current()).toEqual({
        model: { providerID: 'openai', modelID: 'other-model' },
        agent: 'build',
      });
    });

    it('keeps a selection the server already had', async () => {
      const { writeMetadata, request, provider, get, current } = await pollBeforeSwitch();
      writeMetadata(varroMetadata('new-model', 'build'));
      await provider.handleMessage({
        type: 'session-model/update',
        payload: { sessionId: 'session-1', model, selectionId: 'model-selection-1' },
      });
      expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
      await get('/session/status');
      expect(current().model).toEqual(model);
    });

    // Another window shares the server but not this host's confirmations, so its selections only
    // arrive through reads.
    describe.each([
      {
        field: 'model' as const,
        remote: varroMetadata('new-model', 'build'),
        remoteValue: model,
        later: varroMetadata('later-model', 'build'),
        laterValue: { providerID: 'openai', modelID: 'later-model' },
        select: (value: 'old' | 'remote') => ({
          type: 'session-model/update' as const,
          payload: {
            sessionId: 'session-1',
            model: value === 'old' ? { providerID: 'openai', modelID: 'old-model' } : model,
          },
        }),
      },
      {
        field: 'agent' as const,
        remote: varroMetadata('old-model', 'plan'),
        remoteValue: 'plan',
        later: varroMetadata('old-model', 'ask'),
        laterValue: 'ask',
        select: (value: 'old' | 'remote') => ({
          type: 'session-plan-state/update' as const,
          payload: { sessionId: 'session-1', agent: value === 'old' ? 'build' : 'plan' },
        }),
      },
    ])(
      'when another window changes the $field',
      ({ field, remote, remoteValue, later, laterValue, select }) => {
        it('keeps the restored value when the older list is replayed, then restores a later change', async () => {
          const { writeMetadata, request, get, current } = await pollBeforeSwitch();
          writeMetadata(remote);
          await get('/session?limit=20');
          expect(current()[field]).toEqual(remoteValue);

          request.mockClear();
          await get('/session/status');
          // The poll reused the cached list instead of reading the new value.
          expect(request.mock.calls.map(([, path]) => path)).toEqual(['/session/status']);
          expect(current()[field]).toEqual(remoteValue);

          writeMetadata(later);
          await get('/session?limit=20');
          expect(current()[field]).toEqual(laterValue);
        });

        it('keeps the restored value when a read that started before it arrives late', async () => {
          const { writeMetadata, request, provider, get, current } = await pollBeforeSwitch();
          // The late read starts after this window's own confirmation, so that alone cannot reject it.
          await provider.handleMessage(select('old'));
          const oldList = await request('GET', '/session');
          let finishRead: ((value: typeof oldList) => void) | undefined;
          request.mockClear();
          request.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finishRead = resolve;
              })
          );
          const pending = get('/session?limit=10');
          await waitFor(() => expect(finishRead).toBeDefined());

          writeMetadata(remote);
          await get('/session?limit=20');
          expect(current()[field]).toEqual(remoteValue);
          finishRead?.(oldList);
          await pending;
          expect(request).toHaveBeenCalledTimes(2);
          expect(current()[field]).toEqual(remoteValue);
        });

        it('keeps the value when it is also selected here, then restores a later change', async () => {
          const { writeMetadata, request, provider, get, current } = await pollBeforeSwitch();
          writeMetadata(remote);
          await get('/session?limit=20');
          await provider.handleMessage(select('remote'));
          expect(request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
          await get('/session/status');
          expect(current()[field]).toEqual(remoteValue);

          writeMetadata(later);
          await get('/session?limit=20');
          expect(current()[field]).toEqual(laterValue);
        });
      }
    );
  });

  it('serializes model, reasoning, agent and permission writes and restores another instance read-only', async () => {
    let session: Session = {
      id: 'session-1',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Shared session',
      version: '1',
      time: { created: 1, updated: 2 },
      metadata: { custom: 'preserved', varro: { workspaceScope: 'folder' } },
    };
    const request = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (method === 'PATCH') {
        session = { ...session, metadata: asRecord(asRecord(body)?.metadata) ?? {} };
      }
      return path.startsWith('/session?') ? [session] : session;
    });
    const first = await createSidebarProviderInstance({ server: createServer({ request }) });
    attachTestView(first.provider);
    const model = { providerID: 'openai', modelID: 'test-model', variant: 'high' };
    await Promise.all([
      first.provider.handleMessage({
        type: 'session-model/update',
        payload: { sessionId: session.id, model },
      }),
      first.provider.handleMessage({
        type: 'session-plan-state/update',
        payload: { sessionId: session.id, agent: 'plan' },
      }),
      first.provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 1,
          method: 'POST',
          path: '/varro/session/session-1/permission-mode',
          body: { mode: 'auto' },
        },
      }),
    ]);
    expect(session.metadata).toEqual({
      custom: 'preserved',
      varro: {
        schemaVersion: 1,
        workspaceScope: 'folder',
        model: { provider: 'openai', model: 'test-model', variant: 'high' },
        agent: 'plan',
        permissionMode: 'auto',
        permissionRulesStart: { sessionID: 'session-1', index: expect.any(Number) },
      },
    });
    const secondServer = createServer({ request });
    const second = await createSidebarProviderInstance({ server: secondServer });
    const { posted } = attachTestView(second.provider);
    request.mockClear();
    await second.provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 2,
        method: 'GET',
        path: '/session/session-1',
      },
    });
    expect(posted).toContainEqual({
      type: 'session-models/sync',
      payload: { models: { 'session-1': model } },
    });
    expect(posted).toContainEqual({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', agent: 'plan' },
    });
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    expect(session.time.updated).toBe(2);

    // Replacing the complete model selection must also remove an old reasoning variant.
    const modelWithoutVariant = { providerID: 'openai', modelID: 'test-model' };
    await first.provider.handleMessage({
      type: 'session-model/update',
      payload: { sessionId: session.id, model: modelWithoutVariant },
    });
    expect(asRecord(session.metadata?.varro)?.model).toEqual({
      provider: 'openai',
      model: 'test-model',
    });
    request.mockClear();
    await first.provider.handleMessage({
      type: 'session-model/update',
      payload: { sessionId: session.id, model: modelWithoutVariant },
    });
    await first.provider.handleMessage({
      type: 'session-plan-state/update',
      payload: { sessionId: session.id, agent: 'plan' },
    });
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    const eventHandler = secondServer.on.mock.calls.find(([event]) => event === 'event')?.[1];
    eventHandler?.({
      type: 'session.updated',
      properties: {
        info: {
          ...session,
          metadata: {
            ...session.metadata,
            varro: { ...asRecord(session.metadata?.varro), agent: 'build' },
          },
        },
      },
    });
    expect(posted).toContainEqual({
      type: 'session-models/sync',
      payload: { models: { 'session-1': modelWithoutVariant } },
    });
    expect(posted).toContainEqual({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', agent: 'build' },
    });
  });

  it('does not publish confirmed selections after a failed metadata write', async () => {
    const server = createServer({
      request: vi.fn(async (method: string) => {
        if (method === 'PATCH') throw new Error('metadata unavailable');
        return { id: 'session-1' };
      }),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'session-model/update',
      payload: {
        sessionId: 'session-1',
        model: { providerID: 'openai', modelID: 'test-model', variant: 'high' },
      },
    });
    await provider.handleMessage({
      type: 'session-plan-state/update',
      payload: { sessionId: 'session-1', agent: 'plan' },
    });
    expect(posted).not.toContainEqual(expect.objectContaining({ type: 'session-models/sync' }));
    expect(posted).not.toContainEqual(
      expect.objectContaining({ type: 'session-plan-state/update' })
    );
  });
});
