import { createRoot, createSignal } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import {
  createSessionMessageSyncCoordinator,
  registerEventStreamRecoveryEffect,
  registerLoadingStatusPollEffect,
  registerProviderLimitRefreshEffect,
  registerVisibleRunningSessionSyncEffect,
} from './session/session-effects';
import { deferred } from '../test-fixtures';
import type { ProviderLimitStatus } from '../../shared/protocol';

describe('session effect helpers', () => {
  it.each([
    { working: true, interval: 120_000, calls: 3 },
    { working: false, interval: 120_000, calls: 0 },
    { working: true, interval: -1, calls: 0 },
    { working: false, interval: -1, calls: 0 },
  ])(
    'polls hidden providers only when busy and enabled: %j',
    async ({ working, interval, calls }) => {
      vi.useFakeTimers();
      const loadProviderLimit = vi.fn(async () => null);
      const dispose = createRoot((cleanup) => {
        registerProviderLimitRefreshEffect({
          getServerState: () => 'running',
          areProvidersLoaded: () => true,
          isDocumentVisible: () => false,
          isProviderWorking: () => working,
          getRequestScope: () => 0,
          getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
          getProviderLimit: () => null,
          loadProviderLimit,
          setProviderLimit: vi.fn(),
          getPollIntervalMs: () => interval,
          logError: vi.fn(),
        });
        return cleanup;
      });
      try {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(loadProviderLimit).toHaveBeenCalledTimes(calls);
      } finally {
        dispose();
        vi.useRealTimers();
      }
    }
  );

  it.each(['before completion', 'after completion', 'disabled'])(
    'preserves completion refresh across hiding, but not disabled polling: %s',
    async (hideWhen) => {
      vi.useFakeTimers();
      const [working, setWorking] = createSignal(true);
      const [visible, setVisible] = createSignal(true);
      const [interval, setInterval] = createSignal(120_000);
      const loadProviderLimit = vi.fn(async () => null);
      const dispose = createRoot((cleanup) => {
        registerProviderLimitRefreshEffect({
          getServerState: () => 'running',
          areProvidersLoaded: () => true,
          isDocumentVisible: visible,
          isProviderWorking: working,
          getRequestScope: () => 0,
          getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
          getProviderLimit: () => null,
          loadProviderLimit,
          setProviderLimit: vi.fn(),
          getPollIntervalMs: interval,
          logError: vi.fn(),
        });
        return cleanup;
      });
      try {
        await vi.advanceTimersByTimeAsync(20_000);
        if (hideWhen === 'before completion') setVisible(false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(loadProviderLimit).toHaveBeenCalledTimes(2);
        setWorking(false);
        await vi.advanceTimersByTimeAsync(0);
        setVisible(false);
        if (hideWhen === 'disabled') setInterval(-1);
        const callsAtCompletion = loadProviderLimit.mock.calls.length;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(loadProviderLimit).toHaveBeenCalledTimes(callsAtCompletion);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(loadProviderLimit).toHaveBeenCalledTimes(
          callsAtCompletion + (hideWhen === 'disabled' ? 0 : 1)
        );
        await vi.advanceTimersByTimeAsync(240_000);
        expect(loadProviderLimit).toHaveBeenCalledTimes(
          callsAtCompletion + (hideWhen === 'disabled' ? 0 : 1)
        );
      } finally {
        dispose();
        vi.useRealTimers();
      }
    }
  );

  it('keeps the polling cadence for equivalent targets and reconciles once after completion', async () => {
    vi.useFakeTimers();
    const [working, setWorking] = createSignal(true);
    const [selection, setSelection] = createSignal({ providerID: 'openai', modelID: 'gpt-4o' });
    const loadProviderLimit = vi.fn(async () => null);
    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: working,
        getRequestScope: () => 0,
        getActiveProviderSelection: selection,
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit: vi.fn(),
        getPollIntervalMs: () => 120_000,
        logError: vi.fn(),
      });
      return cleanup;
    });
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      setSelection({ providerID: 'openai', modelID: 'gpt-4o' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(loadProviderLimit).toHaveBeenCalledTimes(2);
      setWorking(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(loadProviderLimit).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(loadProviderLimit).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(loadProviderLimit).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(80_000);
      expect(loadProviderLimit).toHaveBeenCalledTimes(4);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('discards in-flight results and delayed refreshes when the workspace scope changes', async () => {
    vi.useFakeTimers();
    let scope = 0;
    const [working, setWorking] = createSignal(true);
    const pending = deferred<null>();
    const loadProviderLimit = vi.fn(() => pending.promise);
    const setProviderLimit = vi.fn();
    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: working,
        getRequestScope: () => scope,
        getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit,
        getPollIntervalMs: () => 120_000,
        logError: vi.fn(),
      });
      return cleanup;
    });
    try {
      await Promise.resolve();
      setWorking(false);
      await Promise.resolve();
      scope++;
      pending.resolve(null);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(setProviderLimit).not.toHaveBeenCalled();
      expect(loadProviderLimit).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('polls active session status while loading and visible', async () => {
    vi.useFakeTimers();
    const [loading] = createSignal(true);
    const [activeSessionId] = createSignal<string | null>('session-1');
    const [visible] = createSignal(true);
    const recheckSessionStatus = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerLoadingStatusPollEffect({
        isLoading: loading,
        getActiveSessionId: activeSessionId,
        isDocumentVisible: visible,
        getEventStreamState: () => 'degraded',
        recheckSessionStatus,
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(3000);
      expect(recheckSessionStatus).toHaveBeenCalledWith('session-1');
      expect(recheckSessionStatus).toHaveBeenCalledTimes(3);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('does not overlap loading status polls while a recheck is in flight', async () => {
    vi.useFakeTimers();
    const pendingRecheck = deferred<void>();
    const recheckSessionStatus = vi.fn(() => pendingRecheck.promise);

    const dispose = createRoot((cleanup) => {
      registerLoadingStatusPollEffect({
        isLoading: () => true,
        getActiveSessionId: () => 'session-1',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'degraded',
        recheckSessionStatus,
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(3_000);
      expect(recheckSessionStatus).toHaveBeenCalledTimes(1);

      pendingRecheck.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(999);
      expect(recheckSessionStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(recheckSessionStatus).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('backs off loading status polls while the event stream is healthy', async () => {
    vi.useFakeTimers();
    const recheckSessionStatus = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerLoadingStatusPollEffect({
        isLoading: () => true,
        getActiveSessionId: () => 'session-1',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'healthy',
        recheckSessionStatus,
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(3_999);
      expect(recheckSessionStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(recheckSessionStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(7_999);
      expect(recheckSessionStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(recheckSessionStatus).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('returns to frequent polling when the event stream degrades', async () => {
    vi.useFakeTimers();
    const [eventStreamState, setEventStreamState] = createSignal<'healthy' | 'degraded'>('healthy');
    const recheckSessionStatus = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerLoadingStatusPollEffect({
        isLoading: () => true,
        getActiveSessionId: () => 'session-1',
        isDocumentVisible: () => true,
        getEventStreamState: eventStreamState,
        recheckSessionStatus,
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(3_999);
      expect(recheckSessionStatus).not.toHaveBeenCalled();

      setEventStreamState('degraded');
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(999);
      expect(recheckSessionStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(recheckSessionStatus).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('reconciles visible running sessions and active messages', async () => {
    vi.useFakeTimers();
    const loadSessions = vi.fn(async () => {});
    const hydrateSessionStatuses = vi.fn(async () => {});
    const loadQuestions = vi.fn(async () => {});
    const loadPendingPermissions = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'degraded',
        getActiveSessionId: () => 'session-1',
        getSessionStatuses: () => ({ 'session-1': { type: 'busy' } }),
        loadSessions,
        hydrateSessionStatuses,
        loadQuestions,
        loadPendingPermissions,
        syncSessionMessages,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(4000);
      expect(hydrateSessionStatuses).toHaveBeenCalledTimes(1);
      expect(loadSessions).toHaveBeenCalledTimes(1);
      expect(loadQuestions).toHaveBeenCalledTimes(1);
      expect(loadPendingPermissions).toHaveBeenCalledTimes(1);
      expect(syncSessionMessages).toHaveBeenCalledWith('session-1');

      await vi.advanceTimersByTimeAsync(4000);
      expect(hydrateSessionStatuses).toHaveBeenCalledTimes(2);
      expect(loadSessions).toHaveBeenCalledTimes(2);
      expect(loadQuestions).toHaveBeenCalledTimes(2);
      expect(loadPendingPermissions).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('syncs inactive running session messages so stale spinners can settle', async () => {
    vi.useFakeTimers();
    const loadSessions = vi.fn(async () => {});
    const hydrateSessionStatuses = vi.fn(async () => {});
    const loadQuestions = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'degraded',
        getActiveSessionId: () => 'session-1',
        getSessionStatuses: () => ({
          'session-1': { type: 'busy' },
          'session-2': { type: 'busy' },
        }),
        loadSessions,
        hydrateSessionStatuses,
        loadQuestions,
        syncSessionMessages,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(4000);

      expect(syncSessionMessages).toHaveBeenNthCalledWith(1, 'session-1');
      expect(syncSessionMessages).toHaveBeenNthCalledWith(2, 'session-2');
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('does not restart running-session sync when running ids are unchanged', async () => {
    vi.useFakeTimers();
    const [statuses, setStatuses] = createSignal({ 'session-1': { type: 'busy' as const } });
    const loadSessions = vi.fn(async () => {});
    const hydrateSessionStatuses = vi.fn(async () => {});
    const loadQuestions = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'degraded',
        getActiveSessionId: () => 'session-1',
        getSessionStatuses: statuses,
        loadSessions,
        hydrateSessionStatuses,
        loadQuestions,
        syncSessionMessages,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(4000);
      expect(hydrateSessionStatuses).toHaveBeenCalledTimes(1);

      setStatuses({ 'session-1': { type: 'busy' } });
      await Promise.resolve();
      await Promise.resolve();

      expect(hydrateSessionStatuses).toHaveBeenCalledTimes(1);
      expect(loadSessions).toHaveBeenCalledTimes(1);
      expect(syncSessionMessages).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4000);

      expect(hydrateSessionStatuses).toHaveBeenCalledTimes(2);
      expect(loadSessions).toHaveBeenCalledTimes(2);
      expect(syncSessionMessages).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('uses a slower status-only safety poll when no session is marked running', async () => {
    vi.useFakeTimers();
    const loadSessions = vi.fn(async () => {});
    const hydrateSessionStatuses = vi.fn(async () => {});
    const loadQuestions = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'degraded',
        getActiveSessionId: () => 'session-1',
        getSessionStatuses: () => ({}),
        loadSessions,
        hydrateSessionStatuses,
        loadQuestions,
        syncSessionMessages,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(hydrateSessionStatuses).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(hydrateSessionStatuses).toHaveBeenCalledTimes(1);
      expect(loadSessions).not.toHaveBeenCalled();
      expect(loadQuestions).not.toHaveBeenCalled();
      expect(syncSessionMessages).not.toHaveBeenCalled();
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('fully reconciles when an idle status poll discovers a running session', async () => {
    vi.useFakeTimers();
    const [statuses, setStatuses] = createSignal<Record<string, { type: 'busy' }>>({});
    const loadSessions = vi.fn(async () => {});
    const hydrateSessionStatuses = vi.fn(async () => {
      setStatuses({ 'session-1': { type: 'busy' } });
    });
    const loadQuestions = vi.fn(async () => {});
    const loadPendingPermissions = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'degraded',
        getActiveSessionId: () => 'session-1',
        getSessionStatuses: statuses,
        loadSessions,
        hydrateSessionStatuses,
        loadQuestions,
        loadPendingPermissions,
        syncSessionMessages,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(10_000);

      expect(hydrateSessionStatuses).toHaveBeenCalledOnce();
      expect(loadSessions).toHaveBeenCalledOnce();
      expect(loadQuestions).toHaveBeenCalledOnce();
      expect(loadPendingPermissions).toHaveBeenCalledOnce();
      expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('polls state without refetching parent or child transcripts while the stream is healthy', async () => {
    vi.useFakeTimers();
    const hydrateSessionStatuses = vi.fn(async () => {});
    const loadSessions = vi.fn(async () => {});
    const loadQuestions = vi.fn(async () => {});
    const loadPendingPermissions = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'healthy',
        getActiveSessionId: () => 'parent-session',
        getSessionStatuses: () => ({
          'parent-session': { type: 'busy' },
          'child-session': { type: 'busy' },
        }),
        loadSessions,
        hydrateSessionStatuses,
        loadQuestions,
        loadPendingPermissions,
        syncSessionMessages,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(15_999);
      expect(hydrateSessionStatuses).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(hydrateSessionStatuses).toHaveBeenCalledTimes(1);
      expect(loadSessions).toHaveBeenCalledTimes(1);
      expect(loadQuestions).toHaveBeenCalledTimes(1);
      expect(loadPendingPermissions).toHaveBeenCalledTimes(1);
      expect(syncSessionMessages).not.toHaveBeenCalled();
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('recovers parent and child transcripts when a healthy status poll discovers missed work', async () => {
    vi.useFakeTimers();
    const [statuses, setStatuses] = createSignal<Record<string, { type: 'busy' }>>({});
    const syncSessionMessages = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'healthy',
        getActiveSessionId: () => 'parent-session',
        getSessionStatuses: statuses,
        loadSessions: vi.fn(async () => {}),
        hydrateSessionStatuses: vi.fn(async () => {
          setStatuses({
            'parent-session': { type: 'busy' },
            'child-session': { type: 'busy' },
          });
        }),
        loadQuestions: vi.fn(async () => {}),
        syncSessionMessages,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(60_000);

      expect(syncSessionMessages).toHaveBeenNthCalledWith(1, 'parent-session');
      expect(syncSessionMessages).toHaveBeenNthCalledWith(2, 'child-session');
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('syncs only a newly discovered child when its parent was already busy on a healthy stream', async () => {
    vi.useFakeTimers();
    const [statuses, setStatuses] = createSignal<Record<string, { type: 'busy' }>>({
      'parent-session': { type: 'busy' },
    });
    const syncSessionMessages = vi.fn(async () => {});
    let discoveredChild = false;

    const dispose = createRoot((cleanup) => {
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'healthy',
        getActiveSessionId: () => 'parent-session',
        getSessionStatuses: statuses,
        loadSessions: vi.fn(async () => {}),
        hydrateSessionStatuses: vi.fn(async () => {
          if (discoveredChild) return;
          discoveredChild = true;
          setStatuses({
            'parent-session': { type: 'busy' },
            'child-session': { type: 'busy' },
          });
        }),
        loadQuestions: vi.fn(async () => {}),
        syncSessionMessages,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(16_000);

      expect(syncSessionMessages).toHaveBeenCalledOnce();
      expect(syncSessionMessages).toHaveBeenCalledWith('child-session');

      await vi.advanceTimersByTimeAsync(16_000);
      expect(syncSessionMessages).toHaveBeenCalledOnce();
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('does not duplicate active message sync when loading and running polls share a cycle', async () => {
    vi.useFakeTimers();
    const loadMessages = vi.fn(async () => {});
    const messageSync = createSessionMessageSyncCoordinator(loadMessages);
    const recheckSessionStatus = vi.fn(async () => {
      if (Date.now() >= 4_000) await messageSync.syncIfStale('session-1');
    });

    const dispose = createRoot((cleanup) => {
      registerLoadingStatusPollEffect({
        isLoading: () => true,
        getActiveSessionId: () => 'session-1',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'degraded',
        recheckSessionStatus,
      });
      registerVisibleRunningSessionSyncEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        getEventStreamState: () => 'degraded',
        getActiveSessionId: () => 'session-1',
        getSessionStatuses: () => ({ 'session-1': { type: 'busy' } }),
        loadSessions: vi.fn(async () => {}),
        hydrateSessionStatuses: vi.fn(async () => {}),
        loadQuestions: vi.fn(async () => {}),
        syncSessionMessages: messageSync.syncIfStale,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await vi.advanceTimersByTimeAsync(4_000);

      expect(recheckSessionStatus).toHaveBeenCalledTimes(4);
      expect(loadMessages).toHaveBeenCalledTimes(1);
      expect(loadMessages).toHaveBeenCalledWith('session-1', []);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('attributes requested sync reasons to the request that runs', async () => {
    const loadMessages = vi.fn(async (_sessionId: string, _reasons: readonly string[]) => {});
    const messageSync = createSessionMessageSyncCoordinator(loadMessages, 60_000);

    messageSync.noteReason('session-1', 'event sequence gap');
    await messageSync.sync('session-1', 'visibility');
    expect(loadMessages).toHaveBeenLastCalledWith('session-1', [
      'event sequence gap',
      'visibility',
    ]);

    // A fresh poll is skipped, so its reason must not attach to a later request.
    await messageSync.syncIfStale('session-1', 'busy status poll');
    expect(loadMessages).toHaveBeenCalledTimes(1);
    await messageSync.sync('session-1', 'session error');
    expect(loadMessages).toHaveBeenLastCalledWith('session-1', ['session error']);
  });

  it('does not mark an unapplied message response as fresh', async () => {
    vi.useFakeTimers();
    const loadMessages = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const messageSync = createSessionMessageSyncCoordinator(loadMessages);

    try {
      await messageSync.syncIfStale('session-1');
      await messageSync.syncIfStale('session-1');

      expect(loadMessages).toHaveBeenCalledTimes(2);

      await messageSync.syncIfStale('session-1');
      expect(loadMessages).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts idle message-sync metadata after many unique sessions', async () => {
    const loadMessages = vi.fn(async () => {});
    const messageSync = createSessionMessageSyncCoordinator(loadMessages, 60_000);

    for (let index = 0; index <= 500; index += 1) {
      await messageSync.syncIfStale(`session-${index}`);
    }
    expect(loadMessages).toHaveBeenCalledTimes(501);

    await messageSync.syncIfStale('session-0');
    expect(loadMessages).toHaveBeenCalledTimes(502);
  });

  it('runs one trailing refresh before forced callers behind an active poll resolve', async () => {
    vi.useFakeTimers();
    const staleRequest = deferred<void>();
    const freshRequest = deferred<void>();
    const loadMessages = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(staleRequest.promise)
      .mockReturnValueOnce(freshRequest.promise);
    const messageSync = createSessionMessageSyncCoordinator(loadMessages);

    try {
      const poll = messageSync.syncIfStale('session-1');
      await Promise.resolve();
      expect(loadMessages).toHaveBeenCalledTimes(1);

      let forcedCallersSettled = false;
      const forced = Promise.all([
        messageSync.sync('session-1'),
        messageSync.sync('session-1'),
      ]).then(() => {
        forcedCallersSettled = true;
      });

      staleRequest.resolve();
      await poll;
      await Promise.resolve();
      await Promise.resolve();

      expect(loadMessages).toHaveBeenCalledTimes(2);
      expect(forcedCallersSettled).toBe(false);

      freshRequest.resolve();
      await forced;

      expect(loadMessages).toHaveBeenCalledTimes(2);
      expect(forcedCallersSettled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs one trailing refresh for forced callers arriving during an active forced sync', async () => {
    vi.useFakeTimers();
    const staleRequest = deferred<void>();
    const freshRequest = deferred<void>();
    const loadMessages = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(staleRequest.promise)
      .mockReturnValueOnce(freshRequest.promise);
    const messageSync = createSessionMessageSyncCoordinator(loadMessages);

    try {
      const firstForced = messageSync.sync('session-1');
      await Promise.resolve();
      expect(loadMessages).toHaveBeenCalledTimes(1);

      let trailingCallersSettled = false;
      const trailingForced = Promise.all([
        messageSync.sync('session-1'),
        messageSync.sync('session-1'),
      ]).then(() => {
        trailingCallersSettled = true;
      });

      staleRequest.resolve();
      await firstForced;
      await Promise.resolve();
      await Promise.resolve();

      expect(loadMessages).toHaveBeenCalledTimes(2);
      expect(trailingCallersSettled).toBe(false);

      freshRequest.resolve();
      await trailingForced;

      expect(loadMessages).toHaveBeenCalledTimes(2);
      expect(trailingCallersSettled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks active session status when the event stream recovers from degraded while loading', async () => {
    const [eventStreamState, setEventStreamState] = createSignal<
      'healthy' | 'degraded' | undefined
    >('healthy');
    const recheckSessionStatus = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerEventStreamRecoveryEffect({
        getEventStreamState: eventStreamState,
        isLoading: () => true,
        getActiveSessionId: () => 'session-1',
        recheckSessionStatus,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      setEventStreamState('degraded');
      await Promise.resolve();
      expect(recheckSessionStatus).not.toHaveBeenCalled();

      setEventStreamState('healthy');
      await Promise.resolve();

      expect(recheckSessionStatus).toHaveBeenCalledWith('session-1');
    } finally {
      dispose();
    }
  });

  it('does not recheck when the event stream recovers but no session is loading', async () => {
    const [eventStreamState, setEventStreamState] = createSignal<
      'healthy' | 'degraded' | undefined
    >('degraded');
    const recheckSessionStatus = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerEventStreamRecoveryEffect({
        getEventStreamState: eventStreamState,
        isLoading: () => false,
        getActiveSessionId: () => 'session-1',
        recheckSessionStatus,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      setEventStreamState('healthy');
      await Promise.resolve();

      expect(recheckSessionStatus).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('refreshes provider limits immediately and skips unsupported models', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    const loadProviderLimit = vi.fn(async () => null);
    const setProviderLimit = vi.fn();

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => false,
        getRequestScope: () => 0,
        getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit,
        getPollIntervalMs: () => 120_000,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(loadProviderLimit).toHaveBeenCalledWith('openai', 'gpt-4o');
      expect(setProviderLimit).toHaveBeenCalledWith('openai', 'gpt-4o', null);
    } finally {
      dispose();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
      vi.useRealTimers();
    }
  });

  it('retargets provider-limit polling after a model switch', async () => {
    const [selection, setSelection] = createSignal({
      providerID: 'varro-claude',
      modelID: 'sonnet',
    });
    const loadProviderLimit = vi.fn(async () => null);

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => false,
        getRequestScope: () => 0,
        getActiveProviderSelection: selection,
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit: vi.fn(),
        getPollIntervalMs: () => 120_000,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      expect(loadProviderLimit).toHaveBeenLastCalledWith('varro-claude', 'sonnet');

      setSelection({ providerID: 'varro-claude', modelID: 'opus' });
      await Promise.resolve();
      expect(loadProviderLimit).toHaveBeenLastCalledWith('varro-claude', 'opus');
      expect(loadProviderLimit).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
    }
  });

  it('refreshes provider limits even when the current model was previously unsupported', async () => {
    const loadProviderLimit = vi.fn(async () => null);

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => false,
        getRequestScope: () => 0,
        getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        getProviderLimit: () => ({
          providerID: 'openai',
          modelID: 'gpt-4o',
          status: 'unsupported',
          source: 'provider',
          checkedAt: 1,
          note: 'Unsupported',
        }),
        loadProviderLimit,
        setProviderLimit: vi.fn(),
        getPollIntervalMs: () => 120_000,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      expect(loadProviderLimit).toHaveBeenCalledWith('openai', 'gpt-4o');
    } finally {
      dispose();
    }
  });

  it('keeps polling provider limits after an unsupported result', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    const loadProviderLimit = vi.fn(async () => ({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4',
      status: 'unsupported' as const,
      source: 'provider' as const,
      checkedAt: 1,
      note: 'Temporary unsupported state',
    }));
    let currentLimit: {
      providerID: string;
      modelID: string;
      status: 'unsupported';
      source: 'provider';
      checkedAt: number;
      note: string;
    } | null = null;
    const setProviderLimit = vi.fn((_, __, limit) => {
      currentLimit = limit;
    });

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => false,
        getRequestScope: () => 0,
        getActiveProviderSelection: () => ({ providerID: 'anthropic', modelID: 'claude-sonnet-4' }),
        getProviderLimit: () => currentLimit,
        loadProviderLimit,
        setProviderLimit,
        getPollIntervalMs: () => 30_000,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(loadProviderLimit).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(loadProviderLimit).toHaveBeenCalledTimes(2);
      expect(setProviderLimit).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
      vi.useRealTimers();
    }
  });

  it('refreshes provider limits for the active Ralph model when it differs from the composer model', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    const loadProviderLimit = vi.fn(async () => null);
    const setProviderLimit = vi.fn();

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => false,
        getRequestScope: () => 0,
        getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-5' }),
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit,
        getPollIntervalMs: () => 120_000,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(loadProviderLimit).toHaveBeenCalledWith('openai', 'gpt-5');
      expect(setProviderLimit).toHaveBeenCalledWith('openai', 'gpt-5', null);
    } finally {
      dispose();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
      vi.useRealTimers();
    }
  });

  it('uses the configured provider-limit refresh interval', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    const loadProviderLimit = vi.fn(async () => null);

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => false,
        getRequestScope: () => 0,
        getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit: vi.fn(),
        getPollIntervalMs: () => 30_000,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      await Promise.resolve();
      loadProviderLimit.mockClear();

      vi.advanceTimersByTime(29_999);
      expect(loadProviderLimit).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(loadProviderLimit).toHaveBeenCalledWith('openai', 'gpt-4o');
    } finally {
      dispose();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
      vi.useRealTimers();
    }
  });

  it('does not refresh provider limits when polling is disabled', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    const loadProviderLimit = vi.fn(async () => null);

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => false,
        getRequestScope: () => 0,
        getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit: vi.fn(),
        getPollIntervalMs: () => -1,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(300_000);
      expect(loadProviderLimit).not.toHaveBeenCalled();
    } finally {
      dispose();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
      vi.useRealTimers();
    }
  });

  it('polls provider limits more often while sessions are active on the default interval', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    const loadProviderLimit = vi.fn(async () => null);

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => true,
        getRequestScope: () => 0,
        getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit: vi.fn(),
        getPollIntervalMs: () => 120_000,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      await Promise.resolve();
      loadProviderLimit.mockClear();

      vi.advanceTimersByTime(29_999);
      expect(loadProviderLimit).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(loadProviderLimit).toHaveBeenCalledWith('openai', 'gpt-4o');
    } finally {
      dispose();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
      vi.useRealTimers();
    }
  });

  it.each([
    { retryInMs: 15_000, expectedDelayMs: 30_000 },
    { retryInMs: 60_000, expectedDelayMs: 60_000 },
  ])(
    'retries a failed idle quota poll before the next tick: %j',
    async ({ retryInMs, expectedDelayMs }) => {
      vi.useFakeTimers();
      const failure = (): ProviderLimitStatus => ({
        providerID: 'zai',
        modelID: 'glm-5.3',
        status: 'error',
        source: 'provider',
        checkedAt: Date.now(),
        retryAt: Date.now() + retryInMs,
        note: 'Failed to poll the Z.ai quota endpoint',
      });
      const recovered: ProviderLimitStatus = {
        providerID: 'zai',
        modelID: 'glm-5.3',
        status: 'available',
        source: 'provider',
        checkedAt: Date.now(),
        windows: [],
      };
      const loadProviderLimit = vi
        .fn<() => Promise<ProviderLimitStatus>>()
        .mockResolvedValue(recovered)
        .mockResolvedValueOnce(failure());
      const setProviderLimit = vi.fn();
      const dispose = createRoot((cleanup) => {
        registerProviderLimitRefreshEffect({
          getServerState: () => 'running',
          areProvidersLoaded: () => true,
          isDocumentVisible: () => true,
          isProviderWorking: () => false,
          getRequestScope: () => 0,
          getActiveProviderSelection: () => ({ providerID: 'zai', modelID: 'glm-5.3' }),
          getProviderLimit: () => null,
          loadProviderLimit,
          setProviderLimit,
          getPollIntervalMs: () => 120_000,
          logError: vi.fn(),
        });
        return cleanup;
      });
      try {
        await vi.advanceTimersByTimeAsync(expectedDelayMs - 1);
        expect(loadProviderLimit).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(loadProviderLimit).toHaveBeenCalledTimes(2);
        expect(setProviderLimit).toHaveBeenLastCalledWith('zai', 'glm-5.3', recovered);
        // A successful poll returns to the normal interval.
        await vi.advanceTimersByTimeAsync(120_000 - expectedDelayMs - 1);
        expect(loadProviderLimit).toHaveBeenCalledTimes(2);
      } finally {
        dispose();
        vi.useRealTimers();
      }
    }
  );

  it('keeps a custom provider-limit refresh interval even while sessions are active', async () => {
    vi.useFakeTimers();
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    const loadProviderLimit = vi.fn(async () => null);

    const dispose = createRoot((cleanup) => {
      registerProviderLimitRefreshEffect({
        getServerState: () => 'running',
        areProvidersLoaded: () => true,
        isDocumentVisible: () => true,
        isProviderWorking: () => true,
        getRequestScope: () => 0,
        getActiveProviderSelection: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        getProviderLimit: () => null,
        loadProviderLimit,
        setProviderLimit: vi.fn(),
        getPollIntervalMs: () => 45_000,
        logError: vi.fn(),
      });
      return cleanup;
    });

    try {
      await Promise.resolve();
      await Promise.resolve();
      loadProviderLimit.mockClear();

      vi.advanceTimersByTime(44_999);
      expect(loadProviderLimit).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(loadProviderLimit).toHaveBeenCalledWith('openai', 'gpt-4o');
    } finally {
      dispose();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: originalVisibility,
      });
      vi.useRealTimers();
    }
  });
});
