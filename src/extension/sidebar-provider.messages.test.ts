/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These tests call private message handlers with protocol-shaped fixtures and untyped persistence values. */
import { describe, expect, it, vi } from 'vitest';
import { getSafeDefaultPermissionRules } from '../shared/permission-rules';
import type { PermissionMode } from '../shared/protocol';
import type { Session } from '../shared/opencode-types';
import { asRecord } from '../shared/type-utils';
import {
  attachTestView,
  createContextProvider,
  createServer,
  createSidebarProviderInstance,
  getVscodeMock,
  waitFor,
} from './sidebar-provider.test-support';

/** Workspace state backed by `values`; stored null or undefined reads as the fallback. */
function createMapWorkspaceState(values: Map<string, unknown>) {
  return {
    get: vi.fn((key: string, fallback?: unknown) => values.get(key) ?? fallback),
    update: vi.fn((key: string, value: unknown) => {
      values.set(key, value);
      return Promise.resolve();
    }),
  };
}

describe('SidebarProvider session message responses', () => {
  it('finishes the ready handshake while permission recovery is stalled', async () => {
    const { provider } = await createSidebarProviderInstance();
    attachTestView(provider);
    const internals = provider as unknown as {
      recoverPendingPermissionModeFallbacks(): Promise<void>;
    };
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const recovery = vi
      .spyOn(internals, 'recoverPendingPermissionModeFallbacks')
      .mockReturnValue(pending);
    try {
      await provider.handleMessage({ type: 'ready' });
      expect(recovery).toHaveBeenCalled();
    } finally {
      release();
    }
  });
  it.each(['auto', 'full', 'default'] as const)(
    'restores explicit %s metadata in another extension instance and follows remote changes',
    async (mode) => {
      let session = {
        id: 'session-shared',
        directory: '/repo',
        metadata: {
          custom: 'preserved',
          varro: { workspaceScope: 'folder' },
        } as Session['metadata'],
      };
      const request = vi.fn(async (method: string, path: string, body?: unknown) => {
        if (method === 'PATCH') {
          session = { ...session, metadata: asRecord(asRecord(body)?.metadata) ?? {} };
        }
        return path.startsWith('/session?') ? [session] : session;
      });
      const first = await createSidebarProviderInstance({ server: createServer({ request }) });
      attachTestView(first.provider);
      await (
        first.provider as unknown as {
          updateConfirmedPermissionMode(id: string, mode: PermissionMode): Promise<void>;
        }
      ).updateConfirmedPermissionMode(session.id, mode);
      expect(session.metadata).toEqual({
        custom: 'preserved',
        varro: {
          schemaVersion: 1,
          workspaceScope: 'folder',
          permissionMode: mode,
          permissionRulesStart: { sessionID: session.id, index: expect.any(Number) },
        },
      });
      expect(request).toHaveBeenCalledWith(
        'PATCH',
        '/session/session-shared',
        {
          metadata: session.metadata,
          permission: expect.any(Array),
        },
        { directory: undefined }
      );

      const server = createServer({ request });
      const second = await createSidebarProviderInstance({ server });
      const { posted } = attachTestView(second.provider);
      request.mockClear();
      await second.provider.handleMessage({
        type: 'api/request',
        payload: { id: 1, method: 'GET', path: '/session/session-shared' },
      });
      expect(posted).toContainEqual({
        type: 'permission-modes/sync',
        payload: { modes: { 'session-shared': mode } },
      });
      expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);

      const eventHandler = server.on.mock.calls.find(([event]) => event === 'event')?.[1];
      const changedMode = mode === 'default' ? 'auto' : 'default';
      eventHandler?.({
        type: 'session.updated',
        properties: {
          info: {
            ...session,
            metadata: {
              ...session.metadata,
              varro: { ...asRecord(session.metadata?.varro), permissionMode: changedMode },
            },
          },
        },
      });
      expect(posted).toContainEqual({
        type: 'permission-modes/sync',
        payload: { modes: { 'session-shared': changedMode } },
      });
    }
  );

  it('blocks automation when a server-confirmed permission mode is not durable', async () => {
    let isDiskFull = true;
    const workspaceState = {
      get: vi.fn(() => undefined),
      update: vi.fn((key: string) =>
        isDiskFull && key === 'varro.sessionPermissionModes'
          ? Promise.reject(new Error('disk full'))
          : Promise.resolve()
      ),
    };
    const server = createServer({
      request: vi.fn(async () => ({ id: 'session-1', directory: '/repo' })),
    });
    const { provider } = await createSidebarProviderInstance({
      server,
      workspaceState: workspaceState as never,
    });
    const { posted } = attachTestView(provider);
    const internals = provider as unknown as {
      updateConfirmedPermissionMode(sessionId: string, mode: 'full'): Promise<void>;
    };
    const syncs = () =>
      posted.filter((message) => asRecord(message)?.type === 'permission-modes/sync');
    const blocked = {
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'default' }, recoveringSessionIds: ['session-1'] },
    };

    await expect(internals.updateConfirmedPermissionMode('session-1', 'full')).rejects.toThrow(
      'Permission mode was not saved'
    );

    expect(syncs()).not.toEqual([]);
    for (const sync of syncs()) expect(sync).toEqual(blocked);
    const patches = server.request.mock.calls.filter(([method]) => method === 'PATCH');
    expect(patches.at(-1)?.[2]).toMatchObject({
      metadata: { varro: { permissionMode: 'default' } },
      permission: getSafeDefaultPermissionRules(),
    });

    isDiskFull = false;
    await internals.updateConfirmedPermissionMode('session-1', 'full');
    expect(syncs().at(-1)).toEqual({
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'full' } },
    });
  });

  it('keeps remote metadata authoritative over a stale local migration', async () => {
    const server = createServer({
      request: vi.fn(async () => ({
        id: 'session-1',
        metadata: { varro: { schemaVersion: 1, permissionMode: 'auto' } },
      })),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({
      type: 'permission-modes/migrate',
      payload: { modes: { 'session-1': 'default' } },
    });
    expect(server.request).not.toHaveBeenCalled();
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 1, method: 'GET', path: '/session/session-1' },
    });
    expect(posted).toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'auto' } },
    });
  });

  it('does not confirm a preconfigured mode when its metadata write fails', async () => {
    const server = createServer({
      request: vi.fn(async (method: string) => {
        if (method === 'PATCH') throw new Error('metadata write failed');
        return { id: 'session-1' };
      }),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    await expect(
      (
        provider as unknown as {
          persistPreconfiguredPermissionMode(id: string, mode: PermissionMode): Promise<void>;
        }
      ).persistPreconfiguredPermissionMode('session-1', 'full')
    ).rejects.toThrow('Permission mode was not saved');
    expect(posted).toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'default' }, recoveringSessionIds: ['session-1'] },
    });
    expect(posted).not.toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'full' } },
    });
  });

  it('keeps startup recovery read-only until the user resolves pending rules', async () => {
    const values = new Map<string, unknown>([
      ['varro.sessionPermissionModes', { 'session-1': 'full' }],
      ['varro.sessionPermissionModeFallbacks', ['session-1']],
    ]);
    const workspaceState = createMapWorkspaceState(values);
    let permission = [{ permission: '*', pattern: '*', action: 'allow' }];
    const server = createServer({
      request: vi.fn(async (method: string, path: string) => {
        if (method === 'GET' && path === '/session?limit=1000000') {
          return [{ id: 'session-1', directory: '/repo' }];
        }
        if (method === 'GET' && path === '/session/session-1') {
          return { id: 'session-1', directory: '/repo', permission };
        }
        return undefined;
      }),
    });
    const { provider } = await createSidebarProviderInstance({
      server,
      workspaceState: workspaceState as never,
    });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({ type: 'ready' });

    expect(posted).toContainEqual({
      type: 'permission-modes/sync',
      payload: {
        modes: { 'session-1': 'default' },
        recoveringSessionIds: ['session-1'],
      },
    });
    const internals = provider as unknown as {
      permissionModeFallbackReconciliation: Promise<void> | null;
      recoverPendingPermissionModeFallbacks(): Promise<void>;
    };
    await vi.waitFor(() => {
      expect(server.request).toHaveBeenCalledWith('GET', '/session/session-1', undefined, {
        directory: '/repo',
      });
      expect(internals.permissionModeFallbackReconciliation).toBeNull();
    });

    expect(values.get('varro.sessionPermissionModeFallbacks')).toEqual(['session-1']);
    permission = getSafeDefaultPermissionRules();
    await internals.recoverPendingPermissionModeFallbacks();
    expect(server.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);

    expect(values.get('varro.sessionPermissionModeFallbacks')).toEqual([]);
    expect(posted).toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'default' } },
    });
  });

  it('persists a preconfigured mode without sending a second OpenCode rule update', async () => {
    const values = new Map<string, unknown>();
    const workspaceState = createMapWorkspaceState(values);
    const server = createServer({
      request: vi.fn(async () => ({ id: 'fork-1', metadata: { custom: 'preserved' } })),
    });
    const { provider } = await createSidebarProviderInstance({
      server,
      workspaceState: workspaceState as never,
    });
    const { posted } = attachTestView(provider);

    await (
      provider as unknown as {
        persistPreconfiguredPermissionMode(
          sessionId: string,
          mode: 'full',
          directory: string
        ): Promise<void>;
      }
    ).persistPreconfiguredPermissionMode('fork-1', 'full', '/repo');

    expect(server.request).toHaveBeenCalledWith(
      'PATCH',
      '/session/fork-1',
      {
        metadata: { custom: 'preserved', varro: { schemaVersion: 1, permissionMode: 'full' } },
      },
      { directory: '/repo' }
    );
    expect(values.get('varro.sessionPermissionModes')).toEqual({ 'fork-1': 'full' });
    expect(values.get('varro.sessionPermissionModeFallbacks')).toEqual([]);
    expect(posted).toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { 'fork-1': 'full' } },
    });
  });

  it('ignores a stale preconfigured acknowledgement behind a newer mode update', async () => {
    const values = new Map<string, unknown>();
    const workspaceState = createMapWorkspaceState(values);
    let releasePatch!: () => void;
    const patchPending = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    const server = createServer({
      request: vi.fn(async (method: string, path: string) => {
        if (method === 'GET' && path === '/session/fork-1') return { id: 'fork-1' };
        if (method === 'PATCH' && path === '/session/fork-1') {
          await patchPending;
          return { id: 'fork-1', directory: '/repo' };
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      }),
    });
    const { provider } = await createSidebarProviderInstance({
      server,
      workspaceState: workspaceState as never,
    });
    attachTestView(provider);
    const internals = provider as unknown as {
      updateConfirmedPermissionMode(
        sessionId: string,
        mode: 'auto',
        directory: string
      ): Promise<void>;
      persistPreconfiguredPermissionMode(
        sessionId: string,
        mode: 'full',
        directory: string,
        ifAbsent: boolean
      ): Promise<void>;
    };

    const newerUpdate = internals.updateConfirmedPermissionMode('fork-1', 'auto', '/repo');
    await vi.waitFor(() => expect(server.request).toHaveBeenCalledTimes(2));
    const staleAcknowledgement = internals.persistPreconfiguredPermissionMode(
      'fork-1',
      'full',
      '/repo',
      true
    );
    releasePatch();
    await Promise.all([newerUpdate, staleAcknowledgement]);

    expect(values.get('varro.sessionPermissionModes')).toEqual({ 'fork-1': 'auto' });
    expect(server.request).toHaveBeenCalledTimes(2);
  });

  it('clears fallback IDs only after every session catalog is authoritative', async () => {
    const values = new Map<string, unknown>([
      ['varro.sessionPermissionModes', { missing: 'full' }],
      ['varro.sessionPermissionModeFallbacks', ['missing']],
    ]);
    const workspaceState = createMapWorkspaceState(values);
    let catalogState: 'unavailable' | 'malformed' | 'complete' = 'unavailable';
    const server = createServer({
      request: vi.fn(async (method: string, path: string) => {
        if (method === 'GET' && path === '/session?limit=1000000') {
          if (catalogState === 'unavailable') throw new Error('catalog unavailable');
          if (catalogState === 'malformed') return [{ id: 'possibly-missing' }];
          return [];
        }
        return undefined;
      }),
    });
    const { provider } = await createSidebarProviderInstance({
      server,
      workspaceState: workspaceState as never,
    });
    attachTestView(provider);
    const internals = provider as unknown as {
      recoverPendingPermissionModeFallbacks(): Promise<void>;
    };

    await internals.recoverPendingPermissionModeFallbacks();
    expect(values.get('varro.sessionPermissionModeFallbacks')).toEqual(['missing']);
    expect(values.get('varro.sessionPermissionModes')).toEqual({ missing: 'full' });

    catalogState = 'malformed';
    await internals.recoverPendingPermissionModeFallbacks();
    expect(values.get('varro.sessionPermissionModeFallbacks')).toEqual(['missing']);
    expect(values.get('varro.sessionPermissionModes')).toEqual({ missing: 'full' });

    catalogState = 'complete';
    await internals.recoverPendingPermissionModeFallbacks();

    expect(values.get('varro.sessionPermissionModeFallbacks')).toEqual([]);
    expect(values.get('varro.sessionPermissionModes')).toEqual({});
  });

  it.each([
    {
      name: 'Project',
      scope: 'project',
      scopeKey: 'project:project-1',
      catalogPath: '/session?limit=1000000&scope=project',
      directory: '/worktrees/feature',
    },
    {
      name: 'Nested',
      scope: 'descendants',
      scopeKey: 'directory:/repo',
      catalogPath: '/experimental/session?limit=1000000',
      directory: '/repo/packages/app',
    },
  ] as const)(
    'recovers an extant $name session from its resolved catalog scope',
    async ({ scope, scopeKey, catalogPath, directory }) => {
      const values = new Map<string, unknown>([
        ['varro.sessionPermissionModes', { extant: 'full' }],
        ['varro.sessionPermissionModeFallbacks', ['extant']],
        ['varro.sessionHistoryScopes', { [scopeKey]: scope }],
        ['varro.sessionHistoryScopeProjects', { '/repo': scopeKey }],
      ]);
      const workspaceState = createMapWorkspaceState(values);
      const server = createServer({
        request: vi.fn(async (method: string, path: string) => {
          if (path === '/project/current') {
            return { id: 'project-1', worktree: '/repo', vcs: 'git' };
          }
          if (method === 'GET' && path === catalogPath) {
            return [{ id: 'extant', projectID: 'project-1', directory }];
          }
          if (method === 'GET' && path === '/session/extant')
            return { id: 'extant', directory, permission: getSafeDefaultPermissionRules() };
          throw new Error(`Unexpected request: ${method} ${path}`);
        }),
      });
      const { provider } = await createSidebarProviderInstance({
        server,
        workspaceState: workspaceState as never,
      });
      attachTestView(provider);
      const internals = provider as unknown as {
        recoverPendingPermissionModeFallbacks(): Promise<void>;
      };

      await internals.recoverPendingPermissionModeFallbacks();

      expect(values.get('varro.sessionPermissionModeFallbacks')).toEqual([]);
      expect(values.get('varro.sessionPermissionModes')).toEqual({ extant: 'default' });
      expect(server.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  );

  it('backs automatic fallback recovery off exponentially and resets after success', async () => {
    vi.useFakeTimers();
    try {
      const values = new Map<string, unknown>([
        ['varro.sessionPermissionModes', { missing: 'full' }],
        ['varro.sessionPermissionModeFallbacks', ['missing']],
      ]);
      const workspaceState = createMapWorkspaceState(values);
      let catalogAvailable = false;
      const server = createServer({
        request: vi.fn(async (method: string, path: string) => {
          if (method === 'GET' && path === '/session?limit=1000000') {
            if (!catalogAvailable) throw new Error('catalog unavailable');
            return [];
          }
          return undefined;
        }),
      });
      const { provider } = await createSidebarProviderInstance({
        server,
        workspaceState: workspaceState as never,
      });
      const internals = provider as unknown as {
        permissionModeFallbackReconciliation: Promise<void> | null;
        permissionModeFallbackRetryMs: number;
        permissionModeFallbackRetryTimer: ReturnType<typeof setTimeout> | null;
        schedulePermissionModeFallbackRecovery(): void;
      };

      internals.schedulePermissionModeFallbackRecovery();
      expect(internals.permissionModeFallbackRetryMs).toBe(10_000);

      await vi.advanceTimersByTimeAsync(5_000);
      await internals.permissionModeFallbackReconciliation;
      await Promise.resolve();

      expect(internals.permissionModeFallbackRetryMs).toBe(20_000);
      expect(internals.permissionModeFallbackRetryTimer).not.toBeNull();

      catalogAvailable = true;
      await vi.advanceTimersByTimeAsync(10_000);
      await internals.permissionModeFallbackReconciliation;
      await Promise.resolve();

      expect(internals.permissionModeFallbackRetryMs).toBe(5_000);
      expect(internals.permissionModeFallbackRetryTimer).toBeNull();
      expect(values.get('varro.sessionPermissionModeFallbacks')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('migrates sidebar permission modes without overwriting newer host state', async () => {
    const values = new Map<string, unknown>();
    const workspaceState = {
      get: vi.fn((key: string, fallback?: unknown) => values.get(key) ?? fallback),
      update: vi.fn((key: string, value: unknown) => {
        if (value === undefined) values.delete(key);
        else values.set(key, value);
        return Promise.resolve();
      }),
    };
    const server = createServer({
      request: vi.fn(async (_method: string, path: string) => ({
        id: path.split('/').at(-1),
        permission: [],
      })),
    });
    const { provider } = await createSidebarProviderInstance({
      server,
      workspaceState: workspaceState as never,
    });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'permission-mode/update',
      payload: { sessionId: 'session-1', mode: 'full' },
    });
    server.request.mockClear();
    await provider.handleMessage({
      type: 'permission-modes/migrate',
      payload: { modes: { 'session-1': 'auto', 'session-legacy': 'default' } },
    });

    expect(values.get('varro.sessionPermissionModes')).toEqual({
      'session-1': 'full',
      'session-legacy': 'default',
    });
    expect(posted).toContainEqual({
      type: 'permission-modes/sync',
      payload: { modes: { 'session-1': 'full', 'session-legacy': 'default' } },
    });
    expect(server.request).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'preserves old session recency when another workspace migrates an applied fallback, repeated=%s',
    async (repeated) => {
      const fallback = getSafeDefaultPermissionRules();
      const session = {
        id: 'session-old',
        time: { created: 1, updated: 2 },
        permission: [
          { permission: '*', pattern: '*', action: 'allow' },
          ...(repeated ? fallback : []),
          ...fallback,
        ],
      };
      const server = createServer({
        request: vi.fn(async (method: string) => {
          if (method === 'PATCH') session.time.updated = Date.now();
          return session;
        }),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      const { posted } = attachTestView(provider);

      await provider.handleMessage({
        type: 'permission-modes/migrate',
        payload: { modes: { 'session-old': 'default' } },
      });

      expect(server.request).not.toHaveBeenCalled();
      expect(server.request.mock.calls.some(([method]) => method === 'PATCH')).toBe(false);
      expect(session.time.updated).toBe(2);
      expect(posted).toContainEqual({
        type: 'permission-modes/sync',
        payload: { modes: { 'session-old': 'default' } },
      });
    }
  );

  it.each(['default', 'auto', 'full'] as const)(
    'imports legacy %s selections without changing remote rules or metadata',
    async (mode) => {
      const server = createServer({
        request: vi.fn(async () => ({
          id: 'session-old',
          permission: [
            ...getSafeDefaultPermissionRules(),
            { permission: '*', pattern: '*', action: 'allow' },
          ],
        })),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      attachTestView(provider);

      await provider.handleMessage({
        type: 'permission-modes/migrate',
        payload: { modes: { 'session-old': mode } },
      });

      expect(server.request).not.toHaveBeenCalled();
    }
  );

  it('posts pending deltas before a canonical message API response', async () => {
    const messages = [
      {
        info: { id: 'message-1', sessionID: 'session-1', role: 'assistant', time: { created: 1 } },
        parts: [
          { id: 'part-1', sessionID: 'session-1', messageID: 'message-1', type: 'text', text: '' },
        ],
      },
    ];
    const server = createServer({
      request: vi.fn(async (_method: string, path: string) =>
        path === '/session/session-1?directory=%2Frepo'
          ? { id: 'session-1', directory: '/repo' }
          : messages
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted, view } = attachTestView(provider);
    const eventHandler = server.on.mock.calls.find(([event]) => event === 'event')?.[1];

    eventHandler?.({
      type: 'message.part.delta',
      properties: {
        sessionID: 'session-1',
        messageID: 'message-1',
        partID: 'part-1',
        field: 'text',
        delta: 'late',
      },
    });
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 1, method: 'GET', path: '/session/session-1/message' },
    });

    expect(posted.map((message) => (message as { type: string }).type)).toEqual([
      'server/event',
      'api/response',
    ]);

    posted.length = 0;
    view.visible = false;
    eventHandler?.({
      type: 'message.part.delta',
      properties: {
        sessionID: 'session-1',
        messageID: 'message-1',
        partID: 'part-1',
        field: 'text',
        delta: 'hidden',
      },
    });
    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 2, method: 'GET', path: '/session/session-1/message' },
    });

    expect(posted.map((message) => (message as { type: string }).type)).toEqual(['api/response']);
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 2,
        data: [
          {
            info: messages[0]!.info,
            parts: [{ ...messages[0]!.parts[0], text: 'latehidden' }],
          },
        ],
      },
    });
    expect(messages[0]!.parts[0]!.text).toBe('');
  });

  describe('live text for a hidden view', () => {
    const ids = { sessionID: 'session-1', assistantMessageID: 'message-1' };
    const event = (type: string, properties: object) => ({
      type: `session.next.${type}`,
      properties: { ...ids, ...properties },
    });
    const text = (delta: string) => event('text.delta', { textID: 'text-1', delta });
    const setup = async () => {
      const server = createServer({
        request: vi.fn(async () => ({ id: 'session-1', directory: '/repo' })),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      const { posted, view } = attachTestView(provider);
      let changed = () => {};
      view.onDidChangeVisibility = vi.fn((listener?: () => void) => {
        changed = listener!;
        return { dispose: vi.fn() };
      });
      let receive = (_message: object) => {};
      view.webview.onDidReceiveMessage = vi.fn((listener?: typeof receive) => {
        receive = listener!;
        return { dispose: vi.fn() };
      });
      await provider.resolveWebviewView(view as never, {} as never, {} as never);
      const load = async (instanceId: string) => {
        receive({ type: 'ready', payload: { documentId: 1, instanceId } });
        await waitFor(() =>
          expect(posted).toContainEqual(expect.objectContaining({ type: 'view-attention/update' }))
        );
        posted.length = 0;
      };
      await load('first');
      const access = provider as unknown as {
        serverEventBridge: { flushPendingEvents(): void };
        endpoints: Set<{ route: object }>;
      };
      const [endpoint] = access.endpoints;
      endpoint!.route = { type: 'session', sessionId: 'session-1' };
      const handler = server.on.mock.calls.find(([name]) => name === 'event')?.[1];
      const flush = () => access.serverEventBridge.flushPendingEvents();
      handler?.({
        type: 'session.created',
        properties: { info: { id: 'session-1', directory: '/repo', time: {} } },
      });
      flush();
      posted.length = 0;
      return {
        provider,
        endpoint: endpoint!,
        flush,
        load,
        emit: (...events: object[]) => {
          for (const item of events) handler?.(item);
        },
        show: (visible: boolean) => {
          view.visible = visible;
          changed();
        },
        /** Text and reasoning received by the view, in order. */
        received: () =>
          posted.flatMap((message) => {
            const { type, payload } = message as { type: string; payload?: { type: string } };
            if (type === 'view/shown') return [type];
            if (type !== 'server/event' || !payload?.type.endsWith('.delta')) return [];
            return [String(asRecord((payload as { properties?: unknown }).properties)?.delta)];
          }),
      };
    };

    it('sends the missed text once, before newer text, when the view is shown', async () => {
      const { provider, emit, flush, show, received } = await setup();
      show(false);
      emit(text('missed '), text('while '));
      flush();
      emit(text('hidden, '), event('reasoning.delta', { reasoningID: 'thought', delta: 'hm' }));
      flush();
      expect(received()).toEqual([]);

      // A sequenced event reaches a hidden view, so it must not be sent again.
      emit({ ...text('sequenced, '), seq: 1 });
      flush();
      expect(received()).toEqual(['sequenced, ']);

      // This fragment is still queued when VS Code shows the view.
      emit(text('live'));
      show(true);
      flush();
      expect(received().slice(1)).toEqual(['view/shown', 'missed while hidden, ', 'hm', 'live']);

      show(false);
      show(true);
      expect(received().slice(5)).toEqual(['view/shown']);
      await provider.dispose();
    });

    it('drops missed text that a finished part already delivered in full', async () => {
      const { provider, emit, flush, show, received } = await setup();
      show(false);
      emit(text('missed'), event('text.ended', { textID: 'text-1', text: 'all missed' }));
      flush();
      show(true);
      emit(text('live'));
      flush();
      expect(received()).toEqual(['view/shown', 'live']);
      await provider.dispose();
    });

    it.each(['another chat was opened', 'the view reloaded'])(
      'leaves missed text to the transcript when %s while hidden',
      async (reason) => {
        const { provider, endpoint, load, emit, flush, show, received } = await setup();
        show(false);
        emit(text('missed'));
        flush();
        if (reason === 'the view reloaded') await load('second');
        else endpoint.route = { type: 'session', sessionId: 'session-2' };
        emit(text(' more'));
        flush();
        show(true);
        emit(text('live'));
        flush();
        expect(received()).toEqual(['view/shown', 'live']);
        await provider.dispose();
      }
    );
  });

  it('filters malformed session message entries and parts from API responses', async () => {
    const messages = [
      {
        info: {
          id: 'message-1',
          sessionID: 'session-1',
          role: 'assistant',
          time: { created: 1 },
          parentID: 'user-1',
          modelID: 'gpt-4.1',
          providerID: 'openai',
          mode: 'default',
          path: { cwd: '/repo', root: '/repo' },
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
        parts: [
          {
            id: 'part-1',
            sessionID: 'session-1',
            messageID: 'message-1',
            type: 'text',
            text: 'Hello',
          },
          {
            id: 'broken-part',
            sessionID: 'session-1',
            type: 'text',
            text: 'missing message id',
          },
        ],
      },
      {
        parts: [],
      },
      {
        info: {
          id: 'message-2',
          sessionID: 'session-1',
          role: 'user',
          time: { created: 2 },
          agent: 'build',
          model: { providerID: 'openai', modelID: 'gpt-4.1' },
        },
        parts: 'invalid-parts',
      },
    ];
    const server = createServer({
      request: vi.fn(async (_method: string, path: string) =>
        path === '/session/session-1?directory=%2Frepo'
          ? { id: 'session-1', directory: '/repo' }
          : messages
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 1, method: 'GET', path: '/session/session-1/message' },
    });

    expect(server.request.mock.calls).toEqual([
      ['GET', '/session/session-1?directory=%2Frepo', undefined, { directory: '/repo' }],
      [
        'GET',
        '/session/session-1/message',
        undefined,
        { directory: '/repo', signal: expect.any(AbortSignal) },
      ],
    ]);
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 1,
        data: [
          {
            info: expect.objectContaining({ id: 'message-1' }),
            parts: [
              expect.objectContaining({ id: 'part-1', messageID: 'message-1', type: 'text' }),
            ],
          },
          {
            info: expect.objectContaining({ id: 'message-2' }),
            parts: [],
          },
        ],
      },
    });
  });

  it('activates a Project catalog session through its authorized directory', async () => {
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
        if (method === 'GET' && path === '/session/project-session') {
          return { id: 'project-session', directory: '/worktrees/feature' };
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

    await provider.handleMessage({
      type: 'api/request',
      payload: { id: 301, method: 'GET', path: '/session' },
    });
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 302,
        method: 'POST',
        path: '/varro/session/project-session/activate',
        body: { directory: '/worktrees/feature' },
      },
    });

    expect(server.request).toHaveBeenCalledWith(
      'GET',
      '/session/project-session',
      undefined,
      expect.objectContaining({
        directory: '/worktrees/feature',
        signal: expect.any(AbortSignal),
      })
    );
    expect(posted).toContainEqual({
      type: 'api/response',
      payload: {
        id: 302,
        data: { id: 'project-session', directory: '/worktrees/feature' },
      },
    });
  });
});

function runInTerminal(provider: object, command: string, title?: string) {
  return (
    provider as unknown as {
      runInTerminal: (command: string, title?: string) => Promise<void>;
    }
  ).runInTerminal(command, title);
}

function openSessionInTerminal(provider: object, sessionId: string) {
  return (
    provider as unknown as {
      openSessionInTerminal: (sessionId: string) => Promise<void>;
    }
  ).openSessionInTerminal(sessionId);
}

function openNewTerminalEditor(provider: object) {
  return (
    provider as unknown as {
      openNewTerminalEditor: () => void;
    }
  ).openNewTerminalEditor();
}

describe('SidebarProvider terminal commands', () => {
  it('explains attach-only terminal actions without launching a local process', async () => {
    const server = createServer({ isAttachOnly: true });
    const { provider } = await createSidebarProviderInstance({ server });
    await runInTerminal(provider, 'opencode auth login');
    await runInTerminal(provider, 'npm install -g @opencode/cli');
    await openSessionInTerminal(provider, 'remote-session');
    expect(getVscodeMock().window.showInformationMessage).toHaveBeenCalledTimes(3);
    expect(getVscodeMock().window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('attach-only mode')
    );
    expect(getVscodeMock().window.createTerminal).not.toHaveBeenCalled();
    expect(server.resolveCommand).not.toHaveBeenCalled();
    expect(server.prepareForWindowsCliUpgrade).not.toHaveBeenCalled();
  });

  it('opens the default shell in an editor tab at the workspace root', async () => {
    const { provider } = await createSidebarProviderInstance();

    openNewTerminalEditor(provider);

    expect(getVscodeMock().window.createTerminal).toHaveBeenCalledWith({
      cwd: '/repo',
      location: getVscodeMock().TerminalLocation.Editor,
    });
    expect(getVscodeMock().window.createTerminal.mock.results[0]?.value.show).toHaveBeenCalledWith(
      false
    );
  });

  it('launches session handoff with the configured OpenCode executable', async () => {
    const server = createServer({
      resolveCommand: vi.fn(() => '/Applications/OpenCode Tools/opencode'),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    attachTestView(provider);

    await openSessionInTerminal(provider, 'session-1');

    expect(getVscodeMock().window.createTerminal).toHaveBeenCalledWith({
      name: 'OpenCode Session',
      cwd: '/repo',
      shellPath: '/Applications/OpenCode Tools/opencode',
      shellArgs: ['--session', 'session-1'],
    });
    expect(getVscodeMock().window.createTerminal.mock.results[0]?.value.show).toHaveBeenCalledWith(
      false
    );
  });

  it('launches Windows command shims through the command interpreter', async () => {
    const originalPlatform = process.platform;
    const originalComSpec = process.env.ComSpec;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
    try {
      const server = createServer({
        resolveCommand: vi.fn(() => 'C:\\Program Files\\OpenCode\\opencode.cmd'),
      });
      const { provider } = await createSidebarProviderInstance({ server });
      attachTestView(provider);

      await openSessionInTerminal(provider, 'session-1');

      expect(getVscodeMock().window.createTerminal).toHaveBeenCalledWith({
        name: 'OpenCode Session',
        cwd: '/repo',
        shellPath: 'C:\\Windows\\System32\\cmd.exe',
        shellArgs: [
          '/d',
          '/s',
          '/c',
          '"C:\\Program Files\\OpenCode\\opencode.cmd" --session session-1',
        ],
      });
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
      if (originalComSpec === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = originalComSpec;
    }
  });

  it.each(['darwin', 'linux', 'win32'])(
    'releases the binary before running an install or update command on %s',
    async (platform) => {
      const windowsCliUpdate = await import('./util/windows-cli-update');
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      const update = vi.spyOn(windowsCliUpdate, 'runWindowsCliUpdate').mockResolvedValue();
      try {
        // Windows cannot overwrite a running opencode.exe, so the one-click update
        // needs the same prerequisite as Varro's own upgrade path.
        const server = createServer();
        const { provider } = await createSidebarProviderInstance({ server });
        attachTestView(provider);

        await runInTerminal(
          provider,
          'npm install -g --allow-scripts=opencode-ai opencode-ai@latest',
          'OpenCode Update'
        );
        expect(server.prepareForWindowsCliUpgrade).toHaveBeenCalledOnce();

        await runInTerminal(
          provider,
          'npm i -g --allow-scripts=opencode-ai opencode-ai',
          'OpenCode Install'
        );
        expect(server.prepareForWindowsCliUpgrade).toHaveBeenCalledTimes(2);

        const createTerminal = getVscodeMock().window.createTerminal;
        const launch = platform === 'win32' ? update : createTerminal;
        expect(launch).toHaveBeenCalledTimes(2);
        expect(platform === 'win32' ? createTerminal : update).not.toHaveBeenCalled();
        for (let index = 0; index < 2; index++) {
          expect(server.prepareForWindowsCliUpgrade.mock.invocationCallOrder[index]).toBeLessThan(
            launch.mock.invocationCallOrder[index]!
          );
        }
      } finally {
        update.mockRestore();
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
      }
    }
  );

  it('restores the server when the Windows update task finishes with its terminal still open', async () => {
    const windowsCliUpdate = await import('./util/windows-cli-update');
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const update = vi.spyOn(windowsCliUpdate, 'runWindowsCliUpdate').mockResolvedValue();
    try {
      const server = createServer();
      const { provider } = await createSidebarProviderInstance({ server });
      attachTestView(provider);

      await runInTerminal(
        provider,
        'npm install -g --allow-scripts=opencode-ai opencode-ai@latest',
        'OpenCode Update'
      );

      expect(update).toHaveBeenCalledWith(
        'npm install -g --allow-scripts=opencode-ai opencode-ai@latest',
        'OpenCode Update',
        '/repo',
        expect.any(Function)
      );
      expect(server.finishWindowsCliUpgrade).not.toHaveBeenCalled();

      await update.mock.calls[0]?.[3]();

      expect(server.finishWindowsCliUpgrade).toHaveBeenCalledOnce();
    } finally {
      update.mockRestore();
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it.each(['opencode auth login', 'claude auth login'])(
    'leaves the server alone for %s',
    async (command) => {
      const server = createServer();
      const { provider } = await createSidebarProviderInstance({ server });
      attachTestView(provider);

      await runInTerminal(provider, command, 'Provider Login');

      expect(server.prepareForWindowsCliUpgrade).not.toHaveBeenCalled();
      expect(getVscodeMock().window.createTerminal).toHaveBeenCalledWith({
        name: 'Provider Login',
        cwd: '/repo',
      });
      expect(
        getVscodeMock().window.createTerminal.mock.results[0]?.value.sendText
      ).toHaveBeenCalledWith(command, true);
    }
  );

  it('does not open a terminal when the server cannot be stopped safely', async () => {
    const server = createServer({
      prepareForWindowsCliUpgrade: vi.fn(() => Promise.reject(new Error('active sessions'))),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    attachTestView(provider);

    await expect(
      runInTerminal(
        provider,
        'npm install -g --allow-scripts=opencode-ai opencode-ai@latest',
        'OpenCode Update'
      )
    ).rejects.toThrow('active sessions');

    expect(getVscodeMock().window.createTerminal).not.toHaveBeenCalled();
  });
});
