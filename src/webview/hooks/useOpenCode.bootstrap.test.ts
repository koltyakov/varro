import { createEffect, createRoot, flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderLimitStatus } from '../../shared/protocol';
import type { onMessage } from '../lib/bridge';
import {
  captureBridgeHandler,
  captureServerEventHandlers,
  getBridgeMocks,
  getClientMocks,
  gpt4oProvider,
  loadAndMountUseOpenCode,
  loadModules,
  mountUseOpenCode,
  primaryAgent,
  session,
  userMessage,
  waitFor,
} from './useOpenCode.test-support';

const clientMocks = getClientMocks();
const bridgeMocks = getBridgeMocks();

// docs/permission-lifecycle.md: the judge and ancestry reads share a 20-second budget. This stays
// independent of AUTO_APPROVE_JUDGE_TIMEOUT_MS so that shortening the shared constant fails here.
const JUDGE_BUDGET_MS = 20_000;

// docs/windows-startup.md: the goal and quota reads each hold the transcript reveal for at most one
// second. This stays independent of the shared constants so that shortening them fails here.
const STARTUP_REVEAL_BUDGET_MS = 1_000;

function setupInterruptedRecoveryClientMocks() {
  clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
  clientMocks.sessionList.mockResolvedValue([session('session-1')]);
  clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'idle' } });
  clientMocks.agentList.mockResolvedValue([]);
  clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
  clientMocks.questionList.mockResolvedValue([]);
  clientMocks.sessionMessages.mockResolvedValue([{ info: userMessage('user-1'), parts: [] }]);
  clientMocks.sessionSendAsync.mockResolvedValue(undefined);
  clientMocks.sessionGet.mockResolvedValue(session('session-1'));
}

describe('useOpenCode initialization', () => {
  async function startupFixture() {
    let handle: Parameters<typeof onMessage>[0] | undefined;
    bridgeMocks.onMessage.mockImplementation((handler) => {
      handle = handler;
      return () => {};
    });
    const events = captureServerEventHandlers();
    setupInterruptedRecoveryClientMocks();
    clientMocks.permissionList.mockResolvedValue([]);
    const modules = await loadModules();
    const dispose = mountUseOpenCode(modules.hookModule);
    return {
      ...modules,
      dispose,
      events,
      recover: (sessionId: string) => {
        if (!handle) throw new Error('Missing bridge handler');
        handle({
          type: 'recovery/interrupted-sessions',
          payload: { claimId: 99, sessionIds: [sessionId] },
        });
      },
      start: () => {
        if (!handle) throw new Error('Missing bridge handler');
        handle({
          type: 'server/status',
          payload: { state: 'running', url: 'http://127.0.0.1:4096' },
        });
      },
      stop: () => {
        if (!handle) throw new Error('Missing bridge handler');
        handle({ type: 'server/status', payload: { state: 'starting' } });
      },
      invalidateCatalog: () => {
        if (!handle) throw new Error('Missing bridge handler');
        handle({ type: 'session/catalog-invalidated' });
      },
    };
  }

  it('exposes restored chat without waiting for a permission judge or reply', async () => {
    const fixture = await startupFixture();
    flushSolid();
    const permission = {
      id: 'perm-startup',
      type: 'bash',
      sessionID: 'session-1',
      messageID: 'message-1',
      title: 'Run command',
      metadata: {},
      time: { created: 1 },
    };
    fixture.stateModule.setPermissionModeForSession('session-1', 'auto');
    flushSolid();
    clientMocks.permissionList.mockResolvedValue([permission]);
    let finishJudge!: (verdict: { decision: 'ask'; reason: string }) => void;
    clientMocks.varroJudgePermission.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishJudge = resolve;
        })
    );
    vi.useFakeTimers();
    try {
      fixture.recover('session-1');
      fixture.start();
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(true);
      // Nothing replies or resumes the root while the judge stays pending.
      await vi.advanceTimersByTimeAsync(50);
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
      expect(clientMocks.sessionRespondPermission).not.toHaveBeenCalled();
      expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
      finishJudge({ decision: 'ask', reason: 'Please review' });
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(fixture.stateModule.state.permissions).toContainEqual(
        expect.objectContaining({ id: permission.id })
      );
    } finally {
      fixture.dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('keeps unknown child ancestry visible without blocking readiness or resuming its root', async () => {
    vi.useFakeTimers();
    const fixture = await startupFixture();
    flushSolid();
    fixture.stateModule.setPermissionModeForSession('session-1', 'auto');
    flushSolid();
    clientMocks.permissionList.mockResolvedValue([
      {
        id: 'perm-child',
        type: 'bash',
        sessionID: 'unknown-child',
        messageID: 'message-child',
        title: 'Run command',
        metadata: {},
        time: { created: 1 },
      },
    ]);
    let finishChild!: (value: ReturnType<typeof session>) => void;
    clientMocks.sessionGet.mockImplementation((id: string) =>
      id === 'unknown-child'
        ? new Promise((resolve) => {
            finishChild = resolve;
          })
        : Promise.resolve(session(id))
    );
    clientMocks.varroJudgePermission.mockResolvedValue({
      decision: 'ask',
      reason: 'Please review',
    });
    try {
      fixture.recover('session-1');
      fixture.start();
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(true);
      expect(clientMocks.sessionGet).toHaveBeenCalledWith('unknown-child', expect.anything());
      // The child stays visible and its root stays paused for the whole ancestry budget.
      await vi.advanceTimersByTimeAsync(JUDGE_BUDGET_MS - 1);
      flushSolid();
      expect(fixture.stateModule.state.permissions).toContainEqual(
        expect.objectContaining({ id: 'perm-child' })
      );
      expect(clientMocks.sessionSendAsync).not.toHaveBeenCalled();
      expect(clientMocks.varroJudgePermission).not.toHaveBeenCalled();
      finishChild({ ...session('unknown-child'), parentID: 'session-1' });
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.varroJudgePermission).toHaveBeenCalledOnce();
    } finally {
      fixture.dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it.each(['sessionActivate', 'sessionGet', 'sessionMessages'] as const)(
    'opens the picker when the restored worktree disappears during %s',
    async (stage) => {
      // SAFETY: The fixture supplies the open root and a session from its project catalog.
      (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
        editorContext: {
          workspacePath: '/repo',
          workspaceFolders: [{ name: 'Repo', path: '/repo' }],
          activeFile: null,
          selection: null,
          diagnostics: [],
        },
      };
      const fixture = await startupFixture();
      const stale = { ...session('session-1'), directory: '/worktrees/deleted' };
      clientMocks.sessionList.mockResolvedValue([stale]);
      clientMocks.sessionActivate.mockResolvedValue(stale);
      clientMocks.sessionGet.mockResolvedValue(stale);
      clientMocks[stage].mockRejectedValue(new Error('404 Location not found'));
      try {
        fixture.start();
        flushSolid();
        await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
        expect(clientMocks[stage]).toHaveBeenCalled();
        expect(fixture.stateModule.showSessionPicker()).toBe(true);
        expect(fixture.stateModule.error()).toContain(
          'Workspace folder unavailable: /worktrees/deleted'
        );
        expect(fixture.stateModule.state.messagesLoading).toBe(false);
        expect(fixture.stateModule.state.activeSessionId).toBeNull();
        expect(fixture.stateModule.state.sessions.map((item) => item.id)).toContain(stale.id);
      } finally {
        fixture.dispose();
        flushSolid();
      }
    }
  );

  it('keeps failed restored history uninitialized and retries hydration for its active ID', async () => {
    const fixture = await startupFixture();
    flushSolid();
    clientMocks.sessionMessages.mockRejectedValueOnce(new Error('503 history unavailable'));
    try {
      fixture.start();
      flushSolid();
      await waitFor(() =>
        expect(fixture.stateModule.error()).toContain('Failed to restore OpenCode session:')
      );
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(false);
      expect(fixture.stateModule.state.activeSessionId).toBe('session-1');
      expect(fixture.stateModule.state.messagesLoading).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSolid();
      fixture.stateModule.errorRetry()?.();
      await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
      flushSolid();
      expect(clientMocks.sessionMessages).toHaveBeenCalledTimes(2);
      expect(fixture.stateModule.error()).toBeNull();
    } finally {
      fixture.dispose();
      flushSolid();
    }
  });

  it.each(['recovers', 'stops when the session closes', 'gives up'] as const)(
    'retries a lost reply for output missed while hidden and %s',
    async (outcome) => {
      const fixture = await startupFixture();
      flushSolid();
      const pending: Array<[string, boolean]> = [];
      const { registerMissedTranscriptHandler } = await import('../lib/message-list-layout');
      const unregister = registerMissedTranscriptHandler((sessionId, waiting) =>
        pending.push([sessionId, waiting])
      );
      try {
        fixture.start();
        flushSolid();
        await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
        flushSolid();
        vi.useFakeTimers();
        const requests = () => clientMocks.sessionMessages.mock.calls.length;
        const before = requests();
        clientMocks.sessionMessages.mockRejectedValue(new Error('Connection lost'));
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(requests()).toBe(before + 1);
        expect(pending).toEqual([['session-1', true]]);

        if (outcome === 'stops when the session closes') {
          fixture.stateModule.setState(storePath('activeSessionId', null));
          flushSolid();
          await vi.advanceTimersByTimeAsync(60_000);
          expect(requests()).toBe(before + 1);
          return;
        }
        if (outcome === 'recovers') {
          clientMocks.sessionMessages.mockResolvedValue([
            { info: userMessage('user-1'), parts: [] },
          ]);
        }
        await vi.advanceTimersByTimeAsync(999);
        expect(requests()).toBe(before + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(requests()).toBe(before + 2);
        if (outcome === 'recovers') {
          expect(pending).toEqual([
            ['session-1', true],
            ['session-1', false],
          ]);
        }
        await vi.advanceTimersByTimeAsync(4_000 + 15_000 + 60_000);
        // One request and three retries, or none after a reply arrived.
        expect(requests()).toBe(before + (outcome === 'recovers' ? 2 : 4));
      } finally {
        unregister();
        fixture.dispose();
        flushSolid();
        vi.useRealTimers();
      }
    }
  );

  it('starts status loading with catalogs and reuses that snapshot for restoration', async () => {
    const fixture = await startupFixture();
    flushSolid();
    let finishCatalog!: (sessions: ReturnType<typeof session>[]) => void;
    clientMocks.sessionList.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishCatalog = resolve;
        })
    );
    vi.useFakeTimers();
    try {
      fixture.start();
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.sessionStatus).toHaveBeenCalledOnce();
      // A slow session catalog is never treated as empty: readiness waits for it.
      await vi.advanceTimersByTimeAsync(50);
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(false);
      finishCatalog([session('session-1')]);
      await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
      flushSolid();
      expect(clientMocks.sessionStatus).toHaveBeenCalledOnce();
    } finally {
      fixture.dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('retries failed essential data without a new server status or a restart', async () => {
    const fixture = await startupFixture();
    flushSolid();
    clientMocks.questionList.mockRejectedValueOnce(new Error('snapshot unavailable'));
    try {
      fixture.start();
      flushSolid();
      await waitFor(() => expect(fixture.stateModule.error()).toContain('startup data'));
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSolid();
      const retry = fixture.stateModule.errorRetry();
      expect(retry).toBeTypeOf('function');
      retry?.();
      await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
      flushSolid();
      expect(fixture.stateModule.error()).toBeNull();
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'server/restart' })
      );
    } finally {
      fixture.dispose();
      flushSolid();
    }
  });

  it('shows plugin activation waiting and recovers startup without restarting the server', async () => {
    const fixture = await startupFixture();
    flushSolid();
    vi.useFakeTimers();
    clientMocks.providerList
      .mockRejectedValueOnce(new Error('503 Location plugins did not finish activating'))
      .mockRejectedValueOnce(new Error('503 Location plugins did not finish activating'));
    try {
      fixture.start();
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(fixture.stateModule.startupWaitingForPlugins()).toBe(true);
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(true);
      expect(fixture.stateModule.startupWaitingForPlugins()).toBe(false);
      flushSolid();
      expect(fixture.stateModule.error()).toBeNull();
      expect(clientMocks.health).toHaveBeenCalledOnce();
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'server/restart' })
      );
    } finally {
      fixture.dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  describe('when the saved history mode cannot be read', () => {
    const failure = new Error('503 project list unavailable');

    async function failingStartup() {
      const fixture = await startupFixture();
      const reads = [
        clientMocks.sessionList,
        clientMocks.sessionStatus,
        clientMocks.questionList,
        clientMocks.permissionList,
      ];
      for (const read of reads) read.mockRejectedValue(failure);
      return fixture;
    }

    it('opens with the folder chats, and keeps loaded worktree chats on later reloads', async () => {
      const fixture = await failingStartup();
      const chat = session('session-1');
      clientMocks.sessionHistoryShowFoldersOnly.mockImplementation(async () => {
        clientMocks.sessionList.mockResolvedValue({
          items: [chat],
          hasMore: false,
          folderOnly: true,
        });
        clientMocks.sessionStatus.mockResolvedValue({});
        clientMocks.questionList.mockResolvedValue([]);
        clientMocks.permissionList.mockResolvedValue([]);
        return true;
      });
      const ids = () => fixture.stateModule.state.sessions.map((item) => item.id).toSorted();
      try {
        fixture.start();
        await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
        flushSolid();
        expect(fixture.stateModule.error()).toBeNull();
        expect(ids()).toEqual(['session-1']);
        expect(clientMocks.sessionHistoryShowFoldersOnly).toHaveBeenCalledOnce();

        const worktreeChat = { ...session('session-2'), directory: '/worktrees/feature' };
        clientMocks.sessionList.mockResolvedValue({ items: [chat, worktreeChat], hasMore: false });
        fixture.invalidateCatalog();
        await waitFor(() => expect(ids()).toHaveLength(2));
        const calls = clientMocks.sessionList.mock.calls.length;
        clientMocks.sessionList.mockResolvedValue({
          items: [chat],
          hasMore: false,
          folderOnly: true,
        });
        fixture.invalidateCatalog();
        await waitFor(() =>
          expect(clientMocks.sessionList.mock.calls.length).toBeGreaterThan(calls)
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        flushSolid();
        expect(ids()).toEqual(['session-1', 'session-2']);
      } finally {
        fixture.dispose();
        flushSolid();
      }
    });

    it('still reports a startup failure that listing only the folder cannot fix', async () => {
      const fixture = await failingStartup();
      try {
        fixture.start();
        await waitFor(() => expect(fixture.stateModule.error()).not.toBeNull());
        flushSolid();
        expect(fixture.stateModule.error()).toContain(failure.message);
        expect(fixture.stateModule.connectionInitialized()).toBe(false);
        expect(clientMocks.sessionList).toHaveBeenCalledOnce();
      } finally {
        fixture.dispose();
        flushSolid();
      }
    });
  });

  it('retains expired activation errors and offers initialization retry on the healthy server', async () => {
    const fixture = await startupFixture();
    flushSolid();
    vi.useFakeTimers();
    clientMocks.providerList.mockRejectedValue(
      new Error('503 Location plugins did not finish activating')
    );
    try {
      fixture.start();
      flushSolid();
      await vi.advanceTimersByTimeAsync(60_000);
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(false);
      expect(fixture.stateModule.startupWaitingForPlugins()).toBe(false);
      flushSolid();
      expect(fixture.stateModule.error()).toBe(
        'Failed to load OpenCode startup data: Could not load routing catalogs: 503 Location plugins did not finish activating'
      );
      expect(fixture.stateModule.state.serverStatus.state).toBe('running');
      const retry = fixture.stateModule.errorRetry();
      expect(retry).toBeTypeOf('function');
      clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
      retry?.();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(true);
      expect(fixture.stateModule.error()).toBeNull();
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'server/restart' })
      );
    } finally {
      fixture.dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('does not supersede essential bootstrap when SSE connects while snapshots are loading', async () => {
    const fixture = await startupFixture();
    flushSolid();
    let finishCatalog!: (sessions: ReturnType<typeof session>[]) => void;
    clientMocks.sessionList.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCatalog = resolve;
        })
    );
    vi.useFakeTimers();
    try {
      fixture.start();
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(clientMocks.sessionList).toHaveBeenCalledOnce();
      fixture.events.get('server.connected')?.({});
      // The catalog stays pending across the connect event and later time.
      await vi.advanceTimersByTimeAsync(50);
      flushSolid();
      expect(clientMocks.sessionList).toHaveBeenCalledOnce();
      expect(fixture.stateModule.connectionInitialized()).toBe(false);
      finishCatalog([session('session-1')]);
      await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionList).toHaveBeenCalledTimes(2));
      flushSolid();
    } finally {
      fixture.dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('replaces a startup session snapshot that predates a catalog invalidation', async () => {
    const fixture = await startupFixture();
    flushSolid();
    const linked = (isGitWorktree: boolean) => ({ ...session('session-1'), isGitWorktree });
    let finishStartupList!: (sessions: ReturnType<typeof session>[]) => void;
    clientMocks.sessionList
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishStartupList = resolve;
          })
      )
      .mockResolvedValue([linked(false)]);
    try {
      fixture.start();
      flushSolid();
      await waitFor(() => expect(clientMocks.sessionList).toHaveBeenCalledOnce());
      fixture.invalidateCatalog();
      flushSolid();
      expect(clientMocks.sessionList).toHaveBeenCalledOnce();
      finishStartupList([linked(true)]);
      await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
      flushSolid();
      expect(fixture.stateModule.error()).toBeNull();
      await waitFor(() => expect(fixture.stateModule.state.sessions[0]?.isGitWorktree).toBe(false));
      flushSolid();
      expect(clientMocks.sessionList).toHaveBeenCalledTimes(2);
    } finally {
      fixture.dispose();
      flushSolid();
    }
  });

  it.each([
    ['closes the open chat', 'session-1', null],
    ['keeps another chat open', 'session-2', 'session-2'],
  ])('%s when another window moves a chat to the recycle bin', async (_label, active, expected) => {
    const fixture = await startupFixture();
    flushSolid();
    // With more pages to load, a chat missing from this one is otherwise kept.
    clientMocks.sessionList.mockResolvedValue({
      items: [session('session-1'), session('session-2')],
      hasMore: true,
    });
    try {
      fixture.start();
      flushSolid();
      await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
      fixture.stateModule.setState(storePath('activeSessionId', active));
      flushSolid();

      const root = session('session-1');
      clientMocks.sessionList.mockResolvedValue({ items: [session('session-2')], hasMore: true });
      clientMocks.recycleBinList.mockResolvedValue([
        { rootID: root.id, deletedAt: 1, expiresAt: 2, root, sessions: [root] },
      ]);
      fixture.invalidateCatalog();
      await waitFor(() => {
        flushSolid();
        expect(fixture.stateModule.state.recycleBinEntries).toHaveLength(1);
        expect(fixture.stateModule.state.activeSessionId).toBe(expected);
        expect(fixture.stateModule.state.sessions.map(({ id }) => id)).toEqual(['session-2']);
      });
    } finally {
      fixture.dispose();
      flushSolid();
    }
  });

  it('keeps a restored chat when the recycle bin fails to reload', async () => {
    const fixture = await startupFixture();
    flushSolid();
    const root = session('session-1');
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.recycleBinList.mockResolvedValue([
      { rootID: root.id, deletedAt: 1, expiresAt: 2, root, sessions: [root] },
    ]);
    try {
      fixture.start();
      flushSolid();
      await waitFor(() => {
        flushSolid();
        expect(fixture.stateModule.state.recycleBinEntries).toHaveLength(1);
      });

      clientMocks.sessionList.mockResolvedValue([root]);
      clientMocks.recycleBinList.mockRejectedValue(new Error('offline'));
      fixture.invalidateCatalog();
      await waitFor(() => {
        flushSolid();
        expect(fixture.stateModule.state.recycleBinLoadError).not.toBeNull();
        expect(fixture.stateModule.state.sessions).toHaveLength(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      flushSolid();
      expect(fixture.stateModule.state.sessions.map(({ id }) => id)).toEqual(['session-1']);
    } finally {
      fixture.dispose();
      flushSolid();
    }
  });

  it('keeps a restored chat when a newer bin load fails while sessions are loading', async () => {
    const fixture = await startupFixture();
    flushSolid();
    const root = session('session-1');
    const { state } = fixture.stateModule;
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.recycleBinList.mockResolvedValue([
      { rootID: root.id, deletedAt: 1, expiresAt: 2, root, sessions: [root] },
    ]);
    try {
      fixture.start();
      flushSolid();
      await waitFor(() => {
        flushSolid();
        expect(state.recycleBinEntries).toHaveLength(1);
      });

      let finishSessions: ((sessions: ReturnType<typeof session>[]) => void) | undefined;
      clientMocks.sessionList.mockImplementation(
        () => new Promise<ReturnType<typeof session>[]>((resolve) => (finishSessions = resolve))
      );
      const binLoads = clientMocks.recycleBinList.mock.calls.length;
      fixture.invalidateCatalog();
      await waitFor(() => {
        expect(clientMocks.recycleBinList.mock.calls.length).toBeGreaterThan(binLoads);
        expect(finishSessions).toBeDefined();
      });
      // The first reload now holds the old bin, and the chat is restored elsewhere.
      await new Promise((resolve) => setTimeout(resolve, 20));
      clientMocks.recycleBinList.mockRejectedValue(new Error('offline'));
      fixture.invalidateCatalog();
      await waitFor(() => {
        flushSolid();
        expect(state.recycleBinLoadError).not.toBeNull();
      });
      clientMocks.sessionList.mockResolvedValue([root]);
      finishSessions?.([root]);
      await waitFor(() => {
        flushSolid();
        expect(state.sessions).toHaveLength(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      flushSolid();
      expect(state.sessions.map(({ id }) => id)).toEqual(['session-1']);
    } finally {
      fixture.dispose();
      flushSolid();
    }
  });

  it('drops a chat binned elsewhere when an ordinary reload overtakes the bin load', async () => {
    const fixture = await startupFixture();
    flushSolid();
    const root = session('session-1');
    const { state } = fixture.stateModule;
    clientMocks.sessionList.mockResolvedValue([root]);
    clientMocks.recycleBinList.mockResolvedValue([]);
    try {
      fixture.start();
      flushSolid();
      await waitFor(() => {
        flushSolid();
        expect(state.sessions).toHaveLength(1);
      });

      // The partial page neither lists the binned chat nor proves that it is gone.
      const partialPage = { items: [], hasMore: true };
      let finishSessions: ((page: typeof partialPage) => void) | undefined;
      clientMocks.sessionList.mockImplementationOnce(
        () => new Promise((resolve) => (finishSessions = resolve))
      );
      clientMocks.sessionList.mockResolvedValue(partialPage);
      const entries = [{ rootID: root.id, deletedAt: 1, expiresAt: 2, root, sessions: [root] }];
      clientMocks.recycleBinList.mockResolvedValueOnce(entries);
      fixture.invalidateCatalog();
      await waitFor(() => expect(finishSessions).toBeDefined());
      let finishBin: ((loaded: typeof entries) => void) | undefined;
      clientMocks.recycleBinList.mockImplementationOnce(
        () => new Promise((resolve) => (finishBin = resolve))
      );
      const reload = fixture.hookModule.reloadSessions();
      await waitFor(() => expect(finishBin).toBeDefined());
      finishSessions?.(partialPage);
      await new Promise((resolve) => setTimeout(resolve, 20));
      finishBin?.(entries);
      await reload;
      flushSolid();

      expect(state.sessions).toEqual([]);
    } finally {
      fixture.dispose();
      flushSolid();
    }
  });

  it('restarts with more than one page of sessions while the open list preloads the next', async () => {
    const fixture = await startupFixture();
    flushSolid();
    const catalog = Array.from({ length: 150 }, (_, index) => session(`session-${index}`));
    clientMocks.sessionList.mockImplementation(async ({ limit }: { limit: number }) => ({
      items: catalog.slice(0, limit),
      hasMore: catalog.length > limit,
    }));
    const { state } = fixture.stateModule;
    // The session list requests the next page as soon as a snapshot reports one.
    const closeList = createRoot((cleanup) => {
      createEffect(
        () => state.sessionsHasMore && !state.sessionsLoadingMore,
        (preload) => {
          if (preload) void fixture.hookModule.loadMoreSessions();
        }
      );
      return cleanup;
    });
    const requestedLimits = () => clientMocks.sessionList.mock.calls.map(([page]) => page.limit);
    try {
      fixture.start();
      flushSolid();
      await waitFor(() => expect(state.sessions).toHaveLength(150));
      await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));

      clientMocks.sessionList.mockClear();
      fixture.stop();
      flushSolid();
      expect(fixture.stateModule.connectionInitialized()).toBe(false);
      fixture.start();
      flushSolid();

      await waitFor(() => expect(requestedLimits()).toEqual([100, 200]));
      await waitFor(() => expect(state.sessionsLoadingMore).toBe(false));
      await waitFor(() => expect(fixture.stateModule.connectionInitialized()).toBe(true));
      expect(fixture.stateModule.error()).toBeNull();
      expect(state.sessions).toHaveLength(150);
      expect(state.sessionsHasMore).toBe(false);
    } finally {
      closeList();
      fixture.dispose();
      flushSolid();
    }
  });

  it('identifies each recreated webview even when VS Code reuses its initial HTML', async () => {
    // SAFETY: VS Code reuses this host state when moving an editor to another window.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      documentId: 7,
      webviewContext: {
        viewId: 'editor-1',
        surface: 'editor',
        initialRoute: { type: 'new-session' },
      },
    };

    for (let windowIndex = 0; windowIndex < 2; windowIndex += 1) {
      vi.resetModules();
      flushSolid();
      const { hookModule } = await loadModules();
      flushSolid();
      const dispose = mountUseOpenCode(hookModule);
      flushSolid();
      dispose();
      flushSolid();
    }

    const readyMessages = bridgeMocks.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'ready');
    expect(readyMessages).toHaveLength(2);
    for (const message of readyMessages) {
      expect(message.payload).toEqual({ documentId: 7, instanceId: expect.any(String) });
    }
    expect(readyMessages[0]?.payload?.instanceId).not.toBe(readyMessages[1]?.payload?.instanceId);
  });

  it('does not overwrite an authoritative editor queue during startup', async () => {
    // SAFETY: The fixture provides the initial host state read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      queuedMessages: [],
      webviewContext: {
        viewId: 'editor-1',
        surface: 'editor',
        initialRoute: { type: 'session', sessionId: 'session-1' },
      },
    };
    window.localStorage.setItem(
      'varro.queuedMessages',
      JSON.stringify([{ id: 'stale', sessionId: 'session-1', text: 'Stale queue' }])
    );
    flushSolid();

    const { hookModule } = await loadModules();
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'queued-messages/update' })
      );
    } finally {
      dispose();
      flushSolid();
      window.localStorage.removeItem('varro.queuedMessages');
      flushSolid();
    }
  });

  it('sends session model migration values as structured-cloneable objects', async () => {
    // SAFETY: The fixture provides the initial host state read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      sessionModelMigrationPending: true,
      webviewContext: {
        viewId: 'sidebar',
        surface: 'sidebar',
        initialRoute: { type: 'new-session' },
      },
    };
    window.localStorage.setItem(
      'varro.sessionSelectedModels',
      JSON.stringify({
        'session-1': { providerID: 'openai', modelID: 'gpt-5.6', variant: 'high' },
      })
    );
    flushSolid();

    const { hookModule } = await loadModules();
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      const migration = bridgeMocks.postMessage.mock.calls
        .map(([message]) => message)
        .find((message) => message.type === 'session-models/migrate');
      expect(migration).toEqual({
        type: 'session-models/migrate',
        payload: {
          models: {
            'session-1': { providerID: 'openai', modelID: 'gpt-5.6', variant: 'high' },
          },
        },
      });
      expect(() => structuredClone(migration)).not.toThrow();
    } finally {
      dispose();
      flushSolid();
      window.localStorage.removeItem('varro.sessionSelectedModels');
      flushSolid();
    }
  });

  it('sends legacy permission modes through the set-if-absent migration message', async () => {
    // SAFETY: The fixture provides the initial host state read by the runtime.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      webviewContext: {
        viewId: 'sidebar',
        surface: 'sidebar',
        initialRoute: { type: 'new-session' },
      },
      sessionPermissionModes: { 'session-current': 'auto' },
    };
    window.localStorage.setItem(
      'varro.sessionPermissionModes',
      JSON.stringify({ 'session-current': 'full', 'session-legacy': 'edits' })
    );
    flushSolid();

    const { hookModule } = await loadModules();
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'permission-modes/migrate',
        payload: { modes: { 'session-legacy': 'default' } },
      });
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'permission-mode/update' })
      );
    } finally {
      dispose();
      flushSolid();
      window.localStorage.removeItem('varro.sessionPermissionModes');
      flushSolid();
    }
  });

  it('reconciles restored permissions during startup', async () => {
    const bridge = captureBridgeHandler();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);
    clientMocks.permissionList.mockResolvedValue([]);

    const { stateModule, hookModule } = await loadModules();
    flushSolid();
    stateModule.addPermission({
      id: 'perm-stale',
      type: 'bash',
      sessionID: 'session-1',
      messageID: 'message-1',
      title: 'Run command',
      metadata: {},
      time: { created: 1 },
    });
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();

      await waitFor(() => expect(clientMocks.permissionList).toHaveBeenCalledTimes(1));
      flushSolid();
      await waitFor(() => expect(stateModule.state.permissions).toEqual([]));
      flushSolid();
      expect(stateModule.connectionInitialized()).toBe(true);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each([
    ['ask', 'build'],
    ['plan', 'build'],
    ['custom', 'custom'],
  ])('starts with saved %s as %s', async (savedAgent, expectedAgent) => {
    const bridge = captureBridgeHandler();

    window.localStorage.setItem('varro.selectedAgent', JSON.stringify(savedAgent));
    flushSolid();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.agentList.mockResolvedValue([primaryAgent('build'), primaryAgent(savedAgent)]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();

      await waitFor(() => expect(stateModule.connectionInitialized()).toBe(true));
      flushSolid();
      expect(stateModule.state.selectedAgent).toBe(expectedAgent);
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('hydrates 429 retry status for listed sessions before any session is opened', async () => {
    const bridge = captureBridgeHandler();

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([session('session-1'), session('session-2')]);
    clientMocks.sessionStatus.mockResolvedValue({
      'session-1': {
        type: 'retry',
        attempt: 2,
        message: '429 usage limit reached',
        next: 8,
      },
      'session-2': { type: 'idle' },
    });
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();
      await waitFor(() => {
        expect(clientMocks.sessionStatus).toHaveBeenCalledTimes(1);
      });
      flushSolid();
      await waitFor(() => {
        expect(stateModule.state.sessionStatus['session-1']).toEqual({
          type: 'retry',
          attempt: 2,
          message: '429 usage limit reached',
          next: 8,
        });
        expect(stateModule.state.sessionUsageLimits['session-1']).toMatchObject({
          statusCode: 429,
          message: '429 usage limit reached',
          attempt: 2,
          sessionID: 'session-1',
        });
      });
      flushSolid();
      expect(clientMocks.sessionGet).not.toHaveBeenCalled();
      expect(clientMocks.sessionMessages).not.toHaveBeenCalled();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('retries startup after an initial connection failure', async () => {
    const bridge = captureBridgeHandler();

    clientMocks.health.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      healthy: true,
      version: '1.0.0',
    });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.sessionStatus.mockResolvedValue({});
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();
      await waitFor(() =>
        expect(stateModule.error()).toBe('Failed to connect to OpenCode server: offline')
      );
      flushSolid();
      // Initialization owns its final cleanup even after publishing the failure.
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSolid();
      expect(clientMocks.health).toHaveBeenCalledTimes(1);

      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();
      await waitFor(() => expect(clientMocks.health).toHaveBeenCalledTimes(2));
      flushSolid();
      await waitFor(() => expect(stateModule.connectionInitialized()).toBe(true));
      flushSolid();
      await waitFor(() => expect(stateModule.error()).toBeNull());
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('continues sessions interrupted by a server restart or extension reload', async () => {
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
    };

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([session('session-1')]);
    clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'idle' } });
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({ providers: [], default: {} });
    clientMocks.questionList.mockResolvedValue([]);
    clientMocks.sessionMessages.mockResolvedValue([{ info: userMessage('user-1'), parts: [] }]);
    clientMocks.sessionSendAsync.mockResolvedValue(undefined);
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));

    const { hookModule } = await loadModules();
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();

      await waitFor(() => {
        expect(clientMocks.sessionSendAsync).toHaveBeenCalledWith(
          'session-1',
          {
            agent: 'build',
            messageID: expect.stringMatching(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/),
            parts: [
              {
                type: 'text',
                text: 'Continue from where you were interrupted by the server restart or extension reload. Review the existing conversation, do not repeat completed work, and proceed with the next unfinished step.',
              },
            ],
          },
          { directory: '/repo', interruptedRecovery: true }
        );
      });
      flushSolid();
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('processes a recovery claim delivered before connection bootstrap before acknowledging it', async () => {
    const bridge = captureBridgeHandler();
    setupInterruptedRecoveryClientMocks();
    flushSolid();

    const { hookModule } = await loadModules();
    flushSolid();
    const dispose = mountUseOpenCode(hookModule);
    flushSolid();

    try {
      bridge.send({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 7, sessionIds: ['session-1'] },
      });
      flushSolid();
      expect(bridgeMocks.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'recovery/interrupted-sessions-ack' })
      );

      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();

      await waitFor(() => expect(clientMocks.sessionSendAsync).toHaveBeenCalledTimes(1));
      flushSolid();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions-ack',
        payload: { claimId: 7, consumedSessionIds: ['session-1'] },
      });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it('processes and acknowledges a recovery claim delivered after bootstrap', async () => {
    const bridge = captureBridgeHandler();
    setupInterruptedRecoveryClientMocks();
    flushSolid();

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      bridge.send({
        type: 'server/status',
        payload: { state: 'running', url: 'http://127.0.0.1:4096' },
      });
      flushSolid();
      await waitFor(() => expect(stateModule.connectionInitialized()).toBe(true));
      flushSolid();

      bridge.send({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 8, sessionIds: ['session-1'] },
      });
      flushSolid();

      await waitFor(() => expect(clientMocks.sessionSendAsync).toHaveBeenCalledTimes(1));
      flushSolid();
      expect(bridgeMocks.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions-ack',
        payload: { claimId: 8, consumedSessionIds: ['session-1'] },
      });
    } finally {
      dispose();
      flushSolid();
    }
  });

  it.each([
    { storedProvider: 'openai', metadataProvider: 'anthropic', polls: true },
    { storedProvider: 'anthropic', metadataProvider: 'openai', polls: false },
    { storedProvider: null, metadataProvider: 'openai', polls: true },
    { storedProvider: null, metadataProvider: null, polls: false },
  ])(
    'infers hidden background provider activity without using the composer: %j',
    async ({ storedProvider, metadataProvider, polls }) => {
      vi.useFakeTimers();
      const originalVisibility = document.visibilityState;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      clientMocks.providerLimit.mockResolvedValue(null);
      const { stateModule, dispose } = await loadAndMountUseOpenCode();
      try {
        await Promise.resolve();
        flushSolid();
        stateModule.setState(storePath('serverStatus', { state: 'running' }));
        flushSolid();
        stateModule.setState(storePath('providers', [gpt4oProvider()]));
        flushSolid();
        stateModule.setState(
          storePath('selectedModel', { providerID: 'openai', modelID: 'gpt-4o' })
        );
        flushSolid();
        const background = session('background');
        if (metadataProvider) background.model = { providerID: metadataProvider, id: 'old-model' };
        stateModule.setState(storePath('sessions', [background]));
        flushSolid();
        if (storedProvider) {
          stateModule.setState(
            storePath('sessionSelectedModels', 'background', {
              providerID: storedProvider,
              modelID: 'new-model',
            })
          );
          flushSolid();
        }
        flushSolid();
        stateModule.setState(storePath('sessionStatus', 'background', { type: 'busy' }));
        flushSolid();
        stateModule.setState(storePath('providersLoaded', true));
        flushSolid();
        await vi.advanceTimersByTimeAsync(20_000);
        flushSolid();
        const calls = clientMocks.providerLimit.mock.calls.length;
        expect(calls).toBe(polls ? 1 : 0);
        stateModule.setState(
          storePath('sessionStatus', 'background', {
            type: 'retry',
            attempt: 1,
            message: 'Retrying',
            next: 1000,
          })
        );
        flushSolid();
        await vi.advanceTimersByTimeAsync(10_000);
        flushSolid();
        expect(clientMocks.providerLimit).toHaveBeenCalledTimes(polls ? 2 : 0);
        if (polls) expect(clientMocks.providerLimit).toHaveBeenLastCalledWith('openai', 'gpt-4o');
      } finally {
        dispose();
        flushSolid();
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: originalVisibility,
        });
        vi.useRealTimers();
      }
    }
  );

  it('reveals an opened session with the quota polling read instead of asking twice', async () => {
    let resolveLimit!: (limit: ProviderLimitStatus) => void;
    clientMocks.providerLimit.mockReturnValue(
      new Promise<ProviderLimitStatus>((resolve) => {
        resolveLimit = resolve;
      })
    );
    clientMocks.sessionGet.mockResolvedValue(session('session-1'));
    clientMocks.sessionMessages.mockResolvedValue([{ info: userMessage('user-1'), parts: [] }]);
    clientMocks.sessionStatus.mockResolvedValue({ 'session-1': { type: 'idle' } });
    clientMocks.questionList.mockResolvedValue([]);
    vi.useFakeTimers();
    const { stateModule, hookModule, dispose } = await loadAndMountUseOpenCode();
    try {
      stateModule.setState(storePath('serverStatus', { state: 'running' }));
      stateModule.setState(storePath('providers', [gpt4oProvider()]));
      stateModule.setState(storePath('selectedModel', { providerID: 'openai', modelID: 'gpt-4o' }));
      stateModule.setState(storePath('providersLoaded', true));
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      expect(clientMocks.providerLimit).toHaveBeenCalledTimes(1);

      const selection = hookModule.selectSession('session-1');
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(stateModule.state.messages.map((message) => message.info.id)).toEqual(['user-1']);
      // The reveal keeps waiting on the polling read for its whole quota budget.
      await vi.advanceTimersByTimeAsync(STARTUP_REVEAL_BUDGET_MS - 1);
      flushSolid();
      expect(stateModule.state.messagesLoading).toBe(true);

      const limit: ProviderLimitStatus = {
        providerID: 'openai',
        modelID: 'gpt-4o',
        status: 'available',
        source: 'provider',
        checkedAt: 1,
        windows: [],
      };
      resolveLimit(limit);
      await selection;
      flushSolid();
      expect(stateModule.state.messagesLoading).toBe(false);
      expect(stateModule.state.providerLimits['openai:gpt-4o']).toEqual(limit);
      expect(clientMocks.providerLimit).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('refreshes provider limits after the webview becomes visible again', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({
      providers: [gpt4oProvider({ toolcall: true, vision: true })],
      default: { openai: 'gpt-4o' },
    });
    clientMocks.providerLimit.mockResolvedValue(null);
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await Promise.resolve();
      flushSolid();
      stateModule.setState(
        storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' })
      );
      flushSolid();
      stateModule.setState(
        storePath('providers', [gpt4oProvider({ toolcall: true, vision: true })])
      );
      flushSolid();
      stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
      flushSolid();
      stateModule.setState(storePath('providersLoaded', true));
      flushSolid();

      expect(clientMocks.providerLimit).not.toHaveBeenCalled();

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();

      expect(clientMocks.providerLimit).toHaveBeenCalledWith('openai', 'gpt-4o');
    } finally {
      dispose();
      flushSolid();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
      vi.useRealTimers();
    }
  });

  it('continues provider-limit refresh polling after an unsupported response', async () => {
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    clientMocks.health.mockResolvedValue({ healthy: true, version: '1.0.0' });
    clientMocks.sessionList.mockResolvedValue([]);
    clientMocks.agentList.mockResolvedValue([]);
    clientMocks.providerList.mockResolvedValue({
      providers: [gpt4oProvider({ toolcall: true, vision: true })],
      default: { openai: 'gpt-4o' },
    });
    clientMocks.providerLimit.mockResolvedValue({
      providerID: 'openai',
      modelID: 'gpt-4o',
      status: 'unsupported',
      source: 'provider',
      checkedAt: 1,
      note: 'Unsupported',
    });
    clientMocks.questionList.mockResolvedValue([]);

    const { stateModule, dispose } = await loadAndMountUseOpenCode();

    try {
      await Promise.resolve();
      flushSolid();
      stateModule.setState(
        storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' })
      );
      flushSolid();
      stateModule.setState(
        storePath('providers', [gpt4oProvider({ toolcall: true, vision: true })])
      );
      flushSolid();
      stateModule.setState(storePath('providerDefaults', { openai: 'gpt-4o' }));
      flushSolid();
      stateModule.setState(storePath('providersLoaded', true));
      flushSolid();

      await waitFor(() => {
        expect(clientMocks.providerLimit.mock.calls.length).toBeGreaterThan(0);
      });
      flushSolid();
      const callsBeforeVisibilityChange = clientMocks.providerLimit.mock.calls.length;

      stateModule.setState(
        storePath('providerLimits', {
          'openai:gpt-4o': {
            providerID: 'openai',
            modelID: 'gpt-4o',
            status: 'unsupported',
            source: 'provider',
            checkedAt: 1,
            note: 'Unsupported',
          },
        })
      );
      flushSolid();

      document.dispatchEvent(new Event('visibilitychange'));
      flushSolid();
      await Promise.resolve();
      flushSolid();

      await waitFor(() => {
        expect(clientMocks.providerLimit.mock.calls.length).toBeGreaterThan(
          callsBeforeVisibilityChange
        );
      });
      flushSolid();
    } finally {
      dispose();
      flushSolid();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
    }
  });
});
