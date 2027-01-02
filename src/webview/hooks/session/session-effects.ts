import { createEffect, createMemo, untrack } from 'solid-js';
import type { ProviderLimitStatus } from '../../../shared/protocol';
import { DEFAULT_PROVIDER_LIMIT_POLL_INTERVAL_SECONDS } from '../../../shared/provider-limit-config';
import type { MessageSyncOptions } from '../../lib/message-window';
import type { SessionStatus } from '../../types';

type ProviderSelection = { providerID: string; modelID?: string | null };

const DEFAULT_PROVIDER_LIMIT_POLL_INTERVAL_MS = DEFAULT_PROVIDER_LIMIT_POLL_INTERVAL_SECONDS * 1000;
const ACTIVE_PROVIDER_LIMIT_POLL_INTERVAL_MS = 30_000;
const PROVIDER_LIMIT_COMPLETION_REFRESH_DELAY_MS = 31_000;
const DEGRADED_LOADING_STATUS_POLL_MS = 1_000;
const HEALTHY_LOADING_STATUS_POLL_INITIAL_MS = 4_000;
const HEALTHY_LOADING_STATUS_POLL_MAX_MS = 16_000;
const DEGRADED_RUNNING_SESSION_SYNC_INTERVAL_MS = 4_000;
const HEALTHY_RUNNING_SESSION_SYNC_INTERVAL_MS = 16_000;
const DEGRADED_IDLE_STATUS_SYNC_INTERVAL_MS = 10_000;
const HEALTHY_IDLE_STATUS_SYNC_INTERVAL_MS = 60_000;
const MESSAGE_SYNC_FRESHNESS_MS = 4_000;
const MAX_TRACKED_MESSAGE_SYNC_SESSIONS = 500;
const RUNNING_SESSION_SYNC_KEY_SEPARATOR = '\u0000';

type EventStreamState = 'healthy' | 'degraded' | undefined;

/**
 * Serializes message-history syncs per session. Diagnostic reasons requested before a request
 * starts are handed to that request; a skipped fresh poll contributes none.
 *
 * A request loads only the newest messages when every caller it serves asked for no more. It never
 * counts as a fresh history for a poll that needs the whole window.
 */
export function createSessionMessageSyncCoordinator(
  syncSessionMessages: (
    sessionId: string,
    reasons: readonly string[],
    signal: AbortSignal,
    newestOnly: boolean
  ) => Promise<boolean | void>,
  freshnessMs = MESSAGE_SYNC_FRESHNESS_MS
) {
  type ForceWaiter = {
    generation: number;
    resolve(): void;
    reject(cause: unknown): void;
  };
  type SessionSyncState = {
    active: Promise<boolean | void> | null;
    activeGeneration: number;
    activeNewestOnly: boolean;
    /** A caller of the next request needs the whole window. */
    needsWindow: boolean;
    controller?: AbortController;
    requestedForceGeneration: number;
    /** The last whole window, and the last request of either kind. */
    lastWindowAt?: number;
    lastCompletedAt?: number;
    forceWaiters: ForceWaiter[];
    accessSequence: number;
    discardWhenIdle: boolean;
    reasons: Set<string>;
  };

  const states = new Map<string, SessionSyncState>();
  let nextAccessSequence = 0;
  const pruneIdleStates = () => {
    while (states.size >= MAX_TRACKED_MESSAGE_SYNC_SESSIONS) {
      let oldest: { sessionId: string; accessSequence: number } | null = null;
      for (const [sessionId, state] of states) {
        if (state.active || state.forceWaiters.length > 0) continue;
        if (!oldest || state.accessSequence < oldest.accessSequence) {
          oldest = { sessionId, accessSequence: state.accessSequence };
        }
      }
      if (!oldest) return;
      states.delete(oldest.sessionId);
    }
  };
  const getState = (sessionId: string) => {
    let state = states.get(sessionId);
    if (!state) {
      pruneIdleStates();
      state = {
        active: null,
        activeGeneration: 0,
        activeNewestOnly: false,
        needsWindow: false,
        requestedForceGeneration: 0,
        forceWaiters: [],
        accessSequence: ++nextAccessSequence,
        discardWhenIdle: false,
        reasons: new Set(),
      };
      states.set(sessionId, state);
    } else {
      state.accessSequence = ++nextAccessSequence;
      state.discardWhenIdle = false;
    }
    return state;
  };

  const takeForceWaiters = (state: SessionSyncState, throughGeneration: number) => {
    const settled: ForceWaiter[] = [];
    const remaining: ForceWaiter[] = [];
    for (const waiter of state.forceWaiters) {
      (waiter.generation <= throughGeneration ? settled : remaining).push(waiter);
    }
    state.forceWaiters = remaining;
    return settled;
  };

  const startRequest = (sessionId: string, state: SessionSyncState, forceGeneration: number) => {
    const reasons = [...state.reasons];
    state.reasons.clear();
    const newestOnly = !state.needsWindow;
    state.needsWindow = false;
    const controller = new AbortController();
    const request = Promise.resolve().then(() =>
      syncSessionMessages(sessionId, reasons, controller.signal, newestOnly)
    );
    state.active = request;
    state.activeGeneration = forceGeneration;
    state.activeNewestOnly = newestOnly;
    state.controller = controller;

    const finish = () => {
      state.active = null;
      if (state.requestedForceGeneration > forceGeneration) {
        startRequest(sessionId, state, state.requestedForceGeneration);
      } else if (state.discardWhenIdle) {
        states.delete(sessionId);
      } else {
        pruneIdleStates();
      }
    };
    void request.then(
      (applied) => {
        // A restart took over the callers of this request.
        if (state.active !== request) return;
        if (applied !== false && forceGeneration >= state.requestedForceGeneration) {
          state.lastCompletedAt = Date.now();
          if (!newestOnly) state.lastWindowAt = state.lastCompletedAt;
        }
        for (const waiter of takeForceWaiters(state, forceGeneration)) waiter.resolve();
        finish();
      },
      (cause: unknown) => {
        if (state.active !== request) return;
        for (const waiter of takeForceWaiters(state, forceGeneration)) waiter.reject(cause);
        finish();
      }
    );
  };

  const waitFor = (state: SessionSyncState, generation: number) =>
    new Promise<void>((resolve, reject) => {
      state.forceWaiters.push({ generation, resolve: () => resolve(), reject });
    });

  /** Records why the next request for this session runs; it is not a request by itself. */
  const noteReason = (sessionId: string, reason: string) => {
    getState(sessionId).reasons.add(reason);
  };

  const sync = (
    sessionId: string,
    reason?: string,
    options?: MessageSyncOptions
  ): Promise<void> => {
    const state = getState(sessionId);
    if (!options?.newestOnly) state.needsWindow = true;
    if (reason) state.reasons.add(reason);
    state.lastWindowAt = undefined;
    state.lastCompletedAt = undefined;
    const generation = ++state.requestedForceGeneration;
    const result = waitFor(state, generation);
    if (!state.active) startRequest(sessionId, state, generation);
    return result;
  };

  /**
   * Replaces a request that may be stuck instead of queueing behind it. Its callers settle with the
   * new request, so at most one request per session is ever open.
   */
  const restart = (sessionId: string, reason?: string): Promise<void> => {
    const state = getState(sessionId);
    state.needsWindow = true;
    if (reason) state.reasons.add(reason);
    state.lastWindowAt = undefined;
    state.lastCompletedAt = undefined;
    const generation = ++state.requestedForceGeneration;
    const result = waitFor(state, generation);
    const replaced = state.active ? state.controller : undefined;
    startRequest(sessionId, state, generation);
    replaced?.abort(new Error('Replaced by a newer message load'));
    return result;
  };

  const syncIfStale = (
    sessionId: string,
    reason?: string,
    options?: MessageSyncOptions
  ): Promise<void> => {
    const state = getState(sessionId);
    if (state.active) {
      return state.activeNewestOnly && !options?.newestOnly
        ? sync(sessionId, reason)
        : waitFor(state, state.activeGeneration);
    }
    const completedAt = options?.newestOnly ? state.lastCompletedAt : state.lastWindowAt;
    if (completedAt !== undefined && Date.now() - completedAt < freshnessMs) {
      return Promise.resolve();
    }
    if (reason) state.reasons.add(reason);
    if (!options?.newestOnly) state.needsWindow = true;
    const result = waitFor(state, state.requestedForceGeneration);
    startRequest(sessionId, state, state.requestedForceGeneration);
    return result;
  };

  const forget = (sessionId: string) => {
    const state = states.get(sessionId);
    if (!state) return;
    if (!state.active && state.forceWaiters.length === 0) states.delete(sessionId);
    else state.discardWhenIdle = true;
  };
  const clear = () => {
    for (const [sessionId, state] of states) {
      if (!state.active && state.forceWaiters.length === 0) states.delete(sessionId);
      else state.discardWhenIdle = true;
    }
  };

  return { sync, restart, syncIfStale, noteReason, forget, clear };
}

function resolveProviderLimitPollIntervalMs(baseIntervalMs: number, isProviderWorking: boolean) {
  if (!isProviderWorking || baseIntervalMs !== DEFAULT_PROVIDER_LIMIT_POLL_INTERVAL_MS) {
    return baseIntervalMs;
  }

  return ACTIVE_PROVIDER_LIMIT_POLL_INTERVAL_MS;
}

export function registerLoadingStatusPollEffect(deps: {
  isLoading(): boolean;
  getActiveSessionId(): string | null;
  isDocumentVisible(): boolean;
  getEventStreamState(): EventStreamState;
  recheckSessionStatus(sessionId: string): Promise<void | boolean | object>;
  logError?(context: string, cause: unknown): void;
}) {
  const inFlight = new Map<string, Promise<void | boolean | object>>();
  const recheck = (sessionId: string): Promise<void | boolean | object> => {
    const existing = inFlight.get(sessionId);
    if (existing) return existing;

    const request = Promise.resolve().then(() => deps.recheckSessionStatus(sessionId));
    const tracked = request.finally(() => {
      inFlight.delete(sessionId);
    });
    inFlight.set(sessionId, tracked);
    return tracked;
  };

  createEffect(
    () => ({
      loading: deps.isLoading(),
      sessionId: deps.getActiveSessionId(),
      visible: deps.isDocumentVisible(),
      eventStreamState: deps.getEventStreamState(),
    }),
    ({ loading, sessionId, visible, eventStreamState }) => {
      if (!loading || !sessionId || !visible) return undefined;
      let cancelled = false;
      let timer: number | undefined;
      let nextDelay =
        eventStreamState === 'healthy'
          ? HEALTHY_LOADING_STATUS_POLL_INITIAL_MS
          : DEGRADED_LOADING_STATUS_POLL_MS;
      const schedule = () => {
        timer = window.setTimeout(() => {
          void poll();
        }, nextDelay);
      };
      const poll = async () => {
        const activeSessionId = deps.getActiveSessionId();
        if (cancelled || !deps.isLoading() || !activeSessionId || !deps.isDocumentVisible()) return;
        try {
          await recheck(activeSessionId);
        } catch (err) {
          deps.logError?.('loadingStatusPoll', err);
        }
        if (cancelled) return;
        if (eventStreamState === 'healthy') {
          nextDelay = Math.min(nextDelay * 2, HEALTHY_LOADING_STATUS_POLL_MAX_MS);
        }
        schedule();
      };
      schedule();

      return () => {
        cancelled = true;
        if (timer !== undefined) window.clearTimeout(timer);
      };
    }
  );
}

export function registerEventStreamRecoveryEffect(deps: {
  getEventStreamState(): EventStreamState;
  isLoading(): boolean;
  getActiveSessionId(): string | null;
  recheckSessionStatus(sessionId: string): Promise<void | boolean | object>;
  logError(context: string, cause: unknown): void;
}) {
  createEffect(deps.getEventStreamState, (current, previous) => {
    if (previous !== 'degraded' || current !== 'healthy') return;
    const sessionId = deps.getActiveSessionId();
    if (!sessionId || !deps.isLoading()) return;
    void deps
      .recheckSessionStatus(sessionId)
      .catch((err) => deps.logError('eventStreamRecovery', err));
  });
}

export function registerVisibleRunningSessionSyncEffect(deps: {
  getServerState(): string;
  isDocumentVisible(): boolean;
  /**
   * False while the host hides a view whose document still counts as visible. Status, question and
   * permission recovery continue then, because a hidden view can own automatic replies.
   */
  isViewShown?(): boolean;
  getEventStreamState(): EventStreamState;
  getActiveSessionId(): string | null;
  getSessionStatuses(): Record<string, SessionStatus>;
  loadSessions(): Promise<void>;
  hydrateSessionStatuses(): Promise<void>;
  loadQuestions(): Promise<void>;
  loadPendingPermissions?(): Promise<void>;
  syncSessionMessages(sessionId: string): Promise<void>;
  logError(context: string, cause: unknown): void;
}) {
  const syncTarget = createMemo(() => {
    if (deps.getServerState() !== 'running' || !deps.isDocumentVisible()) return null;
    const eventStreamState = deps.getEventStreamState();
    const statuses = deps.getSessionStatuses();
    const runningIds = Object.entries(statuses)
      .filter(([, status]) => status?.type === 'busy' || status?.type === 'retry')
      .map(([sessionId]) => sessionId)
      .toSorted();
    const activeSessionId = deps.getActiveSessionId();
    const activeRunningSessionId =
      activeSessionId && runningIds.includes(activeSessionId) ? activeSessionId : '';
    return `${runningIds.join('\n')}${RUNNING_SESSION_SYNC_KEY_SEPARATOR}${activeRunningSessionId}${RUNNING_SESSION_SYNC_KEY_SEPARATOR}${eventStreamState === 'healthy' ? 'healthy' : 'degraded'}`;
  });

  const isViewShown = () => deps.isViewShown?.() ?? true;
  let sessionListSkipped = false;
  createEffect(isViewShown, (shown) => {
    if (!shown || !sessionListSkipped) return;
    sessionListSkipped = false;
    // Reconnecting reads the list itself.
    if (untrack(() => deps.getServerState()) !== 'running') return;
    void deps.loadSessions().catch((err) => deps.logError('runningSessionSync', err));
  });

  let refreshInFlight: Promise<void> | null = null;
  createEffect(syncTarget, (target) => {
    const cleanups: Array<() => void> = [];

    if (!target)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const [runningSessionIdsText = '', activeRunningSessionId = '', eventStreamState] =
      target.split(RUNNING_SESSION_SYNC_KEY_SEPARATOR, 3);
    const runningSessionIds = runningSessionIdsText
      .split('\n')
      .filter((sessionId) => sessionId.length > 0);
    const messageSyncSessionIds = activeRunningSessionId
      ? [
          activeRunningSessionId,
          ...runningSessionIds.filter((sessionId) => sessionId !== activeRunningSessionId),
        ]
      : runningSessionIds;
    const hasRunningSessions = messageSyncSessionIds.length > 0;
    const runningSessionIdSet = new Set(runningSessionIds);

    let cancelled = false;
    const refresh = (): Promise<void> => {
      if (cancelled || !deps.isDocumentVisible()) return Promise.resolve();
      if (refreshInFlight) return refreshInFlight;

      const tracked = (async () => {
        const results: PromiseSettledResult<void>[] = [];
        results.push(await settleVoid(deps.hydrateSessionStatuses()));
        const latestRunningIds = Object.entries(deps.getSessionStatuses())
          .filter(([, status]) => status?.type === 'busy' || status?.type === 'retry')
          .map(([sessionId]) => sessionId)
          .toSorted();
        if (latestRunningIds.length === 0) {
          for (const result of results) {
            if (result.status === 'rejected') deps.logError('runningSessionSync', result.reason);
          }
          return;
        }

        // The list is the largest reply, and session events keep a hidden one current.
        if (untrack(isViewShown)) results.push(await settleVoid(deps.loadSessions()));
        else sessionListSkipped = true;
        results.push(await settleVoid(deps.loadQuestions()));
        if (deps.loadPendingPermissions) {
          results.push(await settleVoid(deps.loadPendingPermissions()));
        }
        const latestActiveSessionId = deps.getActiveSessionId();
        const latestMessageSyncSessionIds =
          latestActiveSessionId && latestRunningIds.includes(latestActiveSessionId)
            ? [
                latestActiveSessionId,
                ...latestRunningIds.filter((sessionId) => sessionId !== latestActiveSessionId),
              ]
            : latestRunningIds;
        // Healthy SSE owns transcript delivery. Hydration only recovers transcripts for running
        // sessions that SSE failed to reveal; degraded polling continues to reconcile every one.
        const transcriptSyncSessionIds =
          eventStreamState === 'healthy'
            ? latestMessageSyncSessionIds.filter((sessionId) => !runningSessionIdSet.has(sessionId))
            : latestMessageSyncSessionIds;
        for (const sessionId of transcriptSyncSessionIds) {
          results.push(await settleVoid(deps.syncSessionMessages(sessionId)));
        }
        for (const result of results) {
          if (result.status === 'rejected') {
            deps.logError('runningSessionSync', result.reason);
          }
        }
      })().finally(() => {
        refreshInFlight = null;
      });
      refreshInFlight = tracked;
      return tracked;
    };

    const timer = window.setInterval(
      () => {
        void refresh().catch((err) => deps.logError('runningSessionSync', err));
      },
      hasRunningSessions
        ? eventStreamState === 'healthy'
          ? HEALTHY_RUNNING_SESSION_SYNC_INTERVAL_MS
          : DEGRADED_RUNNING_SESSION_SYNC_INTERVAL_MS
        : eventStreamState === 'healthy'
          ? HEALTHY_IDLE_STATUS_SYNC_INTERVAL_MS
          : DEGRADED_IDLE_STATUS_SYNC_INTERVAL_MS
    );

    cleanups.push(() => {
      cancelled = true;
      window.clearInterval(timer);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
}

async function settleVoid(promise: Promise<void>): Promise<PromiseSettledResult<void>> {
  try {
    await promise;
    return { status: 'fulfilled', value: undefined };
  } catch (reason) {
    return { status: 'rejected', reason };
  }
}

export function registerProviderLimitRefreshEffect(deps: {
  getServerState(): string;
  areProvidersLoaded(): boolean;
  isDocumentVisible(): boolean;
  isProviderWorking(providerID: string): boolean;
  getRequestScope(): number;
  getActiveProviderSelection(): ProviderSelection | null;
  getProviderLimit(
    providerID: string,
    modelID?: string | null
  ): ProviderLimitStatus | null | undefined;
  loadProviderLimit(
    providerID: string,
    modelID?: string | null
  ): Promise<ProviderLimitStatus | null>;
  setProviderLimit(
    providerID: string,
    modelID: string | null | undefined,
    limit: ProviderLimitStatus | null
  ): void;
  getPollIntervalMs(): number;
  logError(context: string, cause: unknown): void;
}) {
  const pollingTarget = createMemo(
    () => {
      if (deps.getServerState() !== 'running' || !deps.areProvidersLoaded()) return null;
      const pollIntervalMs = deps.getPollIntervalMs();
      if (pollIntervalMs < 0) return null;
      const active = deps.getActiveProviderSelection();
      if (!active) return null;
      const working = deps.isProviderWorking(active.providerID);

      return {
        providerID: active.providerID,
        modelID: active.modelID,
        scope: deps.getRequestScope(),
        working,
        pollIntervalMs: resolveProviderLimitPollIntervalMs(pollIntervalMs, working),
      };
    },
    {
      equals: (a, b) =>
        a?.providerID === b?.providerID &&
        a?.modelID === b?.modelID &&
        a?.scope === b?.scope &&
        a?.working === b?.working &&
        a?.pollIntervalMs === b?.pollIntervalMs,
    }
  );
  let refreshCurrent: (() => Promise<void>) | undefined;
  createEffect(pollingTarget, (target, previous) => {
    if (!target) return undefined;

    let cancelled = false;
    let inFlight = false;
    let retryTimer: number | undefined;
    const refresh = async (completion = false) => {
      if (
        cancelled ||
        inFlight ||
        (!completion && !target.working && !deps.isDocumentVisible()) ||
        target.scope !== deps.getRequestScope()
      )
        return;
      inFlight = true;
      try {
        const limit = await deps.loadProviderLimit(target.providerID, target.modelID);
        if (!cancelled && target.scope === deps.getRequestScope()) {
          deps.setProviderLimit(target.providerID, target.modelID, limit);
          // Recover from a failed poll as soon as the provider allows, not at the next idle tick.
          if (retryTimer !== undefined) window.clearTimeout(retryTimer);
          retryTimer =
            limit?.retryAt === undefined
              ? undefined
              : window.setTimeout(
                  () => {
                    retryTimer = undefined;
                    void refresh();
                  },
                  Math.max(ACTIVE_PROVIDER_LIMIT_POLL_INTERVAL_MS, limit.retryAt - Date.now())
                );
        }
      } catch (err) {
        deps.logError('loadProviderLimit', err);
      } finally {
        inFlight = false;
      }
    };

    refreshCurrent = refresh;
    // Wait beyond the backend's 30-second TTL for final usage, even while hidden.
    const completionTimer =
      previous?.working &&
      !target.working &&
      previous.providerID === target.providerID &&
      previous.modelID === target.modelID &&
      previous.scope === target.scope
        ? window.setTimeout(() => {
            void refresh(true);
          }, PROVIDER_LIMIT_COMPLETION_REFRESH_DELAY_MS)
        : undefined;

    return () => {
      cancelled = true;
      refreshCurrent = undefined;
      if (completionTimer !== undefined) window.clearTimeout(completionTimer);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  });
  createEffect(
    () => {
      const target = pollingTarget();
      return target && (target.working || deps.isDocumentVisible()) ? target : null;
    },
    (target) => {
      if (!target) return undefined;
      // Polling reads the current session state like later timer ticks; it must not subscribe.
      void untrack(() => refreshCurrent?.());
      const timer = window.setInterval(() => void refreshCurrent?.(), target.pollIntervalMs);
      return () => window.clearInterval(timer);
    }
  );
}
