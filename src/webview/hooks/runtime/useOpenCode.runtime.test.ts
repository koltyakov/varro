import { beforeEach, describe, expect, it, vi } from 'vitest';
import { client } from '../../lib/client';
import type { OpenCodeRuntime } from './open-code-runtime-instance';

function createRuntimeMock(label: string) {
  const useOpenCodeResult = { client: { ...client, label } };

  const runtime = {
    useOpenCode: vi.fn(() => useOpenCodeResult),
    recheckSessionStatus: vi.fn().mockResolvedValue(undefined),
    refreshRoutingState: vi.fn().mockResolvedValue(undefined),
    refreshProviderLimit: vi.fn().mockResolvedValue(undefined),
    continueInterruptedSession: vi.fn().mockResolvedValue(undefined),
    resumeSteering: vi.fn().mockResolvedValue(true),
    applySessionMcps: vi.fn().mockResolvedValue(undefined),
    refreshSessionMcps: vi.fn().mockResolvedValue(undefined),
    selectSession: vi.fn().mockResolvedValue(undefined),
    loadFullSessionHistory: vi.fn().mockResolvedValue(undefined),
    loadOlderSessionHistoryPage: vi.fn().mockResolvedValue(true),
    loadOlderSessionPrompts: vi.fn().mockResolvedValue(true),
    createSession: vi.fn().mockResolvedValue(`${label}-session`),
    forkSession: vi.fn().mockResolvedValue(`${label}-fork`),
    renameSession: vi.fn().mockResolvedValue(true),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    applySessionListAction: vi.fn().mockResolvedValue(true),
    deleteSessionImmediately: vi.fn().mockResolvedValue(undefined),
    restoreSession: vi.fn().mockResolvedValue(undefined),
    deleteSessionPermanently: vi.fn().mockResolvedValue(undefined),
    emptyRecycleBin: vi.fn().mockResolvedValue(undefined),
    reloadSessions: vi.fn().mockResolvedValue(undefined),
    loadMoreSessions: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(true),
    retryMessage: vi.fn().mockResolvedValue(undefined),
    editMessage: vi.fn().mockResolvedValue(true),
    implementPlan: vi.fn().mockResolvedValue(undefined),
    openPlan: vi.fn().mockResolvedValue(undefined),
    abortSession: vi.fn().mockResolvedValue(undefined),
    manageChildTask: vi.fn().mockResolvedValue('Child stop accepted.'),
    undoSession: vi.fn().mockResolvedValue(undefined),
    redoSession: vi.fn().mockResolvedValue(undefined),
    initSession: vi.fn().mockResolvedValue(undefined),
    runSlashCommandByName: vi.fn().mockResolvedValue(`${label}-command`),
    reviewSession: vi.fn().mockResolvedValue(undefined),
    compactSession: vi.fn().mockResolvedValue(undefined),
    respondPermission: vi.fn().mockResolvedValue(undefined),
    alwaysAllowPermissionForProject: vi.fn().mockResolvedValue(undefined),
    alwaysAllowPermissionForSession: vi.fn().mockResolvedValue(undefined),
    alwaysAllowPermissionForGlobal: vi.fn().mockResolvedValue(undefined),
    respondQuestion: vi.fn().mockResolvedValue(undefined),
    updatePermissionModeForSession: vi.fn().mockResolvedValue(undefined),
    rejectQuestion: vi.fn().mockResolvedValue(undefined),
  } satisfies OpenCodeRuntime;

  return {
    useOpenCodeResult,
    runtime,
  };
}

async function loadModule(initialRuntime = createRuntimeMock('initial').runtime) {
  vi.resetModules();

  const createOpenCodeRuntime = vi.fn(() => initialRuntime);
  // oxlint-disable-next-line anti-slop/no-module-mocking -- This test verifies runtime module replacement and reset integration.
  vi.doMock('./open-code-runtime-instance', () => ({
    createOpenCodeRuntime,
  }));

  const module = await import('./useOpenCode.runtime');
  return { module, createOpenCodeRuntime };
}

describe('useOpenCode.runtime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('re-exports the runtime factory and restores the previous runtime after installation cleanup', async () => {
    const initial = createRuntimeMock('initial');
    const installed = createRuntimeMock('installed');
    const { module, createOpenCodeRuntime } = await loadModule(initial.runtime);

    expect(module.createOpenCodeRuntime).toBe(createOpenCodeRuntime);
    expect(module.useOpenCode()).toEqual(initial.useOpenCodeResult);

    const restoreRuntime = module.installOpenCodeRuntime(installed.runtime);

    expect(module.useOpenCode()).toEqual(installed.useOpenCodeResult);

    restoreRuntime();

    expect(module.useOpenCode()).toEqual(initial.useOpenCodeResult);
    expect(initial.runtime.useOpenCode).toHaveBeenCalledTimes(2);
    expect(installed.runtime.useOpenCode).toHaveBeenCalledTimes(1);
  });

  it('forwards a result-returning operation to the installed runtime', async () => {
    const installed = createRuntimeMock('installed');
    const { module } = await loadModule();
    module.installOpenCodeRuntime(installed.runtime);

    await expect(module.createSession('Plan session', 'full')).resolves.toBe('installed-session');
    expect(installed.runtime.createSession).toHaveBeenCalledWith('Plan session', 'full');
    await expect(module.resumeSteering('session-1')).resolves.toBe(true);
    expect(installed.runtime.resumeSteering).toHaveBeenCalledWith('session-1');
    await expect(module.manageChildTask('child-a', 'stop')).resolves.toBe('Child stop accepted.');
    expect(installed.runtime.manageChildTask).toHaveBeenCalledWith('child-a', 'stop');
  });

  it('forwards a void operation to the installed runtime', async () => {
    const installed = createRuntimeMock('installed');
    const { module } = await loadModule();
    module.installOpenCodeRuntime(installed.runtime);

    await expect(
      module.respondPermission('session-1', 'permission-1', 'always', { rethrow: true })
    ).resolves.toBeUndefined();
    expect(installed.runtime.respondPermission).toHaveBeenCalledWith(
      'session-1',
      'permission-1',
      'always',
      { rethrow: true }
    );
    await expect(
      module.alwaysAllowPermissionForSession('session-1', 'permission-1')
    ).resolves.toBeUndefined();
    expect(installed.runtime.alwaysAllowPermissionForSession).toHaveBeenCalledWith(
      'session-1',
      'permission-1',
      undefined
    );
  });

  it('forwards the background fork option to the installed runtime', async () => {
    const installed = createRuntimeMock('installed');
    const { module } = await loadModule();
    module.installOpenCodeRuntime(installed.runtime);
    await expect(module.forkSession('session-1', undefined, { select: false })).resolves.toBe(
      'installed-fork'
    );
    expect(installed.runtime.forkSession).toHaveBeenCalledExactlyOnceWith('session-1', undefined, {
      select: false,
    });
    expect(installed.runtime.selectSession).not.toHaveBeenCalled();
  });

  it('forwards session pagination to the installed runtime', async () => {
    const installed = createRuntimeMock('installed');
    const { module } = await loadModule();
    module.installOpenCodeRuntime(installed.runtime);

    await expect(module.loadMoreSessions()).resolves.toBeUndefined();
    expect(installed.runtime.loadMoreSessions).toHaveBeenCalledOnce();
  });
});
