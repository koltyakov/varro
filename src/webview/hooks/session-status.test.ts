import { flush as flushSolid } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import { setState, state } from '../lib/state';
import type { AssistantMessage, Message, MessageEntry, SessionStatus } from '../types';

const { setSessionUsageLimitState, startLoading, stopLoading } = vi.hoisted(() => ({
  setSessionUsageLimitState: vi.fn(),
  startLoading: vi.fn(),
  stopLoading: vi.fn(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise session-status integration with the state module. */
vi.mock(import('../lib/state'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    setSessionUsageLimit: setSessionUsageLimitState,
    startLoading,
    stopLoading,
  };
});

function completedAssistantMessage(): AssistantMessage {
  return {
    id: 'assistant-1',
    sessionID: 'session-1',
    role: 'assistant',
    time: { created: 1, completed: 2 },
    parentID: 'user-1',
    modelID: 'gpt-4o',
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
  };
}

function userMessage(): Message {
  return {
    id: 'user-1',
    sessionID: 'session-1',
    role: 'user',
    time: { created: 1 },
    agent: 'build',
    model: { providerID: 'openai', modelID: 'gpt-4o' },
  };
}

import {
  applyUsageLimitNoticeWithDependencies,
  clearPendingAbortTreeWithDependencies,
  clearPendingAbortWithDependencies,
  clearUsageLimitOnResumedProgressWithDependencies,
  hasPendingAbortWithDependencies,
  markPendingAbortTreeWithDependencies,
  markPendingAbortWithDependencies,
  recheckSessionStatusWithDependencies,
  SessionStatusOperations,
  shouldIgnorePendingAbortStatusWithDependencies,
  updateUsageLimitStateWithDependencies,
} from './session/session-status';
import { captureSessionStatusSnapshotTime } from '../lib/stores/session-store';

type RecheckDependencies = Parameters<typeof recheckSessionStatusWithDependencies>[0];

function recheckDeps(
  overrides: Partial<RecheckDependencies> & Pick<RecheckDependencies, 'loadSessionStatuses'>
): RecheckDependencies {
  return {
    isDocumentVisible: () => true,
    shouldIgnorePendingAbortStatus: () => false,
    hasPendingAbort: () => false,
    updateUsageLimitState: vi.fn(),
    clearPendingAbort: vi.fn(),
    stopLoading: vi.fn(),
    setSessionStatuses: vi.fn(),
    shouldResyncSessionAfterIdle: () => false,
    syncSession: vi.fn(async () => {}),
    syncSessionMessages: vi.fn(async () => {}),
    startLoading: vi.fn(),
    isActiveSession: () => true,
    logError: vi.fn(),
    ...overrides,
  };
}

type StatusDependencies = ConstructorParameters<typeof SessionStatusOperations>[0];

function statusOperations(overrides: Partial<StatusDependencies>) {
  return new SessionStatusOperations({
    pendingAbortRetryAttempts: new Map(),
    deriveUsageLimitNoticeContext: () => null,
    refreshProviderLimit: async () => {},
    isDocumentVisible: () => true,
    shouldResyncSessionAfterIdle: () => true,
    syncSession: async () => {},
    syncSessionMessages: async () => {},
    restartSessionMessages: async () => {},
    loadSessionStatuses: async () => ({}),
    loadFreshSessionStatusSnapshot: vi.fn(),
    loadSeparateSessionStatusSnapshot: vi.fn(),
    isActiveSession: () => true,
    logError: vi.fn(),
    ...overrides,
  });
}

describe('session status helpers', () => {
  it('tracks pending abort retries and clears them', () => {
    const pendingAbortRetryAttempts = new Map<string, number | null>();
    const deps = {
      pendingAbortRetryAttempts,
      getSessionStatus: (sessionId: string): SessionStatus | undefined =>
        sessionId === 'session-1'
          ? { type: 'retry', attempt: 2, message: '429 usage limit reached', next: 3 }
          : { type: 'busy' },
    };

    markPendingAbortWithDependencies(deps, 'session-1');
    flushSolid();
    markPendingAbortTreeWithDependencies(deps, ['session-2']);
    flushSolid();

    expect(hasPendingAbortWithDependencies({ pendingAbortRetryAttempts }, 'session-1')).toBe(true);
    expect(hasPendingAbortWithDependencies({ pendingAbortRetryAttempts }, 'session-2')).toBe(true);
    expect(pendingAbortRetryAttempts.get('session-1')).toBe(2);
    expect(pendingAbortRetryAttempts.get('session-2')).toBeNull();

    clearPendingAbortWithDependencies({ pendingAbortRetryAttempts }, 'session-1');
    flushSolid();
    clearPendingAbortTreeWithDependencies({ pendingAbortRetryAttempts }, ['session-2']);
    flushSolid();

    expect(pendingAbortRetryAttempts.size).toBe(0);
  });

  it('ignores stale busy and retry statuses after abort', () => {
    const pendingAbortRetryAttempts = new Map<string, number | null>([['session-1', 2]]);

    expect(
      shouldIgnorePendingAbortStatusWithDependencies({ pendingAbortRetryAttempts }, 'session-1', {
        type: 'busy',
      })
    ).toBe(true);
    expect(
      shouldIgnorePendingAbortStatusWithDependencies({ pendingAbortRetryAttempts }, 'session-1', {
        type: 'retry',
        attempt: 3,
        message: 'retry',
        next: 8,
      })
    ).toBe(true);
    expect(
      shouldIgnorePendingAbortStatusWithDependencies({ pendingAbortRetryAttempts }, 'session-1', {
        type: 'retry',
        attempt: 1,
        message: 'retry',
        next: 5,
      })
    ).toBe(false);
    expect(
      shouldIgnorePendingAbortStatusWithDependencies({ pendingAbortRetryAttempts }, 'session-1', {
        type: 'idle',
      })
    ).toBe(false);
  });

  it('clears resumed usage-limit notices unless the message-origin limit should persist', () => {
    const setSessionUsageLimit = vi.fn();

    clearUsageLimitOnResumedProgressWithDependencies(
      {
        getSessionUsageLimit: () => ({
          source: 'status',
          statusCode: 429,
          message: '429 usage limit reached',
          unit: 'messages',
          retryAt: 1,
          attempt: 2,
        }),
        setSessionUsageLimit,
      },
      'session-1',
      { type: 'busy' }
    );
    flushSolid();

    expect(setSessionUsageLimit).toHaveBeenCalledWith('session-1', null);

    setSessionUsageLimit.mockClear();

    clearUsageLimitOnResumedProgressWithDependencies(
      {
        getSessionUsageLimit: () => ({
          source: 'message',
          statusCode: 429,
          message: '429 usage limit reached',
          unit: 'messages',
          retryAt: 1,
          attempt: 2,
        }),
        setSessionUsageLimit,
      },
      'session-1',
      { type: 'busy' }
    );
    flushSolid();

    expect(setSessionUsageLimit).not.toHaveBeenCalled();
  });

  it('records usage-limit notices and refreshes provider limits when context is present', () => {
    const setSessionUsageLimit = vi.fn();
    const refreshProviderLimit = vi.fn(async () => {});

    applyUsageLimitNoticeWithDependencies(
      {
        setSessionUsageLimit,
        refreshProviderLimit,
      },
      'session-1',
      {
        source: 'status',
        statusCode: 429,
        message: '429 usage limit reached',
        unit: 'messages',
        retryAt: 1,
        attempt: 2,
        providerID: 'openai',
        modelID: 'gpt-4o',
      }
    );
    flushSolid();

    expect(setSessionUsageLimit).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        sessionID: 'session-1',
        providerID: 'openai',
        modelID: 'gpt-4o',
      })
    );
    expect(refreshProviderLimit).toHaveBeenCalledWith('openai', 'gpt-4o');
  });

  it('derives usage-limit context from the selected provider when status notices omit it', () => {
    const applyUsageLimitNotice = vi.fn();

    updateUsageLimitStateWithDependencies(
      {
        deriveUsageLimitNoticeContext: () => ({ providerID: 'anthropic', modelID: 'claude' }),
        applyUsageLimitNotice,
      },
      'session-1',
      {
        type: 'retry',
        attempt: 2,
        message: '429 usage limit reached',
        next: 8,
      },
      []
    );
    flushSolid();

    expect(applyUsageLimitNotice).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        providerID: 'anthropic',
        modelID: 'claude',
        statusCode: 429,
        attempt: 2,
      }),
      { preserveExistingOnNull: false }
    );
  });

  it.each(['MessageAbortedError', 'APIError'])(
    'clears a cached idle limit when the latest assistant has a non-limit %s',
    (name) => {
      const setSessionUsageLimit = vi.fn();
      updateUsageLimitStateWithDependencies(
        {
          deriveUsageLimitNoticeContext: () => null,
          applyUsageLimitNotice: (sessionId, notice, options) =>
            applyUsageLimitNoticeWithDependencies(
              { setSessionUsageLimit, refreshProviderLimit: vi.fn(async () => {}) },
              sessionId,
              notice,
              options
            ),
        },
        'session-1',
        { type: 'idle' },
        [
          {
            info: {
              ...completedAssistantMessage(),
              error: { name, data: { message: 'Connection closed' } },
            },
            parts: [],
          },
        ]
      );
      flushSolid();

      expect(setSessionUsageLimit).toHaveBeenCalledWith('session-1', null);
    }
  );

  it('preserves cached idle limits when no authoritative session messages were loaded', () => {
    const applyUsageLimitNotice = vi.fn();
    updateUsageLimitStateWithDependencies(
      { deriveUsageLimitNoticeContext: () => null, applyUsageLimitNotice },
      'session-1',
      { type: 'idle' },
      []
    );
    flushSolid();

    expect(applyUsageLimitNotice).toHaveBeenCalledWith('session-1', null, {
      preserveExistingOnNull: true,
    });
  });

  it('preserves an idle limit received before the current assistant message is loaded', () => {
    const applyUsageLimitNotice = vi.fn();
    updateUsageLimitStateWithDependencies(
      { deriveUsageLimitNoticeContext: () => null, applyUsageLimitNotice },
      'session-1',
      { type: 'idle' },
      [
        { info: completedAssistantMessage(), parts: [] },
        { info: { ...userMessage(), id: 'user-2', time: { created: 3 } }, parts: [] },
      ]
    );
    flushSolid();

    expect(applyUsageLimitNotice).toHaveBeenCalledWith('session-1', null, {
      preserveExistingOnNull: true,
    });
  });

  it('rechecks status by resyncing idle sessions and starting loading for busy ones', async () => {
    const updateUsageLimitState = vi.fn();
    const clearPendingAbort = vi.fn();
    const stopLoadingSpy = vi.fn();
    const setSessionStatuses = vi.fn();
    const syncSession = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});
    const startLoadingSpy = vi.fn();
    const logError = vi.fn();

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'idle' } }),
        updateUsageLimitState,
        clearPendingAbort,
        stopLoading: stopLoadingSpy,
        setSessionStatuses,
        shouldResyncSessionAfterIdle: () => true,
        syncSession,
        syncSessionMessages,
        startLoading: startLoadingSpy,
        logError,
      }),
      'session-1'
    );
    flushSolid();

    expect(updateUsageLimitState).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(setSessionStatuses).toHaveBeenCalledWith(
      { 'session-1': { type: 'idle' } },
      { snapshotStartedAt: expect.any(Number) }
    );
    expect(clearPendingAbort).toHaveBeenCalledWith('session-1');
    expect(stopLoadingSpy).toHaveBeenCalledTimes(1);
    expect(syncSession).toHaveBeenCalledWith('session-1');
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(startLoadingSpy).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();

    updateUsageLimitState.mockClear();
    clearPendingAbort.mockClear();
    stopLoadingSpy.mockClear();
    setSessionStatuses.mockClear();
    syncSession.mockClear();
    syncSessionMessages.mockClear();
    startLoadingSpy.mockClear();

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({
          'session-1': { type: 'retry', attempt: 1, message: 'retry', next: 3 },
        }),
        updateUsageLimitState,
        clearPendingAbort,
        stopLoading: stopLoadingSpy,
        setSessionStatuses,
        shouldResyncSessionAfterIdle: () => true,
        syncSession,
        syncSessionMessages,
        startLoading: startLoadingSpy,
        logError,
      }),
      'session-1'
    );
    flushSolid();

    expect(updateUsageLimitState).toHaveBeenCalledWith('session-1', {
      type: 'retry',
      attempt: 1,
      message: 'retry',
      next: 3,
    });
    expect(startLoadingSpy).toHaveBeenCalledTimes(1);
    expect(stopLoadingSpy).not.toHaveBeenCalled();
  });

  it('logs errors and skips work when the document is hidden', async () => {
    const logError = vi.fn();
    const loadSessionStatuses = vi.fn(async () => {
      throw new Error('offline');
    });

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        isDocumentVisible: () => false,
        loadSessionStatuses,
        logError,
      }),
      'session-1'
    );
    flushSolid();

    expect(loadSessionStatuses).not.toHaveBeenCalled();

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses,
        logError,
      }),
      'session-1'
    );
    flushSolid();

    expect(logError).toHaveBeenCalledWith('recheckSessionStatus', expect.any(Error));
  });

  it.each([
    ['a running session', 'running', { status: 'busy' }],
    ['an idle session with its messages', 'idle', { status: 'idle' }],
    ['an idle session whose messages did not load', 'failed', { status: 'idle', syncFails: true }],
    ['a failed status request', 'failed', { status: 'busy', requestFails: true }],
    ['a hidden document', 'failed', { status: 'busy', hidden: true }],
  ] as const)('reports what a recheck established for %s', async (_, checked, options) => {
    const fails = (key: string) => key in options;
    await expect(
      recheckSessionStatusWithDependencies(
        recheckDeps({
          isDocumentVisible: () => !fails('hidden'),
          loadSessionStatuses: async () => {
            if (fails('requestFails')) throw new Error('offline');
            return { 'session-1': { type: options.status } };
          },
          shouldResyncSessionAfterIdle: () => true,
          syncSessionMessages: async () => {
            if (fails('syncFails')) throw new Error('offline');
          },
        }),
        'session-1'
      )
    ).resolves.toEqual({ state: checked });
    flushSolid();
  });

  it('creates bound session-status operations from shared state dependencies', async () => {
    const pendingAbortRetryAttempts = new Map<string, number | null>();
    const refreshProviderLimit = vi.fn(async () => {});
    const syncSession = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});
    const onSessionSettled = vi.fn();

    setState((draft) => {
      draft.sessionStatus['session-1'] = {
        type: 'retry',
        attempt: 2,
        message: '429 usage limit reached',
        next: 8,
      };
      draft.sessionUsageLimits['session-1'] = {
        source: 'status',
        statusCode: 429,
        message: '429 usage limit reached',
        unit: 'messages',
        retryAt: 1,
        attempt: 2,
      };
    });
    flushSolid();

    const operations = new SessionStatusOperations({
      pendingAbortRetryAttempts,
      deriveUsageLimitNoticeContext: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
      refreshProviderLimit,
      isDocumentVisible: () => true,
      shouldResyncSessionAfterIdle: () => true,
      syncSession,
      syncSessionMessages,
      restartSessionMessages: syncSessionMessages,
      loadSessionStatuses: async () => ({ 'session-1': { type: 'idle' } }),
      loadFreshSessionStatusSnapshot: vi.fn(),
      loadSeparateSessionStatusSnapshot: vi.fn(),
      isActiveSession: () => true,
      onSessionSettled,
      logError: vi.fn(),
    });

    operations.markPendingAbortTree(['session-1']);
    expect(pendingAbortRetryAttempts.get('session-1')).toBe(2);

    operations.setSessionStatusEntry('session-1', { type: 'idle' });
    flushSolid();
    expect(state.sessionStatus['session-1']).toEqual({ type: 'idle' });
    expect(onSessionSettled).toHaveBeenCalledWith('session-1');

    operations.setSessionStatusEntry('session-1', { type: 'busy' });
    flushSolid();
    expect(state.sessionStatus['session-1']).toEqual({ type: 'busy' });

    operations.clearUsageLimitOnResumedProgress('session-1', { type: 'busy' });
    flushSolid();
    expect(setSessionUsageLimitState).toHaveBeenCalledWith('session-1', null);

    setSessionUsageLimitState.mockClear();
    stopLoading.mockClear();

    await operations.recheckSessionStatus('session-1');
    flushSolid();

    expect(stopLoading).toHaveBeenCalledTimes(1);
    expect(syncSession).toHaveBeenCalledWith('session-1');
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it.each<{ server: 'busy' | 'idle'; event?: 'busy' | 'idle'; running: boolean }>([
    { server: 'busy', running: true },
    { server: 'idle', running: false },
    // An event that arrives during the read is newer than the result.
    { server: 'idle', event: 'busy', running: true },
    { server: 'busy', event: 'idle', running: false },
  ])(
    'reports a run from the server or a newer event: $server, $event',
    async ({ server, event, running }) => {
      const operations = statusOperations({
        loadFreshSessionStatusSnapshot: async () => {
          const startedAt = captureSessionStatusSnapshotTime();
          if (event) operations.setSessionStatusEntry('session-1', { type: event });
          flushSolid();
          return { statuses: { 'session-1': { type: server } }, startedAt };
        },
      });
      // The failed send left this behind.
      operations.setSessionStatusEntry('session-1', { type: 'busy' });
      flushSolid();

      await expect(operations.isSessionRunning('session-1')).resolves.toBe(running);
    }
  );

  it('reports no run when the server cannot be asked', async () => {
    const logError = vi.fn();
    const error = new Error('offline');
    const operations = statusOperations({
      loadFreshSessionStatusSnapshot: async () => {
        throw error;
      },
      logError,
    });

    await expect(operations.isSessionRunning('session-1')).resolves.toBe(false);
    expect(logError).toHaveBeenCalledWith('isSessionRunning', error);
  });

  it('does not toggle loading for stale inactive-session rechecks', async () => {
    const stopLoadingSpy = vi.fn();
    const startLoadingSpy = vi.fn();
    const syncSession = vi.fn(async () => {});
    const syncSessionMessages = vi.fn(async () => {});

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'idle' } }),
        stopLoading: stopLoadingSpy,
        syncSession,
        syncSessionMessages,
        startLoading: startLoadingSpy,
        isActiveSession: () => false,
      }),
      'session-1'
    );
    flushSolid();

    expect(stopLoadingSpy).not.toHaveBeenCalled();
    expect(startLoadingSpy).not.toHaveBeenCalled();
    expect(syncSession).toHaveBeenCalledWith('session-1');
    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('keeps active loading when an idle recheck still has an unsettled latest turn', async () => {
    const stopLoadingSpy = vi.fn();
    const startLoadingSpy = vi.fn();
    const messages = [{ info: userMessage(), parts: [] }];

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'idle' } }),
        stopLoading: stopLoadingSpy,
        shouldResyncSessionAfterIdle: () => true,
        startLoading: startLoadingSpy,
        getMessages: () => messages,
      }),
      'session-1'
    );
    flushSolid();

    expect(startLoadingSpy).toHaveBeenCalledTimes(1);
    expect(stopLoadingSpy).not.toHaveBeenCalled();
  });

  it.each(['running', 'completed', 'failed'] as const)(
    'reconciles idle after %s manual compaction without treating it as a user prompt',
    async (status) => {
      const stopLoadingSpy = vi.fn();
      const startLoadingSpy = vi.fn();
      const messages: MessageEntry[] = [
        { info: completedAssistantMessage(), parts: [] },
        {
          info: { ...userMessage(), id: 'compaction-message', time: { created: 3 } },
          parts: [
            {
              id: 'compaction-part',
              messageID: 'compaction-message',
              sessionID: 'session-1',
              type: 'compaction',
              auto: false,
              status,
            },
          ],
        },
      ];
      await recheckSessionStatusWithDependencies(
        recheckDeps({
          loadSessionStatuses: async () => ({ 'session-1': { type: 'idle' } }),
          stopLoading: stopLoadingSpy,
          shouldResyncSessionAfterIdle: () => true,
          startLoading: startLoadingSpy,
          loadingStartedAt: () => 3,
          getMessages: () => messages,
        }),
        'session-1'
      );
      flushSolid();
      expect(startLoadingSpy).toHaveBeenCalledTimes(status === 'running' ? 1 : 0);
      expect(stopLoadingSpy).toHaveBeenCalledTimes(status === 'running' ? 0 : 1);
    }
  );

  it('keeps active loading when an idle recheck only sees the previous completed reply', async () => {
    const stopLoadingSpy = vi.fn();
    const startLoadingSpy = vi.fn();
    const messages = [{ info: completedAssistantMessage(), parts: [] }];

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'idle' } }),
        stopLoading: stopLoadingSpy,
        shouldResyncSessionAfterIdle: () => true,
        startLoading: startLoadingSpy,
        loadingStartedAt: () => 3,
        getMessages: () => messages,
      }),
      'session-1'
    );
    flushSolid();

    expect(startLoadingSpy).toHaveBeenCalledTimes(1);
    expect(stopLoadingSpy).not.toHaveBeenCalled();
  });

  it('stops active loading when an idle recheck syncs a completed latest reply', async () => {
    const stopLoadingSpy = vi.fn();
    const startLoadingSpy = vi.fn();
    const setSessionStatusEntry = vi.fn();
    let messages = [{ info: userMessage(), parts: [] }];

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'idle' } }),
        stopLoading: stopLoadingSpy,
        setSessionStatusEntry,
        shouldResyncSessionAfterIdle: () => true,
        syncSessionMessages: vi.fn(async () => {
          messages = [{ info: completedAssistantMessage(), parts: [] }];
        }),
        startLoading: startLoadingSpy,
        loadingStartedAt: () => 1,
        getCurrentSessionStatus: () => ({ type: 'idle' }),
        getMessages: () => messages,
      }),
      'session-1'
    );
    flushSolid();

    expect(setSessionStatusEntry).not.toHaveBeenCalled();
    expect(stopLoadingSpy).toHaveBeenCalledTimes(1);
    expect(startLoadingSpy).not.toHaveBeenCalled();
  });

  it('replaces stale running statuses with the latest status snapshot during recheck', async () => {
    const setSessionStatuses = vi.fn();

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-2': { type: 'idle' } }),
        setSessionStatuses,
        isActiveSession: (sessionId) => sessionId === 'session-2',
      }),
      'session-2'
    );
    flushSolid();

    expect(setSessionStatuses).toHaveBeenCalledWith(
      { 'session-2': { type: 'idle' } },
      { snapshotStartedAt: expect.any(Number) }
    );
  });

  it.each([
    { type: 'busy' },
    { type: 'busy', background: true },
    { type: 'retry', attempt: 1, message: 'Retrying', next: 8_000 },
  ] satisfies SessionStatus[])(
    'preserves newer %j during an idle recheck message sync',
    async (status) => {
      const stopLoadingSpy = vi.fn();
      const startLoadingSpy = vi.fn();
      const setSessionStatusEntry = vi.fn();
      let currentStatus: SessionStatus = { type: 'idle' };
      let finishSync!: () => void;
      let startedSync!: () => void;
      const syncStarted = new Promise<void>((resolve) => {
        startedSync = resolve;
      });
      const syncFinished = new Promise<void>((resolve) => {
        finishSync = resolve;
      });
      const recheck = recheckSessionStatusWithDependencies(
        recheckDeps({
          loadSessionStatuses: async () => ({ 'session-1': { type: 'idle' } }),
          stopLoading: stopLoadingSpy,
          setSessionStatusEntry,
          shouldResyncSessionAfterIdle: () => true,
          syncSessionMessages: vi.fn(async () => {
            startedSync();
            await syncFinished;
          }),
          startLoading: startLoadingSpy,
          getCurrentSessionStatus: () => currentStatus,
          getMessages: () => [{ info: completedAssistantMessage(), parts: [] }],
        }),
        'session-1'
      );
      await syncStarted;
      flushSolid();
      currentStatus = status;
      finishSync();
      await recheck;
      flushSolid();
      expect(setSessionStatusEntry).not.toHaveBeenCalled();
      expect(stopLoadingSpy).not.toHaveBeenCalled();
      expect(startLoadingSpy).toHaveBeenCalledOnce();
    }
  );

  it('updates usage limits from the reconciled status after a stale recheck snapshot', async () => {
    const retryStatus = {
      type: 'retry',
      attempt: 2,
      message: '429 usage limit reached',
      next: 8_000,
    } satisfies SessionStatus;
    const updateUsageLimitState = vi.fn();

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'busy' } }),
        loadSessionStatusSnapshot: async () => ({
          statuses: { 'session-1': { type: 'busy' } },
          startedAt: 1_000,
        }),
        updateUsageLimitState,
        isActiveSession: () => false,
        getCurrentSessionStatus: () => retryStatus,
      }),
      'session-1'
    );
    flushSolid();

    expect(updateUsageLimitState).toHaveBeenCalledWith('session-1', retryStatus);
  });

  it('keeps loading on busy status even when messages are complete', async () => {
    const stopLoadingSpy = vi.fn();
    const startLoadingSpy = vi.fn();

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'busy' } }),
        stopLoading: stopLoadingSpy,
        startLoading: startLoadingSpy,
        getMessages: () => [{ info: completedAssistantMessage(), parts: [] }],
      }),
      'session-1'
    );
    flushSolid();

    expect(startLoadingSpy).toHaveBeenCalledTimes(1);
    expect(stopLoadingSpy).not.toHaveBeenCalled();
  });

  it('syncs busy recheck messages and keeps loading after a completed assistant step', async () => {
    const stopLoadingSpy = vi.fn();
    const startLoadingSpy = vi.fn();
    const setSessionStatusEntry = vi.fn();
    let messages = [{ info: userMessage(), parts: [] }];
    const syncSessionMessages = vi.fn(async () => {});
    const syncBusySessionMessages = vi.fn(async () => {
      messages = [{ info: completedAssistantMessage(), parts: [] }];
    });

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'busy' } }),
        stopLoading: stopLoadingSpy,
        setSessionStatusEntry,
        syncSessionMessages,
        syncBusySessionMessages,
        startLoading: startLoadingSpy,
        loadingStartedAt: () => 1,
        getMessages: () => messages,
      }),
      'session-1'
    );
    flushSolid();

    expect(syncBusySessionMessages).toHaveBeenCalledWith('session-1');
    expect(syncSessionMessages).not.toHaveBeenCalled();
    expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(startLoadingSpy).toHaveBeenCalledTimes(1);
    expect(stopLoadingSpy).not.toHaveBeenCalled();
  });

  it('keeps an already-idle active session idle when a stale busy recheck arrives', async () => {
    const stopLoadingSpy = vi.fn();
    const startLoadingSpy = vi.fn();
    const setSessionStatusEntry = vi.fn();

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'busy' } }),
        stopLoading: stopLoadingSpy,
        setSessionStatusEntry,
        startLoading: startLoadingSpy,
        loadingStartedAt: () => 1,
        getCurrentSessionStatus: () => ({ type: 'idle' }),
        getMessages: () => [{ info: completedAssistantMessage(), parts: [] }],
      }),
      'session-1'
    );
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(stopLoadingSpy).toHaveBeenCalledTimes(1);
    expect(startLoadingSpy).not.toHaveBeenCalled();
  });

  it('keeps loading from a busy recheck when completion predates the current loading turn', async () => {
    const stopLoadingSpy = vi.fn();
    const startLoadingSpy = vi.fn();

    await recheckSessionStatusWithDependencies(
      recheckDeps({
        loadSessionStatuses: async () => ({ 'session-1': { type: 'busy' } }),
        stopLoading: stopLoadingSpy,
        startLoading: startLoadingSpy,
        loadingStartedAt: () => 3,
        getMessages: () => [{ info: completedAssistantMessage(), parts: [] }],
      }),
      'session-1'
    );
    flushSolid();

    expect(startLoadingSpy).toHaveBeenCalledTimes(1);
    expect(stopLoadingSpy).not.toHaveBeenCalled();
  });
});
