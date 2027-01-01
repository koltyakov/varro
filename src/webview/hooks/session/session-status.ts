import { appStore } from '../../lib/stores/app-store';
import { captureSessionStatusSnapshotTime, sessionStore } from '../../lib/stores/session-store';
import type { SessionStatusSnapshotOptions } from '../../lib/stores/session-store';
import { uiStore } from '../../lib/stores/ui-store';
import { deriveUsageLimitNotice } from '../../lib/usage-limit';
import type { UsageLimitNotice } from '../../lib/usage-limit';
import {
  getLatestAssistantFinishedAt,
  latestAssistantFinishedBeforeLoading,
} from '../../lib/message-metrics';
import { isRunningSessionStatus } from '../../lib/session-event-reducer';
import type { MessageEntry, SessionStatus } from '../../types';

type SessionStatusSnapshot = {
  statuses: Record<string, SessionStatus>;
  startedAt: number;
};

/**
 * What a recheck established. It is inconclusive when the server's answer and the messages here
 * disagree, so callers must not present it as confirmation either way.
 */
export type SessionStatusCheck = { state: 'running' | 'idle' | 'inconclusive' | 'failed' };

export type SessionStatusCheckOptions = {
  /** Sends a request of its own instead of joining one that may be stuck, and ends it on abort. */
  signal?: AbortSignal;
};

type SessionStatusDependencies = {
  pendingAbortRetryAttempts: Map<string, number | null>;
  deriveUsageLimitNoticeContext(
    sessionId: string,
    messages?: MessageEntry[]
  ): { providerID: string; modelID: string | null | undefined } | null;
  refreshProviderLimit(providerID: string, modelID?: string | null): Promise<void>;
  isDocumentVisible(): boolean;
  shouldResyncSessionAfterIdle(sessionId: string): boolean;
  syncSession(sessionId: string): Promise<void>;
  syncSessionMessages(sessionId: string): Promise<void>;
  /** Replaces a message load that may be stuck instead of waiting behind it. */
  restartSessionMessages(sessionId: string): Promise<void>;
  syncBusySessionMessages?(sessionId: string): Promise<void>;
  loadSessionStatuses(): Promise<Record<string, SessionStatus>>;
  loadSessionStatusSnapshot?(): Promise<SessionStatusSnapshot>;
  /** Skips the recent snapshot that polls share. */
  loadFreshSessionStatusSnapshot(): Promise<SessionStatusSnapshot>;
  /** Shares nothing with polls, not even a request in progress. */
  loadSeparateSessionStatusSnapshot(signal: AbortSignal): Promise<SessionStatusSnapshot>;
  isActiveSession(sessionId: string): boolean;
  getMessages?(): MessageEntry[];
  onSessionSettled?(sessionId: string): void;
  logError(context: string, cause: unknown): void;
};

export class SessionStatusOperations {
  private readonly rechecks = new Map<string, Promise<SessionStatusCheck>>();
  /** When the latest answered separate check of each session started. Older answers are obsolete. */
  private readonly separateChecks = new Map<string, number>();

  constructor(private readonly deps: SessionStatusDependencies) {}

  readonly setSessionStatusEntry = (sessionId: string, status: SessionStatus, idleAt?: number) => {
    const previousStatus = appStore.state.sessionStatus[sessionId];
    sessionStore.setSessionStatusEntry(sessionId, status, idleAt);
    if (
      isRunningSessionStatus(previousStatus) &&
      status.type === 'idle' &&
      !sessionStore.isProviderRetryScheduled(sessionId)
    ) {
      this.deps.onSessionSettled?.(sessionId);
    }
  };

  readonly clearPendingAbort = (sessionId: string | null | undefined) => {
    clearPendingAbortWithDependencies(
      { pendingAbortRetryAttempts: this.deps.pendingAbortRetryAttempts },
      sessionId
    );
  };

  readonly hasPendingAbort = (sessionId: string | null | undefined) => {
    return hasPendingAbortWithDependencies(
      { pendingAbortRetryAttempts: this.deps.pendingAbortRetryAttempts },
      sessionId
    );
  };

  readonly clearPendingAbortTree = (sessionIds: string[]) => {
    clearPendingAbortTreeWithDependencies(
      { pendingAbortRetryAttempts: this.deps.pendingAbortRetryAttempts },
      sessionIds
    );
  };

  readonly markPendingAbortTree = (sessionIds: string[]) => {
    for (const sessionId of sessionIds) sessionStore.cancelProviderRetry(sessionId);
    markPendingAbortTreeWithDependencies(
      {
        pendingAbortRetryAttempts: this.deps.pendingAbortRetryAttempts,
        getSessionStatus: (sessionId) => appStore.state.sessionStatus[sessionId],
      },
      sessionIds
    );
  };

  readonly markPendingAbort = (sessionId: string) => {
    sessionStore.cancelProviderRetry(sessionId);
    markPendingAbortWithDependencies(
      {
        pendingAbortRetryAttempts: this.deps.pendingAbortRetryAttempts,
        getSessionStatus: (id) => appStore.state.sessionStatus[id],
      },
      sessionId
    );
  };

  readonly shouldIgnorePendingAbortStatus = (
    sessionId: string,
    status: SessionStatus | null | undefined
  ) => {
    return shouldIgnorePendingAbortStatusWithDependencies(
      { pendingAbortRetryAttempts: this.deps.pendingAbortRetryAttempts },
      sessionId,
      status
    );
  };

  readonly clearUsageLimitOnResumedProgress = (
    sessionID: string,
    nextStatus?: SessionStatus | null
  ) => {
    clearUsageLimitOnResumedProgressWithDependencies(
      {
        getSessionUsageLimit: (sessionId) => appStore.state.sessionUsageLimits[sessionId],
        setSessionUsageLimit: sessionStore.setSessionUsageLimit,
      },
      sessionID,
      nextStatus
    );
  };

  readonly applyUsageLimitNotice = (
    sessionID: string,
    notice: UsageLimitNotice | null,
    options?: { preserveExistingOnNull?: boolean }
  ) => {
    applyUsageLimitNoticeWithDependencies(
      {
        setSessionUsageLimit: sessionStore.setSessionUsageLimit,
        refreshProviderLimit: this.deps.refreshProviderLimit,
      },
      sessionID,
      notice,
      options
    );
  };

  readonly updateUsageLimitState = (
    sessionID: string,
    status: SessionStatus | null | undefined,
    messages = appStore.state.messages
  ) => {
    updateUsageLimitStateWithDependencies(
      {
        deriveUsageLimitNoticeContext: this.deps.deriveUsageLimitNoticeContext,
        applyUsageLimitNotice: this.applyUsageLimitNotice,
      },
      sessionID,
      status,
      messages
    );
  };

  /** Asks the server, because another client can run a turn in the same session. */
  readonly isSessionRunning = async (sessionId: string): Promise<boolean> => {
    try {
      const { statuses, startedAt } = await this.deps.loadFreshSessionStatusSnapshot();
      return isRunningSessionStatus(
        // An event that arrived during the read is newer than its result.
        sessionStore.isSessionStatusSnapshotStale(sessionId, startedAt)
          ? appStore.state.sessionStatus[sessionId]
          : statuses[sessionId]
      );
    } catch (err) {
      this.deps.logError('isSessionRunning', err);
      return false;
    }
  };

  /** Resolves to what the check established. Failures are logged. */
  readonly recheckSessionStatus = (
    sessionId: string,
    options?: SessionStatusCheckOptions
  ): Promise<SessionStatusCheck> => {
    if (options?.signal) return this.runRecheck(sessionId, options.signal);
    const existing = this.rechecks.get(sessionId);
    if (existing) return existing;

    const recheck = this.runRecheck(sessionId).finally(() => {
      this.rechecks.delete(sessionId);
    });
    this.rechecks.set(sessionId, recheck);
    return recheck;
  };

  private runRecheck(sessionId: string, signal?: AbortSignal): Promise<SessionStatusCheck> {
    return recheckSessionStatusWithDependencies(
      {
        isDocumentVisible: this.deps.isDocumentVisible,
        loadSessionStatuses: this.deps.loadSessionStatuses,
        loadSessionStatusSnapshot: signal
          ? async () => {
              const snapshot = await this.deps.loadSeparateSessionStatusSnapshot(signal);
              this.separateChecks.set(sessionId, snapshot.startedAt);
              return snapshot;
            }
          : this.deps.loadSessionStatusSnapshot,
        isObsolete: (startedAt) => startedAt < (this.separateChecks.get(sessionId) ?? -Infinity),
        answerBeforeMessages: !!signal,
        shouldIgnorePendingAbortStatus: this.shouldIgnorePendingAbortStatus,
        hasPendingAbort: this.hasPendingAbort,
        updateUsageLimitState: this.updateUsageLimitState,
        clearPendingAbort: this.clearPendingAbort,
        stopLoading: uiStore.stopLoading,
        setSessionStatusEntry: sessionStore.setSessionStatusEntry,
        setSessionStatuses: sessionStore.setSessionStatuses,
        shouldResyncSessionAfterIdle: this.deps.shouldResyncSessionAfterIdle,
        syncSession: this.deps.syncSession,
        syncSessionMessages: signal
          ? this.deps.restartSessionMessages
          : this.deps.syncSessionMessages,
        syncBusySessionMessages: this.deps.syncBusySessionMessages,
        startLoading: uiStore.startLoading,
        loadingStartedAt: uiStore.loadingStartedAt,
        loadingLastActivityAt: uiStore.loadingLastActivityAt,
        isActiveSession: this.deps.isActiveSession,
        getCurrentSessionStatus: (id) => appStore.state.sessionStatus[id],
        isProviderRetryScheduled: sessionStore.isProviderRetryScheduled,
        getMessages: this.deps.getMessages,
        logError: this.deps.logError,
      },
      sessionId
    );
  }
}

export function clearPendingAbortWithDependencies(
  deps: { pendingAbortRetryAttempts: Map<string, number | null> },
  sessionId: string | null | undefined
) {
  if (!sessionId) return;
  deps.pendingAbortRetryAttempts.delete(sessionId);
}

export function hasPendingAbortWithDependencies(
  deps: { pendingAbortRetryAttempts: Map<string, number | null> },
  sessionId: string | null | undefined
) {
  return sessionId ? deps.pendingAbortRetryAttempts.has(sessionId) : false;
}

export function clearPendingAbortTreeWithDependencies(
  deps: { pendingAbortRetryAttempts: Map<string, number | null> },
  sessionIds: string[]
) {
  for (const sessionId of sessionIds) {
    clearPendingAbortWithDependencies(deps, sessionId);
  }
}

export function markPendingAbortWithDependencies(
  deps: {
    pendingAbortRetryAttempts: Map<string, number | null>;
    getSessionStatus(sessionId: string): SessionStatus | null | undefined;
  },
  sessionId: string
) {
  const status = deps.getSessionStatus(sessionId);
  deps.pendingAbortRetryAttempts.set(sessionId, status?.type === 'retry' ? status.attempt : null);
}

export function markPendingAbortTreeWithDependencies(
  deps: {
    pendingAbortRetryAttempts: Map<string, number | null>;
    getSessionStatus(sessionId: string): SessionStatus | null | undefined;
  },
  sessionIds: string[]
) {
  for (const sessionId of sessionIds) {
    markPendingAbortWithDependencies(deps, sessionId);
  }
}

export function shouldIgnorePendingAbortStatusWithDependencies(
  deps: { pendingAbortRetryAttempts: Map<string, number | null> },
  sessionId: string,
  status: SessionStatus | null | undefined
) {
  if (!deps.pendingAbortRetryAttempts.has(sessionId)) return false;
  if (!status || status.type === 'idle') return false;
  if (status.type === 'busy') return true;
  if (status.type !== 'retry') return false;

  const abortedAttempt = deps.pendingAbortRetryAttempts.get(sessionId);
  return abortedAttempt == null || status.attempt >= abortedAttempt;
}

export function clearUsageLimitOnResumedProgressWithDependencies(
  deps: {
    getSessionUsageLimit(sessionId: string): UsageLimitNotice | null | undefined;
    setSessionUsageLimit(sessionId: string, notice: UsageLimitNotice | null): void;
  },
  sessionID: string,
  nextStatus?: SessionStatus | null
) {
  const current = deps.getSessionUsageLimit(sessionID);
  if (!current) return;
  if (nextStatus?.type === 'retry') return;
  if (nextStatus?.type === 'busy' && current.source === 'message') return;
  deps.setSessionUsageLimit(sessionID, null);
}

export function applyUsageLimitNoticeWithDependencies(
  deps: {
    setSessionUsageLimit(sessionId: string, notice: UsageLimitNotice | null): void;
    refreshProviderLimit(providerID: string, modelID?: string | null): Promise<void>;
  },
  sessionID: string,
  notice: UsageLimitNotice | null,
  options?: { preserveExistingOnNull?: boolean }
) {
  if (notice) {
    deps.setSessionUsageLimit(sessionID, { ...notice, sessionID });
    if (notice.providerID) {
      void deps.refreshProviderLimit(notice.providerID, notice.modelID);
    }
    return;
  }

  if (!options?.preserveExistingOnNull) {
    deps.setSessionUsageLimit(sessionID, null);
  }
}

export function updateUsageLimitStateWithDependencies(
  deps: {
    deriveUsageLimitNoticeContext(
      sessionId: string,
      messages?: MessageEntry[]
    ): { providerID: string; modelID: string | null | undefined } | null;
    applyUsageLimitNotice(
      sessionId: string,
      notice: UsageLimitNotice | null,
      options?: { preserveExistingOnNull?: boolean }
    ): void;
  },
  sessionID: string,
  status: SessionStatus | null | undefined,
  messages: MessageEntry[]
) {
  const rawNotice = deriveUsageLimitNotice({ sessionID, status, messages });
  const context =
    rawNotice && !rawNotice.providerID
      ? deps.deriveUsageLimitNoticeContext(sessionID, messages)
      : null;
  const notice =
    rawNotice && context
      ? {
          ...rawNotice,
          sessionID,
          providerID: context.providerID,
          modelID: rawNotice.modelID || context.modelID,
        }
      : rawNotice;
  const latestMessage = messages.findLast(
    ({ info }) => info.sessionID === sessionID && !(info.role === 'user' && info.pendingDelivery)
  );
  deps.applyUsageLimitNotice(sessionID, notice, {
    // A status-only load or a prompt awaiting its assistant cannot disprove a
    // cached limit. The current assistant's outcome can.
    preserveExistingOnNull: status?.type === 'idle' && latestMessage?.info.role !== 'assistant',
  });
}

export async function recheckSessionStatusWithDependencies(
  deps: {
    isDocumentVisible(): boolean;
    loadSessionStatuses(): Promise<Record<string, SessionStatus>>;
    loadSessionStatusSnapshot?(): Promise<SessionStatusSnapshot>;
    /** Whether a separate check that started later has already answered. */
    isObsolete?(snapshotStartedAt: number): boolean;
    /** Resolves on a running answer without waiting for messages, whose request may be stuck. */
    answerBeforeMessages?: boolean;
    shouldIgnorePendingAbortStatus(
      sessionId: string,
      status: SessionStatus | null | undefined
    ): boolean;
    hasPendingAbort(sessionId: string | null | undefined): boolean;
    updateUsageLimitState(sessionId: string, status: SessionStatus | null | undefined): void;
    clearPendingAbort(sessionId: string | null | undefined): void;
    stopLoading(): void;
    setSessionStatusEntry?(sessionId: string, status: SessionStatus): void;
    isProviderRetryScheduled?(sessionId: string): boolean;
    setSessionStatuses(
      statuses: Record<string, SessionStatus>,
      options?: SessionStatusSnapshotOptions
    ): Record<string, SessionStatus> | null | void;
    shouldResyncSessionAfterIdle(sessionId: string): boolean;
    syncSession(sessionId: string): Promise<void>;
    syncSessionMessages(sessionId: string): Promise<void>;
    syncBusySessionMessages?(sessionId: string): Promise<void>;
    startLoading(now?: number): void;
    loadingStartedAt?(): number | null;
    loadingLastActivityAt?(): number | null;
    isActiveSession(sessionId: string): boolean;
    getCurrentSessionStatus?(sessionId: string): SessionStatus | null | undefined;
    getMessages?(): MessageEntry[];
    logError(context: string, cause: unknown): void;
  },
  sessionId: string
): Promise<SessionStatusCheck> {
  if (!deps.isDocumentVisible()) return { state: 'failed' };
  try {
    const fallbackStartedAt = captureSessionStatusSnapshotTime();
    const snapshot = deps.loadSessionStatusSnapshot
      ? await deps.loadSessionStatusSnapshot()
      : { statuses: await deps.loadSessionStatuses(), startedAt: fallbackStartedAt };
    const isObsolete = () => deps.isObsolete?.(snapshot.startedAt) === true;
    if (isObsolete()) return { state: 'inconclusive' };
    const { statuses } = snapshot;
    const incomingStatus = statuses[sessionId];
    if (deps.shouldIgnorePendingAbortStatus(sessionId, incomingStatus))
      return { state: 'inconclusive' };
    const applySnapshot = () =>
      deps.setSessionStatuses(
        { ...statuses, [sessionId]: incomingStatus ?? { type: 'idle' } },
        { snapshotStartedAt: snapshot.startedAt }
      );
    applySnapshot();
    const reconciledStatus = deps.getCurrentSessionStatus
      ? deps.getCurrentSessionStatus(sessionId)
      : incomingStatus;

    const abortedRetry = deps.hasPendingAbort(sessionId);
    if (!abortedRetry && deps.isProviderRetryScheduled?.(sessionId)) {
      if (deps.isActiveSession(sessionId)) deps.startLoading();
      return { state: 'running' };
    }
    if (!(abortedRetry && (!reconciledStatus || reconciledStatus.type === 'idle'))) {
      deps.updateUsageLimitState(sessionId, reconciledStatus);
    }
    const status = incomingStatus;
    if (!status || status.type === 'idle') {
      deps.clearPendingAbort(sessionId);
      const syncs: Array<PromiseSettledResult<void>> = [];
      const metadata = settleVoid(deps.syncSession(sessionId));
      // The metadata cannot show how the turn ended, so a separate check does not wait for it.
      if (deps.answerBeforeMessages) void metadata.then((sync) => logRejectedSyncs(deps, [sync]));
      else syncs.push(await metadata);
      const shouldSyncMessages = deps.shouldResyncSessionAfterIdle(sessionId);
      if (shouldSyncMessages) {
        const result = await settleVoid(deps.syncSessionMessages(sessionId));
        syncs.push(result);
      }
      logRejectedSyncs(deps, syncs);
      if (isObsolete()) return { state: 'inconclusive' };
      // An idle session whose messages did not load cannot show how its turn ended.
      const synced = syncs.every((sync) => sync.status === 'fulfilled');
      let state: SessionStatusCheck['state'] = 'idle';
      if (deps.isActiveSession(sessionId)) {
        const messages = deps.getMessages?.() ?? [];
        // Progress received during either sync takes precedence over the idle snapshot,
        // even when the latest assistant message has already completed.
        let currentStatus = deps.getCurrentSessionStatus?.(sessionId);
        const latestMessage = messages.at(-1);
        const settledCompaction =
          !!latestMessage?.parts.length &&
          latestMessage.parts.every(
            (part) => part.type === 'compaction' && part.status !== 'running'
          );
        const awaitsReply =
          !settledCompaction &&
          (hasUnsettledLatestTurn(messages) ||
            latestAssistantFinishedBeforeCurrentLoading(
              messages,
              deps.loadingStartedAt?.() ?? null
            ));
        if (synced && !awaitsReply && isRunningSessionStatus(currentStatus)) {
          // The store kept the running status because the turn looked unfinished. Its messages now
          // show the end, so the same answer applies. Status events since the request still win.
          currentStatus = applySnapshot()?.[sessionId] ?? currentStatus;
        }
        if (awaitsReply || isRunningSessionStatus(currentStatus)) {
          // Only progress that arrived meanwhile can outweigh the idle answer.
          state =
            isRunningSessionStatus(currentStatus) && !isRunningSessionStatus(reconciledStatus)
              ? 'running'
              : 'inconclusive';
          // Without its messages this check is no sign of life, so the quiet time goes on.
          if (synced) deps.startLoading();
          else deps.startLoading(deps.loadingLastActivityAt?.() ?? undefined);
        } else {
          deps.stopLoading();
        }
      }
      return { state: synced ? state : 'failed' };
    }

    if (status.type === 'retry' && deps.isActiveSession(sessionId)) {
      deps.startLoading();
    } else if (status.type === 'busy' && deps.isActiveSession(sessionId)) {
      const syncBusySession = async (): Promise<SessionStatusCheck> => {
        const syncResult = await settleVoid(
          (deps.syncBusySessionMessages ?? deps.syncSessionMessages)(sessionId)
        );
        logRejectedSyncs(deps, [syncResult]);
        if (isObsolete()) return { state: 'inconclusive' };
        const messages = deps.getMessages?.() ?? [];
        const currentStatus = deps.getCurrentSessionStatus?.(sessionId) ?? status;
        if (
          !isRunningSessionStatus(currentStatus) &&
          latestAssistantFinishedBeforeLoading(messages, deps.loadingStartedAt?.() ?? null)
        ) {
          deps.setSessionStatusEntry?.(sessionId, { type: 'idle' });
          deps.stopLoading();
          return { state: 'idle' };
        }
        deps.startLoading();
        return { state: 'running' };
      };
      if (!deps.answerBeforeMessages || !isRunningSessionStatus(reconciledStatus))
        return await syncBusySession();
      deps.startLoading();
      void syncBusySession().catch((err) => deps.logError('recheckSessionStatus', err));
    }
    return { state: 'running' };
  } catch (err) {
    deps.logError('recheckSessionStatus', err);
    return { state: 'failed' };
  }
}

async function settleVoid(promise: Promise<void>): Promise<PromiseSettledResult<void>> {
  try {
    await promise;
    return { status: 'fulfilled', value: undefined };
  } catch (reason) {
    return { status: 'rejected', reason };
  }
}

function logRejectedSyncs(
  deps: { logError(context: string, cause: unknown): void },
  results: PromiseSettledResult<void>[]
) {
  for (const result of results) {
    if (result.status === 'rejected') deps.logError('recheckSessionStatusSync', result.reason);
  }
}

function hasUnsettledLatestTurn(messages: MessageEntry[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]?.info;
    if (!message) continue;
    if (message.role === 'user') return true;
    return !message.error && !message.time.completed;
  }
  return false;
}

function latestAssistantFinishedBeforeCurrentLoading(
  messages: MessageEntry[],
  loadingStartedAt: number | null
) {
  const finishedAt = getLatestAssistantFinishedAt(messages);
  return finishedAt !== null && loadingStartedAt !== null && loadingStartedAt > finishedAt;
}
