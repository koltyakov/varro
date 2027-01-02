import { flush } from 'solid-js';
import {
  BACKGROUND_COMMAND_SUMMARY_CHARS,
  BACKGROUND_STUCK_REASON_CHARS,
} from '../../../shared/background-process';
import {
  isAbortedAssistantError,
  isProviderAuthFailure,
  isSafeguardRefusal,
  isTransientProviderConnectionError,
} from '../../../shared/error-classification';
import type { RetryReservation, ServerEvent } from '../../../shared/protocol';
import {
  createOpenCodeMessageID,
  isAutomaticMessageID,
  toAutomaticMessageID,
} from '../../../shared/opencode-id';
import { serverEvents } from '../../lib/client';
import {
  hasUnsettledToolPart,
  isAssistantMessage,
  latestAssistantFinishedBeforeLoading,
} from '../../lib/message-metrics';
import { isRunningSessionStatus } from '../../lib/session-event-reducer';
import { logWarn } from '../../lib/log';
import { readWebviewInstanceContext } from '../../lib/state-stored-values';
import { isViewAttended } from '../../lib/view-attention';
import {
  invalidateSessionMessageWindowRequests,
  recordSessionMessageSnapshotMutation,
  resetSessionMessageWindowForRefetch,
  type MessageSyncOptions,
} from '../../lib/message-window';
import { hasStreamedFinalResponse } from './session-watchdog';
import { buildInterruptedSessionMessageID } from '../connection-bootstrap';
import { parseUsageLimitNotice, type UsageLimitNotice } from '../../lib/usage-limit';
import { validateFileDiffs } from '../../lib/validate-diffs';
import { appStore } from '../../lib/stores/app-store';
import { permissionsStore } from '../../lib/stores/permissions-store';
import { sessionStore } from '../../lib/stores/session-store';
import { uiStore } from '../../lib/stores/ui-store';
import { isSessionTreeStatusWorking } from '../../lib/state';
import { registerApprovalEventHandlers } from './session-approval-events';
import { isEditorCandidate } from '../../../shared/editor-mcp';
import type {
  AssistantUsagePatch,
  NormalizedSessionEventInfo,
  ToolExecutionTime,
} from './session-event-utils';
import {
  ACTIVE_SESSION_PROGRESS_EVENTS,
  PROJECTED_SESSION_EVENTS,
  STREAMED_COMPLETION_SETTLE_DELAY_MS,
  TRANSCRIPT_SYNC_SESSION_EVENTS,
  currentStreamingSnapshot,
  getAssistantFinishedMessageId,
  getAssistantUsagePatchFromStepEvent,
  getEventString,
  getEventTimestamp,
  getPartDeltaQueueKey,
  getToolExecutionKey,
  hasActiveAssistantReply,
  isCompleteMessageInfo,
  isCompleteMessagePart,
  isContinuationStepEnd,
  isContinuationStepFinish,
  mergeSessionEventInfo,
  normalizeSessionEventInfo,
  syncSessionAgent,
} from './session-event-utils';
import { createProjectedSessionEventHandler } from './session-projected-events';
import { registerReasoningEventHandlers } from './session-reasoning-events';
import type {
  AssistantMessage,
  FileDiff,
  Message,
  MessageEntry,
  Part,
  Permission,
  Session,
  SessionEventInfo,
  SessionStatus,
} from '../../types';
import {
  asRecord,
  isNumber,
  isString,
  type UnknownRecord,
  isObject,
} from '../../lib/runtime-values';

const MISSING_PART_RECOVERY_RETRY_MIN_MS = 100;
const MISSING_PART_RECOVERY_RETRY_MAX_MS = 1_000;
const MISSING_PART_DELTA_MAX_CHARACTERS = 1024 * 1024;

type MissingPartRecovery = {
  sessionID: string;
  messageID: string;
  partID: string;
  text: string | null;
  generation: number;
  syncing: boolean;
  retryDelayMs: number;
  retryTimer?: ReturnType<typeof setTimeout>;
};
const MAX_TRACKED_SESSION_SEQUENCES = 512;
const MAX_TRACKED_IDLE_SETTLEMENTS = 512;
const MAX_EVICTED_SESSION_SEQUENCES = 512;
const MAX_DIRTY_GAP_SESSIONS = 256;
const MAX_OVERFLOW_GAP_RECOVERIES = 16;
const MAX_TOOL_EXECUTION_TIMES = 1_024;
const DIRTY_GAP_RETRY_MIN_MS = 100;
const DIRTY_GAP_RETRY_MAX_MS = 30_000;
const TRANSIENT_CONNECTION_RETRY_DELAY_MS = 5_000;
/** Without a timer while the host is asked for an attempt. */
type PendingProviderRetry = { timer?: ReturnType<typeof setTimeout> };

type SequenceStatus = 'unknown' | 'ok' | 'gap';

type DirtyGapState = {
  generation: number;
  retryDelayMs: number;
  retryPending: boolean;
  retryTimer?: ReturnType<typeof setTimeout>;
  syncing: boolean;
};

function runGapSync(
  operation: () => Promise<void | boolean | object>
): Promise<void | boolean | object> {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(error);
  }
}

function isSessionNotFoundError<T>(error: T) {
  return error instanceof Error && /^404\b.*session not found/i.test(error.message);
}

type EventHandlerDependencies = {
  getActiveSessionId(): string | null;
  getSessionStatus(sessionId: string): SessionStatus | null | undefined;
  isSessionTreeStatusWorking?(sessionId: string): boolean;
  isSessionInActiveTree?(sessionId: string): boolean;
  getMessages(): MessageEntry[];
  userMessageUpdated?(message: Message): void;
  findMessageById?(messageId: string): MessageEntry | null;
  findMessagePart?(messageId: string, partId: string): Part | null;
  isMessageRemovalDeferred?(sessionId: string, messageId: string): boolean;
  handoffTodosToMessages(messages?: MessageEntry[]): boolean;
  upsertSession(info: Session): void;
  setSessionCompacting(sessionId: string, compacting: boolean): void;
  removeDeletedSessionTree(sessionId: string): void;
  shouldIgnorePendingAbortStatus(sessionId: string, status: SessionStatus): boolean;
  hasPendingAbort(sessionId: string | null | undefined): boolean;
  markPendingAbort(sessionId: string): void;
  clearPendingAbort(sessionId: string | null | undefined): void;
  setSessionStatusEntry(sessionId: string, status: SessionStatus, idleAt?: number): void;
  clearUsageLimitOnResumedProgress(sessionId: string, status?: SessionStatus | null): void;
  updateUsageLimitState(sessionId: string, status: SessionStatus | null | undefined): void;
  syncSession(
    sessionId: string,
    options?: { shouldApply(): boolean }
  ): Promise<void | boolean | object>;
  repairSessionTitle?(sessionId: string): Promise<void | boolean | object>;
  shouldResyncSessionAfterIdle(sessionId: string): boolean;
  syncSessionMessages(
    sessionId: string,
    options?: MessageSyncOptions
  ): Promise<void | boolean | object>;
  /** Diagnostics: why the next message-history sync for this session runs. */
  noteMessageSyncReason?(sessionId: string, reason: string): void;
  /** Events were missed, so the next transcript for this session can hold output nobody saw. */
  expectMissedTranscript?(sessionId: string): void;
  recheckSessionStatus?(sessionId: string): Promise<void | boolean | object>;
  applyUsageLimitNotice(
    sessionId: string,
    notice: UsageLimitNotice | null,
    options?: { preserveExistingOnNull?: boolean }
  ): void;
  syncTodosFromMessages<T>(messages?: MessageEntry[], latestEventPayload?: T): void;
  syncTodosForSession?(
    sessionId: string,
    messages?: MessageEntry[]
  ): Promise<void | boolean | object>;
  shouldAutoApprovePermissions(sessionId: string): boolean;
  shouldAutoJudgePermissions?(sessionId: string, action: string): boolean;
  isPermissionSessionKnown?(sessionId: string): boolean;
  syncPermissionSession?(sessionId: string): Promise<void | boolean | object>;
  judgePermission?(permission: Permission): Promise<void | boolean | object>;
  permissionReplied?(permissionId: string): void;
  permissionVisible?(permissionId: string): void;
  fullAccessReplyFailed?(permission: Permission, cause: unknown): void;
  syncPendingPermissions?(options?: { fresh: boolean }): Promise<void | boolean | object>;
  reconcileServerState?(): Promise<void | boolean | object>;
  invalidateMessageSync?(sessionId: string): void;
  respondPermission(
    sessionId: string,
    permissionId: string,
    response: 'once' | 'always' | 'reject',
    options?: { rethrow?: boolean }
  ): Promise<void | boolean | object>;
  respondAutomaticPermission?: EventHandlerDependencies['respondPermission'];
  setDiffs(diffs: FileDiff[]): void;
  abortRemoteSession(sessionId: string, directory?: string): Promise<void | boolean | object>;
  continueInterruptedSession?(
    sessionId: string,
    options?: { messageID: string }
  ): Promise<void | boolean | object>;
  /** The retry budget that all views and Varro apps share. Without it nothing is retried. */
  providerRetries?: {
    reserve(sessionId: string, unsent?: string): Promise<RetryReservation>;
    claim(sessionId: string, failedMessageID: string, messageID: string): Promise<boolean>;
  };
  logError(context: string, cause: unknown): void;
  isPermissionAutomationOwner?(): boolean;
};

type EventHandlerOperationDependencies = {
  todoSyncOperations: Pick<
    EventHandlerDependencies,
    'handoffTodosToMessages' | 'syncTodosFromMessages' | 'syncTodosForSession'
  >;
  sessionLifecycleOperations: Pick<
    EventHandlerDependencies,
    'upsertSession' | 'removeDeletedSessionTree'
  >;
  sessionStatusOperations: Pick<
    EventHandlerDependencies,
    | 'shouldIgnorePendingAbortStatus'
    | 'hasPendingAbort'
    | 'markPendingAbort'
    | 'clearPendingAbort'
    | 'clearUsageLimitOnResumedProgress'
    | 'updateUsageLimitState'
    | 'applyUsageLimitNotice'
    | 'recheckSessionStatus'
    | 'setSessionStatusEntry'
  >;
  sessionSyncOperations: Pick<
    EventHandlerDependencies,
    'syncSession' | 'syncSessionMessages' | 'noteMessageSyncReason' | 'expectMissedTranscript'
  >;
  repairSessionTitle?: EventHandlerDependencies['repairSessionTitle'];
  userMessageUpdated?: EventHandlerDependencies['userMessageUpdated'];
  sessionApprovalOperations: Pick<
    EventHandlerDependencies,
    | 'respondPermission'
    | 'judgePermission'
    | 'permissionReplied'
    | 'permissionVisible'
    | 'fullAccessReplyFailed'
    | 'isPermissionSessionKnown'
    | 'syncPermissionSession'
  > & {
    respondAutomaticPermission?: EventHandlerDependencies['respondAutomaticPermission'];
  };
  syncPendingPermissions?: EventHandlerDependencies['syncPendingPermissions'];
  reconcileServerState?: EventHandlerDependencies['reconcileServerState'];
  invalidateMessageSync?: EventHandlerDependencies['invalidateMessageSync'];
  isMessageRemovalDeferred?: EventHandlerDependencies['isMessageRemovalDeferred'];
  abortRemoteSession: EventHandlerDependencies['abortRemoteSession'];
  continueInterruptedSession: NonNullable<EventHandlerDependencies['continueInterruptedSession']>;
  providerRetries: NonNullable<EventHandlerDependencies['providerRetries']>;
  logError: EventHandlerDependencies['logError'];
  isPermissionAutomationOwner?(): boolean;
};

export class SessionEventHandlerOperations {
  constructor(private readonly deps: EventHandlerOperationDependencies) {}

  readonly registerSessionEventHandlers = () => {
    return registerSessionEventHandlers({
      getActiveSessionId: () => appStore.state.activeSessionId,
      getSessionStatus: (sessionId) => appStore.state.sessionStatus[sessionId],
      isSessionInActiveTree: (sessionId) => {
        const activeSessionId = appStore.state.activeSessionId;
        if (!activeSessionId) return false;

        return (
          (sessionStore.getSessionTreeRootId(sessionId) || sessionId) ===
          (sessionStore.getSessionTreeRootId(activeSessionId) || activeSessionId)
        );
      },
      getMessages: () => appStore.state.messages,
      userMessageUpdated: this.deps.userMessageUpdated,
      findMessageById: sessionStore.getMessageById,
      findMessagePart: sessionStore.getMessagePartById,
      isMessageRemovalDeferred: this.deps.isMessageRemovalDeferred,
      handoffTodosToMessages: this.deps.todoSyncOperations.handoffTodosToMessages,
      upsertSession: this.deps.sessionLifecycleOperations.upsertSession,
      setSessionCompacting: sessionStore.setSessionCompacting,
      removeDeletedSessionTree: this.deps.sessionLifecycleOperations.removeDeletedSessionTree,
      shouldIgnorePendingAbortStatus:
        this.deps.sessionStatusOperations.shouldIgnorePendingAbortStatus,
      hasPendingAbort: this.deps.sessionStatusOperations.hasPendingAbort,
      markPendingAbort: this.deps.sessionStatusOperations.markPendingAbort,
      clearPendingAbort: this.deps.sessionStatusOperations.clearPendingAbort,
      setSessionStatusEntry: this.deps.sessionStatusOperations.setSessionStatusEntry,
      clearUsageLimitOnResumedProgress:
        this.deps.sessionStatusOperations.clearUsageLimitOnResumedProgress,
      updateUsageLimitState: this.deps.sessionStatusOperations.updateUsageLimitState,
      syncSession: this.deps.sessionSyncOperations.syncSession,
      repairSessionTitle: this.deps.repairSessionTitle,
      shouldResyncSessionAfterIdle: (sessionId) => {
        const activeSessionId = appStore.state.activeSessionId;
        if (!activeSessionId) return false;
        return (
          (sessionStore.getSessionTreeRootId(sessionId) || sessionId) ===
          (sessionStore.getSessionTreeRootId(activeSessionId) || activeSessionId)
        );
      },
      syncSessionMessages: this.deps.sessionSyncOperations.syncSessionMessages,
      noteMessageSyncReason: this.deps.sessionSyncOperations.noteMessageSyncReason,
      expectMissedTranscript: this.deps.sessionSyncOperations.expectMissedTranscript,
      recheckSessionStatus: this.deps.sessionStatusOperations.recheckSessionStatus,
      applyUsageLimitNotice: this.deps.sessionStatusOperations.applyUsageLimitNotice,
      syncTodosFromMessages: this.deps.todoSyncOperations.syncTodosFromMessages,
      syncTodosForSession: this.deps.todoSyncOperations.syncTodosForSession,
      shouldAutoApprovePermissions: (sessionId) =>
        this.deps.isPermissionAutomationOwner?.() !== false &&
        !permissionsStore.isSessionPermissionModePending(sessionId) &&
        !permissionsStore.isPermissionModeRecoveryPending(sessionId) &&
        permissionsStore.getPermissionModeForSession(sessionId) === 'full',
      shouldAutoJudgePermissions: (sessionId, action) =>
        this.deps.isPermissionAutomationOwner?.() !== false &&
        !permissionsStore.isSessionPermissionModePending(sessionId) &&
        !permissionsStore.isPermissionModeRecoveryPending(sessionId) &&
        (permissionsStore.getPermissionModeForSession(sessionId) === 'auto' ||
          isEditorCandidate(action, appStore.state.editorMcpName)),
      isPermissionSessionKnown: this.deps.sessionApprovalOperations.isPermissionSessionKnown,
      syncPermissionSession: this.deps.sessionApprovalOperations.syncPermissionSession,
      judgePermission: this.deps.sessionApprovalOperations.judgePermission,
      permissionReplied: this.deps.sessionApprovalOperations.permissionReplied,
      permissionVisible: this.deps.sessionApprovalOperations.permissionVisible,
      fullAccessReplyFailed: this.deps.sessionApprovalOperations.fullAccessReplyFailed,
      syncPendingPermissions: this.deps.syncPendingPermissions,
      reconcileServerState: this.deps.reconcileServerState,
      invalidateMessageSync: this.deps.invalidateMessageSync,
      respondPermission: this.deps.sessionApprovalOperations.respondPermission,
      respondAutomaticPermission: this.deps.sessionApprovalOperations.respondAutomaticPermission,
      setDiffs: sessionStore.setDiffs,
      abortRemoteSession: this.deps.abortRemoteSession,
      continueInterruptedSession: this.deps.continueInterruptedSession,
      providerRetries: this.deps.providerRetries,
      isPermissionAutomationOwner: this.deps.isPermissionAutomationOwner,
      logError: this.deps.logError,
    });
  };
}

export function registerSessionEventHandlers(deps: EventHandlerDependencies) {
  const cleanups: Array<() => void> = [];
  const messageSyncs = new Map<string, Promise<void | boolean | object>>();
  const pendingTranscriptMessageSyncs = new Map<string, MessageSyncOptions | undefined>();
  const pendingMissingPartDeltas = new Map<string, MissingPartRecovery>();
  const toolExecutionTimes = new Map<string, ToolExecutionTime>();
  const pendingProviderRetries = new Map<string, PendingProviderRetry>();
  const providerRetryMessageIDs = new Map<string, string>();
  const cancelledProviderRetries = new Set<string>();
  /** Chats with a new prompt on OpenCode v2 that has not started. The stopped turn can end later. */
  const admittedPrompts = new Set<string>();
  // Per-session debounce timers for the optimistic streamed-completion settle.
  const streamedCompletionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const settledIdleSessions = new Set<string>();
  const pendingTerminalStepSettles = new Map<string, number>();
  // Per-session durable sequence cursor, advanced by synchronized events (ephemeral
  // delta fragments carry no `seq`). Lets us resync only when a durable event was
  // actually missed, instead of defensively on every progress event.
  const lastSeqBySession = new Map<string, number>();
  const archiveRefreshes = new Map<string, ServerEvent>();
  // A lower seq may be a stale replay or a server reset. Keep the old cursor until
  // canonical repair succeeds and the lower sequence advances.
  const pendingSequenceResets = new Map<string, { seq: number; repaired: boolean }>();
  const evictedSequenceSessions = new Set<string>();
  // A cursor can advance past a gap before reconciliation finishes. Keep the session
  // dirty until both canonical metadata and transcript reads succeed.
  const dirtyGaps = new Map<string, DirtyGapState>();
  const overflowGapRecoveries = new Set<string>();
  let sequenceEvictionOverflow = false;
  let dirtyGapOverflowLogged = false;
  let disposed = false;
  let pendingPermissionSync = false;
  let serverReconciliation: Promise<void | boolean | object> | null = null;
  const removeDeletedSession = (sessionId: string) => {
    archiveRefreshes.delete(sessionId);
    settledIdleSessions.delete(sessionId);
    clearTimeout(pendingProviderRetries.get(sessionId)?.timer);
    pendingProviderRetries.delete(sessionId);
    sessionStore.retainProviderRetryStatus(sessionId, null);
    providerRetryMessageIDs.delete(sessionId);
    cancelledProviderRetries.delete(sessionId);
    admittedPrompts.delete(sessionId);
    const dirtyGap = dirtyGaps.get(sessionId);
    if (dirtyGap?.retryTimer !== undefined) clearTimeout(dirtyGap.retryTimer);
    dirtyGaps.delete(sessionId);
    deps.removeDeletedSessionTree(sessionId);
  };
  // Returns 'unknown' when the event carries no seq (e.g. an ephemeral delta - caller
  // keeps its default behavior), 'ok' when the event is in order or a duplicate, or 'gap'
  // when at least one durable event was skipped (a targeted resync is warranted).
  const rememberSequenceEviction = (sessionId: string) => {
    if (sequenceEvictionOverflow || evictedSequenceSessions.has(sessionId)) return;
    if (evictedSequenceSessions.size >= MAX_EVICTED_SESSION_SEQUENCES) {
      evictedSequenceSessions.clear();
      sequenceEvictionOverflow = true;
      return;
    }
    evictedSequenceSessions.add(sessionId);
  };
  const invalidateSequenceCursor = (sessionId: string) => {
    lastSeqBySession.delete(sessionId);
    pendingSequenceResets.delete(sessionId);
    rememberSequenceEviction(sessionId);
  };
  const noteSeq = (
    sessionId: string | null | undefined,
    seq: number | undefined,
    sequenceStart?: number
  ): SequenceStatus => {
    if (!sessionId || !isNumber(seq) || !Number.isFinite(seq)) return 'unknown';
    const rangeStart =
      isNumber(sequenceStart) && Number.isFinite(sequenceStart) && sequenceStart <= seq
        ? sequenceStart
        : seq;
    const last = lastSeqBySession.get(sessionId);
    if (last === undefined) {
      const requiresRecovery =
        sequenceEvictionOverflow || evictedSequenceSessions.delete(sessionId);
      while (lastSeqBySession.size >= MAX_TRACKED_SESSION_SEQUENCES) {
        const oldestSessionId = lastSeqBySession.keys().next().value;
        if (oldestSessionId === undefined) break;
        lastSeqBySession.delete(oldestSessionId);
        pendingSequenceResets.delete(oldestSessionId);
        rememberSequenceEviction(oldestSessionId);
      }
      lastSeqBySession.set(sessionId, seq);
      return requiresRecovery ? 'gap' : 'ok';
    }
    if (seq === last) return 'ok';
    if (seq < last) {
      const reset = pendingSequenceResets.get(sessionId);
      if (reset?.repaired && seq === reset.seq + 1) {
        pendingSequenceResets.delete(sessionId);
        lastSeqBySession.set(sessionId, seq);
        return 'ok';
      }
      if (!reset || reset.repaired || seq > reset.seq) {
        pendingSequenceResets.set(sessionId, { seq, repaired: false });
      }
      return 'gap';
    }
    pendingSequenceResets.delete(sessionId);
    lastSeqBySession.set(sessionId, seq);
    return rangeStart <= last + 1 ? 'ok' : 'gap';
  };
  const isSessionInActiveTree = (sessionId: string | null | undefined) => {
    if (!sessionId) return false;
    if (deps.isSessionInActiveTree) return deps.isSessionInActiveTree(sessionId);
    return sessionId === deps.getActiveSessionId();
  };
  const findMessageById = (messageId: string) =>
    deps.findMessageById?.(messageId) ??
    deps.getMessages().find((entry) => entry.info.id === messageId) ??
    null;
  const findMessagePart = (messageId: string, partId: string) =>
    deps.findMessagePart?.(messageId, partId) ??
    findMessageById(messageId)?.parts.find((part) => part.id === partId) ??
    null;
  const invalidateMessageLoads = (sessionId: string, resetHistory = false) => {
    deps.invalidateMessageSync?.(sessionId);
    if (resetHistory) resetSessionMessageWindowForRefetch(sessionId);
    else invalidateSessionMessageWindowRequests(sessionId);
  };
  const isActiveTreeWorking = () => {
    const activeSessionId = deps.getActiveSessionId();
    if (!activeSessionId) return false;
    if (deps.isSessionTreeStatusWorking) return deps.isSessionTreeStatusWorking(activeSessionId);
    // The status event and loading indicator publish together. The committed store
    // still has the previous status here, including for other events in this batch.
    let working = false;
    appStore.setState((draft) => {
      working = isSessionTreeStatusWorking(activeSessionId, draft.sessionStatus);
    });
    return working;
  };
  const messagesForSession = (sessionId: string) =>
    deps.getMessages().filter((entry) => entry.info.sessionID === sessionId);
  const isStaleProgressAfterFinishedAssistant = (sessionId: string) =>
    isSessionInActiveTree(sessionId) &&
    latestAssistantFinishedBeforeLoading(messagesForSession(sessionId), uiStore.loadingStartedAt());
  const requestMessages = (sessionId: string, options?: MessageSyncOptions) => {
    const request = options
      ? deps.syncSessionMessages(sessionId, options)
      : deps.syncSessionMessages(sessionId);
    void request.then(
      () => {
        if (disposed || !projectedSessionEvents.applyMissedToolEvents(sessionId)) return;
        recordSessionMessageSnapshotMutation(sessionId);
      },
      // The caller reports a failed load.
      () => {}
    );
    return request;
  };
  const syncMessages = (sessionId: string, reason: string, options?: MessageSyncOptions) => {
    deps.noteMessageSyncReason?.(sessionId, reason);
    return requestMessages(sessionId, options);
  };
  const scheduleMessageSync = (
    sessionId: string,
    ensureLatest = false,
    reason: string | null = 'session event',
    options?: MessageSyncOptions
  ) => {
    if (disposed) return;
    if (messageSyncs.has(sessionId)) {
      if (!ensureLatest) return;
      // One request serves every queued caller, so it covers what the most demanding one needs.
      const queued = pendingTranscriptMessageSyncs.has(sessionId)
        ? pendingTranscriptMessageSyncs.get(sessionId)
        : options;
      pendingTranscriptMessageSyncs.set(sessionId, queued && options);
      if (reason) deps.noteMessageSyncReason?.(sessionId, reason);
      return;
    }

    if (reason) deps.noteMessageSyncReason?.(sessionId, reason);
    const request = requestMessages(sessionId, options);
    messageSyncs.set(sessionId, request);
    void request
      .then(() => {
        if (disposed) return;
        const completedAt = pendingTerminalStepSettles.get(sessionId);
        if (completedAt === undefined) return;
        pendingTerminalStepSettles.delete(sessionId);
        if (!settleLatestAssistantOnIdle(sessionId, completedAt)) return;
        reconcileCompletedAssistantStep(sessionId);
      })
      .catch((err) => {
        if (!disposed) deps.logError('syncSessionMessages', err);
      })
      .finally(() => {
        if (disposed) return;
        messageSyncs.delete(sessionId);
        if (!pendingTranscriptMessageSyncs.has(sessionId)) return;
        const queued = pendingTranscriptMessageSyncs.get(sessionId);
        pendingTranscriptMessageSyncs.delete(sessionId);
        // Its reason was noted when it was queued.
        scheduleMessageSync(sessionId, false, null, queued);
      });
  };
  function scheduleDirtyGapRetry(sessionId: string, state: DirtyGapState) {
    if (
      disposed ||
      state.syncing ||
      state.retryTimer !== undefined ||
      dirtyGaps.get(sessionId) !== state
    ) {
      return;
    }
    const delayMs = state.retryDelayMs;
    state.retryDelayMs = Math.min(state.retryDelayMs * 2, DIRTY_GAP_RETRY_MAX_MS);
    state.retryTimer = setTimeout(() => {
      state.retryTimer = undefined;
      recoverDirtyGap(sessionId, state);
    }, delayMs);
  }
  function recoverDirtyGap(sessionId: string, state: DirtyGapState) {
    if (
      disposed ||
      state.syncing ||
      state.retryTimer !== undefined ||
      dirtyGaps.get(sessionId) !== state
    ) {
      return;
    }

    state.syncing = true;
    state.retryPending = false;
    const generation = state.generation;
    const metadataSync = runGapSync(() =>
      deps.syncSession(sessionId, {
        shouldApply: () =>
          !disposed &&
          dirtyGaps.get(sessionId) === state &&
          state.syncing &&
          state.generation === generation &&
          !state.retryPending,
      })
    );
    const transcriptSync = runGapSync(() => syncMessages(sessionId, 'event sequence gap'));
    void Promise.allSettled([metadataSync, transcriptSync]).then(
      ([metadataResult, transcriptResult]) => {
        if (disposed || dirtyGaps.get(sessionId) !== state) return;
        state.syncing = false;
        if (
          metadataResult.status === 'rejected' &&
          isSessionNotFoundError(metadataResult.reason) &&
          state.generation === generation &&
          !state.retryPending
        ) {
          removeDeletedSession(sessionId);
          return;
        }
        if (metadataResult.status === 'rejected') {
          deps.logError('syncSession', metadataResult.reason);
        }
        if (transcriptResult.status === 'rejected') {
          deps.logError('syncSessionMessages', transcriptResult.reason);
        }
        const succeeded =
          metadataResult.status === 'fulfilled' && transcriptResult.status === 'fulfilled';
        if (succeeded && state.generation === generation && !state.retryPending) {
          const reset = pendingSequenceResets.get(sessionId);
          if (reset) reset.repaired = true;
          dirtyGaps.delete(sessionId);
          return;
        }
        if (succeeded) {
          state.retryDelayMs = DIRTY_GAP_RETRY_MIN_MS;
          recoverDirtyGap(sessionId, state);
          return;
        }
        scheduleDirtyGapRetry(sessionId, state);
      }
    );
  }
  const recoverOverflowGap = (sessionId: string) => {
    if (disposed || overflowGapRecoveries.has(sessionId)) return;
    if (overflowGapRecoveries.size >= MAX_OVERFLOW_GAP_RECOVERIES) {
      if (!dirtyGapOverflowLogged) {
        dirtyGapOverflowLogged = true;
        deps.logError(
          'sessionEventGapOverflow',
          new Error('Too many unresolved session event gaps')
        );
      }
      return;
    }

    overflowGapRecoveries.add(sessionId);
    const shouldApply = () => !disposed && overflowGapRecoveries.has(sessionId);
    const metadataSync = runGapSync(() => deps.syncSession(sessionId, { shouldApply }));
    const transcriptSync = runGapSync(() => syncMessages(sessionId, 'event sequence overflow'));
    void Promise.allSettled([metadataSync, transcriptSync]).then(
      ([metadataResult, transcriptResult]) => {
        if (disposed) return;
        overflowGapRecoveries.delete(sessionId);
        if (metadataResult.status === 'rejected') {
          deps.logError('syncSession', metadataResult.reason);
        }
        if (transcriptResult.status === 'rejected') {
          deps.logError('syncSessionMessages', transcriptResult.reason);
        }
      }
    );
  };
  const markDirtyGap = (sessionId: string) => {
    let state = dirtyGaps.get(sessionId);
    if (!state) {
      if (dirtyGaps.size >= MAX_DIRTY_GAP_SESSIONS) {
        invalidateSequenceCursor(sessionId);
        recoverOverflowGap(sessionId);
        return;
      }
      state = {
        generation: 0,
        retryDelayMs: DIRTY_GAP_RETRY_MIN_MS,
        retryPending: false,
        syncing: false,
      };
      dirtyGaps.set(sessionId, state);
    }
    state.generation += 1;
    if (state.syncing) state.retryPending = true;
    recoverDirtyGap(sessionId, state);
  };
  const sequenceStatusByEvent = new WeakMap<ServerEvent, SequenceStatus>();
  // Sequence-sensitive handlers observe before their early returns; the wildcard
  // below covers every other durable event type.
  const observeSequence = (event: ServerEvent): SequenceStatus => {
    const observed = sequenceStatusByEvent.get(event);
    if (observed) return observed;

    const sessionId = getServerEventSessionId(event);
    const status = noteSeq(sessionId, event.seq, event.sequenceStart);
    sequenceStatusByEvent.set(event, status);
    if (sessionId && event.seq !== undefined) {
      if (status === 'gap') {
        markDirtyGap(sessionId);
        schedulePendingPermissionSync();
      } else {
        const dirty = dirtyGaps.get(sessionId);
        if (dirty) {
          dirty.retryPending = true;
          recoverDirtyGap(sessionId, dirty);
        }
      }
    }
    return status;
  };
  const refreshSettledTodos = (sessionId: string) => {
    const sync = deps.syncTodosForSession?.(sessionId, deps.getMessages());
    if (!sync) return;
    sync.catch((err) => deps.logError('syncTodosForSession', err));
  };
  const ignoreStaleProgressAfterFinishedAssistant = (sessionId: string) => {
    if (!isStaleProgressAfterFinishedAssistant(sessionId)) return false;
    return true;
  };
  const ignoreStaleProgressForCompletedMessage = (sessionId: string, messageId: string) => {
    if (!isSessionInActiveTree(sessionId)) return false;
    const message = findMessageById(messageId)?.info;
    if (!message || message.sessionID !== sessionId || message.role !== 'assistant') return false;
    const finishedAt = message.time.completed ?? (message.error ? message.time.created : null);
    if (finishedAt === null) return false;
    const startedAt = uiStore.loadingStartedAt();
    if (startedAt !== null && startedAt > finishedAt) return false;
    return true;
  };
  const markSessionProgress = (sessionId: string) => {
    // Any genuine progress (more text, a tool call, reasoning) means the turn is
    // not done and a previous non-limit error is no longer terminal. Cancel a
    // pending recheck so it can't fire mid-turn.
    clearStreamedCompletionTimer(sessionId);
    settledIdleSessions.delete(sessionId);
    deps.setSessionStatusEntry(sessionId, { type: 'busy' });
    sessionStore.setSessionFailed(sessionId, false);
    deps.clearUsageLimitOnResumedProgress(sessionId, { type: 'busy' });
    if (isSessionInActiveTree(sessionId)) uiStore.startLoading();
  };
  const clearStreamedCompletionTimer = (sessionId: string) => {
    const timer = streamedCompletionTimers.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    streamedCompletionTimers.delete(sessionId);
  };
  // Check both committed answer parts and the live text buffer.
  const isStreamedFinalResponse = (sessionId: string) =>
    hasStreamedFinalResponse(deps.getMessages(), sessionId, currentStreamingSnapshot());
  // When final text has streamed and a brief quiet window passes with no further
  // progress, recheck server-authoritative status. Do not settle locally here:
  // a quiet text stream can still be followed by a tool call.
  const scheduleStreamedCompletionSettle = (sessionId: string) => {
    clearStreamedCompletionTimer(sessionId);
    if (!isSessionInActiveTree(sessionId)) return;
    if (deps.hasPendingAbort(sessionId) || !isStreamedFinalResponse(sessionId)) return;
    const timer = setTimeout(() => {
      streamedCompletionTimers.delete(sessionId);
      runStreamedCompletionSettle(sessionId);
    }, STREAMED_COMPLETION_SETTLE_DELAY_MS);
    streamedCompletionTimers.set(sessionId, timer);
  };
  const runStreamedCompletionSettle = (sessionId: string) => {
    if (deps.hasPendingAbort(sessionId) || !isStreamedFinalResponse(sessionId)) return;
    void deps
      .recheckSessionStatus?.(sessionId)
      .catch((err) => deps.logError('streamedCompletionRecheck', err));
  };
  const isActiveChatVisible = (sessionId: string) =>
    sessionId === deps.getActiveSessionId() &&
    (readWebviewInstanceContext()?.surface === 'editor' || !uiStore.sessionListOwnsComposer());
  const handleSessionIdle = (
    sessionId: string,
    abortedRetry: boolean,
    status: Extract<SessionStatus, { type: 'idle' }> = { type: 'idle' },
    idleAt?: number
  ) => {
    if (disposed) return;
    const alreadySettled = settledIdleSessions.has(sessionId);
    if (!alreadySettled) {
      while (settledIdleSessions.size >= MAX_TRACKED_IDLE_SETTLEMENTS) {
        const oldestSessionId = settledIdleSessions.values().next().value;
        if (oldestSessionId === undefined) break;
        settledIdleSessions.delete(oldestSessionId);
      }
    }
    settledIdleSessions.add(sessionId);
    const hadActiveAssistantReply = hasActiveAssistantReply(deps.getMessages());
    if (!alreadySettled) settleLatestAssistantOnIdle(sessionId, idleAt ?? Date.now());
    deps.clearPendingAbort(sessionId);
    sessionStore.setSessionCompacting(sessionId, false);
    if (idleAt === undefined) deps.setSessionStatusEntry(sessionId, status);
    else deps.setSessionStatusEntry(sessionId, status, idleAt);
    if (!abortedRetry) deps.updateUsageLimitState(sessionId, status);
    if (sessionId === deps.getActiveSessionId()) {
      if (isActiveTreeWorking()) uiStore.startLoading();
      else uiStore.stopLoading();
    } else if (isSessionInActiveTree(sessionId) && !isActiveTreeWorking()) {
      uiStore.stopLoading();
    }
    if (alreadySettled) return;
    // OpenCode can decline parallel calls but publish only the first reply.
    // Only a snapshot started after settlement can confirm which asks remain.
    if (appStore.state.permissions.some((permission) => permission.sessionID === sessionId)) {
      void deps
        .syncPendingPermissions?.({ fresh: true })
        .catch((err) => deps.logError('syncPendingPermissions after idle', err));
    }
    deps
      .syncSession(sessionId)
      .catch((err) => logWarn('session-event syncSession after session.idle', err));
    deps.repairSessionTitle?.(sessionId).catch((err) => deps.logError('repairSessionTitle', err));
    if (sessionId === deps.getActiveSessionId()) {
      const activeMessages = deps.getMessages();
      const shouldResyncActiveMessages =
        activeMessages.length === 0 ||
        abortedRetry ||
        activeMessages.some(
          ({ info }) =>
            info.sessionID === sessionId && info.role === 'user' && !!info.pendingDelivery
        ) ||
        hadActiveAssistantReply ||
        hasActiveAssistantReply(activeMessages);
      if (isActiveChatVisible(sessionId) && isViewAttended()) {
        if (idleAt === undefined) sessionStore.markSessionSeen(sessionId);
        else sessionStore.markSessionSeen(sessionId, idleAt);
      }
      const handedOffTodos = deps.handoffTodosToMessages();
      refreshSettledTodos(sessionId);
      if (
        (shouldResyncActiveMessages || !handedOffTodos) &&
        deps.shouldResyncSessionAfterIdle(sessionId)
      ) {
        syncMessages(sessionId, 'idle resync').catch((err) =>
          deps.logError('syncSessionMessages', err)
        );
      }
    } else if (isSessionInActiveTree(sessionId) && deps.shouldResyncSessionAfterIdle(sessionId)) {
      syncMessages(sessionId, 'idle resync').catch((err) =>
        deps.logError('syncSessionMessages', err)
      );
    }
  };
  const reconcileCompletedAssistantStep = (sessionId: string) => {
    // Legacy step events can recover a missing idle signal, but a provider
    // response must never override execution that the server still reports running.
    if (!isRunningSessionStatus(deps.getSessionStatus(sessionId))) {
      handleSessionIdle(sessionId, deps.hasPendingAbort(sessionId));
    }
    void deps
      .recheckSessionStatus?.(sessionId)
      .catch((err) => deps.logError('recheckSessionStatus after assistant step', err));
  };
  const recordToolExecutionTime = (eventName: string, props: UnknownRecord) => {
    const sessionId = isString(props.sessionID) ? props.sessionID : null;
    const callId = isString(props.callID) ? props.callID : null;
    if (!sessionId || !callId) return null;

    const key = getToolExecutionKey(sessionId, callId);
    const existing = toolExecutionTimes.get(key) || {};
    const timestamp = getEventTimestamp(props);
    const remember = (timing: ToolExecutionTime) => {
      toolExecutionTimes.delete(key);
      toolExecutionTimes.set(key, timing);
      while (toolExecutionTimes.size > MAX_TOOL_EXECUTION_TIMES) {
        const oldestKey = toolExecutionTimes.keys().next().value;
        if (oldestKey === undefined) break;
        toolExecutionTimes.delete(oldestKey);
      }
    };
    if (eventName === 'session.next.tool.called' || eventName === 'session.next.shell.started') {
      remember(
        existing.end !== undefined && existing.start === undefined
          ? { ...existing, start: timestamp }
          : { start: timestamp }
      );
      return { sessionId, callId, ended: false };
    }
    if (
      eventName === 'session.next.tool.success' ||
      eventName === 'session.next.tool.failed' ||
      eventName === 'session.next.shell.ended'
    ) {
      remember({ ...existing, end: timestamp });
      return { sessionId, callId, ended: true };
    }

    return null;
  };
  const applyToolExecutionTime = (part: Part): Part => {
    if (part.type !== 'tool') return part;
    const timing = toolExecutionTimes.get(getToolExecutionKey(part.sessionID, part.callID));
    if (!timing?.start) return part;

    const state = part.state;
    if (state.status === 'running') {
      return { ...part, state: { ...state, time: { ...state.time, start: timing.start } } };
    }
    if (
      (state.status === 'completed' || state.status === 'error') &&
      timing.end !== undefined &&
      timing.end >= timing.start
    ) {
      return {
        ...part,
        state: { ...state, time: { ...state.time, start: timing.start, end: timing.end } },
      };
    }

    return part;
  };
  const updateExistingToolPartExecutionTime = (sessionId: string, callId: string) => {
    for (const message of deps.getMessages()) {
      for (const part of message.parts) {
        if (part.type !== 'tool' || part.sessionID !== sessionId || part.callID !== callId)
          continue;
        const nextPart = applyToolExecutionTime(part);
        if (nextPart !== part) sessionStore.upsertPart(nextPart);
        return;
      }
    }
  };
  const cancelTransientConnectionRetry = (sessionId: string) => {
    const retry = pendingProviderRetries.get(sessionId);
    clearTimeout(retry?.timer);
    pendingProviderRetries.delete(sessionId);
    sessionStore.retainProviderRetryStatus(sessionId, null);
    if (retry && deps.getSessionStatus(sessionId)?.type === 'retry') {
      deps.setSessionStatusEntry(sessionId, { type: 'idle' });
      if (sessionId === deps.getActiveSessionId() && !isActiveTreeWorking()) uiStore.stopLoading();
    }
  };
  const cancelProviderRetries = (sessionId: string) => {
    if (!admittedPrompts.has(sessionId)) cancelledProviderRetries.add(sessionId);
  };
  /** A person continued the chat, so an earlier Stop no longer prevents retries. */
  const allowProviderRetries = (sessionId: string) => {
    cancelTransientConnectionRetry(sessionId);
    providerRetryMessageIDs.delete(sessionId);
    cancelledProviderRetries.delete(sessionId);
  };
  const showProviderRetry = (
    sessionId: string,
    { attempt, at }: { attempt: number; at: number },
    message: string
  ) => {
    const status: Extract<SessionStatus, { type: 'retry' }> = {
      type: 'retry',
      attempt,
      message,
      next: at,
    };
    sessionStore.retainProviderRetryStatus(sessionId, status, () => {
      cancelledProviderRetries.add(sessionId);
      cancelTransientConnectionRetry(sessionId);
    });
    deps.setSessionStatusEntry(sessionId, status);
    if (sessionId === deps.getActiveSessionId()) uiStore.startLoading();
  };
  /**
   * The attempts are shared by every view and Varro app that sees this failure, so the host decides
   * whether there is one left and which view sends it.
   */
  const scheduleTransientConnectionRetry = (
    sessionId: string,
    message: string,
    unsent?: string
  ) => {
    const retries = deps.providerRetries;
    // The callers have just set this chat idle, but Solid applies store writes later.
    flush();
    if (
      disposed ||
      !deps.continueInterruptedSession ||
      !retries ||
      deps.isPermissionAutomationOwner?.() === false ||
      deps.hasPendingAbort(sessionId) ||
      cancelledProviderRetries.has(sessionId) ||
      deps.getSessionStatus(sessionId)?.type === 'busy' ||
      pendingProviderRetries.has(sessionId)
    )
      return;
    const retry: PendingProviderRetry = {};
    pendingProviderRetries.set(sessionId, retry);
    const isCurrent = () => !disposed && pendingProviderRetries.get(sessionId) === retry;
    const latestMessageID = messagesForSession(sessionId).at(-1)?.info.id;
    // Shown at once, so that the chat does not look finished until the host answers.
    showProviderRetry(
      sessionId,
      { attempt: 1, at: Date.now() + TRANSIENT_CONNECTION_RETRY_DELAY_MS },
      message
    );
    const run = async () => {
      const reservation = await retries.reserve(sessionId, unsent);
      if (!isCurrent()) return;
      if (reservation.state !== 'scheduled') {
        cancelTransientConnectionRetry(sessionId);
        return;
      }
      showProviderRetry(sessionId, reservation, message);
      await new Promise<void>((resolve) => {
        retry.timer = setTimeout(resolve, Math.max(0, reservation.at - Date.now()));
      });
      if (!isCurrent()) return;
      const latestMessage = messagesForSession(sessionId).at(-1);
      const messageID = latestMessage
        ? buildInterruptedSessionMessageID(sessionId, latestMessage)
        : toAutomaticMessageID(createOpenCodeMessageID());
      const mayContinue = () => {
        const latestID = messagesForSession(sessionId).at(-1)?.info.id;
        return (
          !deps.hasPendingAbort(sessionId) &&
          deps.isPermissionAutomationOwner?.() !== false &&
          deps.getSessionStatus(sessionId)?.type !== 'busy' &&
          // The failed reply can load after its error. Anything newer means the chat went on.
          (latestID === latestMessageID || latestID === reservation.messageId)
        );
      };
      const claimed =
        mayContinue() && (await retries.claim(sessionId, reservation.messageId, messageID));
      if (!isCurrent()) return;
      if (!claimed || !mayContinue()) {
        cancelTransientConnectionRetry(sessionId);
        return;
      }
      pendingProviderRetries.delete(sessionId);
      sessionStore.retainProviderRetryStatus(sessionId, null);
      deps.setSessionStatusEntry(sessionId, { type: 'busy' });
      providerRetryMessageIDs.set(sessionId, messageID);
      try {
        await deps.continueInterruptedSession!(sessionId, { messageID });
      } catch (err) {
        deps.logError('continueInterruptedSession after connection failure', err);
        if (
          disposed ||
          deps.hasPendingAbort(sessionId) ||
          cancelledProviderRetries.has(sessionId) ||
          providerRetryMessageIDs.get(sessionId) !== messageID
        )
          return;
        deps.setSessionStatusEntry(sessionId, { type: 'idle' });
        scheduleTransientConnectionRetry(sessionId, message, messageID);
      }
    };
    void run().catch((err) => {
      deps.logError('automatic retry after connection failure', err);
      if (isCurrent()) cancelTransientConnectionRetry(sessionId);
    });
  };
  const recordSessionInterruption = (sessionId: string, interruptedAt?: number) => {
    sessionStore.markSessionResponseInterrupted(sessionId, interruptedAt);
    if (isActiveChatVisible(sessionId) && isViewAttended()) {
      sessionStore.markSessionSeen(sessionId);
    }
  };
  const latestDeliveredAssistant = (sessionId: string) => {
    const latest = deps
      .getMessages()
      .findLast(
        ({ info }) =>
          info.sessionID === sessionId && !(info.role === 'user' && info.pendingDelivery)
      );
    return latest?.info.role === 'assistant' ? latest : null;
  };
  const markSessionError = (
    sessionId: string,
    error: AssistantMessage['error'] | undefined,
    failedMessageID?: string
  ) => {
    const aborted = deps.hasPendingAbort(sessionId);
    if (aborted || isAbortedAssistantError(error)) cancelProviderRetries(sessionId);
    const serverRetry =
      deps.getSessionStatus(sessionId)?.type === 'retry' && !pendingProviderRetries.has(sessionId);
    if (error) {
      // A V2 failure can arrive before its message. The newest loaded reply is then an earlier step
      // that succeeded, and it would keep this error. The sync below loads the failed message.
      const failed = failedMessageID
        ? findAssistantMessage(sessionId, failedMessageID)
        : latestDeliveredAssistant(sessionId);
      if (failed?.info.role === 'assistant') {
        sessionStore.upsertMessageInfo({ ...failed.info, error });
        sessionStore.finishMessageStreaming(failed.info.id);
      }
    }
    if (!serverRetry && !pendingProviderRetries.has(sessionId)) {
      deps.setSessionStatusEntry(sessionId, { type: 'idle' });
    }
    deps.clearPendingAbort(sessionId);
    if (error && isAbortedAssistantError(error)) {
      sessionStore.setSessionFailed(sessionId, false);
      sessionStore.setSessionUsageLimit(sessionId, null);
      recordSessionInterruption(sessionId);
    } else {
      sessionStore.setSessionFailed(sessionId, true);
      const notice = parseUsageLimitNotice(error?.data?.message || error?.name);
      if (notice) {
        deps.applyUsageLimitNotice(sessionId, {
          ...notice,
          source: 'message',
          sessionID: sessionId,
        });
      } else {
        sessionStore.setSessionUsageLimit(sessionId, null);
      }
    }
    if (sessionId === deps.getActiveSessionId() && !isActiveTreeWorking()) uiStore.stopLoading();
    const retryable =
      !isSafeguardRefusal(error) &&
      !isProviderAuthFailure(error) &&
      !isAbortedAssistantError(error) &&
      !parseUsageLimitNotice(error?.data?.message || error?.name) &&
      (isTransientProviderConnectionError(error) ||
        (error?.name === 'APIError' &&
          (error.data?.isRetryable === true || error.data?.statusCode === 404)));
    if (!aborted && !serverRetry && retryable) {
      scheduleTransientConnectionRetry(sessionId, error?.data?.message || 'Connection lost');
    } else {
      cancelTransientConnectionRetry(sessionId);
    }
    deps
      .syncSession(sessionId)
      .catch((err) => logWarn('session-event syncSession after session.error', err));
    syncMessages(sessionId, 'session error').catch((err) =>
      deps.logError('syncSessionMessages', err)
    );
  };
  const schedulePendingPermissionSync = () => {
    if (!deps.syncPendingPermissions || pendingPermissionSync) return;
    pendingPermissionSync = true;
    void deps
      .syncPendingPermissions()
      .catch((err) => deps.logError('syncPendingPermissions', err))
      .finally(() => {
        pendingPermissionSync = false;
      });
  };
  const abortLateChildSession = (info: NormalizedSessionEventInfo) => {
    if (!info.parentID || !deps.hasPendingAbort(info.parentID)) return;

    const alreadyPending = deps.hasPendingAbort(info.id);
    deps.markPendingAbort(info.id);
    deps.setSessionStatusEntry(info.id, { type: 'idle' });
    if (alreadyPending) return;

    void deps.abortRemoteSession(info.id, info.directory).catch((err) => {
      deps.clearPendingAbort(info.id);
      deps.logError('abortSession', err);
    });
  };
  const findAssistantMessage = (sessionId: string, assistantMessageID?: string) => {
    if (!assistantMessageID) return null;
    const entry = findMessageById(assistantMessageID);
    return entry?.info.sessionID === sessionId && entry.info.role === 'assistant' ? entry : null;
  };
  const findLatestStepAssistantMessage = (sessionId: string) => {
    const messages = deps.getMessages();
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const entry = messages[index];
      if (!entry || entry.info.sessionID !== sessionId) continue;
      if (!isAssistantMessage(entry.info) || entry.info.error || entry.info.time.completed) {
        return null;
      }
      return { info: entry.info, parts: entry.parts };
    }
    return null;
  };
  const findStepAssistantMessage = (
    sessionId: string,
    assistantMessageID: string | undefined,
    allowLatestFallback: boolean
  ) => {
    if (assistantMessageID) {
      const named = findAssistantMessage(sessionId, assistantMessageID);
      if (named) return named;
      if (!allowLatestFallback) return null;
    }
    // OpenCode's v2 `assistantMessageID` is not the legacy assistant message id
    // rendered in Varro. For terminal step events, fall back to the latest active
    // legacy assistant in the same session so completion does not wait for polls.
    return findLatestStepAssistantMessage(sessionId);
  };
  const settleAssistantStepCompletion = (
    sessionId: string,
    assistantMessageID: string | undefined,
    completedAt: number,
    allowLatestFallback: boolean,
    usage?: AssistantUsagePatch
  ) => {
    const message = findStepAssistantMessage(sessionId, assistantMessageID, allowLatestFallback);
    if (!message) {
      if (allowLatestFallback) pendingTerminalStepSettles.set(sessionId, completedAt);
      if (isSessionInActiveTree(sessionId)) scheduleMessageSync(sessionId);
      return false;
    }
    if (message.info.role !== 'assistant') return false;
    const latest = deps.getMessages().findLast((entry) => entry.info.sessionID === sessionId);
    // Completing an older named step must not make a newer prompt or reply idle.
    if (latest && latest.info.id !== message.info.id) return false;
    // A delayed terminal event can name an unloaded legacy counterpart. Its
    // fallback must not complete an assistant created after that step ended.
    if (message.info.time.created > completedAt) return false;
    if (hasUnsettledToolPart(message.parts)) return false;
    const assistantInfo = message.info;
    let nextInfo: AssistantMessage | null = null;
    const getNextInfo = (): AssistantMessage => {
      nextInfo ||= { ...assistantInfo };
      return nextInfo;
    };
    if (!assistantInfo.time.completed && !assistantInfo.error) {
      const info = getNextInfo();
      info.time = { ...info.time, completed: completedAt };
    }
    if (usage?.tokens) getNextInfo().tokens = usage.tokens;
    if (usage?.cost !== undefined) getNextInfo().cost = usage.cost;
    if (usage?.finish) getNextInfo().finish = usage.finish;
    if (nextInfo) {
      // SAFETY: getNextInfo clones a complete assistant message before applying this usage patch.
      sessionStore.upsertMessageInfo(nextInfo as Message);
    }
    sessionStore.finishMessageStreaming(assistantInfo.id);
    if (isSessionInActiveTree(sessionId)) scheduleMessageSync(sessionId);
    return true;
  };
  const latestUnsettledAssistantEntry = (sessionId: string) => {
    return findLatestStepAssistantMessage(sessionId);
  };
  const settleLatestAssistantOnIdle = (sessionId: string, completedAt: number) => {
    const message = latestUnsettledAssistantEntry(sessionId);
    if (!message || hasUnsettledToolPart(message.parts)) return false;
    if (message.info.time.created > completedAt) return false;
    sessionStore.upsertMessageInfo({
      ...message.info,
      time: { ...message.info.time, completed: completedAt },
    });
    sessionStore.finishMessageStreaming(message.info.id);
    return true;
  };
  const settlePartialAssistantUpdate = (
    sessionId: string,
    partialMessage: {
      id?: unknown;
      error?: AssistantMessage['error'];
      time?: { completed?: number };
    },
    assistantMessage: AssistantMessage | null
  ) => {
    const messageId = getAssistantFinishedMessageId(
      deps.getMessages(),
      { sessionID: sessionId, id: partialMessage.id },
      assistantMessage
    );
    if (!messageId) return null;

    const local = findMessageById(messageId);
    if (local?.info.role === 'assistant') {
      const completed = partialMessage.time?.completed;
      sessionStore.upsertMessageInfo({
        ...local.info,
        error: partialMessage.error ? partialMessage.error : undefined,
        time: {
          ...local.info.time,
          completed,
        },
      });
    }

    sessionStore.finishMessageStreaming(messageId);
    return messageId;
  };
  const settleAssistantStepEnd = (sessionId: string, props: UnknownRecord) => {
    // V2 has an explicit execution boundary; a provider turn can finish before queued input runs.
    if (props.executionContinues === true) return false;
    if (isContinuationStepEnd('session.next.step.ended', props)) return false;
    return settleAssistantStepCompletion(
      sessionId,
      getEventString(props, 'assistantMessageID'),
      getEventTimestamp(props),
      true,
      getAssistantUsagePatchFromStepEvent(props)
    );
  };
  const settleAssistantStepFinishPart = (part: Part, completedAt: number) => {
    if (part.type !== 'step-finish') return false;
    if (isContinuationStepFinish(part.reason)) return false;
    return settleAssistantStepCompletion(part.sessionID, part.messageID, completedAt, false, {
      cost: part.cost,
      finish: part.reason,
      tokens: part.tokens,
    });
  };
  const projectedSessionEvents = createProjectedSessionEventHandler({
    isSessionInActiveTree,
    getMessages: () => deps.getMessages(),
    findAssistantMessage,
    findPart: findMessagePart,
    scheduleActiveMessageSync: scheduleMessageSync,
    syncTodosFromMessages: () => deps.syncTodosFromMessages(),
  });

  const syncMessagePartsIfMissing = (message: AssistantMessage) => {
    const localMessage = findMessageById(message.id);
    if (localMessage && localMessage.parts.length > 0) return;

    scheduleMessageSync(message.sessionID);
  };
  const recoverMissingPartDeltas = (key: string, pending: MissingPartRecovery) => {
    if (pending.syncing || pendingMissingPartDeltas.get(key) !== pending) return;

    pending.syncing = true;
    void syncMessages(pending.sessionID, 'delta for missing part')
      .then(async () => {
        if (pendingMissingPartDeltas.get(key) !== pending) return;

        // A nonempty synchronized part is canonical. Record which arrivals the
        // bounded follow-up covers so those fragments are not appended twice.
        const followUpGeneration = pending.generation;
        await syncMessages(pending.sessionID, 'delta for missing part');
        if (pendingMissingPartDeltas.get(key) !== pending) return;
        const part = findMessagePart(pending.messageID, pending.partID);
        if (
          pending.text &&
          isSessionInActiveTree(pending.sessionID) &&
          part?.sessionID === pending.sessionID &&
          (part.type === 'text' || part.type === 'reasoning') &&
          part.text === ''
        ) {
          // Some servers persist only the empty part and its final text. Their
          // recovery snapshot cannot replace the live fragments received here.
          recordSessionMessageSnapshotMutation(pending.sessionID);
          sessionStore.applyMessagePartDelta(
            pending.messageID,
            pending.partID,
            pending.text,
            pending.sessionID,
            'text'
          );
          pendingMissingPartDeltas.delete(key);
          return;
        }
        if (pending.generation === followUpGeneration) {
          pendingMissingPartDeltas.delete(key);
          return;
        }

        // A delta arrived after the follow-up read its snapshot. Back off before
        // another bounded pass so sustained traffic cannot continuously refetch.
        const retryDelayMs = pending.retryDelayMs;
        pending.retryDelayMs = Math.min(
          pending.retryDelayMs * 2,
          MISSING_PART_RECOVERY_RETRY_MAX_MS
        );
        pending.retryTimer = setTimeout(() => {
          pending.retryTimer = undefined;
          if (pendingMissingPartDeltas.get(key) !== pending) return;
          pending.syncing = false;
          recoverMissingPartDeltas(key, pending);
        }, retryDelayMs);
      })
      .catch((err) => {
        if (pending.retryTimer !== undefined) clearTimeout(pending.retryTimer);
        if (pendingMissingPartDeltas.get(key) === pending) {
          pendingMissingPartDeltas.delete(key);
        }
        deps.logError('syncSessionMessages', err);
      });
  };
  const queueMissingPartDelta = (
    sessionID: string,
    messageID: string,
    partID: string,
    delta: string,
    field: string
  ) => {
    const key = getPartDeltaQueueKey(messageID, partID);
    const existing = pendingMissingPartDeltas.get(key);
    const pending: MissingPartRecovery = existing || {
      sessionID,
      messageID,
      partID,
      text: '',
      generation: 0,
      syncing: false,
      retryDelayMs: MISSING_PART_RECOVERY_RETRY_MIN_MS,
    };
    pending.sessionID = sessionID;
    if (field === 'text' && pending.text !== null) {
      pending.text =
        pending.text.length + delta.length <= MISSING_PART_DELTA_MAX_CHARACTERS
          ? pending.text + delta
          : null;
    }
    pending.generation += 1;
    pendingMissingPartDeltas.set(key, pending);
    recoverMissingPartDeltas(key, pending);
  };

  cleanups.push(
    serverEvents.on('*', (event) => {
      observeSequence(event);
    })
  );

  cleanups.push(() => {
    disposed = true;
    archiveRefreshes.clear();
    messageSyncs.clear();
    pendingTranscriptMessageSyncs.clear();
    pendingTerminalStepSettles.clear();
    toolExecutionTimes.clear();
    for (const pending of pendingMissingPartDeltas.values()) {
      if (pending.retryTimer !== undefined) clearTimeout(pending.retryTimer);
    }
    pendingMissingPartDeltas.clear();
    lastSeqBySession.clear();
    pendingSequenceResets.clear();
    evictedSequenceSessions.clear();
    for (const dirty of dirtyGaps.values()) {
      if (dirty.retryTimer !== undefined) clearTimeout(dirty.retryTimer);
    }
    dirtyGaps.clear();
    overflowGapRecoveries.clear();
    for (const timer of streamedCompletionTimers.values()) clearTimeout(timer);
    streamedCompletionTimers.clear();
    settledIdleSessions.clear();
    pendingPermissionSync = false;
    serverReconciliation = null;
  });

  cleanups.push(
    serverEvents.on('server.connected', () => {
      if (serverReconciliation) return;
      const activeSessionId = deps.getActiveSessionId();
      const recoveries: Array<Promise<void | boolean | object>> = [];
      if (deps.reconcileServerState) {
        recoveries.push(
          runGapSync(deps.reconcileServerState).catch((err) => {
            deps.logError('reconcileServerState', err);
          })
        );
      }
      if (activeSessionId) {
        deps.expectMissedTranscript?.(activeSessionId);
        recoveries.push(
          runGapSync(() => syncMessages(activeSessionId, 'event stream reconnect')).catch((err) => {
            deps.logError('syncSessionMessages', err);
          })
        );
      }
      if (recoveries.length === 0) return;
      serverReconciliation = Promise.all(recoveries)
        .then(() => undefined)
        .finally(() => {
          serverReconciliation = null;
        });
    })
  );

  cleanups.push(
    serverEvents.on('session.created', (data) => {
      const info = normalizeSessionEventInfo(
        // SAFETY: The surrounding shape or discriminator check establishes the SessionEventInfo contract used below.
        data.properties?.info as SessionEventInfo | undefined,
        // SAFETY: The surrounding shape or discriminator check establishes the string contract used below.
        data.properties?.sessionID as string | undefined
      );
      if (info) {
        syncSessionAgent(info);
        const session = mergeSessionEventInfo(info);
        if (session) deps.upsertSession(session);
        abortLateChildSession(info);
      }
    })
  );

  cleanups.push(
    serverEvents.on('session.updated', (data) => {
      const info = normalizeSessionEventInfo(
        // SAFETY: The surrounding shape or discriminator check establishes the SessionEventInfo contract used below.
        data.properties?.info as SessionEventInfo | undefined,
        // SAFETY: The surrounding shape or discriminator check establishes the string contract used below.
        data.properties?.sessionID as string | undefined
      );
      if (info) {
        syncSessionAgent(info);
        if (!info.time?.compacting) deps.setSessionCompacting(info.id, false);
        const session = mergeSessionEventInfo(info);
        if (session) deps.upsertSession(session);
        abortLateChildSession(info);
        // No event says what another process added, and opening another chat loads it anyway.
        if (data.transcriptStale && isSessionInActiveTree(info.id)) markDirtyGap(info.id);
      }
    })
  );

  cleanups.push(
    serverEvents.on('session.deleted', (data) => {
      const sessionID = getServerEventSessionId(data);
      if (sessionID) archiveRefreshes.delete(sessionID);
      if (observeSequence(data) === 'gap') return;
      // SAFETY: The surrounding shape or discriminator check establishes the owner type contract used below.
      const id = (data.properties?.info as { id: string } | undefined)?.id;
      if (id) {
        removeDeletedSession(id);
      }
    })
  );

  for (const eventName of ['session.archived', 'session.unarchived'] as const) {
    cleanups.push(
      serverEvents.on(eventName, (event) => {
        const sessionID = getEventString(event.properties, 'sessionID');
        if (!sessionID) return;
        archiveRefreshes.set(sessionID, event);
        if (archiveRefreshes.size > MAX_TRACKED_SESSION_SEQUENCES)
          archiveRefreshes.delete(archiveRefreshes.keys().next().value!);
        if (observeSequence(event) === 'gap') return;
        // Native archive events contain only an ID. A full snapshot also restores
        // sessions removed from the catalog and clears the old archive timestamp.
        void deps
          .syncSession(sessionID, {
            shouldApply: () => !disposed && archiveRefreshes.get(sessionID) === event,
          })
          .catch((error) => deps.logError('syncSession after archive change', error))
          .finally(() => {
            if (archiveRefreshes.get(sessionID) === event) archiveRefreshes.delete(sessionID);
          });
      })
    );
  }

  cleanups.push(
    serverEvents.on('session.status', (data) => {
      const props = data.properties;
      if (!props) return;
      const sessionID = getEventString(props, 'sessionID');
      const status = parseSessionStatus(props.status);
      if (!sessionID || !status) return;
      if (deps.shouldIgnorePendingAbortStatus(sessionID, status)) return;
      const abortedRetry = deps.hasPendingAbort(sessionID);
      if (status.type === 'idle') {
        if (abortedRetry) {
          cancelProviderRetries(sessionID);
          cancelTransientConnectionRetry(sessionID);
        }
        if (pendingProviderRetries.has(sessionID)) return;
        const timestamp = props.timestamp;
        handleSessionIdle(
          sessionID,
          abortedRetry,
          status,
          isNumber(timestamp) && Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined
        );
        return;
      }
      // Message completion only closes a provider response. Execution can
      // continue or resume before another assistant message reaches this view.
      // Keep the server's busy/retry status until an execution boundary settles it.
      if (status.type === 'busy' || status.type === 'retry')
        cancelTransientConnectionRetry(sessionID);
      settledIdleSessions.delete(sessionID);
      deps.setSessionStatusEntry(sessionID, status);
      if (status.type === 'busy') {
        admittedPrompts.delete(sessionID);
        deps.clearUsageLimitOnResumedProgress(sessionID, status);
      }
      deps.updateUsageLimitState(sessionID, status);
      if (isSessionInActiveTree(sessionID)) {
        // SAFETY: The surrounding shape or discriminator check establishes the owner type contract used below.
        const statusType = (status as { type: string }).type;
        if (statusType === 'retry' || statusType === 'busy') {
          uiStore.startLoading();
        } else {
          if (isActiveTreeWorking()) uiStore.startLoading();
          else uiStore.stopLoading();
        }
      }
    })
  );

  cleanups.push(
    serverEvents.on('session.idle', (data) => {
      const sid = getEventString(data.properties, 'sessionID');
      if (!sid) return;
      const abortedRetry = deps.hasPendingAbort(sid);
      if (abortedRetry) {
        cancelProviderRetries(sid);
        cancelTransientConnectionRetry(sid);
      }
      if (!pendingProviderRetries.has(sid)) handleSessionIdle(sid, abortedRetry);
    })
  );

  cleanups.push(
    serverEvents.on('session.compacted', (data) => {
      // SAFETY: The surrounding shape or discriminator check establishes the string contract used below.
      const sid = data.properties?.sessionID as string | undefined;
      if (!sid) return;
      sessionStore.setSessionCompacting(sid, false);
      deps
        .syncSession(sid)
        .catch((err) => logWarn('session-event syncSession after session.compacted', err));
      if (isSessionInActiveTree(sid)) {
        syncMessages(sid, 'session compacted').catch((err) =>
          deps.logError('syncSessionMessages', err)
        );
      }
    })
  );

  cleanups.push(
    serverEvents.on('session.error', (data) => {
      // SAFETY: The surrounding shape or discriminator check establishes the string contract used below.
      const sessionID = data.properties?.sessionID as string | undefined;
      if (!sessionID) return;
      // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
      const error = data.properties?.error as AssistantMessage['error'] | undefined;
      const failedMessageID = data.properties?.failedMessageID;
      markSessionError(sessionID, error, isString(failedMessageID) ? failedMessageID : undefined);
    })
  );

  cleanups.push(
    serverEvents.on('message.updated', (data) => {
      const info = data.properties?.info;
      // SAFETY: The surrounding shape or discriminator check establishes the owner type contract used below.
      const partialMessage = info as
        | {
            id?: unknown;
            sessionID?: string;
            role?: string;
            error?: AssistantMessage['error'];
            time?: { created?: number; completed?: number };
          }
        | undefined;
      const sessionID = partialMessage?.sessionID;
      if (!isString(sessionID) || !sessionID) return;
      const message = isCompleteMessageInfo(info) ? info : null;
      if (message?.role === 'user') deps.userMessageUpdated?.(message);
      const assistantMessage = message && isAssistantMessage(message) ? message : null;
      const assistantFinished =
        partialMessage.role === 'assistant' &&
        (!!partialMessage.error || !!partialMessage.time?.completed);
      const assistantCompleted =
        partialMessage.role === 'assistant' &&
        !partialMessage.error &&
        !!partialMessage.time?.completed;
      if (partialMessage.role === 'assistant' && isAbortedAssistantError(partialMessage.error)) {
        recordSessionInterruption(
          sessionID,
          partialMessage.time?.completed ?? partialMessage.time?.created
        );
      }
      if (assistantCompleted) {
        cancelTransientConnectionRetry(sessionID);
        providerRetryMessageIDs.delete(sessionID);
      }
      if (
        partialMessage.role === 'user' &&
        partialMessage.id !== providerRetryMessageIDs.get(sessionID)
      ) {
        allowProviderRetries(sessionID);
      }
      // SAFETY: The surrounding shape or discriminator check establishes the owner type contract used below.
      const agent = (partialMessage as { agent?: unknown }).agent;
      if (isString(agent) && agent) {
        syncSessionAgent({ id: sessionID, agent });
      }

      const activeTree = isSessionInActiveTree(sessionID);
      if (assistantFinished && !activeTree) {
        if (assistantCompleted) {
          sessionStore.markSessionResponseCompleted(sessionID, partialMessage.time?.completed);
        }
        deps
          .syncSession(sessionID)
          .catch((err) => logWarn('session-event syncSession after message.updated', err));
      } else if (assistantFinished) {
        const completedAt = partialMessage.time?.completed;
        if (
          assistantCompleted &&
          isActiveChatVisible(sessionID) &&
          isNumber(completedAt) &&
          Number.isFinite(completedAt) &&
          !isContinuationStepFinish(getEventString(info, 'finish'))
        ) {
          if (isViewAttended()) sessionStore.markSessionSeen(sessionID, completedAt);
          else sessionStore.markSessionResponseCompleted(sessionID, completedAt);
        }
        deps
          .syncSession(sessionID)
          .catch((err) => logWarn('session-event syncSession after active message.updated', err));
      }

      if (activeTree) {
        if (!assistantFinished) markSessionProgress(sessionID);
        uiStore.markLoadingActivity();
        if (message) {
          recordSessionMessageSnapshotMutation(sessionID);
          if (
            !deps
              .getMessages()
              .some(
                (entry) =>
                  entry.info.id === message.id && entry.info.sessionID === message.sessionID
              )
          ) {
            invalidateMessageLoads(sessionID);
          }
          sessionStore.upsertMessageInfo(message);
        } else {
          scheduleMessageSync(sessionID);
        }
        if (assistantFinished) {
          if (assistantMessage) {
            sessionStore.finishMessageStreaming(assistantMessage.id);
            syncMessagePartsIfMissing(assistantMessage);
            if (assistantCompleted) scheduleMessageSync(sessionID);
            deps.handoffTodosToMessages();
            refreshSettledTodos(sessionID);
          } else {
            const settledMessageId = settlePartialAssistantUpdate(
              sessionID,
              partialMessage,
              assistantMessage
            );
            if (settledMessageId) recordSessionMessageSnapshotMutation(sessionID);
          }
        }
      }
      if (partialMessage?.role === 'assistant') {
        sessionStore.setSessionFailed(
          sessionID,
          !!partialMessage.error && !isAbortedAssistantError(partialMessage.error)
        );
        const notice = isAbortedAssistantError(partialMessage.error)
          ? null
          : parseUsageLimitNotice(
              partialMessage.error?.data?.message || partialMessage.error?.name
            );
        if (notice) {
          deps.applyUsageLimitNotice(sessionID, {
            ...notice,
            source: 'message',
            sessionID,
            providerID: assistantMessage?.providerID,
            modelID: assistantMessage?.modelID,
          });
        } else if (partialMessage.error) {
          sessionStore.setSessionUsageLimit(sessionID, null);
        } else {
          deps.clearUsageLimitOnResumedProgress(sessionID);
        }
      }
    })
  );

  cleanups.push(
    serverEvents.on('message.part.updated', (data) => {
      const seqStatus = observeSequence(data);
      const rawPart = data.properties?.part;
      const partialPart = asRecord(rawPart);
      const partSessionID = isString(partialPart?.sessionID) ? partialPart.sessionID : undefined;
      if (partSessionID && partialPart?.type === 'compaction') {
        sessionStore.setSessionCompacting(partSessionID, partialPart.status === 'running');
      }
      if (!isSessionInActiveTree(partSessionID)) return;

      if (!isCompleteMessagePart(rawPart)) {
        uiStore.startLoading();
        if (seqStatus !== 'gap') scheduleMessageSync(partSessionID!);
        return;
      }

      const applyPart = () => {
        if (disposed || !isSessionInActiveTree(rawPart.sessionID)) return;
        recordSessionMessageSnapshotMutation(rawPart.sessionID);
        const part = applyToolExecutionTime(rawPart);
        const staleCompletedMessage = ignoreStaleProgressForCompletedMessage(
          part.sessionID,
          part.messageID
        );
        sessionStore.upsertPart(part);
        if (part.type === 'tool') deps.syncTodosFromMessages();
        if (settleAssistantStepFinishPart(part, getEventTimestamp(data.properties || {}))) {
          reconcileCompletedAssistantStep(part.sessionID);
          return;
        }
        if (!staleCompletedMessage) {
          uiStore.startLoading();
          if (part.type === 'text') scheduleStreamedCompletionSettle(part.sessionID);
        }
      };

      if (!findMessageById(rawPart.messageID)) {
        if (seqStatus === 'gap') return;
        void syncMessages(rawPart.sessionID, 'part for unloaded message')
          .then(applyPart)
          .catch((err) => deps.logError('syncSessionMessages', err));
        return;
      }

      applyPart();
    })
  );

  cleanups.push(
    serverEvents.on('message.part.delta', (data) => {
      const seqStatus = observeSequence(data);
      const p = data.properties;
      if (!p) return;
      const sessionID = getEventString(p, 'sessionID');
      const messageID = getEventString(p, 'messageID');
      const partID = getEventString(p, 'partID');
      const delta = getEventString(p, 'delta');
      const field = getEventString(p, 'field');
      if (!sessionID || !messageID || !partID || !delta || !field) return;
      if (!isSessionInActiveTree(sessionID)) return;
      const part = findMessagePart(messageID, partID);
      // V1 persists the final text before publishing the part's end time.
      // Replaying an earlier fragment would also invalidate a pending history read.
      if (
        field === 'text' &&
        (part?.type === 'text' || part?.type === 'reasoning') &&
        part.time?.end !== undefined
      )
        return;
      const staleCompletedMessage = ignoreStaleProgressForCompletedMessage(sessionID, messageID);
      if (!staleCompletedMessage) {
        markSessionProgress(sessionID);
        uiStore.markLoadingActivity();
      }
      if (pendingMissingPartDeltas.has(getPartDeltaQueueKey(messageID, partID)) || !part) {
        if (seqStatus === 'gap') return;
        queueMissingPartDelta(sessionID, messageID, partID, delta, field);
        return;
      }
      recordSessionMessageSnapshotMutation(sessionID);
      sessionStore.applyMessagePartDelta(messageID, partID, delta, sessionID, field);
    })
  );

  // A prompt from a different session has no optimistic send in this view. Refresh
  // the inbox without treating admission as progress on the running assistant turn.
  for (const name of ['session.next.prompt.admitted', 'session.next.inbox.updated'] as const) {
    cleanups.push(
      serverEvents.on(name, (event) => {
        const sessionID = getServerEventSessionId(event);
        // OpenCode v2 also admits its own messages, such as the result of a background command.
        if (
          sessionID &&
          name === 'session.next.prompt.admitted' &&
          asRecord(asRecord(event.properties)?.item)?.type === 'user'
        ) {
          // Varro sends one of these only if the chat is not stopped, for example when a person
          // resumes the queue. The host still refuses a retry after a newer Stop.
          if (isAutomaticMessageID(getEventString(event.properties, 'messageID') ?? ''))
            cancelledProviderRetries.delete(sessionID);
          else allowProviderRetries(sessionID);
          admittedPrompts.add(sessionID);
        }
        if (!sessionID || !isSessionInActiveTree(sessionID)) return;
        if (
          name === 'session.next.prompt.admitted' &&
          !getEventString(event.properties, 'originSessionID')
        )
          return;
        scheduleMessageSync(sessionID, true, name);
      })
    );
  }

  for (const eventName of ACTIVE_SESSION_PROGRESS_EVENTS) {
    cleanups.push(
      serverEvents.on(eventName, (data) => {
        const seqStatus = observeSequence(data);
        const p = data.properties;
        if (!p) return;
        const sessionID = getEventString(p, 'sessionID');
        if (!sessionID) return;
        const toolTimingUpdate = recordToolExecutionTime(eventName, p);
        if (toolTimingUpdate?.ended) {
          updateExistingToolPartExecutionTime(toolTimingUpdate.sessionId, toolTimingUpdate.callId);
        }
        const assistantMessageID = getEventString(p, 'assistantMessageID');
        if (
          !eventName.startsWith('session.next.compaction.') &&
          (assistantMessageID
            ? ignoreStaleProgressForCompletedMessage(sessionID, assistantMessageID)
            : ignoreStaleProgressAfterFinishedAssistant(sessionID))
        ) {
          // A completed assistant does not mean later shell or skill records are already loaded.
          // Local idle settlement can precede the final server payload. Reconcile
          // authoritative text without restarting the completed session's spinner.
          const completedMessage = assistantMessageID
            ? findMessageById(assistantMessageID)?.info
            : null;
          const locallyCompleted =
            completedMessage?.role === 'assistant' &&
            !completedMessage.finish &&
            !completedMessage.error;
          if (locallyCompleted && eventName === 'session.next.text.ended') {
            if (projectedSessionEvents.handleEvent(eventName, p)) {
              recordSessionMessageSnapshotMutation(sessionID);
            }
          }
          if (
            (TRANSCRIPT_SYNC_SESSION_EVENTS.has(eventName) ||
              (locallyCompleted && eventName === 'session.next.step.ended')) &&
            seqStatus !== 'gap' &&
            isSessionInActiveTree(sessionID)
          ) {
            scheduleMessageSync(sessionID, true, 'event after locally completed reply');
          }
          return;
        }
        const activeTreeEvent = isSessionInActiveTree(sessionID);
        if (eventName === 'session.next.step.ended' && settleAssistantStepEnd(sessionID, p)) {
          if (activeTreeEvent) recordSessionMessageSnapshotMutation(sessionID);
          reconcileCompletedAssistantStep(sessionID);
          return;
        }
        const compactionEnded = eventName === 'session.next.compaction.ended';
        // Compaction completion is not new work. Manual compaction can finish
        // without an execution-idle event; automatic compaction can continue.
        if (!compactionEnded) markSessionProgress(sessionID);
        if (
          eventName === 'session.next.compaction.started' ||
          eventName === 'session.next.compaction.ended'
        ) {
          sessionStore.setSessionCompacting(
            sessionID,
            eventName === 'session.next.compaction.started'
          );
        }
        if (compactionEnded) {
          deps
            .syncSession(sessionID)
            .catch((err) => deps.logError('syncSession after compaction ended', err));
          void deps
            .recheckSessionStatus?.(sessionID)
            .catch((err) => deps.logError('recheckSessionStatus after compaction ended', err));
        }
        if (
          eventName === 'session.next.shell.started' ||
          eventName === 'session.next.tool.called'
        ) {
          schedulePendingPermissionSync();
        }

        if (eventName === 'session.next.agent.switched') {
          const agent = getEventString(p, 'agent');
          if (agent) syncSessionAgent({ id: sessionID, agent });
        }

        if (!activeTreeEvent) return;
        if (!compactionEnded) uiStore.markLoadingActivity();
        const projected = PROJECTED_SESSION_EVENTS.has(eventName)
          ? projectedSessionEvents.handleEvent(eventName, p)
          : false;
        if (PROJECTED_SESSION_EVENTS.has(eventName)) {
          if (projected) {
            recordSessionMessageSnapshotMutation(sessionID);
          } else if (seqStatus !== 'gap') {
            scheduleMessageSync(sessionID, false, `${eventName} not applied`);
          }
        } else {
          // Synchronized events arrive in durable order, so a contiguous seq means we have
          // not missed anything. Events that create transcript records still need a fetch
          // because Varro does not project those record types directly.
          // V2 creates a separate assistant message for each step. If the first
          // read is still pending at step end, it can return full text without
          // completion after idle has already tried to settle the missing row.
          const newStep =
            (eventName === 'session.next.step.started' ||
              eventName === 'session.next.step.ended') &&
            'executionContinues' in p &&
            p.executionContinues === true &&
            !!assistantMessageID &&
            !findAssistantMessage(sessionID, assistantMessageID);
          const transcriptSync = TRANSCRIPT_SYNC_SESSION_EVENTS.has(eventName) || newStep;
          if (seqStatus !== 'gap' && (transcriptSync || seqStatus !== 'ok')) {
            scheduleMessageSync(
              sessionID,
              transcriptSync,
              transcriptSync ? `${eventName} record` : `${eventName} sequence ${seqStatus}`,
              newStep && seqStatus === 'ok' ? { newestOnly: true } : undefined
            );
          }
        }
        if (eventName === 'session.next.text.ended') {
          scheduleStreamedCompletionSettle(sessionID);
        }
      })
    );
  }

  cleanups.push(
    serverEvents.on('message.part.removed', (data) => {
      const p = data.properties;
      if (!p) return;
      const sessionID = getEventString(p, 'sessionID');
      const messageID = getEventString(p, 'messageID');
      const partID = getEventString(p, 'partID');
      if (!sessionID || !messageID || !partID || !isSessionInActiveTree(sessionID)) return;
      recordSessionMessageSnapshotMutation(sessionID);
      uiStore.markLoadingActivity();
      sessionStore.removeMessagePart(sessionID, messageID, partID);
      deps.syncTodosFromMessages();
    })
  );

  cleanups.push(
    serverEvents.on('message.removed', (data) => {
      const p = data.properties;
      if (!p) return;
      const sessionId = getEventString(p, 'sessionID');
      const messageId = getEventString(p, 'messageID');
      if (!sessionId || !messageId) return;
      invalidateMessageLoads(sessionId, true);
      if (isSessionInActiveTree(sessionId)) recordSessionMessageSnapshotMutation(sessionId);
      if (deps.isMessageRemovalDeferred?.(sessionId, messageId)) return;
      if (isSessionInActiveTree(sessionId)) {
        uiStore.markLoadingActivity();
        sessionStore.removeMessage(sessionId, messageId);
        deps.syncTodosFromMessages();
        scheduleMessageSync(sessionId, true);
      }
    })
  );

  cleanups.push(
    serverEvents.on('session.next.revert.committed', (data) => {
      // SAFETY: The surrounding shape or discriminator check establishes the string contract used below.
      const sessionId = data.properties?.sessionID as string | undefined;
      if (!sessionId) return;
      invalidateMessageLoads(sessionId, true);
      if (!isSessionInActiveTree(sessionId)) return;
      scheduleMessageSync(sessionId, true);
      deps
        .syncSession(sessionId)
        .catch((err) => logWarn('session-event syncSession after revert commit', err));
    })
  );

  // A staged rewind only marks the boundary on the session; OpenCode keeps the messages until
  // it is committed or cleared. Refresh the session so the transcript hides or restores them.
  for (const type of ['session.next.revert.staged', 'session.next.revert.cleared'] as const) {
    cleanups.push(
      serverEvents.on(type, (data) => {
        const properties = data.properties;
        if (!properties) return;
        const sessionId = properties.sessionID;
        if (!isString(sessionId) || !isSessionInActiveTree(sessionId)) return;
        // Varro's own V2 message deletion stages and commits immediately while edit flows defer
        // those removals; do not hide the rows they still own.
        const revert = 'revert' in properties ? asRecord(properties.revert) : undefined;
        const boundary = revert ? getEventString(revert, 'messageID') : undefined;
        if (boundary && deps.isMessageRemovalDeferred?.(sessionId, boundary)) return;
        deps
          .syncSession(sessionId)
          .catch((err) => logWarn(`session-event syncSession after ${type}`, err));
      })
    );
  }

  cleanups.push(
    ...registerReasoningEventHandlers({
      getMessages: () => deps.getMessages(),
      syncSessionMessages: async (sessionId, options) => {
        await syncMessages(sessionId, 'reasoning event', options);
      },
      pendingMessageSync: (sessionId) => messageSyncs.get(sessionId),
      logError: (context, err) => deps.logError(context, err),
      isSessionInActiveTree,
      markSessionProgress,
      ignoreStaleProgressForCompletedMessage,
      ignoreStaleProgressAfterFinishedAssistant,
      recordSessionMessageSnapshotMutation,
    })
  );

  cleanups.push(...registerApprovalEventHandlers(deps));

  cleanups.push(
    serverEvents.on('todo.updated', (data) => {
      const p = data.properties;
      // SAFETY: The surrounding shape or discriminator check establishes the string contract used below.
      if (isSessionInActiveTree(p?.sessionID as string | undefined)) {
        deps.syncTodosFromMessages(undefined, p);
      }
    })
  );

  cleanups.push(
    serverEvents.on('session.diff', (data) => {
      const p = data.properties;
      // SAFETY: The surrounding shape or discriminator check establishes the string contract used below.
      if (isSessionInActiveTree(p?.sessionID as string | undefined)) {
        deps.setDiffs(validateFileDiffs(p?.diff));
      }
    })
  );

  cleanups.push(() => {
    for (const [sessionId, retry] of pendingProviderRetries) {
      clearTimeout(retry.timer);
      sessionStore.retainProviderRetryStatus(sessionId, null);
    }
    pendingProviderRetries.clear();
  });
  return cleanups;
}

function parseSessionStatus<T>(value: T): SessionStatus | null {
  if (!value || !isObject(value)) return null;
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  const status = value as UnknownRecord;
  const services =
    isNumber(status.backgroundServices) &&
    Number.isSafeInteger(status.backgroundServices) &&
    status.backgroundServices >= 0
      ? { backgroundServices: status.backgroundServices }
      : {};
  if (status.type === 'idle') return { type: 'idle', ...services };
  if (status.type === 'busy') {
    if (status.background !== true) return { type: 'busy', ...services };
    const pending: SessionStatus = { type: 'busy', background: true, ...services };
    if (isNumber(status.backgroundStartedAt) && Number.isFinite(status.backgroundStartedAt))
      pending.backgroundStartedAt = status.backgroundStartedAt;
    if (isString(status.backgroundCommand))
      pending.backgroundCommand = status.backgroundCommand.slice(
        0,
        BACKGROUND_COMMAND_SUMMARY_CHARS
      );
    if (status.backgroundKind === 'subagent' || status.backgroundKind === 'task')
      pending.backgroundKind = status.backgroundKind;
    if (pending.backgroundKind === 'subagent' && isString(status.backgroundSessionID))
      pending.backgroundSessionID = status.backgroundSessionID;
    if (isString(status.backgroundStuck) && status.backgroundStuck.trim())
      pending.backgroundStuck = status.backgroundStuck.slice(0, BACKGROUND_STUCK_REASON_CHARS);
    return pending;
  }
  if (
    status.type !== 'retry' ||
    !isNumber(status.attempt) ||
    !Number.isFinite(status.attempt) ||
    !isNumber(status.next) ||
    !Number.isFinite(status.next) ||
    !isString(status.message)
  ) {
    return null;
  }

  if (status.action === undefined) {
    return {
      type: 'retry',
      attempt: status.attempt,
      message: status.message,
      next: status.next,
    };
  }
  if (!status.action || !isObject(status.action)) return null;
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  const action = status.action as UnknownRecord;
  if (
    !isString(action.reason) ||
    !isString(action.provider) ||
    !isString(action.title) ||
    !isString(action.message) ||
    !isString(action.label) ||
    (action.link !== undefined && !isString(action.link))
  ) {
    return null;
  }
  return {
    type: 'retry',
    attempt: status.attempt,
    message: status.message,
    next: status.next,
    action: {
      reason: action.reason,
      provider: action.provider,
      title: action.title,
      message: action.message,
      label: action.label,
      link: action.link ? action.link : undefined,
    },
  };
}

function getServerEventSessionId(event: ServerEvent): string | undefined {
  const properties = asRecord(event.properties) ?? undefined;
  if (isString(properties?.sessionID) && properties.sessionID) {
    return properties.sessionID;
  }

  const part = asEventRecord(properties?.part);
  if (isString(part?.sessionID) && part.sessionID) return part.sessionID;

  const info = asEventRecord(properties?.info);
  if (isString(info?.sessionID) && info.sessionID) return info.sessionID;
  if (isString(event.type) && event.type.startsWith('session.') && isString(info?.id) && info.id) {
    return info.id;
  }
  return undefined;
}

function asEventRecord<T>(value: T): UnknownRecord | undefined {
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  return value && isObject(value) ? (value as UnknownRecord) : undefined;
}
