import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { describe, expect, it, vi } from 'vitest';
import { BROWSER_TOOLS } from '../../shared/editor-mcp';
import type { Permission } from '../types';
import {
  captureBridgeHandler,
  captureServerEventHandlers,
  getBridgeMocks,
  getClientMocks,
  loadAndMountUseOpenCode,
  loadModules,
  mountUseOpenCode,
  session,
  userMessage,
  waitFor,
} from './useOpenCode.test-support';
import { deferred } from '../test-fixtures';

// docs/permission-lifecycle.md: the judge and ancestry reads share a 20-second budget. This stays
// independent of AUTO_APPROVE_JUDGE_TIMEOUT_MS so that shortening the shared constant fails here.
const JUDGE_BUDGET_MS = 20_000;

const clientMocks = getClientMocks();
const bridgeMocks = getBridgeMocks();

function permission(id = 'perm-1'): Permission {
  return {
    id,
    type: 'bash',
    pattern: '*',
    sessionID: 'session-1',
    messageID: `message-${id}`,
    callID: `call-${id}`,
    title: 'Run command',
    metadata: {},
    time: { created: 1 },
  };
}

function permissionListItem(id = 'perm-1') {
  return {
    id,
    permission: 'bash',
    patterns: '*',
    sessionID: 'session-1',
    title: 'Run command',
    metadata: {},
    tool: { messageID: `message-${id}`, callID: `call-${id}` },
    time: { created: 1 },
  };
}

function configureReconciliationMocks() {
  clientMocks.sessionList.mockResolvedValue([]);
  clientMocks.sessionStatus.mockResolvedValue({});
  clientMocks.agentList.mockResolvedValue([]);
  clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
  clientMocks.questionList.mockResolvedValue([]);
}

/** Loads fresh modules, puts session-1 in auto mode, and mounts the runtime. */
async function mountRuntimeInAutoMode() {
  const { stateModule, hookModule } = await loadModules();
  flushSolid();
  stateModule.setPermissionModeForSession('session-1', 'auto');
  flushSolid();
  const dispose = mountUseOpenCode(hookModule);
  flushSolid();
  return { stateModule, hookModule, dispose };
}

/** Loads fresh modules with session-1 listed and in auto mode, without mounting the runtime. */
async function loadWithSession1InAutoMode() {
  const modules = await loadModules();
  flushSolid();
  modules.stateModule.setState(storePath('sessions', [session('session-1')]));
  flushSolid();
  modules.stateModule.setPermissionModeForSession('session-1', 'auto');
  flushSolid();
  return modules;
}

describe('useOpenCode permission and config flows', () => {
  it('rechecks parallel asks on idle when only one rejection was published', async () => {
    const handlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const snapshot = deferred<ReturnType<typeof permissionListItem>[]>();
    clientMocks.permissionList.mockReturnValue(snapshot.promise);
    const { stateModule, hookModule } = await loadModules();
    const dispose = mountUseOpenCode(hookModule);
    try {
      for (const id of ['first', 'second']) {
        stateModule.addPermission({ ...permission(id), pattern: id });
      }
      flushSolid();
      handlers.get('permission.replied')?.({
        properties: { requestID: 'first', sessionID: 'session-1', reply: 'reject' },
      });
      const idle = (sessionID: string) =>
        handlers.get('session.status')?.({ properties: { sessionID, status: { type: 'idle' } } });
      idle('other');
      expect(clientMocks.permissionList).not.toHaveBeenCalled();
      idle('session-1');
      flushSolid();
      expect(clientMocks.permissionList).toHaveBeenCalledTimes(1);
      expect(stateModule.state.permissions.map((p) => p.id)).toEqual(['second']);
      stateModule.addPermission({ ...permission('late'), pattern: 'late' });
      flushSolid();
      snapshot.resolve([]);
      await waitFor(() => expect(stateModule.state.permissions.map((p) => p.id)).toEqual(['late']));
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps a matching ask that arrived after the rejection was submitted', async () => {
    const { stateModule, hookModule } = await loadModules();
    for (const id of ['first', 'second']) stateModule.addPermission(permission(id));
    flushSolid();
    const replies = deferred<void>();
    clientMocks.sessionRespondPermission.mockReturnValue(replies.promise);
    const pending = hookModule.respondPermission('session-1', 'first', 'reject');
    stateModule.addPermission(permission('late'));
    flushSolid();
    replies.resolve();
    await pending;
    flushSolid();
    expect(clientMocks.sessionRespondPermission.mock.calls).toEqual([
      ['session-1', 'first', 'reject'],
      ['session-1', 'second', 'reject'],
    ]);
    expect(stateModule.state.permissions.map((p) => p.id)).toEqual(['late']);
  });

  it('keeps rejection intent for an ID-only reply that follows a sibling failure', async () => {
    const { stateModule, hookModule } = await loadModules();
    const layout = await import('../lib/message-list-layout');
    const onRemoval = vi.fn();
    const dispose = layout.registerPermissionRemovalHandler(onRemoval);
    const slow = deferred<void>();
    try {
      for (const id of ['slow', 'failed', 'fast']) stateModule.addPermission(permission(id));
      flushSolid();
      clientMocks.sessionRespondPermission
        .mockReturnValueOnce(slow.promise)
        .mockRejectedValueOnce(new Error('Retry me'))
        .mockResolvedValueOnce(undefined);
      const pending = hookModule.respondPermission('session-1', 'slow', 'reject');
      await waitFor(() => expect(onRemoval).toHaveBeenCalledWith('fast', false, true));
      flushSolid();
      stateModule.removePermission('slow');
      flushSolid();
      expect(onRemoval).toHaveBeenCalledWith('slow', false, true);
      slow.resolve();
      await pending;
      flushSolid();
      expect(stateModule.state.permissions.map((p) => p.id)).toEqual(['failed']);
      stateModule.removePermission('failed');
      expect(onRemoval).toHaveBeenLastCalledWith('failed', false, false);
    } finally {
      slow.resolve();
      dispose();
    }
  });

  it.each(['default', 'auto', 'full'] as const)(
    'leaves required asks actionable on both events and snapshots in %s mode',
    async (mode) => {
      const handlers = captureServerEventHandlers();
      configureReconciliationMocks();
      const pending = {
        ...permissionListItem(),
        permission: 'question',
        metadata: { required: true },
      };
      clientMocks.permissionList.mockResolvedValue([pending]);
      const { stateModule, hookModule } = await loadModules();
      stateModule.setPermissionModeForSession('session-1', mode);
      flushSolid();
      vi.useFakeTimers();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();
      try {
        handlers.get('server.connected')?.({});
        await vi.advanceTimersByTimeAsync(0);
        flushSolid();
        expect(stateModule.state.permissions[0]?.id).toBe(pending.id);
        handlers.get('permission.asked')?.({
          properties: { ...pending, id: 'perm-event', patterns: 'distinct request' },
        });
        await vi.advanceTimersByTimeAsync(0);
        flushSolid();
        expect(stateModule.state.permissions).toHaveLength(2);
        // Run past several frames so deferred automatic work would have started.
        await vi.advanceTimersByTimeAsync(50);
        flushSolid();
        expect(stateModule.state.permissions).toHaveLength(2);
        expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
        expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();

        clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
        await hookModule.respondPermission('session-1', 'perm-1', 'once');
        flushSolid();
        expect(stateModule.state.permissions.map((item) => item.id)).toEqual(['perm-event']);
        await hookModule.respondPermission('session-1', 'perm-event', 'reject');
        flushSolid();
        expect(stateModule.state.permissions).toEqual([]);
        expect(clientMocks.sessionRespondPermission.mock.calls).toEqual([
          ['session-1', 'perm-1', 'once'],
          ['session-1', 'perm-event', 'reject'],
        ]);
      } finally {
        dispose();
        flushSolid();
        vi.useRealTimers();
      }
    }
  );

  it('saves reviewed global patterns before replying once and keeps grouped peers pending', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    flushSolid();
    stateModule.setState(storePath('sessions', [session()]));
    flushSolid();
    stateModule.addPermission(permission());
    flushSolid();
    stateModule.addPermission(permission('perm-2'));
    flushSolid();
    const persisted = deferred<void>();
    clientMocks.sessionPersistGlobalPermissionAllow.mockReturnValue(persisted.promise);
    const approval = hookModule.alwaysAllowPermissionForGlobal('session-1', 'perm-1', [
      'git diff *',
    ]);
    expect(clientMocks.sessionPersistGlobalPermissionAllow).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      'perm-1',
      { directory: '/repo', patterns: ['git diff *'] }
    );
    expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
    persisted.resolve();
    flushSolid();
    await approval;
    flushSolid();
    expect(clientMocks.sessionRespondPermission).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      'perm-1',
      'once'
    );
    expect(stateModule.state.permissions).toEqual([expect.objectContaining({ id: 'perm-2' })]);
  });

  it('keeps global approval pending after config or reply failures', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    flushSolid();
    stateModule.addPermission(permission());
    flushSolid();
    clientMocks.sessionPersistGlobalPermissionAllow.mockRejectedValueOnce(
      new Error('Write failed')
    );
    await expect(
      hookModule.alwaysAllowPermissionForGlobal('session-1', 'perm-1', ['git *'])
    ).rejects.toThrow('Write failed');
    flushSolid();
    expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
    expect(stateModule.state.permissions).toHaveLength(1);
    clientMocks.sessionRespondPermission.mockRejectedValueOnce(new Error('Reply failed'));
    await expect(
      hookModule.alwaysAllowPermissionForGlobal('session-1', 'perm-1', ['git *'])
    ).rejects.toThrow('Reply failed');
    flushSolid();
    expect(stateModule.state.permissions).toHaveLength(1);
  });

  it.each([1, 2] as const)(
    'persists project approval before replying with the V%s lifetime',
    async (apiVersion) => {
      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      stateModule.setState(storePath('serverStatus', { state: 'running', apiVersion }));
      flushSolid();
      stateModule.setState(storePath('sessions', [session()]));
      flushSolid();
      stateModule.addPermission(permission());
      flushSolid();
      stateModule.addPermission(permission('perm-2'));
      flushSolid();
      const persisted = deferred<void>();
      clientMocks.sessionPersistProjectPermissionAllow.mockReturnValue(persisted.promise);
      const approval = hookModule.alwaysAllowPermissionForProject('session-1', 'perm-1');

      expect(clientMocks.sessionPersistProjectPermissionAllow).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        'perm-1',
        { directory: '/repo' }
      );
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
      expect(stateModule.state.permissions).toHaveLength(1);
      expect(stateModule.state.permissions[0]?.groupMembers).toHaveLength(2);
      persisted.resolve();
      flushSolid();
      await approval;
      flushSolid();

      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        'perm-1',
        apiVersion === 2 ? 'once' : 'always'
      );
      expect(clientMocks.sessionUpdate).not.toHaveBeenCalled();
      expect(stateModule.state.permissions).toEqual(
        apiVersion === 2 ? [expect.objectContaining({ id: 'perm-2' })] : []
      );
    }
  );

  it('does not reply or remove the V2 prompt when project persistence fails', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    flushSolid();
    stateModule.addPermission(permission());
    flushSolid();
    clientMocks.sessionPersistProjectPermissionAllow.mockRejectedValue(new Error('Write failed'));

    await expect(hookModule.alwaysAllowPermissionForProject('session-1', 'perm-1')).rejects.toThrow(
      'Write failed'
    );
    flushSolid();
    expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
    expect(stateModule.state.permissions).toHaveLength(1);
  });

  it('keeps the V2 project prompt actionable when its once reply fails', async () => {
    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    flushSolid();
    stateModule.addPermission(permission());
    flushSolid();
    clientMocks.sessionRespondPermission.mockRejectedValue(new Error('Reply failed'));

    await expect(hookModule.alwaysAllowPermissionForProject('session-1', 'perm-1')).rejects.toThrow(
      'Reply failed'
    );
    flushSolid();
    expect(clientMocks.sessionRespondPermission).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      'perm-1',
      'once'
    );
    expect(stateModule.state.permissions).toHaveLength(1);
  });

  it('recognizes actionable echoes for every restored group member and fetches missing asks', async () => {
    const bridge = captureBridgeHandler();
    const handlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const ids = ['perm-1', 'perm-2', 'perm-3'];
    clientMocks.permissionList.mockResolvedValue(ids.map(permissionListItem));
    const { stateModule, hookModule } = await loadModules();
    for (const id of ids) stateModule.addPermission(permission(id));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();
    const actionable = (permissionId: string) => {
      bridge.send({ type: 'permission/actionable', payload: { permissionId } });
      flushSolid();
    };

    try {
      handlers.get('server.connected')?.({});
      await waitFor(() => {
        for (const permissionId of ids) {
          expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
            type: 'permission/reveal',
            payload: { permissionId },
          });
        }
      });
      flushSolid();
      expect(stateModule.state.permissions).toMatchObject([{ duplicateIDs: ids }]);
      for (const id of ids) actionable(id);
      expect(clientMocks.permissionList).toHaveBeenCalledOnce();

      const updated = [...ids, 'perm-4'];
      clientMocks.permissionList.mockResolvedValue(updated.map(permissionListItem));
      actionable('perm-4');
      await waitFor(() =>
        expect(stateModule.state.permissions).toMatchObject([{ duplicateIDs: updated }])
      );
      expect(clientMocks.permissionList).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps an unanswered question through a skipped worktree and its return', async () => {
    const handlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const pending = { id: 'pending', sessionID: 'session-1', questions: [] };
    const local = { id: 'local', sessionID: 'local', questions: [] };
    clientMocks.sessionList.mockResolvedValue([session('session-1'), session('local')]);
    clientMocks.questionList.mockResolvedValue({
      items: [local],
      unavailableSessionIDs: ['session-1'],
    });
    const { stateModule, dispose } = await loadAndMountUseOpenCode();
    try {
      stateModule.upsertQuestion(pending);
      flushSolid();
      handlers.get('server.connected')?.({});
      await waitFor(() => expect(stateModule.state.questions).toContainEqual(local));
      expect(stateModule.state.questions).toContainEqual(pending);
      expect(stateModule.state.questionResponsePendingSessionIds).not.toContain('session-1');
      clientMocks.questionList.mockResolvedValue([pending]);
      handlers.get('server.connected')?.({});
      await waitFor(() => expect(stateModule.state.questions).toEqual([pending]));
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('preserves grouped prompts only for skipped sessions until a complete snapshot arrives', async () => {
    const handlers = captureServerEventHandlers();
    const bridge = captureBridgeHandler();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue({
      items: [{ ...permissionListItem('new'), sessionID: 'local' }],
      unavailableSessionIDs: ['session-1'],
    });
    const { stateModule, hookModule } = await loadModules();
    for (const id of ['first', 'second']) stateModule.addPermission(permission(id));
    stateModule.addPermission({ ...permission('resolved'), sessionID: 'local' });
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();
    try {
      handlers.get('server.connected')?.({});
      await waitFor(() => {
        expect(stateModule.state.permissions.map((item) => item.id).toSorted()).toEqual([
          'first',
          'new',
        ]);
      });
      expect(
        stateModule.state.permissions.find((item) => item.id === 'first')?.duplicateIDs
      ).toEqual(['first', 'second']);
      clientMocks.permissionList.mockResolvedValue([]);
      bridge.send({ type: 'permission-automation/update', payload: { owner: true, lease: 2 } });
      await waitFor(() => expect(stateModule.state.permissions).toEqual([]));
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('reveals skipped restored permissions without auto-replying or reviving a concurrent reply', async () => {
    const handlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const snapshot = deferred<{ items: never[]; unavailableSessionIDs: string[] }>();
    clientMocks.permissionList.mockReturnValue(snapshot.promise);
    const { stateModule, hookModule } = await loadModules();
    stateModule.setPermissionModeForSession('session-1', 'full');
    for (const id of ['answered', 'pending']) stateModule.addPermission(permission(id));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();
    try {
      expect(stateModule.state.permissions).toEqual([]);
      handlers.get('server.connected')?.({});
      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalled());
      handlers.get('permission.replied')?.({
        properties: { requestID: 'answered', sessionID: 'session-1', reply: 'once' },
      });
      flushSolid();
      snapshot.resolve({ items: [], unavailableSessionIDs: ['session-1'] });
      await waitFor(() =>
        expect(stateModule.state.permissions.map((item) => item.id)).toEqual(['pending'])
      );
      expect(stateModule.state.permissions[0]?.duplicateIDs).toEqual(['pending']);
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'pending' },
      });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('clears restored prompts after a successful empty permission list', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([]);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.addPermission(permission('perm-stale'));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();

      await waitFor(() => expect(stateModule.state.permissions).toEqual([]));
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each([
    ['failed', new Error('500 Permission list failed')],
    ['unsupported', new Error('404 Not Found')],
  ])('preserves restored prompts when the permission list is %s', async (_label, error) => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockRejectedValue(error);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.addPermission(permission('perm-restored'));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();

      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledTimes(1));
      flushSolid();
      await waitFor(() =>
        expect(bridgeMocks.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            payload: expect.objectContaining({ error: error.message }),
          })
        )
      );
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-restored' }),
      ]);
      expect(stateModule.getPermissionReconciliationMetadataSize()).toEqual({
        activeReconciliations: 0,
        retainedPermissionIds: 0,
      });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('auto-judges listed prompts and keeps prompts that still need approval', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([permissionListItem()]);
    clientMocks.varroJudgePermission.mockResolvedValue({
      decision: 'ask',
      reason: 'review',
      actionSummary: 'Check installed tool versions',
    });

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({
            id: 'perm-1',
            autoApproveReason: 'review',
            actionSummary: 'Check installed tool versions',
          }),
        ])
      );
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(1);
      expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([
        expect.objectContaining({
          permissionId: 'perm-1',
          status: 'approval-required',
          detail: 'review',
        }),
      ]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  // https://github.com/koltyakov/varro/issues/93: parallel calls asking for one outside folder.
  it('keeps the rest of an auto-judged group actionable after allowing one request once', async () => {
    const handlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const ids = ['perm-1', 'perm-2', 'perm-3'];
    clientMocks.permissionList.mockResolvedValue(ids.map(permissionListItem));
    clientMocks.varroJudgePermission.mockResolvedValue({ decision: 'ask', reason: 'review' });
    const { stateModule, hookModule, dispose } = await mountRuntimeInAutoMode();
    const memberIds = () =>
      stateModule.state.permissions.flatMap(
        (item) => item.groupMembers?.map((member) => member.id) ?? [item.id]
      );
    const statuses = () =>
      Object.fromEntries(
        (stateModule.state.sessionAutoPermissionActivity['session-1'] ?? []).map((item) => [
          item.permissionId,
          item.status,
        ])
      );

    try {
      handlers.get('server.connected')?.({});
      await waitFor(() => expect(memberIds()).toEqual(ids));
      expect(stateModule.state.permissions).toHaveLength(1);

      for (let answered = 1; answered <= ids.length; answered += 1) {
        const remaining = ids.slice(answered);
        clientMocks.permissionList.mockResolvedValue(remaining.map(permissionListItem));
        await hookModule.respondPermission('session-1', ids[answered - 1]!, 'once');
        flushSolid();
        expect(memberIds()).toEqual(remaining);

        // The approved call starts, which reads the pending requests again.
        const reads = clientMocks.permissionList.mock.calls.length;
        handlers.get('session.next.tool.called')?.({
          properties: {
            sessionID: 'session-1',
            assistantMessageID: `message-${ids[answered - 1]}`,
            callID: `call-${ids[answered - 1]}`,
            tool: 'edit',
            input: {},
            timestamp: answered,
          },
        });
        await waitFor(() =>
          expect(clientMocks.permissionList.mock.calls.length).toBeGreaterThan(reads)
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        flushSolid();
        expect(memberIds()).toEqual(remaining);
        expect(statuses()[ids[answered - 1]!]).toBe('manually-approved');
        for (const id of remaining) expect(statuses()[id]).not.toBe('manually-approved');
      }
      expect(clientMocks.sessionRespondPermission.mock.calls).toEqual(
        ids.map((id) => ['session-1', id, 'once'])
      );
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(ids.length);
    } finally {
      dispose();
      flushSolid();
    }
  });

  describe('manual replies to an auto-judged group', () => {
    async function mountGroup(ids: string[], mode: 'auto' | 'default' = 'auto') {
      const handlers = captureServerEventHandlers();
      configureReconciliationMocks();
      const list = (pending: string[]) =>
        clientMocks.permissionList.mockResolvedValue(pending.map(permissionListItem));
      list(ids);
      clientMocks.varroJudgePermission.mockResolvedValue({ decision: 'ask', reason: 'review' });
      const mounted = await mountRuntimeInAutoMode();
      if (mode === 'default') mounted.stateModule.setPermissionModeForSession('session-1', mode);
      flushSolid();
      const memberIds = () =>
        mounted.stateModule.state.permissions.flatMap(
          (item) => item.groupMembers?.map((member) => member.id) ?? [item.id]
        );
      const sync = async () => {
        const reads = clientMocks.permissionList.mock.calls.length;
        handlers.get('server.connected')?.({});
        await waitFor(() =>
          expect(clientMocks.permissionList.mock.calls.length).toBeGreaterThan(reads)
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        flushSolid();
      };
      await sync();
      await waitFor(() => expect(memberIds()).toEqual(ids));
      return { ...mounted, handlers, list, memberIds, sync };
    }

    it.each([
      [
        'accepts the reply',
        () => clientMocks.sessionRespondPermission.mockResolvedValue(undefined),
      ],
      [
        'no longer has the answered request',
        () =>
          clientMocks.sessionRespondPermission.mockRejectedValue(
            new Error('404 Permission request not found')
          ),
      ],
    ])('shows a peer left pending after always when the server %s', async (_label, reply) => {
      const group = await mountGroup(['perm-1', 'perm-2']);
      try {
        reply();
        group.list(['perm-2']);
        await group.hookModule.respondPermission('session-1', 'perm-1', 'always');
        // Its blocked call cannot produce another event, so the reply itself must recheck.
        await waitFor(() => {
          flushSolid();
          expect(group.memberIds()).toEqual(['perm-2']);
        });
        await group.sync();
        expect(group.memberIds()).toEqual(['perm-2']);
      } finally {
        group.dispose();
        flushSolid();
      }
    });

    it.each([
      ['auto', 'fails', () => clientMocks.permissionList.mockRejectedValue(new Error('Offline'))],
      [
        'auto',
        'skips the session',
        () =>
          clientMocks.permissionList.mockResolvedValue({
            items: [],
            unavailableSessionIDs: ['session-1'],
          }),
      ],
      [
        'default',
        'fails',
        () => clientMocks.permissionList.mockRejectedValue(new Error('Offline')),
      ],
    ] as const)(
      'shows peers again in %s mode when the read after always %s',
      async (mode, _label, failRead) => {
        const group = await mountGroup(['perm-1', 'perm-2'], mode);
        const reply = deferred<void>();
        try {
          clientMocks.sessionRespondPermission.mockReturnValue(reply.promise);
          failRead();
          const pending = group.hookModule.respondPermission('session-1', 'perm-1', 'always');
          // A matching ask can join the group while the reply is in flight.
          group.stateModule.addPermission(permission('perm-3'));
          flushSolid();
          reply.resolve();
          await pending;
          await waitFor(() => {
            flushSolid();
            expect(group.memberIds()).toEqual(['perm-2', 'perm-3']);
          });
          group.list(['perm-2', 'perm-3']);
          await group.sync();
          expect(group.memberIds()).toEqual(['perm-2', 'perm-3']);
        } finally {
          group.dispose();
          flushSolid();
        }
      }
    );

    it('shows a peer when the reply event arrives but the always request times out', async () => {
      const group = await mountGroup(['perm-1', 'perm-2']);
      const reply = deferred<void>();
      try {
        clientMocks.sessionRespondPermission.mockReturnValue(reply.promise);
        const pending = group.hookModule.respondPermission('session-1', 'perm-1', 'always');
        clientMocks.permissionList.mockRejectedValue(new Error('Offline'));
        group.handlers.get('permission.replied')?.({
          properties: { requestID: 'perm-1', sessionID: 'session-1', reply: 'always' },
        });
        flushSolid();
        reply.reject(new Error('Timed out'));
        await pending;
        await waitFor(() => {
          flushSolid();
          expect(group.memberIds()).toEqual(['perm-2']);
        });
      } finally {
        group.dispose();
        flushSolid();
      }
    });

    it('shows a peer when a read that began before the reply event skips its session', async () => {
      const group = await mountGroup(['perm-1', 'perm-2']);
      const reply = deferred<void>();
      const older = deferred<{ items: never[]; unavailableSessionIDs: string[] }>();
      try {
        clientMocks.sessionRespondPermission.mockReturnValue(reply.promise);
        const pending = group.hookModule.respondPermission('session-1', 'perm-1', 'always');
        clientMocks.permissionList.mockReturnValueOnce(older.promise);
        const reads = clientMocks.permissionList.mock.calls.length;
        group.handlers.get('server.connected')?.({});
        await waitFor(() =>
          expect(clientMocks.permissionList.mock.calls.length).toBeGreaterThan(reads)
        );
        group.handlers.get('permission.replied')?.({
          properties: { requestID: 'perm-1', sessionID: 'session-1', reply: 'always' },
        });
        flushSolid();
        older.resolve({ items: [], unavailableSessionIDs: ['session-1'] });
        await new Promise((resolve) => setTimeout(resolve, 20));
        group.list(['perm-2']);
        reply.resolve();
        await pending;
        await waitFor(() => {
          flushSolid();
          expect(group.memberIds()).toEqual(['perm-2']);
        });
      } finally {
        group.dispose();
        flushSolid();
      }
    });

    it('does not review the answered request again when a peer was confirmed first', async () => {
      const group = await mountGroup(['perm-1', 'perm-2']);
      const reply = deferred<void>();
      try {
        clientMocks.sessionRespondPermission.mockReturnValueOnce(reply.promise);
        const pending = group.hookModule.respondPermission('session-1', 'perm-1', 'always');
        group.handlers.get('permission.replied')?.({
          properties: { requestID: 'perm-2', sessionID: 'session-1', reply: 'always' },
        });
        flushSolid();
        group.list(['perm-1']);
        await group.sync();
        expect(group.memberIds()).toEqual(['perm-1']);
        reply.resolve();
        group.list([]);
        await pending;
        await new Promise((resolve) => setTimeout(resolve, 20));
        flushSolid();
        expect(group.memberIds()).toEqual([]);
        expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(2);
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledOnce();
      } finally {
        group.dispose();
        flushSolid();
      }
    });

    it('does not bring back members confirmed together when the next read fails', async () => {
      const ids = ['perm-1', 'perm-2', 'perm-3'];
      const group = await mountGroup(ids);
      const reply = deferred<void>();
      try {
        clientMocks.sessionRespondPermission.mockReturnValue(reply.promise);
        const pending = group.hookModule.respondPermission('session-1', 'perm-1', 'always');
        clientMocks.permissionList.mockRejectedValue(new Error('Offline'));
        for (const requestID of ids) {
          group.handlers.get('permission.replied')?.({
            properties: { requestID, sessionID: 'session-1', reply: 'always' },
          });
        }
        flushSolid();
        reply.resolve();
        await pending;
        await group.sync();
        expect(group.memberIds()).toEqual([]);
      } finally {
        group.dispose();
        flushSolid();
      }
    });

    it('needs no extra read when always confirms every member', async () => {
      const group = await mountGroup(['perm-1', 'perm-2']);
      const reply = deferred<void>();
      try {
        clientMocks.sessionRespondPermission.mockReturnValue(reply.promise);
        const reads = clientMocks.permissionList.mock.calls.length;
        const pending = group.hookModule.respondPermission('session-1', 'perm-1', 'always');
        for (const requestID of ['perm-1', 'perm-2']) {
          group.handlers.get('permission.replied')?.({
            properties: { requestID, sessionID: 'session-1', reply: 'always' },
          });
          flushSolid();
          expect(group.memberIds()).toEqual([]);
        }
        reply.resolve();
        await pending;
        await new Promise((resolve) => setTimeout(resolve, 20));
        flushSolid();
        expect(group.memberIds()).toEqual([]);
        expect(clientMocks.permissionList).toHaveBeenCalledTimes(reads);
      } finally {
        group.dispose();
        flushSolid();
      }
    });

    it.each(['once', 'always', 'reject'] as const)(
      'keeps the prompt when a snapshot lands during a failed %s reply',
      async (response) => {
        const group = await mountGroup(['perm-1', 'perm-2']);
        const reply = deferred<void>();
        try {
          clientMocks.sessionRespondPermission.mockReturnValue(reply.promise);
          const pending = group.hookModule.respondPermission('session-1', 'perm-1', response);
          await group.sync();
          expect(group.memberIds()).toEqual(['perm-1', 'perm-2']);
          reply.reject(new Error('Reply failed'));
          await pending;
          flushSolid();
          expect(group.memberIds()).toEqual(['perm-1', 'perm-2']);
          await group.sync();
          expect(group.memberIds()).toEqual(['perm-1', 'perm-2']);
        } finally {
          group.dispose();
          flushSolid();
        }
      }
    );

    it('does not review a rejected request again after its sibling failed', async () => {
      const group = await mountGroup(['perm-1', 'perm-2']);
      try {
        clientMocks.sessionRespondPermission
          .mockRejectedValueOnce(new Error('Reply failed'))
          .mockResolvedValue(undefined);
        await group.hookModule.respondPermission('session-1', 'perm-1', 'reject');
        flushSolid();
        expect(group.memberIds()).toEqual(['perm-1']);
        group.list([]);
        await group.hookModule.respondPermission('session-1', 'perm-1', 'always');
        await new Promise((resolve) => setTimeout(resolve, 20));
        flushSolid();
        expect(group.memberIds()).toEqual([]);
        expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(2);
      } finally {
        group.dispose();
        flushSolid();
      }
    });
  });

  it('keeps prompts visible and sends no automatic work without initial ownership', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    // SAFETY: This fixture intentionally omits permissionAutomation to verify fail-closed startup.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      sessionPermissionModes: { 'session-1': 'auto' },
    };

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-unowned'),
      });
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-unowned' }),
        ])
      );
      flushSolid();
      expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-unowned' },
      });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each([
    ['default', 'todowrite'],
    ['default', 'question'],
    ['auto', 'todowrite'],
    ['auto', 'question'],
    ['full', 'todowrite'],
    ['full', 'question'],
  ] as const)('leaves %s-mode %s permissions to the automation owner', async (mode, type) => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    // SAFETY: The fixture provides the initial ownership state read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      permissionAutomation: { owner: false, lease: 1 },
    };
    clientMocks.sessionRespondPermission.mockRejectedValue(
      new Error('Permission automation ownership changed')
    );

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', mode);
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: { ...permissionListItem('perm-direct-unowned'), permission: type },
      });
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-direct-unowned', type }),
        ])
      );
      flushSolid();
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
      expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
      expect(stateModule.error()).toBeNull();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-direct-unowned' },
      });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each(['default', 'auto'] as const)(
    'verifies the editor bridge and replies once in %s mode',
    async (mode) => {
      const handlers = captureServerEventHandlers();
      configureReconciliationMocks();
      const statuses = { vscode: { status: 'connected' as const, editorBridge: true } };
      clientMocks.mcpStatus.mockResolvedValue(statuses);
      clientMocks.varroJudgePermission.mockResolvedValue({ decision: 'allow' });
      const { stateModule, hookModule } = await loadModules();
      stateModule.setPermissionModeForSession('session-1', mode);
      stateModule.setMcpStatus(statuses);
      flushSolid();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();
      try {
        handlers.get('permission.asked')?.({
          properties: { ...permissionListItem('per_ide'), permission: 'vscode_find_references' },
        });
        await waitFor(() =>
          expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
            'session-1',
            'per_ide',
            'once',
            { permissionAutomationLease: 1 }
          )
        );
        expect(clientMocks.varroJudgePermission).toHaveBeenCalledWith(
          expect.objectContaining({ editorOnly: true }),
          { permissionAutomationLease: 1 }
        );
        handlers.get('permission.asked')?.({
          properties: {
            ...permissionListItem('per_required'),
            permission: 'vscode_hover',
            metadata: { required: true },
          },
        });
        flushSolid();
        await waitFor(() =>
          expect(stateModule.state.permissions.some((p) => p.id === 'per_required')).toBe(true)
        );
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledOnce();
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it('prompts for browser actions of the editor bridge in default mode', async () => {
    const handlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const statuses = { vscode: { status: 'connected' as const, editorBridge: true } };
    clientMocks.mcpStatus.mockResolvedValue(statuses);
    const { stateModule, hookModule } = await loadModules();
    stateModule.setPermissionModeForSession('session-1', 'default');
    stateModule.setMcpStatus(statuses);
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();
    try {
      for (const name of BROWSER_TOOLS)
        handlers.get('permission.asked')?.({
          properties: { ...permissionListItem(`per_${name}`), permission: `vscode_${name}` },
        });
      flushSolid();
      await waitFor(() =>
        expect(stateModule.state.permissions.map(({ id }) => id)).toEqual(
          BROWSER_TOOLS.map((name) => `per_${name}`)
        )
      );
      expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each(['bash', 'todowrite', 'question'])(
    'recovers a full-access %s reply rejected during an ownership handoff without a popup',
    async (type) => {
      const bridge = captureBridgeHandler();
      const serverEventHandlers = captureServerEventHandlers();
      configureReconciliationMocks();
      const pending = { ...permissionListItem('perm-handoff'), permission: type };
      const response = deferred<void>();
      clientMocks.sessionRespondPermission.mockReturnValueOnce(response.promise);
      clientMocks.permissionList.mockResolvedValue([pending]);

      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      stateModule.setPermissionModeForSession('session-1', 'full');
      flushSolid();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();

      try {
        serverEventHandlers.get('permission.asked')?.({ properties: pending });
        flushSolid();
        await waitFor(() => expect(clientMocks.sessionRespondPermission).toHaveBeenCalledOnce());
        flushSolid();
        bridge.send({
          type: 'permission-automation/update',
          payload: { owner: false, lease: 2 },
        });
        flushSolid();
        response.reject(new Error('Permission automation ownership changed'));
        flushSolid();

        await waitFor(() =>
          expect(stateModule.state.permissions).toEqual([
            expect.objectContaining({ id: 'perm-handoff' }),
          ])
        );
        flushSolid();
        expect(stateModule.error()).toBeNull();
        expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
          type: 'permission/reveal',
          payload: { permissionId: 'perm-handoff' },
        });

        clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
        bridge.send({
          type: 'permission-automation/update',
          payload: { owner: true, lease: 3 },
        });
        flushSolid();
        await waitFor(() => expect(clientMocks.sessionRespondPermission).toHaveBeenCalledTimes(2));
        flushSolid();
        expect(clientMocks.sessionRespondPermission).toHaveBeenLastCalledWith(
          'session-1',
          'perm-handoff',
          'once',
          { permissionAutomationLease: 3 }
        );
        await waitFor(() => expect(stateModule.state.permissions).toEqual([]));
        flushSolid();
        expect(stateModule.error()).toBeNull();
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it.each([
    ['reveals it after bounded retries', 'pending'],
    ['counts failed retry reads toward the reveal', 'read-fails'],
    ['counts skipped worktree reads toward the reveal', 'missing-directory'],
    ['drops the retry once the request resolves', 'resolved'],
  ] as const)('retries a failed full-access reply and %s', async (_label, variant) => {
    const staysPending = variant !== 'resolved';
    vi.useFakeTimers();
    const bridge = captureBridgeHandler();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const pending = permissionListItem('perm-full-retry');
    clientMocks.permissionList.mockResolvedValue([pending]);
    clientMocks.sessionRespondPermission.mockRejectedValue(
      new Error('Permission backend unavailable')
    );

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({ properties: pending });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.sessionRespondPermission).toHaveBeenCalled();
      expect(stateModule.state.permissions).toEqual([]);
      if (variant === 'resolved') clientMocks.permissionList.mockResolvedValue([]);
      if (variant === 'missing-directory') {
        clientMocks.permissionList.mockResolvedValue({
          items: [],
          unavailableSessionIDs: ['session-1'],
        });
      }
      if (variant === 'read-fails') {
        clientMocks.permissionList.mockRejectedValue(new Error('Pending list unavailable'));
      }

      // Retries run 1s, 4s, and 15s apart; the prompt stays hidden until the last one fails.
      await vi.advanceTimersByTimeAsync(5_000);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);
      await vi.advanceTimersByTimeAsync(15_000);
      flushSolid();

      if (staysPending) {
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-full-retry' }),
        ]);
        expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
          type: 'permission/reveal',
          payload: { permissionId: 'perm-full-retry' },
        });
        if (variant === 'pending') {
          expect(clientMocks.sessionRespondPermission.mock.calls.length).toBeGreaterThanOrEqual(4);
        }

        // A later snapshot keeps the exhausted fallback visible instead of hiding it again.
        clientMocks.permissionList.mockResolvedValue([pending]);
        const replies = clientMocks.sessionRespondPermission.mock.calls.length;
        bridge.send({ type: 'permission-automation/update', payload: { owner: true, lease: 2 } });
        flushSolid();
        await vi.advanceTimersByTimeAsync(0);
        flushSolid();
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-full-retry' }),
        ]);
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledTimes(replies);
      } else {
        const replies = clientMocks.sessionRespondPermission.mock.calls.length;
        await vi.advanceTimersByTimeAsync(30_000);
        flushSolid();
        expect(stateModule.state.permissions).toEqual([]);
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledTimes(replies);
      }
      expect(stateModule.error()).toBe('Permission backend unavailable');
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('does not resurrect a full-access reply answered while its retry read was in flight', async () => {
    vi.useFakeTimers();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const pending = permissionListItem('perm-full-answered');
    clientMocks.sessionRespondPermission.mockRejectedValue(
      new Error('Permission backend unavailable')
    );

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({ properties: pending });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      const read = deferred<unknown[]>();
      clientMocks.permissionList.mockReturnValue(read.promise);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(clientMocks.permissionList).toHaveBeenCalled();

      serverEventHandlers.get('permission.replied')?.({
        properties: { sessionID: 'session-1', requestID: 'perm-full-answered', reply: 'once' },
      });
      flushSolid();
      read.reject(new Error('Pending list unavailable'));
      clientMocks.permissionList.mockRejectedValue(new Error('Pending list unavailable'));
      await vi.advanceTimersByTimeAsync(30_000);
      flushSolid();

      expect(stateModule.state.permissions).toEqual([]);
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-full-answered' },
      });
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it.each(['auto', 'full'] as const)(
    'handles a handoff ask received during the initial %s mode update',
    async (mode) => {
      const bridge = captureBridgeHandler();
      const handlers = captureServerEventHandlers();
      configureReconciliationMocks();
      const early = deferred<ReturnType<typeof permissionListItem>[]>();
      const ask = permissionListItem('handoff-ask');
      clientMocks.permissionList.mockReturnValueOnce(early.promise).mockResolvedValue([ask]);
      clientMocks.varroJudgePermission.mockResolvedValue({ decision: 'allow' });
      clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
      const { stateModule, dispose } = await loadAndMountUseOpenCode();
      try {
        handlers.get('session.created')?.({ properties: { info: session('session-1') } });
        bridge.send({
          type: 'permission-modes/sync',
          payload: { modes: { 'session-1': 'default' }, recoveringSessionIds: ['session-1'] },
        });
        flushSolid();
        await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledOnce());
        handlers.get('permission.asked')?.({ properties: ask });
        flushSolid();
        await waitFor(() => expect(stateModule.state.permissions[0]?.id).toBe(ask.id));
        expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
        expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();

        bridge.send({
          type: 'permission-modes/sync',
          payload: { modes: { 'session-1': mode } },
        });
        flushSolid();
        early.resolve([]);
        expect(stateModule.getPermissionModeForSession('session-1')).toBe(mode);
        expect(clientMocks.permissionList).toHaveBeenCalledTimes(2);
        await waitFor(() =>
          expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
            'session-1',
            ask.id,
            'once',
            { permissionAutomationLease: 1 }
          )
        );
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledOnce();
        expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(mode === 'auto' ? 1 : 0);
      } finally {
        early.resolve([]);
        dispose();
        flushSolid();
      }
    }
  );

  it('reconciles pending permissions when the owner keeps its view but its lease rotates', async () => {
    const bridge = captureBridgeHandler();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([]);

    const { dispose } = await mountRuntimeInAutoMode();

    try {
      const listCalls = clientMocks.permissionList.mock.calls.length;
      bridge.send({ type: 'permission-automation/update', payload: { owner: true, lease: 1 } });
      flushSolid();
      await Promise.resolve();
      expect(clientMocks.permissionList).toHaveBeenCalledTimes(listCalls);

      bridge.send({ type: 'permission-automation/update', payload: { owner: true, lease: 2 } });
      flushSolid();
      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledTimes(listCalls + 1));
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('sends a new full-access reply when the lease rotates during the first one', async () => {
    const bridge = captureBridgeHandler();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const pending = permissionListItem('perm-lease');
    clientMocks.permissionList.mockResolvedValue([pending]);
    const stale = deferred<void>();
    clientMocks.sessionRespondPermission.mockReturnValueOnce(stale.promise);
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({ properties: pending });
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionRespondPermission).toHaveBeenCalledOnce());

      bridge.send({ type: 'permission-automation/update', payload: { owner: true, lease: 2 } });
      flushSolid();
      await waitFor(() =>
        expect(clientMocks.sessionRespondPermission.mock.calls).toEqual([
          ['session-1', 'perm-lease', 'once', { permissionAutomationLease: 1 }],
          ['session-1', 'perm-lease', 'once', { permissionAutomationLease: 2 }],
        ])
      );
    } finally {
      stale.resolve();
      dispose();
      flushSolid();
    }
  });

  it('reconciles visible prompts once when a non-owner acquires automation', async () => {
    const bridge = captureBridgeHandler();
    const serverEventHandlers = captureServerEventHandlers();
    clientMocks.permissionList.mockResolvedValue([permissionListItem('perm-failover')]);
    clientMocks.varroJudgePermission.mockResolvedValue({
      decision: 'ask',
      reason: 'Needs confirmation.',
    });
    // SAFETY: The fixture provides the initial ownership state read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      permissionAutomation: { owner: false, lease: 1 },
    };

    vi.useFakeTimers();
    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-failover'),
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-failover' }),
      ]);
      expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
      bridge.send({
        type: 'permission-automation/update',
        payload: { owner: true, lease: 2 },
      });
      flushSolid();

      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({
          id: 'perm-failover',
          autoApproveReason: 'Needs confirmation.',
        }),
      ]);

      bridge.send({
        type: 'permission-automation/update',
        payload: { owner: true, lease: 2 },
      });
      flushSolid();
      // Run past several animation frames so a deferred second read would have started.
      await vi.advanceTimersByTimeAsync(50);
      flushSolid();
      expect(clientMocks.permissionList).toHaveBeenCalledOnce();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('counts acknowledged automatic rejections', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.varroJudgePermission.mockResolvedValue({
      decision: 'reject',
      reason: 'Matches a prior rejection.',
    });
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-rejected'),
      });
      flushSolid();

      await waitFor(() =>
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
          'session-1',
          'perm-rejected',
          'reject',
          { permissionAutomationLease: 1 }
        )
      );
      flushSolid();
      expect(stateModule.state.sessionAutoPermissionCounts).toEqual({
        'session-1': { inFlight: 0, approved: 0, rejected: 1 },
      });
      expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([
        expect.objectContaining({
          permissionId: 'perm-rejected',
          status: 'auto-review-failed',
          detail: 'Matches a prior rejection.',
        }),
      ]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('shows the judge failure reason on the permission fallback', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.varroJudgePermission.mockRejectedValue(new Error('Judge model unavailable'));

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-judge-failed'),
      });
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({
            id: 'perm-judge-failed',
            autoApproveReason: 'Failed to evaluate this request: Judge model unavailable',
          }),
        ])
      );
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('hides a restored permission and its attention status until the judge asks', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([permissionListItem('perm-restored')]);
    const judge = deferred<{ decision: 'ask'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const { deriveSessionIndicators } = await import('../components/chat/SessionListView');
    flushSolid();
    stateModule.setState(storePath('sessions', [session('session-1')]));
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'auto');
    flushSolid();
    stateModule.addPermission(permission('perm-restored'));
    flushSolid();
    vi.useFakeTimers();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      // Hidden, with no attention, for the judge's whole budget.
      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);
      expect(deriveSessionIndicators(stateModule.state.sessions).attentionIds).not.toContain(
        'session-1'
      );

      judge.resolve({ decision: 'ask', reason: 'Needs confirmation.' });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-restored' }),
      ]);
      expect(deriveSessionIndicators(stateModule.state.sessions).attentionIds).toContain(
        'session-1'
      );
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('reveals an unknown child during ancestry loading and preserves the fallback while judging', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.sessionList.mockResolvedValue([session('session-1')]);
    clientMocks.permissionList.mockResolvedValue([
      { ...permissionListItem('perm-restored-child'), sessionID: 'child-1' },
    ]);
    clientMocks.sessionGet.mockResolvedValue({
      ...session('child-1'),
      parentID: 'session-1',
    });
    const judge = deferred<{ decision: 'ask'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, hookModule } = await loadWithSession1InAutoMode();
    stateModule.addPermission({
      ...permission('perm-restored-child'),
      sessionID: 'child-1',
    });
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      expect(stateModule.state.permissions).toEqual([]);
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();

      await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce());
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-restored-child', sessionID: 'child-1' }),
      ]);

      judge.resolve({ decision: 'ask', reason: 'Needs confirmation.' });
      flushSolid();
      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-restored-child', sessionID: 'child-1' }),
        ])
      );
      flushSolid();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-restored-child' },
      });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each([
    ['without', false],
    ['with', true],
  ])(
    'places an unknown subagent question under its parent %s a saved mode',
    async (_label, saved) => {
      const serverEventHandlers = captureServerEventHandlers();
      configureReconciliationMocks();
      clientMocks.sessionList.mockResolvedValue([session('session-1')]);
      clientMocks.questionList.mockResolvedValue([
        {
          id: 'question-child',
          sessionID: 'child-1',
          questions: [{ header: 'Pick', question: 'Which one?', options: [] }],
        },
      ]);
      clientMocks.sessionGet.mockResolvedValue({ ...session('child-1'), parentID: 'session-1' });

      const { stateModule, hookModule } = await loadModules();
      // Prompt placement must read the same fresh store instance.
      const { getStandaloneQuestionPrompts } =
        await import('../components/message-list/pending-prompts');
      flushSolid();
      stateModule.setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      // A saved mode settles permission handling but does not place the session in a tree.
      if (saved) stateModule.setPermissionModeForSession('child-1', 'auto');
      flushSolid();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();

      try {
        serverEventHandlers.get('server.connected')?.({});
        flushSolid();
        await waitFor(() => {
          flushSolid();
          expect(stateModule.state.sessions).toContainEqual(
            expect.objectContaining({ id: 'child-1', parentID: 'session-1' })
          );
        });
        expect(clientMocks.sessionGet).toHaveBeenCalledWith('child-1', expect.anything());
        flushSolid();
        expect(getStandaloneQuestionPrompts([], stateModule.state.questions, 'session-1')).toEqual([
          expect.objectContaining({ id: 'question-child', sessionID: 'child-1' }),
        ]);
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it('places a cold grandchild question under a moved conversation outside the open folder', async () => {
    const worktree = '/repo/.worktrees/chat';
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const moved = {
      ...session('session-1'),
      directory: worktree,
      transfer: { originDirectory: '/repo', available: true },
    };
    clientMocks.sessionList.mockResolvedValue([moved]);
    clientMocks.questionList.mockResolvedValue([
      {
        id: 'question-grandchild',
        sessionID: 'grandchild-1',
        questions: [{ header: 'Pick', question: 'Which one?', options: [] }],
      },
    ]);
    clientMocks.sessionGet.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'grandchild-1') {
        return { ...session('grandchild-1'), directory: worktree, parentID: 'child-1' };
      }
      if (sessionId === 'child-1') {
        return { ...session('child-1'), directory: worktree, parentID: 'session-1' };
      }
      throw new Error(`Unexpected session: ${sessionId}`);
    });

    const { stateModule, hookModule } = await loadModules();
    const { getStandaloneQuestionPrompts } =
      await import('../components/message-list/pending-prompts');
    flushSolid();
    stateModule.setState(storePath('sessions', [moved]));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();
    // The real admission guard: only `/repo` is open, so a subagent is admitted through its parent.
    stateModule.setState((draft) => {
      draft.editorContext = {
        ...draft.editorContext,
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'repo', path: '/repo' }],
      };
    });
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await waitFor(() => {
        flushSolid();
        expect(stateModule.state.sessions.map((item) => item.id)).toEqual(
          expect.arrayContaining(['session-1', 'child-1', 'grandchild-1'])
        );
      });
      flushSolid();
      expect(getStandaloneQuestionPrompts([], stateModule.state.questions, 'session-1')).toEqual([
        expect.objectContaining({ id: 'question-grandchild', sessionID: 'grandchild-1' }),
      ]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps a moved conversation permission out of another conversation after a reload', async () => {
    const worktree = '/repo/.worktrees/a';
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const movedA = {
      ...session('moved-a'),
      directory: worktree,
      transfer: { originDirectory: '/repo', available: true },
    };
    const childA = { ...session('child-a'), directory: worktree, parentID: 'moved-a' };
    const conversationB = { ...session('conversation-b'), directory: '/repo' };
    // Omitted from the catalog, so its removal shows that the complete reload applied.
    const stale = { ...session('stale'), directory: '/repo' };
    clientMocks.sessionList.mockResolvedValue([movedA, conversationB]);
    clientMocks.permissionList.mockResolvedValue([
      { ...permissionListItem('perm-a'), sessionID: 'child-a' },
    ]);
    // A pruned owner must not be restored by a re-read before the assertion.
    clientMocks.sessionGet.mockReturnValue(new Promise(() => {}));

    const { stateModule, hookModule } = await loadModules();
    const { getStandalonePermissionPrompts } =
      await import('../components/message-list/pending-prompts');
    flushSolid();
    stateModule.setState(storePath('sessions', [movedA, childA, conversationB, stale]));
    stateModule.setState(storePath('activeSessionId', 'conversation-b'));
    stateModule.addPermission({ ...permission('perm-a'), sessionID: 'child-a' });
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      await waitFor(() => {
        flushSolid();
        expect(stateModule.state.sessions.map((item) => item.id)).not.toContain('stale');
      });
      flushSolid();
      expect(stateModule.state.sessions.map((item) => item.id)).toContain('child-a');
      expect(
        getStandalonePermissionPrompts([], stateModule.state.permissions, 'conversation-b')
      ).toEqual([]);
      expect(getStandalonePermissionPrompts([], stateModule.state.permissions, 'moved-a')).toEqual([
        expect.objectContaining({ id: 'perm-a', sessionID: 'child-a' }),
      ]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('attaches an unloaded parent with a saved mode so its subagent inherits that mode', async () => {
    const worktree = '/repo/.worktrees/chat';
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const judge = deferred<{ decision: 'ask'; reason: string }>();
    const moved = {
      ...session('session-1'),
      directory: worktree,
      transfer: { originDirectory: '/repo', available: true },
    };
    clientMocks.sessionList.mockResolvedValue([moved]);
    clientMocks.sessionGet.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'grandchild-1') {
        return { ...session('grandchild-1'), directory: worktree, parentID: 'child-1' };
      }
      if (sessionId === 'child-1') {
        return { ...session('child-1'), directory: worktree, parentID: 'session-1' };
      }
      throw new Error(`Unexpected session: ${sessionId}`);
    });
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('sessions', [moved]));
    flushSolid();
    // Only the unloaded intermediate parent has a saved mode; the conversation root has none.
    stateModule.setPermissionModeForSession('child-1', 'auto');
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();
    stateModule.setState((draft) => {
      draft.editorContext = {
        ...draft.editorContext,
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'repo', path: '/repo' }],
      };
    });
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: { ...permissionListItem('perm-grandchild'), sessionID: 'grandchild-1' },
      });
      flushSolid();

      await waitFor(() => {
        flushSolid();
        expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      });
      expect(stateModule.state.sessions.map((item) => item.id)).toEqual(
        expect.arrayContaining(['session-1', 'child-1', 'grandchild-1'])
      );
      expect(stateModule.getPermissionModeForSession('grandchild-1')).toBe('auto');
    } finally {
      judge.resolve({ decision: 'ask', reason: 'Needs confirmation.' });
      dispose();
      flushSolid();
    }
  });

  it('places sibling subagent questions whose session reads resolve together', async () => {
    const worktree = '/repo/.worktrees/chat';
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const moved = {
      ...session('session-1'),
      directory: worktree,
      transfer: { originDirectory: '/repo', available: true },
    };
    clientMocks.sessionList.mockResolvedValue([moved]);
    clientMocks.questionList.mockResolvedValue(
      ['child-1', 'child-2'].map((sessionID) => ({
        id: `question-${sessionID}`,
        sessionID,
        questions: [{ header: 'Pick', question: 'Which one?', options: [] }],
      }))
    );
    const reads = deferred<void>();
    clientMocks.sessionGet.mockImplementation(async (sessionId: string) => {
      await reads.promise;
      return { ...session(sessionId), directory: worktree, parentID: 'session-1' };
    });

    const { stateModule, hookModule } = await loadModules();
    const { getStandaloneQuestionPrompts } =
      await import('../components/message-list/pending-prompts');
    flushSolid();
    stateModule.setState(storePath('sessions', [moved]));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();
    stateModule.setState((draft) => {
      draft.editorContext = {
        ...draft.editorContext,
        workspacePath: '/repo',
        workspaceFolders: [{ name: 'repo', path: '/repo' }],
      };
    });
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      await waitFor(() => {
        flushSolid();
        expect(clientMocks.sessionGet).toHaveBeenCalledWith('child-1', expect.anything());
        expect(clientMocks.sessionGet).toHaveBeenCalledWith('child-2', expect.anything());
      });
      // Both walks finish in the same turn, before the store commits either write.
      reads.resolve();
      await waitFor(() => {
        flushSolid();
        expect(stateModule.state.sessions.map((item) => item.id)).toEqual(
          expect.arrayContaining(['session-1', 'child-1', 'child-2'])
        );
      });
      expect(
        getStandaloneQuestionPrompts([], stateModule.state.questions, 'session-1').map(
          (question) => question.id
        )
      ).toEqual(expect.arrayContaining(['question-child-1', 'question-child-2']));
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('ignores a late judge result after the permission is no longer pending', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([]);
    const judge = deferred<{ decision: 'ask'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-canceled'),
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce());
      flushSolid();

      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await waitFor(() =>
        expect(stateModule.getPermissionReconciliationMetadataSize().activeReconciliations).toBe(0)
      );
      flushSolid();

      judge.resolve({ decision: 'ask', reason: 'Needs confirmation.' });
      flushSolid();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSolid();

      expect(stateModule.state.permissions).toEqual([]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps judging a permission received while an empty snapshot is loading', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const pendingPermissions = deferred<ReturnType<typeof permissionListItem>[]>();
    clientMocks.permissionList.mockReturnValue(pendingPermissions.promise);
    const judge = deferred<{ decision: 'ask'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledOnce());
      flushSolid();

      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-current'),
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce());
      flushSolid();
      pendingPermissions.resolve([]);
      flushSolid();
      await waitFor(() =>
        expect(stateModule.getPermissionReconciliationMetadataSize().activeReconciliations).toBe(0)
      );
      flushSolid();

      judge.resolve({ decision: 'ask', reason: 'Needs confirmation.' });
      flushSolid();
      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-current' }),
        ])
      );
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('hides a restored auto-mode permission before the permission list resolves', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const pendingPermissions = deferred<ReturnType<typeof permissionListItem>[]>();
    clientMocks.permissionList.mockReturnValue(pendingPermissions.promise);
    const judge = deferred<{ decision: 'ask'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const { deriveSessionIndicators } = await import('../components/chat/SessionListView');
    flushSolid();
    stateModule.setState(storePath('sessions', [session('session-1')]));
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'auto');
    flushSolid();
    stateModule.addPermission(permission('perm-restored'));
    flushSolid();
    vi.useFakeTimers();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      expect(stateModule.state.permissions).toEqual([]);
      expect(deriveSessionIndicators(stateModule.state.sessions).attentionIds).not.toContain(
        'session-1'
      );

      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.permissionList).toHaveBeenCalledOnce();
      // Still hidden while the pending list read stays unresolved.
      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);

      pendingPermissions.resolve([permissionListItem('perm-restored')]);
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      // Still hidden for the judge's whole budget.
      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);

      judge.resolve({ decision: 'ask', reason: 'Needs confirmation.' });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-restored' }),
      ]);
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('restores a hidden auto-mode permission when permission sync fails', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockRejectedValue(new Error('Permission list failed'));

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'auto');
    flushSolid();
    stateModule.addPermission(permission('perm-restored'));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      expect(stateModule.state.permissions).toEqual([]);
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-restored' }),
        ])
      );
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('restores a hidden prompt when permission sync fails during a pending full PATCH', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const modeUpdate = deferred<ReturnType<typeof session>>();
    clientMocks.varroSessionUpdatePermissionMode.mockReturnValue(modeUpdate.promise);
    clientMocks.permissionList.mockRejectedValue(new Error('Permission list failed'));

    vi.useFakeTimers();
    const { stateModule, hookModule } = await loadWithSession1InAutoMode();
    stateModule.addPermission(permission('perm-pending-full'));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      expect(stateModule.state.permissions).toEqual([]);
      const update = hookModule.updatePermissionModeForSession('full', 'session-1');
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.varroSessionUpdatePermissionMode).toHaveBeenCalledWith(
        'session-1',
        'full',
        { directory: '/repo' }
      );

      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.permissions).toContainEqual(
        expect.objectContaining({ id: 'perm-pending-full' })
      );
      // Nothing answers the request while the full-access PATCH stays unconfirmed.
      await vi.advanceTimersByTimeAsync(50);
      flushSolid();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-pending-full' },
      });
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();

      modeUpdate.reject(new Error('Permission mode update failed'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      await update;
      flushSolid();

      expect(stateModule.getPermissionModeForSession('session-1')).toBe('auto');
      expect(stateModule.state.permissions).toContainEqual(
        expect.objectContaining({ id: 'perm-pending-full' })
      );
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('restores a hidden prompt when a newer overlapping permission sync fails', async () => {
    const bridge = captureBridgeHandler();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const firstList = deferred<ReturnType<typeof permissionListItem>[]>();
    const secondList = deferred<ReturnType<typeof permissionListItem>[]>();
    clientMocks.permissionList
      .mockReturnValueOnce(firstList.promise)
      .mockReturnValueOnce(secondList.promise);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'auto');
    flushSolid();
    stateModule.addPermission(permission('perm-restored'));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledOnce());
      flushSolid();
      bridge.send({
        type: 'permission/actionable',
        payload: { permissionId: 'perm-restored' },
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledTimes(2));
      flushSolid();

      firstList.resolve([]);
      flushSolid();
      await Promise.resolve();
      flushSolid();
      secondList.reject(new Error('newer sync failed'));
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-restored' }),
        ])
      );
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('does not restore a hidden permission after switching workspaces when sync fails', async () => {
    const bridge = captureBridgeHandler();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockRejectedValue(new Error('Permission list failed'));
    // SAFETY: The fixture provides the initial recovery snapshot read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      editorContext: {
        workspacePath: '/repo-a',
        activeFile: null,
        selection: null,
        diagnostics: [],
      },
      sessionPermissionModes: { 'session-1': 'auto' },
      permissionAutomation: { owner: true, lease: 1 },
      pendingPermissions: [permissionListItem('perm-restored-a')],
    };

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      expect(stateModule.state.permissions).toEqual([]);
      bridge.send({
        type: 'context/update',
        payload: {
          workspacePath: '/repo-a',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      });
      flushSolid();
      bridge.send({
        type: 'context/update',
        payload: {
          workspacePath: '/repo-b',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      });
      flushSolid();

      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledOnce());
      flushSolid();
      await waitFor(() =>
        expect(stateModule.getPermissionReconciliationMetadataSize().activeReconciliations).toBe(0)
      );
      flushSolid();

      expect(stateModule.state.permissions).toEqual([]);
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-restored-a' },
      });

      bridge.send({
        type: 'context/update',
        payload: {
          workspacePath: '/repo-a',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      });
      flushSolid();
      bridge.send({
        type: 'permission/actionable',
        payload: { permissionId: 'perm-restored-a' },
      });
      flushSolid();

      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledTimes(2));
      flushSolid();
      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-restored-a' }),
        ])
      );
      flushSolid();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-restored-a' },
      });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('auto-approves a visible timed-out permission when the judge responds late', async () => {
    vi.useFakeTimers();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const judge = deferred<{ decision: 'allow'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-timeout'),
      });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      expect(stateModule.state.sessionAutoPermissionCounts).toEqual({
        'session-1': { inFlight: 1, approved: 0, rejected: 0 },
      });
      expect(stateModule.state.permissions).toEqual([]);
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-timeout' },
      });

      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-timeout' }),
      ]);
      expect(stateModule.state.sessionAutoPermissionCounts).toEqual({
        'session-1': { inFlight: 1, approved: 0, rejected: 0 },
      });
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-timeout' },
      });

      judge.resolve({ decision: 'allow', reason: 'Late approval.' });
      flushSolid();
      await waitFor(() =>
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
          'session-1',
          'perm-timeout',
          'once',
          { permissionAutomationLease: 1 }
        )
      );
      flushSolid();
      expect(stateModule.state.sessionAutoPermissionCounts).toEqual({
        'session-1': { inFlight: 0, approved: 1, rejected: 0 },
      });
      expect(stateModule.state.permissions).toEqual([]);
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('keeps a visible timed-out permission through a pending permission resync', async () => {
    vi.useFakeTimers();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([permissionListItem('perm-timeout-sync')]);
    const judge = deferred<{ decision: 'ask'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-timeout-sync'),
      });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushSolid();

      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({
          id: 'perm-timeout-sync',
          autoApproveReason: 'Timed out before making a decision.',
        }),
      ]);

      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await waitFor(() =>
        expect(stateModule.getPermissionReconciliationMetadataSize().activeReconciliations).toBe(0)
      );
      flushSolid();

      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({
          id: 'perm-timeout-sync',
          autoApproveReason: 'Timed out before making a decision.',
        }),
      ]);

      judge.resolve({ decision: 'ask', reason: 'Needs confirmation.' });
      flushSolid();
      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({
            id: 'perm-timeout-sync',
            autoApproveReason: 'Needs confirmation.',
          }),
        ])
      );
      flushSolid();
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('keeps a visible timed-out permission until a late approval is acknowledged', async () => {
    vi.useFakeTimers();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const judge = deferred<{ decision: 'allow'; reason: string }>();
    const response = deferred<void>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);
    clientMocks.sessionRespondPermission.mockReturnValue(response.promise);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-timeout-response'),
      });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushSolid();

      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-timeout-response' }),
      ]);

      judge.resolve({ decision: 'allow', reason: 'Late approval.' });
      flushSolid();
      await waitFor(() =>
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
          'session-1',
          'perm-timeout-response',
          'once',
          { permissionAutomationLease: 1 }
        )
      );
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-timeout-response' }),
      ]);

      response.resolve(undefined);
      flushSolid();
      await waitFor(() => expect(stateModule.state.permissions).toEqual([]));
      flushSolid();
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('ignores a late judge response after the user accepts a timed-out permission', async () => {
    vi.useFakeTimers();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const judge = deferred<{ decision: 'allow'; reason: string }>();
    const userResponse = deferred<void>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);
    clientMocks.sessionRespondPermission.mockReturnValue(userResponse.promise);

    const { stateModule, hookModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-user-first'),
      });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushSolid();

      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-user-first' }),
      ]);

      const response = hookModule.respondPermission('session-1', 'perm-user-first', 'once');
      await Promise.resolve();
      flushSolid();
      expect(stateModule.state.sessionAutoPermissionCounts).toEqual({
        'session-1': { inFlight: 0, approved: 0, rejected: 0 },
      });
      judge.resolve({ decision: 'allow', reason: 'Too late.' });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushSolid();

      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledTimes(1);
      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
        'session-1',
        'perm-user-first',
        'once'
      );
      userResponse.resolve(undefined);
      flushSolid();
      await response;
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('clears reviewing activity when a reply event resolves the permission first', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const judge = deferred<{ decision: 'allow'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-replied-first'),
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce());
      flushSolid();
      expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([
        expect.objectContaining({ permissionId: 'perm-replied-first', status: 'reviewing' }),
      ]);

      serverEventHandlers.get('permission.replied')?.({
        properties: { id: 'perm-replied-first' },
      });
      flushSolid();

      expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([]);
      expect(stateModule.state.sessionAutoPermissionCounts['session-1']?.inFlight).toBe(0);

      judge.resolve({ decision: 'allow', reason: 'Too late.' });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
      expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('clears reviewing activity when a pending snapshot proves the permission resolved', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([]);
    const judge = deferred<{ decision: 'allow'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-snapshot-resolved'),
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce());
      flushSolid();
      expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([
        expect.objectContaining({ permissionId: 'perm-snapshot-resolved', status: 'reviewing' }),
      ]);

      serverEventHandlers.get('server.connected')?.({});
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([])
      );
      flushSolid();
      expect(stateModule.state.sessionAutoPermissionCounts['session-1']?.inFlight).toBe(0);

      judge.resolve({ decision: 'allow', reason: 'Too late.' });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
      expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps a child-session permission hidden while resolving inherited auto mode', async () => {
    vi.useFakeTimers();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const childSession = deferred<ReturnType<typeof session>>();
    const judge = deferred<{ decision: 'allow'; reason: string }>();
    clientMocks.sessionGet.mockReturnValue(childSession.promise);
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);

    const { stateModule, hookModule } = await loadWithSession1InAutoMode();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: { ...permissionListItem('perm-child'), sessionID: 'child-1' },
      });
      flushSolid();

      // Time zero: the ancestry read has started and its timeout is armed.
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.sessionGet).toHaveBeenCalledWith('child-1', { directory: undefined });
      // The prompt stays hidden for the whole ancestry budget while the read is pending.
      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
      expect(stateModule.state.permissions).toEqual([]);

      childSession.resolve({ ...session('child-1'), parentID: 'session-1' });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      expect(stateModule.state.permissions).toEqual([]);
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-child' },
      });

      judge.resolve({ decision: 'allow', reason: 'Safe child action.' });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
        'child-1',
        'perm-child',
        'once',
        { permissionAutomationLease: 1 }
      );
      expect(stateModule.state.permissions).toEqual([]);
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('reveals a child-session permission when ancestry resolution times out', async () => {
    vi.useFakeTimers();
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const childSession = deferred<ReturnType<typeof session>>();
    clientMocks.sessionGet.mockReturnValue(childSession.promise);

    const { stateModule, hookModule } = await loadWithSession1InAutoMode();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: { ...permissionListItem('perm-child-timeout'), sessionID: 'child-1' },
      });
      flushSolid();

      // Time zero: drain startup microtasks so the ancestry read and its timeout have started.
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.sessionGet).toHaveBeenCalledWith('child-1', { directory: undefined });
      expect(stateModule.state.permissions).toEqual([]);

      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);
      expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-child-timeout' },
      });

      await vi.advanceTimersByTimeAsync(1);
      flushSolid();

      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-child-timeout', sessionID: 'child-1' }),
      ]);
      expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-child-timeout' },
      });
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('shows a child-session judge fallback in the root session and accepts it', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.sessionGet.mockResolvedValue({
      ...session('child-1'),
      parentID: 'session-1',
    });
    const judge = deferred<{ decision: 'ask'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    const { getStandalonePermissionPrompts } =
      await import('../components/message-list/pending-prompts');
    flushSolid();
    stateModule.setState(storePath('sessions', [session('session-1')]));
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'auto');
    flushSolid();
    vi.useFakeTimers();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: { ...permissionListItem('perm-child-ask'), sessionID: 'child-1' },
      });
      flushSolid();

      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      // Hidden and unrevealed for the judge's whole budget.
      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-child-ask' },
      });

      judge.resolve({ decision: 'ask', reason: 'Needs confirmation.' });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({ id: 'perm-child-ask', sessionID: 'child-1' }),
      ]);
      expect(
        getStandalonePermissionPrompts([], stateModule.state.permissions, 'session-1')
      ).toEqual([expect.objectContaining({ id: 'perm-child-ask' })]);
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-child-ask' },
      });

      await hookModule.respondPermission('child-1', 'perm-child-ask', 'once');
      flushSolid();
      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
        'child-1',
        'perm-child-ask',
        'once'
      );
      expect(stateModule.state.permissions).toEqual([]);
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('restores an actionable prompt when an automatic permission response fails', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.varroJudgePermission.mockResolvedValue({
      decision: 'allow',
      reason: 'Safe action.',
    });
    clientMocks.sessionRespondPermission
      .mockRejectedValueOnce(new Error('Permission backend unavailable'))
      .mockResolvedValue(undefined);

    vi.useFakeTimers();
    const { stateModule, hookModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-response-failed'),
      });
      flushSolid();

      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([
        expect.objectContaining({
          id: 'perm-response-failed',
          autoApproveReason:
            'Failed to apply the automatic decision: Permission backend unavailable',
        }),
      ]);
      // Auto mode has no hidden retry phase: the failed reply is not sent again.
      await vi.advanceTimersByTimeAsync(50);
      flushSolid();
      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledTimes(1);
      expect(stateModule.state.sessionAutoPermissionCounts).toEqual({
        'session-1': { inFlight: 0, approved: 0, rejected: 0 },
      });
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-response-failed' },
      });

      await hookModule.respondPermission('session-1', 'perm-response-failed', 'once');
      flushSolid();
      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledTimes(2);
      expect(clientMocks.sessionRespondPermission).toHaveBeenLastCalledWith(
        'session-1',
        'perm-response-failed',
        'once'
      );
      expect(stateModule.state.permissions).toEqual([]);
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('resolves the full session ancestry before handling an inherited auto permission', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const judge = deferred<{ decision: 'allow'; reason: string }>();
    clientMocks.sessionGet.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'grandchild-1') {
        return { ...session('grandchild-1'), parentID: 'child-1' };
      }
      if (sessionId === 'child-1') {
        return { ...session('child-1'), parentID: 'session-1' };
      }
      throw new Error(`Unexpected session: ${sessionId}`);
    });
    clientMocks.varroJudgePermission.mockReturnValue(judge.promise);
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);

    const { stateModule, hookModule } = await loadWithSession1InAutoMode();
    vi.useFakeTimers();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('permission.asked')?.({
        properties: { ...permissionListItem('perm-grandchild'), sessionID: 'grandchild-1' },
      });
      flushSolid();

      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.sessionGet).toHaveBeenCalledWith('grandchild-1', {
        directory: undefined,
      });
      expect(clientMocks.sessionGet).toHaveBeenCalledWith('child-1', { directory: undefined });
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      // Hidden for the judge's whole budget.
      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);

      judge.resolve({ decision: 'allow', reason: 'Safe nested child action.' });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
        'grandchild-1',
        'perm-grandchild',
        'once',
        { permissionAutomationLease: 1 }
      );
      expect(stateModule.state.permissions).toEqual([]);
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it.each([
    { userResponse: 'always' as const, judgeDecision: 'allow' as const, autoResponse: 'once' },
    { userResponse: 'reject' as const, judgeDecision: 'reject' as const, autoResponse: 'reject' },
  ])(
    'passes a confirmed $userResponse decision through the conversation tree and applies its $judgeDecision verdict',
    async ({ userResponse, judgeDecision, autoResponse }) => {
      const serverEventHandlers = captureServerEventHandlers();
      configureReconciliationMocks();
      clientMocks.permissionList.mockResolvedValue([]);
      clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
      clientMocks.varroJudgePermission
        .mockResolvedValue({ decision: 'ask', reason: 'review' })
        .mockResolvedValueOnce({ decision: 'ask', reason: 'first call needs review' })
        .mockResolvedValueOnce({ decision: judgeDecision, reason: 'matches user decision' });

      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      stateModule.setState(
        storePath('sessions', [
          session('session-1'),
          { ...session('child-1'), parentID: 'session-1' },
        ])
      );
      flushSolid();
      stateModule.setPermissionModeForSession('session-1', 'auto');
      flushSolid();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();

      try {
        serverEventHandlers.get('server.connected')?.({});
        flushSolid();
        await waitFor(() => expect(serverEventHandlers.has('permission.asked')).toBe(true));
        flushSolid();

        serverEventHandlers.get('permission.asked')?.({
          properties: permissionListItem('perm-manual'),
        });
        flushSolid();
        await waitFor(() =>
          expect(stateModule.state.permissions).toEqual([
            expect.objectContaining({ id: 'perm-manual' }),
          ])
        );
        flushSolid();

        await hookModule.respondPermission('session-1', 'perm-manual', userResponse);
        flushSolid();
        expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toEqual([
          expect.objectContaining({
            permissionId: 'perm-manual',
            status: userResponse === 'reject' ? 'manually-rejected' : 'manually-approved',
          }),
        ]);
        serverEventHandlers.get('permission.asked')?.({
          properties: { ...permissionListItem('perm-similar'), sessionID: 'child-1' },
        });
        flushSolid();

        await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(2));
        flushSolid();
        expect(clientMocks.varroJudgePermission.mock.calls[1]?.[0]).toEqual(
          expect.objectContaining({
            approvedReferences: [
              expect.objectContaining({
                type: 'bash',
                response: userResponse,
                pattern: '*',
              }),
            ],
          })
        );
        await waitFor(() =>
          expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
            'child-1',
            'perm-similar',
            autoResponse,
            { permissionAutomationLease: 1 }
          )
        );
        flushSolid();
        expect(stateModule.state.permissions).not.toContainEqual(
          expect.objectContaining({ id: 'perm-similar' })
        );
        expect(stateModule.state.sessionAutoPermissionActivity['child-1']).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              permissionId: 'perm-similar',
              status: judgeDecision === 'allow' ? 'auto-approved' : 'auto-review-failed',
            }),
          ])
        );

        stateModule.setPermissionModeForSession('session-2', 'auto');
        flushSolid();
        serverEventHandlers.get('permission.asked')?.({
          properties: { ...permissionListItem('perm-other'), sessionID: 'session-2' },
        });
        flushSolid();
        await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(3));
        flushSolid();
        expect(clientMocks.varroJudgePermission.mock.calls[2]?.[0]).toEqual(
          expect.objectContaining({ approvedReferences: [] })
        );
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it.each(['reject', 'once', 'always'] as const)(
    'scopes a confirmed %s reference correctly after a new root user message from another view',
    async (response) => {
      const serverEventHandlers = captureServerEventHandlers();
      configureReconciliationMocks();
      clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
      clientMocks.varroJudgePermission.mockResolvedValue({ decision: 'ask', reason: 'review' });

      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      stateModule.setState(
        storePath('sessions', [
          session('session-1'),
          { ...session('child-1'), parentID: 'session-1' },
          session('session-2'),
        ])
      );
      flushSolid();
      stateModule.setState(storePath('messages', [{ info: userMessage('user-first'), parts: [] }]));
      flushSolid();
      stateModule.setPermissionModeForSession('session-1', 'auto');
      flushSolid();
      stateModule.setPermissionModeForSession('session-2', 'auto');
      flushSolid();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();

      try {
        serverEventHandlers.get('permission.asked')?.({
          properties: { ...permissionListItem('perm-manual'), sessionID: 'child-1' },
        });
        flushSolid();
        await waitFor(() => expect(stateModule.state.permissions).toHaveLength(1));
        flushSolid();
        await hookModule.respondPermission('child-1', 'perm-manual', response);
        flushSolid();

        // Unrelated conversations and subagent launch prompts do not start a new root turn.
        for (const sessionID of ['session-2', 'child-1']) {
          serverEventHandlers.get('message.updated')?.({
            properties: { info: { ...userMessage(`user-${sessionID}`), sessionID } },
          });
          flushSolid();
        }
        serverEventHandlers.get('permission.asked')?.({
          properties: permissionListItem('perm-same-turn'),
        });
        flushSolid();
        await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(2));
        flushSolid();
        expect(clientMocks.varroJudgePermission.mock.calls[1]?.[0]).toEqual(
          expect.objectContaining({
            approvedReferences: [expect.objectContaining({ response })],
          })
        );
        await waitFor(() => expect(stateModule.state.permissions).toHaveLength(1));
        flushSolid();

        serverEventHandlers.get('message.updated')?.({
          properties: { info: userMessage('user-retry') },
        });
        flushSolid();
        serverEventHandlers.get('permission.asked')?.({
          properties: { ...permissionListItem('perm-retry'), sessionID: 'child-1' },
        });
        flushSolid();
        await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(3));
        flushSolid();
        expect(clientMocks.varroJudgePermission.mock.calls[2]?.[0]).toEqual(
          expect.objectContaining({
            approvedReferences:
              response === 'reject' ? [] : [expect.objectContaining({ response })],
          })
        );
        await waitFor(() =>
          expect(stateModule.state.permissions).toContainEqual(
            expect.objectContaining({ id: 'perm-retry' })
          )
        );
        flushSolid();
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it.each(['manual reply', 'automatic review'] as const)(
    'does not carry a rejection into a new turn while its %s is pending',
    async (race) => {
      const serverEventHandlers = captureServerEventHandlers();
      configureReconciliationMocks();
      const reply = deferred<void>();
      const review = deferred<{ decision: 'reject'; reason: string }>();
      clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
      if (race === 'manual reply') {
        clientMocks.sessionRespondPermission.mockReturnValueOnce(reply.promise);
      }
      clientMocks.varroJudgePermission.mockResolvedValue({ decision: 'ask', reason: 'review' });

      const { stateModule, hookModule } = await loadModules();
      flushSolid();
      stateModule.setState(storePath('sessions', [session()]));
      flushSolid();
      stateModule.setState(storePath('messages', [{ info: userMessage('user-first'), parts: [] }]));
      flushSolid();
      stateModule.setPermissionModeForSession('session-1', 'auto');
      flushSolid();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();

      try {
        serverEventHandlers.get('permission.asked')?.({
          properties: permissionListItem('perm-manual'),
        });
        flushSolid();
        await waitFor(() => expect(stateModule.state.permissions).toHaveLength(1));
        flushSolid();
        const rejection = hookModule.respondPermission('session-1', 'perm-manual', 'reject');
        await waitFor(() => expect(clientMocks.sessionRespondPermission).toHaveBeenCalledOnce());
        flushSolid();

        if (race === 'automatic review') {
          await rejection;
          flushSolid();
          clientMocks.varroJudgePermission.mockReturnValueOnce(review.promise);
          serverEventHandlers.get('permission.asked')?.({
            properties: permissionListItem('perm-reviewing'),
          });
          flushSolid();
          await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(2));
          flushSolid();
        }
        flushSolid();

        serverEventHandlers.get('message.updated')?.({
          properties: { info: { ...userMessage('user-retry'), time: { created: 2 } } },
        });
        flushSolid();
        // A delayed update for the old prompt must not restore its rejection scope.
        serverEventHandlers.get('message.updated')?.({
          properties: { info: userMessage('user-first') },
        });
        flushSolid();
        if (race === 'manual reply') {
          reply.resolve();
          flushSolid();
          await rejection;
          flushSolid();
        } else {
          review.resolve({ decision: 'reject', reason: 'Matches the old rejection.' });
          flushSolid();
          await waitFor(() =>
            expect(stateModule.state.permissions).toContainEqual(
              expect.objectContaining({
                id: 'perm-reviewing',
                autoApproveReason: expect.stringContaining('new user message'),
              })
            )
          );
          flushSolid();
          expect(stateModule.state.sessionAutoPermissionActivity['session-1']).toContainEqual(
            expect.objectContaining({ permissionId: 'perm-reviewing', status: 'approval-required' })
          );
        }
        flushSolid();

        serverEventHandlers.get('permission.asked')?.({
          properties: permissionListItem('perm-retry'),
        });
        flushSolid();
        await waitFor(() =>
          expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(
            race === 'manual reply' ? 2 : 3
          )
        );
        flushSolid();
        expect(clientMocks.varroJudgePermission.mock.lastCall?.[0]).toEqual(
          expect.objectContaining({ approvedReferences: [] })
        );
        await waitFor(() =>
          expect(
            stateModule.state.permissions.flatMap(
              (item) => item.groupMembers?.map((member) => member.id) ?? [item.id]
            )
          ).toContain('perm-retry')
        );
        flushSolid();
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledOnce();
        expect(stateModule.state.sessionAutoPermissionCounts['session-1']).toEqual({
          inFlight: 0,
          approved: 0,
          rejected: 0,
        });
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it('rechecks an already-visible request after always approval records a preference', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([]);
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
    const recheck = deferred<{ decision: 'allow'; reason: string }>();
    clientMocks.varroJudgePermission
      .mockResolvedValue({ decision: 'ask', reason: 'review' })
      .mockResolvedValueOnce({ decision: 'ask', reason: 'first request needs review' })
      .mockResolvedValueOnce({ decision: 'ask', reason: 'second request needs review' })
      .mockReturnValueOnce(recheck.promise);

    const { stateModule, hookModule, dispose } = await mountRuntimeInAutoMode();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await waitFor(() => expect(serverEventHandlers.has('permission.asked')).toBe(true));
      flushSolid();

      serverEventHandlers.get('permission.asked')?.({
        properties: {
          ...permissionListItem('perm-first'),
          permission: 'external_directory',
          patterns: '/external/path/one/*',
          title: 'external_directory /external/path/one/*',
          metadata: { filepath: '/external/path/one', parentDir: '/external/path' },
        },
      });
      flushSolid();
      serverEventHandlers.get('permission.asked')?.({
        properties: {
          ...permissionListItem('perm-second'),
          permission: 'external_directory',
          patterns: '/external/path/two/*',
          title: 'external_directory /external/path/two/*',
          metadata: { filepath: '/external/path/two', parentDir: '/external/path' },
        },
      });
      flushSolid();
      await waitFor(() => {
        expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(2);
        expect(stateModule.state.permissions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: 'perm-first' }),
            expect.objectContaining({ id: 'perm-second' }),
          ])
        );
      });
      flushSolid();

      await hookModule.respondPermission('session-1', 'perm-first', 'always');
      flushSolid();

      await waitFor(() => expect(clientMocks.varroJudgePermission).toHaveBeenCalledTimes(3));
      flushSolid();
      expect(stateModule.state.permissions).toContainEqual(
        expect.objectContaining({ id: 'perm-second' })
      );
      expect(clientMocks.varroJudgePermission.mock.calls[2]?.[0]).toEqual(
        expect.objectContaining({
          permission: expect.objectContaining({ id: 'perm-second' }),
          approvedReferences: [
            expect.objectContaining({
              type: 'external_directory',
              response: 'always',
              title: 'external_directory /external/path/one/*',
              metadata: { filepath: '/external/path/one', parentDir: '/external/path' },
            }),
          ],
        })
      );
      recheck.resolve({ decision: 'allow', reason: 'matches the always preference' });
      flushSolid();
      await waitFor(() =>
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
          'session-1',
          'perm-second',
          'once',
          { permissionAutomationLease: 1 }
        )
      );
      flushSolid();
      expect(stateModule.state.permissions).not.toContainEqual(
        expect.objectContaining({ id: 'perm-second' })
      );
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('does not approve an auto-judged prompt after switching to default mode', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([permissionListItem()]);
    const review = deferred<{ decision: 'allow'; reason: string }>();
    clientMocks.varroJudgePermission.mockReturnValue(review.promise);

    const { stateModule, dispose } = await mountRuntimeInAutoMode();
    vi.useFakeTimers();

    try {
      serverEventHandlers.get('server.connected')?.({});
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      expect(stateModule.state.permissions).toEqual([]);

      stateModule.setPermissionModeForSession('session-1', 'default');
      flushSolid();
      review.resolve({ decision: 'allow', reason: 'Allowed.' });
      // Let the verdict run to completion, including any reply it would send.
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.sessionAutoPermissionCounts['session-1']).toEqual({
        inFlight: 0,
        approved: 0,
        rejected: 0,
      });
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it.each([
    'the review allows it after the switch is saved',
    'the review allows it while the switch is being saved',
    'the review times out',
  ] as const)(
    'shows a prompt under review after switching to default mode when %s',
    async (when) => {
      const serverEventHandlers = captureServerEventHandlers();
      configureReconciliationMocks();
      clientMocks.permissionList.mockResolvedValue([permissionListItem()]);
      const review = deferred<{ decision: 'allow'; reason: string }>();
      clientMocks.varroJudgePermission.mockReturnValue(review.promise);
      const modeUpdate = deferred<ReturnType<typeof session>>();
      clientMocks.varroSessionUpdatePermissionMode.mockReturnValue(modeUpdate.promise);

      const { stateModule, hookModule, dispose } = await mountRuntimeInAutoMode();
      vi.useFakeTimers();
      const settle = async (ms = 0) => {
        await vi.advanceTimersByTimeAsync(ms);
        flushSolid();
      };

      try {
        serverEventHandlers.get('server.connected')?.({});
        await settle();
        expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
        expect(stateModule.state.permissions).toEqual([]);

        const update = hookModule.updatePermissionModeForSession('default', 'session-1');
        const saveSwitch = async () => {
          modeUpdate.resolve(session('session-1'));
          await update;
          await settle();
        };
        await settle();
        expect(clientMocks.varroSessionUpdatePermissionMode).toHaveBeenCalledOnce();
        if (when !== 'the review allows it while the switch is being saved') await saveSwitch();
        if (when === 'the review times out') await settle(JUDGE_BUDGET_MS);
        else review.resolve({ decision: 'allow', reason: 'Allowed.' });
        await settle();

        const shown = [expect.objectContaining({ id: 'perm-1' })];
        expect(stateModule.state.permissions).toEqual(shown);
        expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
          type: 'permission/reveal',
          payload: { permissionId: 'perm-1' },
        });
        await saveSwitch();
        expect(stateModule.state.permissions).toEqual(shown);
        expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();

        // The prompt can be answered, and only the user's answer settles it.
        clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
        await hookModule.respondPermission('session-1', 'perm-1', 'reject');
        flushSolid();
        expect(clientMocks.sessionRespondPermission.mock.calls).toEqual([
          ['session-1', 'perm-1', 'reject'],
        ]);
        expect(stateModule.state.permissions).toEqual([]);
      } finally {
        dispose();
        flushSolid();
        vi.useRealTimers();
      }
    }
  );

  it('responds to listed prompts without displaying them in full mode', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    clientMocks.permissionList.mockResolvedValue([permissionListItem()]);
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setPermissionModeForSession('session-1', 'full');
    flushSolid();
    stateModule.addPermission(permission());
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();

      await waitFor(() =>
        expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
          'session-1',
          'perm-1',
          'once',
          { permissionAutomationLease: 1 }
        )
      );
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('keeps an optimistic full-mode request visible until the PATCH is confirmed', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const modeUpdate = deferred<ReturnType<typeof session>>();
    const reply = deferred<void>();
    clientMocks.varroSessionUpdatePermissionMode.mockReturnValue(modeUpdate.promise);
    clientMocks.sessionRespondPermission.mockReturnValue(reply.promise);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(storePath('sessions', [session('session-1')]));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      const update = hookModule.updatePermissionModeForSession('full', 'session-1');
      flushSolid();
      await waitFor(() =>
        expect(clientMocks.varroSessionUpdatePermissionMode).toHaveBeenCalledWith(
          'session-1',
          'full',
          { directory: '/repo' }
        )
      );
      flushSolid();

      serverEventHandlers.get('permission.asked')?.({
        properties: permissionListItem('perm-during-patch'),
      });
      flushSolid();
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
      expect(stateModule.state.permissions).toContainEqual(
        expect.objectContaining({ id: 'perm-during-patch' })
      );

      modeUpdate.resolve(session('session-1'));
      await waitFor(() => expect(clientMocks.sessionRespondPermission).toHaveBeenCalledOnce());
      expect(stateModule.state.permissions).toContainEqual(
        expect.objectContaining({ id: 'perm-during-patch' })
      );
      reply.resolve();
      await update;
      flushSolid();
      expect(stateModule.state.permissions).toEqual([]);

      expect(clientMocks.sessionRespondPermission).toHaveBeenCalledWith(
        'session-1',
        'perm-during-patch',
        'once',
        { permissionAutomationLease: 1 }
      );
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('sweeps only effective-full request owners in the selected child subtree', async () => {
    configureReconciliationMocks();
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);
    clientMocks.varroSessionUpdatePermissionMode.mockResolvedValue({
      ...session('child-1'),
      parentID: 'root-1',
    });

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.setState(
      storePath('sessions', [
        session('root-1'),
        { ...session('child-1'), parentID: 'root-1' },
        { ...session('sibling-1'), parentID: 'root-1' },
        { ...session('grandchild-1'), parentID: 'child-1' },
        { ...session('inheriting-grandchild'), parentID: 'child-1' },
      ])
    );
    flushSolid();
    stateModule.setPermissionModeForSession('root-1', 'auto');
    flushSolid();
    stateModule.setPermissionModeForSession('grandchild-1', 'default');
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      for (const [id, sessionID] of [
        ['perm-parent', 'root-1'],
        ['perm-child', 'child-1'],
        ['perm-sibling', 'sibling-1'],
        ['perm-restrictive', 'grandchild-1'],
        ['perm-inherited', 'inheriting-grandchild'],
      ] as const) {
        stateModule.addPermission({ ...permission(id), sessionID });
        flushSolid();
      }
      await hookModule.updatePermissionModeForSession('full', 'child-1');
      flushSolid();

      expect(clientMocks.sessionRespondPermission.mock.calls).toEqual([
        ['child-1', 'perm-child', 'once', { permissionAutomationLease: 1 }],
        ['inheriting-grandchild', 'perm-inherited', 'once', { permissionAutomationLease: 1 }],
      ]);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('does not re-add a permission answered while its list request is in flight', async () => {
    const serverEventHandlers = captureServerEventHandlers();
    configureReconciliationMocks();
    const permissionList = deferred<ReturnType<typeof permissionListItem>[]>();
    clientMocks.permissionList.mockReturnValue(permissionList.promise);
    clientMocks.sessionRespondPermission.mockResolvedValue(undefined);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.addPermission(permission('perm-answered'));
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      serverEventHandlers.get('server.connected')?.({});
      flushSolid();
      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledTimes(1));
      flushSolid();

      await hookModule.respondPermission('session-1', 'perm-answered', 'once');
      flushSolid();
      permissionList.resolve([
        permissionListItem('perm-answered'),
        permissionListItem('perm-current'),
      ]);
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({ id: 'perm-current' }),
        ])
      );
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('applies desktop session pane side from config updates', async () => {
    const bridge = captureBridgeHandler();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      bridge.send({
        type: 'config/update',
        payload: {
          desktopSessionPaneSide: 'right',
          defaultPermissionMode: 'default',
          chatFontSize: 13,
          chatEditorFontSize: 12,
          chatFontFamily: 'default',
        },
      });
      flushSolid();

      expect(stateModule.desktopSessionPaneSide()).toBe('right');
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each([
    { title: 'from initial webview state', idField: 'id', permissionId: 'perm-1', status: 'idle' },
    {
      title: 'that use permissionID',
      idField: 'permissionID',
      permissionId: 'perm-2',
      status: 'busy',
    },
  ] as const)(
    'restores pending permission prompts $title after reload',
    async ({ idField, permissionId, status }) => {
      const bridge = captureBridgeHandler();

      // SAFETY: The fixture provides the unknown fields read by this statement.
      (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
        theme: 'dark',
        serverStatus: { state: 'stopped' },
        editorContext: {
          workspacePath: '/repo',
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
        terminalSelection: null,
        droppedFiles: [],
        emptyStateLogoUri: '',
        interruptedSessionIds: ['session-1'],
        pendingPermissions: [
          {
            [idField]: permissionId,
            permission: 'apply_patch',
            sessionID: 'session-1',
            title: 'apply_patch',
            metadata: {},
            tool: { messageID: 'message-1', callID: 'call-1' },
            time: { created: 123 },
          },
        ],
      };

      clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
      clientMocks.sessionList.mockResolvedValue([session('session-1')]);
      clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: status } });
      clientMocks.agentList.mockResolvedValue([]);
      clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
      clientMocks.questionList.mockResolvedValue([]);
      clientMocks.sessionMessages.mockResolvedValue([{ info: userMessage('user-1'), parts: [] }]);
      clientMocks.sessionSendAsync.mockResolvedValue(undefined);
      clientMocks.sessionGet.mockResolvedValue(session('session-1'));

      const { stateModule, dispose } = await loadAndMountUseOpenCode();

      try {
        bridge.send({
          type: 'server/status',
          payload: { state: 'running', url: 'http://127.0.0.1:4096' },
        });
        flushSolid();

        await waitFor(() => {
          expect(stateModule.state.permissions).toEqual([
            expect.objectContaining({
              id: permissionId,
              sessionID: 'session-1',
              messageID: 'message-1',
              callID: 'call-1',
              type: 'apply_patch',
            }),
          ]);
        });
        flushSolid();
        expect(stateModule.isSessionAwaitingInput('session-1')).toBe(true);
        expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
      } finally {
        dispose();
        flushSolid();
      }
    }
  );

  it('normalizes live permission events with nested tool metadata', async () => {
    const bridge = captureBridgeHandler();

    const serverEventHandlers = captureServerEventHandlers();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([session('session-1')]);
    clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'idle' } });
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);
    clientMocks.sessionMessages.mockResolvedValue([{ info: userMessage('user-1'), parts: [] }]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();

      await waitFor(() => {
        expect(serverEventHandlers.has('permission.asked')).toBe(true);
      });
      flushSolid();

      serverEventHandlers.get('permission.asked')?.({
        properties: {
          id: 'perm-live-1',
          permission: 'apply_patch',
          sessionID: 'session-1',
          title: 'apply_patch',
          metadata: {},
          tool: { messageID: 'message-1', callID: 'call-1' },
          time: { created: 123 },
        },
      });
      flushSolid();

      await waitFor(() =>
        expect(stateModule.state.permissions).toEqual([
          expect.objectContaining({
            id: 'perm-live-1',
            sessionID: 'session-1',
            type: 'apply_patch',
            messageID: 'message-1',
            callID: 'call-1',
          }),
        ])
      );
      flushSolid();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission/reveal',
        payload: { permissionId: 'perm-live-1' },
      });
    } finally {
      dispose();
      flushSolid();
    }
  });
});
