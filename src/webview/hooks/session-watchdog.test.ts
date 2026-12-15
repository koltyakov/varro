import { flush as flushSolid, createRoot, createSignal } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import type { AssistantMessage, MessageEntry, TextPart, ToolPart, UserMessage } from '../types';
import {
  forceReconcileIdleSessionWithDependencies,
  hasLocalEvidenceTurnDone,
  hasStreamedFinalResponse,
  reconcileStuckSessionsWithDependencies,
  registerStuckSessionWatchdogEffect,
  shouldRunStuckSessionWatchdog,
  selectUnsettledLatestAssistant,
  STUCK_SESSION_GRACE_MS,
  STUCK_SESSION_WATCHDOG_INTERVAL_MS,
  type ForceReconcileIdleSessionDeps,
  type StuckSessionReconcileDeps,
  type StuckSessionTimers,
} from './session/session-watchdog';

function assistant(
  id: string,
  sessionID: string,
  overrides: Partial<AssistantMessage> = {}
): MessageEntry<AssistantMessage> {
  return {
    info: {
      id,
      sessionID,
      role: 'assistant',
      time: { created: 1 },
      parentID: 'u1',
      modelID: 'test-model',
      providerID: 'test-provider',
      mode: 'default',
      path: { cwd: '/workspace', root: '/workspace' },
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      ...overrides,
    },
    parts: [],
  };
}

function user(id: string, sessionID: string): MessageEntry<UserMessage> {
  return {
    info: {
      id,
      sessionID,
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'test-provider', modelID: 'test-model' },
    },
    parts: [],
  };
}

function baseReconcileDeps(
  overrides: Partial<StuckSessionReconcileDeps> = {}
): StuckSessionReconcileDeps {
  return {
    loadSessionStatuses: vi.fn(async () => ({})),
    getLocalSessionStatuses: vi.fn(() => ({})),
    getActiveSessionId: vi.fn(() => null),
    isLoading: vi.fn(() => false),
    isAwaitingInput: vi.fn(() => false),
    hasPendingAbort: vi.fn(() => false),
    forceReconcileIdleSession: vi.fn(async () => {}),
    logError: vi.fn(),
    getMessages: vi.fn(() => []),
    getProgressRevision: () => 0,
    ...overrides,
  };
}

describe('reconcileStuckSessionsWithDependencies', () => {
  it('does not poll the server when nothing is locally busy', async () => {
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'idle' } }),
    });
    const timers: StuckSessionTimers = new Map();
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000);
    flushSolid();
    expect(deps.loadSessionStatuses).not.toHaveBeenCalled();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
  });

  it('waits for the grace window before force-reconciling a stuck session', async () => {
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
      loadSessionStatuses: async () => ({}),
    });
    const timers: StuckSessionTimers = new Map();

    // First observation: server idle but UI busy -> start grace timer, no action.
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(timers.get('s1')?.since).toBe(1000);

    // Still within grace.
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS - 1);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();

    // Grace elapsed -> reconcile and clear the timer.
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS);
    flushSolid();
    expect(deps.forceReconcileIdleSession).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(timers.has('s1')).toBe(false);
  });

  it('clears the timer when the server reports the session still busy', async () => {
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
      loadSessionStatuses: async () => ({ s1: { type: 'busy' } }),
    });
    const timers: StuckSessionTimers = new Map([['s1', { since: 1, revision: 0 }]]);
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(timers.has('s1')).toBe(false);
  });

  it('never settles sessions awaiting input or pending abort', async () => {
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' }, s2: { type: 'busy' } }),
      loadSessionStatuses: async () => ({}),
      isAwaitingInput: (id: string) => id === 's1',
      hasPendingAbort: (id: string) => id === 's2',
    });
    const timers: StuckSessionTimers = new Map([
      ['s1', { since: 1, revision: 0 }],
      ['s2', { since: 1, revision: 0 }],
    ]);
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(timers.size).toBe(0);
  });

  it('treats a retry status as busy and a server error/absence as idle', async () => {
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({
        s1: { type: 'retry', attempt: 1, message: 'retrying', next: 2 },
      }),
      loadSessionStatuses: async () => ({}),
    });
    const timers: StuckSessionTimers = new Map([['s1', { since: 1, revision: 0 }]]);
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS);
    flushSolid();
    expect(deps.forceReconcileIdleSession).toHaveBeenCalledWith('s1', expect.any(Function));
  });

  it('keeps the grace timer when the status poll throws', async () => {
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
      loadSessionStatuses: async () => {
        throw new Error('network down');
      },
    });
    const timers: StuckSessionTimers = new Map([['s1', { since: 1, revision: 0 }]]);
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(deps.logError).toHaveBeenCalledWith('stuckSessionWatchdog', expect.any(Error));
    expect(timers.get('s1')?.since).toBe(1);
  });

  it('recovers an orphaned loading flag for the active session even with no busy status', async () => {
    // Completion event was missed: the session status is idle, but the global
    // loading flag (which drives the "Thinking..." spinner) is still on.
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'idle' } }),
      getActiveSessionId: () => 's1',
      isLoading: () => true,
      loadSessionStatuses: async () => ({}),
    });
    const timers: StuckSessionTimers = new Map();

    await reconcileStuckSessionsWithDependencies(deps, timers, 1000);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(timers.get('s1')?.since).toBe(1000);

    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS);
    flushSolid();
    expect(deps.forceReconcileIdleSession).toHaveBeenCalledWith('s1', expect.any(Function));
  });

  it('does not treat the active session as stuck when the loading flag clears', async () => {
    const loadSessionStatuses = vi.fn(async () => ({}));
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'idle' } }),
      getActiveSessionId: () => 's1',
      isLoading: () => false,
      loadSessionStatuses,
    });
    const timers: StuckSessionTimers = new Map([['s1', { since: 1, revision: 0 }]]);
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS);
    flushSolid();
    expect(loadSessionStatuses).not.toHaveBeenCalled();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(timers.size).toBe(0);
  });

  it('restarts grace on partial text even if the server keeps reporting idle', async () => {
    const streamed = assistant('a1', 's1');
    streamed.parts = [textPart('t1', 's1', 'So far')];
    let revision = 1;
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
      getMessages: () => [streamed],
      getProgressRevision: () => revision,
      loadSessionStatuses: async () => ({ s1: { type: 'idle' } }),
    });
    const timers: StuckSessionTimers = new Map();
    await reconcileStuckSessionsWithDependencies(deps, timers, 0);
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    revision++;
    await reconcileStuckSessionsWithDependencies(deps, timers, 2031);
    await reconcileStuckSessionsWithDependencies(deps, timers, 2031 + STUCK_SESSION_GRACE_MS - 1);
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    // A genuinely missed finish still recovers after a full quiet window.
    await reconcileStuckSessionsWithDependencies(deps, timers, 2031 + STUCK_SESSION_GRACE_MS);
    expect(deps.forceReconcileIdleSession).toHaveBeenCalledTimes(1);
    expect(timers.has('s1')).toBe(false);
  });

  it('does not settle a newer local turn from a server snapshot requested before it', async () => {
    const streamed = assistant('a1', 's1', { time: { created: 1, completed: 2 } });
    streamed.parts = [textPart('t1', 's1', 'The full final answer.')];
    const staleSnapshot = {};
    let stale = true;
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
      getMessages: () => [streamed],
      loadSessionStatuses: async () => (stale ? staleSnapshot : {}),
      isStaleServerStatus: (sessionId, statuses) =>
        sessionId === 's1' && statuses === staleSnapshot,
    });
    const timers: StuckSessionTimers = new Map();

    await reconcileStuckSessionsWithDependencies(deps, timers, 1000);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(timers.has('s1')).toBe(false);

    // A snapshot requested after the local busy event still recovers a missed finish at once.
    stale = false;
    await reconcileStuckSessionsWithDependencies(deps, timers, 1100);
    flushSolid();
    expect(deps.forceReconcileIdleSession).toHaveBeenCalledWith('s1', expect.any(Function));
  });

  it('still waits for the grace window when only a busy status is stuck (no streamed text)', async () => {
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
      getMessages: () => [],
      loadSessionStatuses: async () => ({}),
    });
    const timers: StuckSessionTimers = new Map();
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(timers.get('s1')?.since).toBe(1000);
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000 + STUCK_SESSION_GRACE_MS);
    flushSolid();
    expect(deps.forceReconcileIdleSession).toHaveBeenCalledWith('s1', expect.any(Function));
  });

  it('does not fast-path when the streamed assistant turn still has a running tool', async () => {
    const streamed = assistant('a1', 's1');
    streamed.parts = [textPart('t1', 's1', 'Working on it.'), toolPart('tool-1', 's1', 'running')];
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
      getMessages: () => [streamed],
      loadSessionStatuses: async () => ({}),
    });
    const timers: StuckSessionTimers = new Map();
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000);
    flushSolid();
    expect(deps.forceReconcileIdleSession).not.toHaveBeenCalled();
    expect(timers.get('s1')?.since).toBe(1000);
  });

  it.each(['progress', 'stop', 'stale'])(
    'abandons idle if %s intervenes during sync',
    async (event) => {
      let resumed = false;
      const force = baseForceDeps({
        syncSessionMessages: async () => {
          resumed = true;
        },
      });
      const deps = baseReconcileDeps({
        getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
        getProgressRevision: () => (resumed && event === 'progress' ? 1 : 0),
        hasPendingAbort: () => resumed && event === 'stop',
        isStaleServerStatus: () => resumed && event === 'stale',
        forceReconcileIdleSession: (id, isCurrent) =>
          forceReconcileIdleSessionWithDependencies(force, id, isCurrent),
      });
      const timers: StuckSessionTimers = new Map();
      await reconcileStuckSessionsWithDependencies(deps, timers, 0);
      await reconcileStuckSessionsWithDependencies(deps, timers, STUCK_SESSION_GRACE_MS);
      expect(resumed).toBe(true);
      expect(force.clearPendingAbort).not.toHaveBeenCalled();
      expect(force.setSessionStatusEntry).not.toHaveBeenCalled();
      expect(force.updateUsageLimitState).not.toHaveBeenCalled();
      expect(force.settleLatestAssistantMessage).not.toHaveBeenCalled();
      expect(force.stopLoading).not.toHaveBeenCalled();
    }
  );

  it('fast-paths when the latest assistant message is already completed (missed idle)', async () => {
    // The ping case: message.updated completion arrived and settled the
    // assistant message, but the closing session.status idle was missed, so the
    // session is still locally busy. A settled latest assistant is the strongest
    // local "done" signal - recover on the first server-idle poll instead of
    // waiting out the no-evidence grace.
    const completed = assistant('a1', 's1', { time: { created: 1, completed: 2 } });
    completed.parts = [textPart('t1', 's1', 'Pong.')];
    const deps = baseReconcileDeps({
      getLocalSessionStatuses: () => ({ s1: { type: 'busy' } }),
      getMessages: () => [completed],
      loadSessionStatuses: async () => ({}),
    });
    const timers: StuckSessionTimers = new Map();
    await reconcileStuckSessionsWithDependencies(deps, timers, 1000);
    flushSolid();
    expect(deps.forceReconcileIdleSession).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(timers.has('s1')).toBe(false);
  });
});

function textPart(id: string, sessionID: string, text: string): TextPart {
  return { id, sessionID, messageID: 'a1', type: 'text', text };
}

function toolPart(id: string, sessionID: string, status: 'running' | 'pending'): ToolPart {
  const state: ToolPart['state'] =
    status === 'running'
      ? { status: 'running', input: {}, time: { start: 1 } }
      : { status: 'pending', input: {}, raw: '' };
  return {
    id,
    sessionID,
    messageID: 'a1',
    type: 'tool',
    callID: id,
    tool: 'test',
    state,
  };
}

function baseForceDeps(
  overrides: Partial<ForceReconcileIdleSessionDeps> = {}
): ForceReconcileIdleSessionDeps {
  return {
    setSessionStatusEntry: vi.fn(),
    clearPendingAbort: vi.fn(),
    updateUsageLimitState: vi.fn(),
    syncSessionMessages: vi.fn(async () => {}),
    settleLatestAssistantMessage: vi.fn(),
    isActiveSession: vi.fn(() => true),
    isTreeWorking: vi.fn(() => false),
    stopLoading: vi.fn(),
    logError: vi.fn(),
    ...overrides,
  };
}

describe('forceReconcileIdleSessionWithDependencies', () => {
  it('resyncs, flips to idle, settles, and stops loading', async () => {
    const deps = baseForceDeps();
    await forceReconcileIdleSessionWithDependencies(deps, 's1', () => true);
    flushSolid();
    expect(deps.clearPendingAbort).toHaveBeenCalledWith('s1');
    expect(deps.setSessionStatusEntry).toHaveBeenCalledWith('s1', { type: 'idle' });
    expect(deps.syncSessionMessages).toHaveBeenCalledWith('s1');
    expect(deps.settleLatestAssistantMessage).toHaveBeenCalledWith('s1');
    expect(deps.stopLoading).toHaveBeenCalled();
  });

  it('still converges status when the resync fails', async () => {
    const deps = baseForceDeps({
      syncSessionMessages: async () => {
        throw new Error('boom');
      },
    });
    await forceReconcileIdleSessionWithDependencies(deps, 's1', () => true);
    flushSolid();
    expect(deps.setSessionStatusEntry).toHaveBeenCalledWith('s1', { type: 'idle' });
    expect(deps.settleLatestAssistantMessage).toHaveBeenCalledWith('s1');
    expect(deps.logError).toHaveBeenCalledWith('forceReconcileIdleSync', expect.any(Error));
    expect(deps.stopLoading).toHaveBeenCalled();
  });

  it('does not stop loading when another tree member is still working', async () => {
    const deps = baseForceDeps({ isTreeWorking: () => true });
    await forceReconcileIdleSessionWithDependencies(deps, 's1', () => true);
    flushSolid();
    expect(deps.stopLoading).not.toHaveBeenCalled();
  });

  it('does not stop loading for a non-active session', async () => {
    const deps = baseForceDeps({ isActiveSession: () => false });
    await forceReconcileIdleSessionWithDependencies(deps, 's1', () => true);
    flushSolid();
    expect(deps.stopLoading).not.toHaveBeenCalled();
  });
});

describe('selectUnsettledLatestAssistant', () => {
  it('returns the latest assistant message when it never completed', () => {
    const messages = [user('u1', 's1'), assistant('a1', 's1')];
    expect(selectUnsettledLatestAssistant(messages, 's1')?.id).toBe('a1');
  });

  it('returns null when the latest assistant already completed', () => {
    const messages = [assistant('a1', 's1', { time: { created: 1, completed: 2 } })];
    expect(selectUnsettledLatestAssistant(messages, 's1')).toBeNull();
  });

  it('returns null when the latest assistant errored', () => {
    const messages = [
      assistant('a1', 's1', { error: { name: 'UnknownError', data: { message: 'x' } } }),
    ];
    expect(selectUnsettledLatestAssistant(messages, 's1')).toBeNull();
  });

  it('returns null when the latest message for the session is a user message', () => {
    const messages = [assistant('a1', 's1'), user('u2', 's1')];
    expect(selectUnsettledLatestAssistant(messages, 's1')).toBeNull();
  });

  it('ignores messages from other sessions', () => {
    const messages = [assistant('a1', 's2'), assistant('a2', 's1')];
    expect(selectUnsettledLatestAssistant(messages, 's1')?.id).toBe('a2');
  });
});

describe('hasStreamedFinalResponse', () => {
  it('is true when the latest unsettled assistant has text and no running tools', () => {
    const msg = assistant('a1', 's1');
    msg.parts = [textPart('t1', 's1', 'Final answer.')];
    expect(hasStreamedFinalResponse([msg], 's1')).toBe(true);
  });

  it('is false when the latest assistant has completed', () => {
    const msg = assistant('a1', 's1', { time: { created: 1, completed: 2 } });
    msg.parts = [textPart('t1', 's1', 'Final answer.')];
    expect(hasStreamedFinalResponse([msg], 's1')).toBe(false);
  });

  it('is false when there is no finalized text part yet', () => {
    const msg = assistant('a1', 's1');
    msg.parts = [textPart('t1', 's1', '')];
    expect(hasStreamedFinalResponse([msg], 's1')).toBe(false);
  });

  it('is false when a tool part is still running', () => {
    const msg = assistant('a1', 's1');
    msg.parts = [textPart('t1', 's1', 'Partial'), toolPart('tool-1', 's1', 'running')];
    expect(hasStreamedFinalResponse([msg], 's1')).toBe(false);
  });

  it('is true when text is only in the streaming buffer (completion event missed)', () => {
    const msg = assistant('a1', 's1');
    msg.parts = [textPart('t1', 's1', '')];
    expect(hasStreamedFinalResponse([msg], 's1', { partId: 't1', text: 'Buffered answer.' })).toBe(
      true
    );
  });

  it('does not count buffered reasoning as answer text', () => {
    const msg = assistant('a1', 's1');
    msg.parts = [{ ...textPart('r1', 's1', ''), type: 'reasoning', time: { start: 1 } }];
    expect(hasStreamedFinalResponse([msg], 's1', { partId: 'r1', text: 'Thinking' })).toBe(false);
  });

  it('is false when buffered text belongs to a different part', () => {
    const msg = assistant('a1', 's1');
    msg.parts = [textPart('t1', 's1', '')];
    expect(
      hasStreamedFinalResponse([msg], 's1', { partId: 'other-part', text: 'Buffered answer.' })
    ).toBe(false);
  });

  it('is false when the latest message is a user turn', () => {
    const messages = [assistant('a1', 's1'), user('u2', 's1')];
    expect(hasStreamedFinalResponse(messages, 's1')).toBe(false);
  });
});

describe('hasLocalEvidenceTurnDone', () => {
  it('is true when the latest assistant is already completed', () => {
    const msg = assistant('a1', 's1', { time: { created: 1, completed: 2 } });
    msg.parts = [textPart('t1', 's1', 'Done.')];
    expect(hasLocalEvidenceTurnDone([msg], 's1')).toBe(true);
  });

  it('is true when the latest assistant errored', () => {
    const msg = assistant('a1', 's1', {
      error: { name: 'UnknownError', data: { message: 'x' } },
    });
    expect(hasLocalEvidenceTurnDone([msg], 's1')).toBe(true);
  });

  it('is false when the latest assistant has text but is not yet settled', () => {
    const msg = assistant('a1', 's1');
    msg.parts = [textPart('t1', 's1', 'Streaming done.')];
    expect(hasLocalEvidenceTurnDone([msg], 's1')).toBe(false);
  });

  it('is false when the latest assistant has a tool still running', () => {
    const msg = assistant('a1', 's1');
    msg.parts = [textPart('t1', 's1', 'Working'), toolPart('tool-1', 's1', 'running')];
    expect(hasLocalEvidenceTurnDone([msg], 's1')).toBe(false);
  });

  it('is false when there is no assistant message for the session', () => {
    expect(hasLocalEvidenceTurnDone([], 's1')).toBe(false);
  });
});

describe('registerStuckSessionWatchdogEffect', () => {
  it('polls on an interval only while a session is busy, server running, and visible', async () => {
    vi.useFakeTimers();
    const [busy, setBusy] = createSignal(false);
    const runReconcile = vi.fn(async () => {});

    const dispose = createRoot((cleanup) => {
      registerStuckSessionWatchdogEffect({
        getServerState: () => 'running',
        isDocumentVisible: () => true,
        hasBusySession: busy,
        runReconcile,
      });
      return cleanup;
    });
    flushSolid();

    try {
      await Promise.resolve();
      flushSolid();
      vi.advanceTimersByTime(STUCK_SESSION_WATCHDOG_INTERVAL_MS);
      flushSolid();
      expect(runReconcile).not.toHaveBeenCalled();

      setBusy(true);
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(runReconcile).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(STUCK_SESSION_WATCHDOG_INTERVAL_MS);
      flushSolid();
      expect(runReconcile).toHaveBeenCalledTimes(2);

      setBusy(false);
      flushSolid();
      await Promise.resolve();
      flushSolid();
      runReconcile.mockClear();
      vi.advanceTimersByTime(STUCK_SESSION_WATCHDOG_INTERVAL_MS * 3);
      flushSolid();
      expect(runReconcile).not.toHaveBeenCalled();
    } finally {
      dispose();
      flushSolid();
      vi.useRealTimers();
    }
  });
});

describe('shouldRunStuckSessionWatchdog', () => {
  it('ignores busy background sessions when the active tree is idle', () => {
    const isSessionTreeWorking = vi.fn(() => false);

    expect(shouldRunStuckSessionWatchdog(false, 'active-session', isSessionTreeWorking)).toBe(
      false
    );
    expect(isSessionTreeWorking).toHaveBeenCalledWith('active-session');
  });

  it('runs for active loading or a working active tree', () => {
    expect(shouldRunStuckSessionWatchdog(true, null, () => false)).toBe(true);
    expect(shouldRunStuckSessionWatchdog(false, 'active-session', () => true)).toBe(true);
  });
});
