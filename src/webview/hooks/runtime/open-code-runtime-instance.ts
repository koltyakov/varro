import { storePath } from '@solidjs/signals';
import { createEffect, createSignal, flush, onSettled, untrack } from 'solid-js';
import type {
  RecycleBinEntry,
  QuestionAnswer,
  AutoApproveJudgeReference,
  AutoApproveJudgeRequest,
  ExtensionMessage,
  PermissionMode,
  ProviderLimitStatus,
  QueuedContextSnapshot,
  SessionWorkspaceTarget,
  WebviewThemeKind,
} from '../../../shared/protocol';
import { syncWindowChatTheme } from '../../lib/window-chat-theme';
import { forgetReadingPosition, getReadingPosition } from '../../lib/reading-positions';
import type { PermissionApprovalOptions } from '../../../shared/opencode-types';
import {
  AUTO_APPROVE_JUDGE_TIMEOUT_MS,
  createSessionWorkspaceMetadata,
} from '../../../shared/protocol';
import { DEFAULT_PROVIDER_LIMIT_POLL_INTERVAL_SECONDS } from '../../../shared/provider-limit-config';
import { normalizeModelVariant } from '../../../shared/model-variant';
import { getFollowupActionTitle } from '../../../shared/followups';
import { isSessionResumeMessage } from '../../../shared/session-pauses';
import { isEditorCandidate } from '../../../shared/editor-mcp';
import { isSessionTitleFallbackCandidate } from '../../../shared/session-title';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import {
  isMissingWorkspaceDirectoryMessage,
  workspaceDirectoryRecoveryMessage,
} from '../../../shared/workspace-directory-error';
import { onMessage, postMessage } from '../../lib/bridge';
import * as clientModule from '../../lib/client';
import type { SelectedModel, SessionSelectionOptions } from '../../lib/app-state-types';
import { appStore } from '../../lib/stores/app-store';
import { manualWorkspaceSelection, readLatestActiveSessionId } from '../../lib/app-state';
import type { AppState } from '../../lib/app-state';
import { logInfo } from '../../lib/log';
import { composerStore } from '../../lib/stores/composer-store';
import { permissionsStore } from '../../lib/stores/permissions-store';
import { ralphStore } from '../../lib/stores/ralph-store';
import { readSessionGoal } from '../../lib/stores/session-goal-store';
import { resolveAgentSwitchModel } from '../../lib/agent-model-selection';
import { routingStore } from '../../lib/stores/routing-store';
import {
  captureSessionStatusSnapshotTime,
  resetSessionStatusSnapshotTracking,
  sessionStore,
  acknowledgeVisibleChat,
} from '../../lib/stores/session-store';
import { uiStore } from '../../lib/stores/ui-store';
import { toApprovedPermissionReference, toPlainJudgeModel } from '../../lib/judge-request';
import { resetMessageEditState } from '../../lib/message-edit-state';
import {
  prepareForTranscriptSync,
  setMissedTranscriptPending,
  shouldRemovePermissionGroup,
} from '../../lib/message-list-layout';
import { collectSteeringMessages, isDeliveredLocalPrompt } from '../../lib/message-steering';
import { isWorkspaceDirectoryText } from '../../lib/part-utils';
import { isPlanImplementationMessage } from '../../lib/plan-implementation';
import { parseSkillAttachment } from '../../lib/skill-reference';
import { resolveTaskSessionId } from '../../lib/task-session';
import { normalizePermissionEvent } from '../../lib/session-event-reducer';
import { closeSettingsPanels, leaveSettingsPanel } from '../../lib/settings-panels';
import { flushPendingStreamingDeltasFor } from '../../lib/streaming-deltas';
import { resetToolCallExpansionState } from '../../lib/tool-call-expansion-state';
import { applyWebviewTheme } from '../../lib/theme';
import { DeferredMessageRemovals } from './deferred-message-removals';
import type { MessageEntry, Permission, Session, SessionStatus } from '../../types';
import {
  clearQueuedMessagesForSession,
  getModelPreferencesSnapshot,
  getReviewerModelNames,
  getSessionTreeIds,
  getSessionTreeRootId,
  isSessionAwaitingInput,
  isSessionTreeStatusWorking,
  setQueuedMessageEdit,
  syncQueuedMessages,
} from '../../lib/state';
import {
  advanceSessionHistoryCursor,
  advanceSessionHistoryPromptCursor,
  cacheSessionHistoryPage,
  clearSessionMessageWindowState,
  getCachedSessionMessages,
  getSessionMessageSnapshotMutationRevision,
  getSessionMessageWindowRevision,
  getSessionHistoryCursor,
  getSessionHistoryPromptCursor,
  getSessionHistoryPrompts,
  isSessionMessageWindowResetPending,
  markSessionHistoryLoadFailed,
  continuesLoadedHistory,
  MESSAGE_HISTORY_WINDOW,
  type MessageSyncOptions,
  NEWEST_MESSAGES_WINDOW,
  mergeOlderHistory,
  mergeWindowedHistory,
  resetMessageWindowState,
  setCachedSessionMessages,
  setSessionHistoryPrompts,
  getSessionHistoryPromptEntries,
  setSessionHistoryPromptCursor,
  setSessionHistoryCursor,
  takeCachedSessionHistoryPage,
} from '../../lib/message-window';
import {
  adoptFirstSend,
  clearNewChatDraftDirectory,
  firstSendPending,
  getNewChatDraftGeneration,
  startNewChatDraft,
  takeNewChatDraftSetup,
} from '../../lib/new-chat-draft';
import { adoptPreparingPrompts, pendingDraftTarget, stopPrompts } from '../../lib/prompt-admission';
import { getEffectiveComposerSessionId } from '../../lib/state-view-persistence';
import { readInitialWebviewState, readWebviewInstanceContext } from '../../lib/state-stored-values';
import { isViewShownByHost, trackViewAttention } from '../../lib/view-attention';
import { STORAGE_KEYS, writeStored } from '../../lib/state-storage';
import {
  createConnectionBootstrapOperations,
  ensureConnectionInitializedWithDependencies,
} from '../connection-bootstrap';
import {
  createStateBoundDataLoaderOperations,
  hydrateSessionStatusesWithDependencies,
  type SessionLoadOptions,
} from '../data-loaders';
import {
  createMountBridgeOperations,
  postFocusStateWithDependencies,
  registerFocusStateTracking,
} from '../mount-bridge';
import {
  getSelectedAgentPermissionRules,
  getSessionPermissionRulesForMode,
} from '../permission-rules';
import {
  deriveSelectedAgentFromMessages,
  deriveSelectedModelFromMessages,
  deriveSelectedModelFromSession,
  getActiveProviderSelection as getActiveProviderSelectionForState,
  isProviderWorking,
  getBuildAgentName,
  getDefaultPrimaryAgentName,
  getUsageLimitNoticeContext as getUsageLimitNoticeContextForState,
} from '../routing-state';
import { SessionActionOperations } from '../session/session-actions';
import type { SessionCommandOptions } from '../session/session-actions';
import { SessionApprovalOperations } from '../session/session-approvals';
import {
  SessionControlOperations,
  interruptChildWithDependencies,
  type StopOptions,
} from '../session/session-controls';
import {
  createSessionMessageSyncCoordinator,
  registerLoadingStatusPollEffect,
  registerEventStreamRecoveryEffect,
  registerProviderLimitRefreshEffect,
  registerVisibleRunningSessionSyncEffect,
} from '../session/session-effects';
import {
  forceReconcileIdleSessionWithDependencies,
  reconcileStuckSessionsWithDependencies,
  registerStuckSessionWatchdogEffect,
  selectUnsettledLatestAssistant,
  shouldRunStuckSessionWatchdog,
  type StuckSessionTimers,
} from '../session/session-watchdog';
import { SessionEventHandlerOperations } from '../session/session-event-handlers';
import {
  getDeletedSessionTreeIds,
  getNextSessionIdAfterDeletion,
  normalizeProjectPath,
  SessionLifecycleOperations,
} from '../session/session-lifecycle';
import { SessionManagementOperations } from '../session/session-management';
import { SessionMcpOperations } from '../session/session-mcp';
import {
  ensureSessionPermissionWithDependencies,
  SessionSendOperations,
  type QueuedAttachmentSnapshot,
  type UnconfirmedPromptHandler,
} from '../session/session-send';
import {
  SessionStatusOperations,
  type SessionStatusCheck,
  type SessionStatusCheckOptions,
} from '../session/session-status';
import { resolveMessagesSelectedModel, SessionSyncOperations } from '../session/session-sync';
import { createTodoSyncOperations } from '../todo-sync';
import { asRecord, isString } from '../../lib/runtime-values';
import { reconcileStoreField } from '../../lib/store-reconcile';

const client = clientModule.client;

function getSessionDirectory(sessionId: string): string | undefined {
  return appStore.state.sessions.find((session) => session.id === sessionId)?.directory;
}

function invalidateClientWorkspaceState() {
  clientModule.invalidateClientWorkspaceCaches();
}

/** `message` is optional rejection feedback the agent receives instead of the denied action. */
export type ManualPermissionResponseOptions = { rethrow?: boolean; message?: string };

export type SendMessageOptions = {
  messageId?: string;
  agent?: string;
  selectedModel?: SelectedModel;
  noReply?: boolean;
  delivery?: 'steer' | 'queue';
  queuedAttachments?: QueuedAttachmentSnapshot;
  queuedContext?: QueuedContextSnapshot;
  preserveComposer?: boolean;
  omitContext?: boolean;
  followupTitle?: string;
  targetSessionId?: string | null;
  workspaceDirectory?: string;
  newSessionWorkspace?: SessionWorkspaceTarget;
  queuedMessageDispatch?: { itemId: string; lease: number };
  renewQueuedDispatch?: (messageId: string) => Promise<{ itemId: string; lease: number }>;
  detachComposer?: boolean;
  onBlockedByEarlierSend?: (unsent: readonly string[]) => void;
  onStopped?: () => void;
  onUnconfirmed?: UnconfirmedPromptHandler;
  wasAdmitted?: () => Promise<boolean>;
  onOptimisticPublish?: () => void;
  validateBeforeSend?: () => Promise<boolean>;
};

export type EditMessageOptions = {
  allowEmptyText?: boolean;
  queuedAttachments?: QueuedAttachmentSnapshot;
  selectedModel?: SelectedModel;
  selectedAgent?: string;
  onUnconfirmed?: UnconfirmedPromptHandler;
  onOptimisticPublish?: () => void;
};

export interface OpenCodeRuntime {
  useOpenCode(): { client: typeof client };
  recheckSessionStatus(
    sessionId: string,
    options?: SessionStatusCheckOptions
  ): Promise<SessionStatusCheck>;
  refreshRoutingState(): Promise<void>;
  refreshProviderLimit(providerID: string, modelID?: string | null): Promise<void>;
  continueInterruptedSession(sessionId: string): Promise<void>;
  resumeSteering(sessionId: string): Promise<boolean>;
  applySessionMcps(names: string[], sessionId?: string | null): Promise<void>;
  refreshSessionMcps(sessionId?: string | null): Promise<void>;
  selectSession(id: string, options?: SessionSelectionOptions): Promise<boolean>;
  loadFullSessionHistory(sessionId: string): Promise<void>;
  loadOlderSessionHistoryPage(
    sessionId: string,
    options?: { prefetchBoundaryPrompts?: boolean }
  ): Promise<boolean>;
  loadOlderSessionPrompts(sessionId: string, isOwnerCurrent?: () => boolean): Promise<boolean>;
  createSession(title?: string, initialPermissionMode?: PermissionMode): Promise<string | null>;
  renameSession(id: string, title: string): Promise<boolean>;
  forkSession(
    id: string,
    messageID?: string,
    options?: { select?: boolean }
  ): Promise<string | null>;
  deleteSession(id: string): Promise<void>;
  applySessionListAction: SessionManagementOperations['applySessionListAction'];
  deleteSessionImmediately(id: string, options?: { directory?: string }): Promise<void>;
  restoreSession(rootID: string): Promise<void>;
  deleteSessionPermanently(rootID: string): Promise<void>;
  emptyRecycleBin(entries: readonly RecycleBinEntry[]): Promise<void>;
  reloadSessions(options?: SessionLoadOptions): Promise<void>;
  loadMoreSessions(): Promise<void>;
  sendMessage(text: string, options?: SendMessageOptions): Promise<boolean>;
  retryMessage(messageId: string, sessionId?: string | null): Promise<void>;
  editMessage(messageId: string, text: string, options?: EditMessageOptions): Promise<boolean>;
  implementPlan(prompt: string, sessionId?: string | null): Promise<void>;
  openPlan(markdown: string, sessionId?: string | null): Promise<void>;
  abortSession(sessionId?: string, options?: StopOptions): Promise<void>;
  manageChildTask(sessionId: string, action: 'stop' | 'background'): Promise<string>;
  undoSession(): Promise<void>;
  redoSession(): Promise<void>;
  initSession(): Promise<boolean>;
  runSlashCommandByName(
    name: string,
    args: string,
    options?: SessionCommandOptions
  ): Promise<boolean>;
  reviewSession(): Promise<boolean>;
  compactSession(): Promise<void>;
  respondPermission(
    sessionId: string,
    permissionId: string,
    response: 'once' | 'always' | 'reject',
    options?: ManualPermissionResponseOptions
  ): Promise<void>;
  alwaysAllowPermissionForProject(
    sessionId: string,
    permissionId: string,
    patterns?: string[]
  ): Promise<void>;
  alwaysAllowPermissionForSession(
    sessionId: string,
    permissionId: string,
    patterns?: string[]
  ): Promise<void>;
  alwaysAllowPermissionForGlobal(
    sessionId: string,
    permissionId: string,
    patterns: string[]
  ): Promise<void>;
  respondQuestion(
    requestID: string,
    answers: QuestionAnswer,
    options?: { rethrow?: boolean }
  ): Promise<void>;
  updatePermissionModeForSession(mode: PermissionMode, sessionId?: string | null): Promise<void>;
  rejectQuestion(requestID: string, options?: { rethrow?: boolean }): Promise<void>;
}

function logError<T>(context: string, err: T) {
  if (err instanceof WorkspaceLoadInvalidatedError) return;
  postMessage({
    type: 'log',
    payload: {
      msg: context,
      error: err instanceof Error ? err.message : String(err),
      level: 'warn',
    },
  });
}

function publishSessionModel(sessionId: string, model: SelectedModel | null) {
  postMessage({
    type: 'session-model/update',
    payload: {
      sessionId,
      model: model
        ? {
            providerID: model.providerID,
            modelID: model.modelID,
            variant: model.variant || undefined,
          }
        : null,
    },
  });
}

class WorkspaceLoadInvalidatedError extends Error {}

function isCurrentGeneration(current: number, expected: number) {
  return current === expected;
}

const POLLED_STATUS_SNAPSHOT_FRESHNESS_MS = 100;

export type SessionStatusSnapshot = {
  statuses: Record<string, SessionStatus>;
  startedAt: number;
};

type PermissionJudgeAttempt = {
  editorOnly?: boolean;
  permission: Permission;
  automationLease?: number;
  decisionTurnMessageId?: string;
  status: 'judging' | 'visible' | 'responded';
  /** A manual reply is in flight. A snapshot that still lists the request keeps its prompt. */
  replying?: boolean;
  countedInFlight: boolean;
  promise: Promise<void>;
};

type PermissionDecisionReference = {
  reference: AutoApproveJudgeReference;
  turnMessageId: string | undefined;
};

type PermissionJudgeOutcome =
  | { type: 'decision'; response: Awaited<ReturnType<typeof client.varro.judgePermission>> }
  | { type: 'error'; error: unknown }
  | { type: 'timeout' };

const MAX_AUTO_APPROVE_ACTIVITY = 40;

function startAutoApproveActivity(permission: Permission) {
  const current = appStore.state.sessionAutoPermissionActivity[permission.sessionID] ?? [];
  appStore.setState(
    storePath(
      'sessionAutoPermissionActivity',
      permission.sessionID,
      [
        ...current.filter((activity) => activity.permissionId !== permission.id),
        {
          permissionId: permission.id,
          status: 'reviewing' as const,
          title: permission.title?.trim() || permission.type,
          createdAt: Date.now(),
        },
      ].slice(-MAX_AUTO_APPROVE_ACTIVITY)
    )
  );
}

function finishAutoApproveActivity(
  permission: Pick<Permission, 'id' | 'sessionID'> & Partial<Pick<Permission, 'title' | 'type'>>,
  status:
    | 'auto-approved'
    | 'approval-required'
    | 'auto-review-failed'
    | 'manually-approved'
    | 'manually-rejected',
  detail?: string,
  reviewerModel?: { providerID: string; modelID: string }
) {
  const current = appStore.state.sessionAutoPermissionActivity[permission.sessionID] ?? [];
  const index = current.findIndex((activity) => activity.permissionId === permission.id);
  const next = {
    permissionId: permission.id,
    status,
    title:
      permission.title?.trim() || permission.type || current[index]?.title || 'Permission request',
    detail: detail || undefined,
    reviewer: reviewerModel ? formatReviewer(reviewerModel) : undefined,
    createdAt: index >= 0 ? current[index]!.createdAt : Date.now(),
  };
  appStore.setState(
    storePath(
      'sessionAutoPermissionActivity',
      permission.sessionID,
      (index >= 0
        ? current.map((activity, i) => (i === index ? next : activity))
        : [...current, next]
      ).slice(-MAX_AUTO_APPROVE_ACTIVITY)
    )
  );
}

function formatReviewer(route: { providerID: string; modelID: string }) {
  const names = getReviewerModelNames(route);
  return `${names.providerName} / ${names.modelName}`;
}

function clearReviewingAutoApproveActivity(permission: Pick<Permission, 'id' | 'sessionID'>) {
  const current = appStore.state.sessionAutoPermissionActivity[permission.sessionID] ?? [];
  if (
    !current.some(
      (activity) => activity.permissionId === permission.id && activity.status === 'reviewing'
    )
  ) {
    return;
  }
  appStore.setState(
    storePath(
      'sessionAutoPermissionActivity',
      permission.sessionID,
      current.filter(
        (activity) => activity.permissionId !== permission.id || activity.status !== 'reviewing'
      )
    )
  );
}

const FULL_ACCESS_REPLY_RETRY_DELAYS_MS = [1_000, 4_000, 15_000] as const;
const MISSED_TRANSCRIPT_RETRY_DELAYS_MS = [1_000, 4_000, 15_000] as const;
const RESOLVED_FULL_ACCESS_REPLY_LIMIT = 500;

function showPermissionAfterJudge(
  attempt: PermissionJudgeAttempt,
  reason?: string,
  actionSummary?: string
) {
  attempt.permission = {
    ...attempt.permission,
    autoApproveReason: reason,
    actionSummary: actionSummary || undefined,
  };
  if (attempt.status === 'visible') {
    permissionsStore.setPermissionAutoApprovePresentation(
      attempt.permission.id,
      reason,
      actionSummary
    );
    return;
  }

  attempt.status = 'visible';
  permissionsStore.addPermission(attempt.permission);
  permissionsStore.setPermissionAutoApprovePresentation(
    attempt.permission.id,
    reason,
    actionSummary
  );
  postMessage({
    type: 'permission/reveal',
    payload: { permissionId: attempt.permission.id },
  });
}

function getPermissionJudgeErrorMessage<T>(error: T): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (isString(error) && error.trim()) return error;
  const message = asRecord(error)?.message;
  if (isString(message) && message.trim()) return message;
  return 'Unknown error';
}

function updateSessionAutoPermissionCounts(
  sessionId: string,
  update: (current: {
    inFlight: number;
    approved: number;
    rejected: number;
  }) => Partial<{ inFlight: number; approved: number; rejected: number }>
) {
  appStore.setState((draft) => {
    const current = draft.sessionAutoPermissionCounts[sessionId] ?? {
      inFlight: 0,
      approved: 0,
      rejected: 0,
    };
    const changes = update(current);
    draft.sessionAutoPermissionCounts[sessionId] = {
      inFlight: Math.max(0, changes.inFlight ?? current.inFlight),
      approved: changes.approved ?? current.approved,
      rejected: changes.rejected ?? current.rejected,
    };
  });
}

function getPermissionDecisionScopeId(sessionId: string) {
  return getSessionTreeRootId(sessionId) || sessionId;
}

function finishPermissionJudgeAttempt(attempt: PermissionJudgeAttempt) {
  if (!attempt.countedInFlight) return;
  attempt.countedInFlight = false;
  updateSessionAutoPermissionCounts(attempt.permission.sessionID, (current) => ({
    inFlight: current.inFlight - 1,
  }));
}

function isPermissionSessionKnown(sessionId: string): boolean {
  const visited = new Set<string>();
  let currentSessionId: string | undefined = sessionId;

  while (currentSessionId && !visited.has(currentSessionId)) {
    if (Object.hasOwn(appStore.state.sessionPermissionModes, currentSessionId)) return true;
    visited.add(currentSessionId);

    const session = appStore.state.sessions.find((item) => item.id === currentSessionId);
    if (!session) return false;
    currentSessionId = session.parentID;
  }

  return true;
}

/** Whether every session row from this session through its root is loaded. */
function isQuestionSessionPlaced(sessionId: string): boolean {
  const visited = new Set<string>();
  let currentSessionId: string | undefined = sessionId;

  while (currentSessionId && !visited.has(currentSessionId)) {
    visited.add(currentSessionId);
    const session = appStore.state.sessions.find((item) => item.id === currentSessionId);
    if (!session) return false;
    currentSessionId = session.parentID;
  }

  return true;
}

export function createSessionStatusSnapshotCoordinator(
  loadSessionStatuses: () => Promise<Record<string, SessionStatus>>,
  freshnessMs = POLLED_STATUS_SNAPSHOT_FRESHNESS_MS
) {
  let generation = 0;
  let inFlight: Promise<SessionStatusSnapshot> | null = null;
  let latest: { snapshot: SessionStatusSnapshot; completedAt: number } | null = null;

  const load = (): Promise<SessionStatusSnapshot> => {
    if (inFlight) return inFlight;
    if (latest && Date.now() - latest.completedAt < freshnessMs) {
      return Promise.resolve(latest.snapshot);
    }

    const requestGeneration = generation;
    const request = Promise.resolve().then(async () => {
      const startedAt = captureSessionStatusSnapshotTime();
      const statuses = await loadSessionStatuses();
      return { statuses, startedAt };
    });
    const tracked: Promise<SessionStatusSnapshot> = request.then(
      (snapshot) => {
        if (requestGeneration === generation) {
          latest = { snapshot, completedAt: Date.now() };
        }
        if (inFlight === tracked) inFlight = null;
        return snapshot;
      },
      (err) => {
        if (inFlight === tracked) inFlight = null;
        throw err;
      }
    );
    inFlight = tracked;
    return tracked;
  };

  const clear = () => {
    generation += 1;
    inFlight = null;
    latest = null;
  };

  return { load, clear };
}

export function createPerSessionMessageSyncGenerations() {
  type SyncAttempt = { sessionId: string; token: number; applied: boolean };

  let nextToken = 0;
  const currentTokenBySession = new Map<string, number>();
  const attemptsByToken = new Map<number, SyncAttempt>();

  const isCurrent = (token: number) => {
    const attempt = attemptsByToken.get(token);
    if (!attempt) return false;
    const current = currentTokenBySession.get(attempt.sessionId) === token;
    attempt.applied = current;
    return current;
  };

  const run = (
    sessionId: string,
    operation: (token: number) => Promise<void>
  ): Promise<boolean> => {
    const token = ++nextToken;
    const attempt: SyncAttempt = { sessionId, token, applied: false };
    attemptsByToken.set(token, attempt);
    currentTokenBySession.set(sessionId, token);
    return Promise.resolve()
      .then(() => operation(token))
      .then(() => attempt.applied)
      .finally(() => {
        attemptsByToken.delete(token);
      });
  };

  const invalidate = (sessionId: string) => {
    currentTokenBySession.set(sessionId, ++nextToken);
  };

  const clear = () => {
    currentTokenBySession.clear();
    attemptsByToken.clear();
  };

  return { isCurrent, run, invalidate, clear };
}

function isEmptyHistoryError<T>(err: T) {
  return (
    err instanceof Error &&
    /^404\b/.test(err.message) &&
    !isMissingWorkspaceDirectoryMessage(err.message)
  );
}

function mergeSessionMessages(
  current: MessageEntry[],
  sessionId: string,
  incoming: MessageEntry[],
  sessions: Session[] = appStore.state.sessions
): MessageEntry[] {
  const sessionMessages = incoming.filter((entry) => entry.info.sessionID === sessionId);
  const pendingOptimisticMessages = current.filter(
    (entry) =>
      entry.info.sessionID === sessionId &&
      entry.info.role === 'user' &&
      entry.parts.some((part) => part.id.startsWith(`${entry.info.id}-part-`)) &&
      !sessionMessages.some((candidate) => candidate.info.id === entry.info.id)
  );
  const incomingWithPendingOptimistic =
    pendingOptimisticMessages.length > 0
      ? [...sessionMessages, ...pendingOptimisticMessages]
      : sessionMessages;
  if (!current.some((entry) => entry.info.sessionID !== sessionId))
    return incomingWithPendingOptimistic;

  const incomingIndexById = new Map(
    incomingWithPendingOptimistic.map((entry, index) => [entry.info.id, index] as const)
  );
  const hasOverlap = current.some(
    (entry) => entry.info.sessionID === sessionId && incomingIndexById.has(entry.info.id)
  );
  if (!hasOverlap) {
    const firstSessionIndex = current.findIndex((entry) => entry.info.sessionID === sessionId);
    const session = sessions.find((candidate) => candidate.id === sessionId);
    if (firstSessionIndex < 0 && !session?.parentID) {
      return mergeParentSnapshotWithRecoveredSessions(
        incomingWithPendingOptimistic,
        current,
        sessions
      );
    }
    const insertionIndex =
      firstSessionIndex < 0
        ? getNewSessionMessageInsertionIndex(current, sessionId, sessions)
        : firstSessionIndex;
    return [
      ...current.slice(0, insertionIndex).filter((entry) => entry.info.sessionID !== sessionId),
      ...incomingWithPendingOptimistic,
      ...current.slice(insertionIndex).filter((entry) => entry.info.sessionID !== sessionId),
    ];
  }

  const merged: MessageEntry[] = [];
  let incomingIndex = 0;
  for (const entry of current) {
    if (entry.info.sessionID !== sessionId) {
      merged.push(entry);
      continue;
    }

    const matchingIndex = incomingIndexById.get(entry.info.id);
    if (matchingIndex === undefined || matchingIndex < incomingIndex) continue;
    while (incomingIndex <= matchingIndex)
      merged.push(incomingWithPendingOptimistic[incomingIndex++]!);
  }
  while (incomingIndex < incomingWithPendingOptimistic.length)
    merged.push(incomingWithPendingOptimistic[incomingIndex++]!);
  return merged;
}

function mergeParentSnapshotWithRecoveredSessions(
  parentMessages: MessageEntry[],
  recoveredMessages: MessageEntry[],
  sessions: Session[]
) {
  const recoveredBySession = new Map<string, MessageEntry[]>();
  for (const entry of recoveredMessages) {
    const entries = recoveredBySession.get(entry.info.sessionID);
    if (entries) entries.push(entry);
    else recoveredBySession.set(entry.info.sessionID, [entry]);
  }

  const merged = [...parentMessages];
  const orderedSessionIds: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (sessionId: string) => {
    if (visited.has(sessionId)) return;
    if (visiting.has(sessionId)) return;
    visiting.add(sessionId);
    const parentId = sessions.find((candidate) => candidate.id === sessionId)?.parentID;
    if (parentId && recoveredBySession.has(parentId)) visit(parentId);
    visiting.delete(sessionId);
    visited.add(sessionId);
    orderedSessionIds.push(sessionId);
  };
  for (const sessionId of recoveredBySession.keys()) visit(sessionId);

  for (const sessionId of orderedSessionIds) {
    const entries = recoveredBySession.get(sessionId);
    if (!entries) continue;
    const insertionIndex = getNewSessionMessageInsertionIndex(merged, sessionId, sessions);
    merged.splice(insertionIndex, 0, ...entries);
  }
  return merged;
}

function getNewSessionMessageInsertionIndex(
  current: MessageEntry[],
  sessionId: string,
  sessions: Session[]
) {
  const session = sessions.find((candidate) => candidate.id === sessionId);
  if (!session?.parentID) return current.length;

  let anchorIndex = current.findIndex((entry) => entry.info.id === session.parentID);
  if (anchorIndex < 0) {
    anchorIndex = current.findIndex((entry) =>
      entry.parts.some(
        (part) =>
          part.type === 'tool' && resolveTaskSessionId(part, current, sessions) === sessionId
      )
    );
  }
  if (anchorIndex < 0) return current.length;

  const parentSessionId = current[anchorIndex]!.info.sessionID;
  const nextParentIndex = current.findIndex(
    (entry, index) => index > anchorIndex && entry.info.sessionID === parentSessionId
  );
  return nextParentIndex < 0 ? current.length : nextParentIndex;
}

function setSessionMessagesIncremental(
  sessionId: string,
  messages: MessageEntry[],
  options?: { preserveExtraParts?: boolean },
  behavior?: {
    preserveSessionStreaming?: boolean;
    authoritativeSessionSnapshot?: boolean;
    /** Diagnostics: why this message-history sync ran. */
    syncReasons?: readonly string[];
  }
) {
  flushPendingStreamingDeltasFor(appStore.defaultAppState);
  let diagnostic: string | null = null;
  appStore.setState((draft) => {
    const current = draft.messages;
    const streamingPartId = draft.streamingPartId;
    const streamingText = draft.streamingText;
    const streamingBelongsToSession =
      !!streamingPartId &&
      current.some(
        (entry) =>
          entry.info.sessionID === sessionId &&
          entry.parts.some((part) => part.id === streamingPartId)
      );
    const preserveStreamingState =
      !!streamingPartId &&
      current.some(
        (entry) =>
          (entry.info.sessionID !== sessionId ||
            (behavior?.preserveSessionStreaming &&
              (!behavior.authoritativeSessionSnapshot || options?.preserveExtraParts))) &&
          entry.parts.some((part) => part.id === streamingPartId)
      );
    // The merge needs the live prefix to recognize events already covered by history.
    sessionStore.setMessagesIncremental(
      mergeSessionMessages(current, sessionId, messages),
      options
    );
    // Size the rows actually cached: reconciliation can materialize queued streaming text or keep
    // optimistic rows and extra parts that the incoming copy lacks.
    setCachedSessionMessages(
      sessionId,
      draft.messages.filter((entry) => entry.info.sessionID === sessionId)
    );
    if (
      preserveStreamingState &&
      draft.messages.some((entry) => entry.parts.some((part) => part.id === streamingPartId))
    ) {
      draft.streamingPartId = streamingPartId;
      draft.streamingText = streamingText;
      draft.interruptedStreamingPartId = null;
    }
    if (behavior?.syncReasons) {
      diagnostic = describeUnfinishedReplySync(
        sessionId,
        behavior.syncReasons,
        draft,
        streamingBelongsToSession
      );
    }
  });
  if (diagnostic) logInfo(diagnostic);
}

/**
 * Identifies a message-history sync that merged while the session's reply was unfinished, the
 * case that can end a live text stream early. Reports identifiers and outcomes, never content.
 */
export function describeUnfinishedReplySync(
  sessionId: string,
  reasons: readonly string[],
  draft: Pick<AppState, 'messages' | 'streamingPartId' | 'interruptedStreamingPartId'>,
  hadLiveStream: boolean
): string | null {
  const latest = draft.messages.findLast((entry) => entry.info.sessionID === sessionId)?.info;
  if (latest?.role !== 'assistant' || latest.time.completed !== undefined || latest.error) {
    return null;
  }
  const stream = !hadLiveStream
    ? 'no live text stream'
    : draft.streamingPartId
      ? 'live text stream kept'
      : 'streamingPartId reset';
  const interrupted = draft.interruptedStreamingPartId
    ? `; part ${draft.interruptedStreamingPartId} still treated as arriving`
    : '';
  return `Message history sync for ${sessionId} during unfinished reply ${latest.id} (${
    reasons.length > 0 ? reasons.join(', ') : 'unattributed'
  }): ${stream}${interrupted}`;
}

async function fetchSessionMessages(
  sessionId: string,
  options?: {
    isCurrent?: () => boolean;
    directory?: string;
    signal?: AbortSignal;
  } & MessageSyncOptions
): Promise<MessageEntry[]> {
  const requestRevision = getSessionMessageWindowRevision(sessionId);
  const requestMutationRevision = getSessionMessageSnapshotMutationRevision(sessionId);
  const load = (limit: number) =>
    client.session.messages(sessionId, {
      limit,
      directory: options?.directory ?? getSessionDirectory(sessionId),
      signal: options?.signal,
    });
  const loadedMessages = () => {
    const active = appStore.state.messages.filter((entry) => entry.info.sessionID === sessionId);
    return active.length > 0 ? active : getCachedSessionMessages(sessionId);
  };
  const isOutdated = () =>
    options?.isCurrent?.() === false ||
    getSessionMessageWindowRevision(sessionId) !== requestRevision ||
    getSessionMessageSnapshotMutationRevision(sessionId) !== requestMutationRevision;

  const newestOnly =
    options?.newestOnly === true &&
    !isSessionMessageWindowResetPending(sessionId) &&
    loadedMessages().length > 0;
  let incoming = await load(newestOnly ? NEWEST_MESSAGES_WINDOW : MESSAGE_HISTORY_WINDOW);
  if (newestOnly && !isOutdated() && !continuesLoadedHistory(loadedMessages(), incoming)) {
    incoming = await load(MESSAGE_HISTORY_WINDOW);
  }
  const current = loadedMessages();
  if (isOutdated()) return current;

  const incomingKeys = new Set(
    incoming.map((entry) => `${entry.info.sessionID}\u0000${entry.info.id}`)
  );
  const hasOverlap = current.some((entry) =>
    incomingKeys.has(`${entry.info.sessionID}\u0000${entry.info.id}`)
  );
  const resetHistoryWindow =
    isSessionMessageWindowResetPending(sessionId) ||
    current.length === 0 ||
    incoming.length === 0 ||
    !hasOverlap;
  if (resetHistoryWindow) {
    clearSessionMessageWindowState(sessionId);
    setSessionHistoryCursor(sessionId, incoming.nextCursor);
    setSessionHistoryPrompts(sessionId, []);
    setSessionHistoryPromptCursor(sessionId, incoming.nextCursor);
    if (incoming.nextCursor && !hasLoadedTurnStart(incoming)) {
      void loadSessionBoundaryPrompts(
        sessionId,
        incoming.nextCursor,
        options?.isCurrent,
        new Set(incoming.map((entry) => entry.info.id)),
        BOUNDARY_PROMPT_PREFETCH_ROWS
      );
    }
  }
  const messages = resetHistoryWindow ? incoming : mergeWindowedHistory(current, incoming);
  if (!resetHistoryWindow) {
    const promptCursor = getSessionHistoryPromptCursor(sessionId);
    const loadedMessageIds = new Set(messages.map((entry) => entry.info.id));
    const steeringIds = collectSteeringMessages(getSessionHistoryPromptEntries(sessionId)).ids;
    const hasBoundaryPrompt = getSessionHistoryPrompts(sessionId).some(
      (entry) =>
        !loadedMessageIds.has(entry.info.id) && hasPreviewablePromptContent(entry, steeringIds)
    );
    // Earlier syncs count toward the limit, or an active chat would creep through its history.
    const rowsLeft =
      BOUNDARY_PROMPT_PREFETCH_ROWS -
      getSessionHistoryPromptEntries(sessionId).filter(
        (entry) => !loadedMessageIds.has(entry.info.id)
      ).length;
    if (promptCursor && !hasBoundaryPrompt && rowsLeft > 0 && !hasLoadedTurnStart(messages)) {
      void loadSessionBoundaryPrompts(
        sessionId,
        promptCursor,
        options?.isCurrent,
        loadedMessageIds,
        rowsLeft
      );
    }
  }
  appStore.setState(storePath('sessionMessageCounts', sessionId, messages.length));
  return messages;
}

/**
 * Syncs look at most this far above the transcript for the prompt that owns it. Turns can span the
 * whole history, so the reader has to scroll up or ask for older prompts to search further.
 */
const BOUNDARY_PROMPT_PREFETCH_ROWS = 2 * MESSAGE_HISTORY_WINDOW;

const promptHistoryLoads = new Map<
  string,
  { revision: number; isCurrent: () => boolean; promise: Promise<boolean> }
>();
type HistoryPageRequest = {
  revision: number;
  /** The transcript consumes this page itself, so prompt discovery must not cache another copy. */
  forTranscript: boolean;
  promise: ReturnType<typeof client.session.messages>;
};
const historyPageRequests = new Map<string, HistoryPageRequest>();

/** Scrolling and prompt discovery often need the same page. Whichever asks second joins the first. */
function requestHistoryPage(
  sessionId: string,
  cursor: string,
  forTranscript: boolean
): HistoryPageRequest {
  const key = `${sessionId}\u0000${cursor}`;
  const revision = getSessionMessageWindowRevision(sessionId);
  const existing = historyPageRequests.get(key);
  if (existing?.revision === revision) return existing;
  const request: HistoryPageRequest = {
    revision,
    forTranscript,
    promise: client.session
      .messages(sessionId, {
        limit: MESSAGE_HISTORY_WINDOW,
        before: cursor,
        directory: getSessionDirectory(sessionId),
      })
      .finally(() => {
        if (historyPageRequests.get(key) === request) historyPageRequests.delete(key);
      }),
  };
  historyPageRequests.set(key, request);
  return request;
}

function hasPreviewablePromptContent(entry: MessageEntry, steeringIds: ReadonlySet<string>) {
  if (
    !isDeliveredLocalPrompt(entry.info) ||
    steeringIds.has(entry.info.id) ||
    isSessionResumeMessage(entry.parts) ||
    isPlanImplementationMessage(entry.info, entry.parts) ||
    getFollowupActionTitle(entry.info, entry.parts) !== null
  ) {
    return false;
  }
  return entry.parts.some(
    (part) =>
      part.type === 'file' ||
      (part.type === 'text' &&
        (!part.synthetic || parseSkillAttachment(part.text) !== null) &&
        part.text
          .replace(/\r\n?/g, '\n')
          .split('\n')
          .some((line) => {
            const trimmed = line.trim();
            return trimmed.length > 0 && !isWorkspaceDirectoryText(trimmed);
          }))
  );
}

/**
 * A window that already holds its latest turn's prompt needs nothing older until the reader scrolls
 * above it. Sticky selection then asks for the earlier prompt. Its first row is not enough, since
 * that can be steering for a turn that starts on an older page.
 */
function hasLoadedTurnStart(messages: readonly MessageEntry[]) {
  const steeringIds = collectSteeringMessages(messages).ids;
  return messages.some(
    (entry, index) => index > 0 && hasPreviewablePromptContent(entry, steeringIds)
  );
}

function mergeSessionHistoryPromptPage(sessionId: string, page: MessageEntry[]) {
  const merged = mergeOlderHistory(
    getSessionHistoryPromptEntries(sessionId),
    page.map((entry) => (entry.info.role === 'user' ? entry : { info: entry.info, parts: [] }))
  );
  setSessionHistoryPrompts(sessionId, merged);
  return merged;
}

function loadOlderSessionPrompts(
  sessionId: string,
  initialCursor?: string,
  isCurrent: () => boolean = () => true,
  knownLoadedMessageIds: ReadonlySet<string> = new Set(),
  shareTraversal = true,
  maxRows = Number.POSITIVE_INFINITY
): Promise<boolean> {
  const revision = getSessionMessageWindowRevision(sessionId);
  const existing = promptHistoryLoads.get(sessionId);
  if (shareTraversal && existing?.revision === revision && existing.isCurrent()) {
    return existing.promise;
  }

  const load = (async () => {
    let cursor = initialCursor ?? getSessionHistoryPromptCursor(sessionId);
    let rows = 0;
    while (cursor && rows < maxRows) {
      const request = requestHistoryPage(sessionId, cursor, false);
      const page = await request.promise;
      if (!isCurrent() || getSessionMessageWindowRevision(sessionId) !== revision) {
        return false;
      }
      rows += page.length;
      if (!request.forTranscript) cacheSessionHistoryPage(sessionId, cursor, page);
      const prompts = page.filter((entry) => entry.info.role === 'user');
      const mergedPrompts = mergeSessionHistoryPromptPage(sessionId, page);
      const promptCursor = getSessionHistoryPromptCursor(sessionId);
      const nextCursor =
        promptCursor === cursor
          ? advanceSessionHistoryPromptCursor(sessionId, cursor, page.nextCursor)
          : promptCursor;
      if (prompts.length > 0) {
        // Steering, plan and follow-up actions, resumes and automatic notices cannot own the sticky
        // header. Keep walking older pages until the original prompt is available, even for multi-page turns.
        const steeringIds = collectSteeringMessages(mergedPrompts).ids;
        const loadedMessageIds = new Set([
          ...knownLoadedMessageIds,
          ...appStore.state.messages
            .filter((entry) => entry.info.sessionID === sessionId)
            .map((entry) => entry.info.id),
        ]);
        if (
          prompts.some(
            (entry) =>
              !loadedMessageIds.has(entry.info.id) &&
              hasPreviewablePromptContent(entry, steeringIds)
          )
        ) {
          return true;
        }
      }
      cursor = nextCursor;
    }
    return false;
  })()
    .catch((err) => {
      if (isCurrent()) logError('loadOlderSessionPrompts', err);
      return false;
    })
    .finally(() => {
      if (shareTraversal && promptHistoryLoads.get(sessionId)?.promise === load) {
        promptHistoryLoads.delete(sessionId);
      }
    });
  if (shareTraversal) promptHistoryLoads.set(sessionId, { revision, isCurrent, promise: load });
  return load;
}

function loadSessionBoundaryPrompts(
  sessionId: string,
  initialCursor: string,
  isCurrent: () => boolean = () => true,
  knownLoadedMessageIds: ReadonlySet<string> = new Set(),
  maxRows?: number
): Promise<void> {
  // Transcript pagination can trail prompt discovery by several pages.
  if (getSessionHistoryPromptCursor(sessionId) !== initialCursor) return Promise.resolve();
  const revision = getSessionMessageWindowRevision(sessionId);
  const existing = promptHistoryLoads.get(sessionId);
  const load = () =>
    loadOlderSessionPrompts(
      sessionId,
      initialCursor,
      isCurrent,
      knownLoadedMessageIds,
      // A manual lookup must not join a search that stops early.
      maxRows === undefined,
      maxRows
    ).then(() => {});
  // Reopening a session can reuse the page request, but not a traversal that will
  // stop when it sees the old selection. Initial fill may consume that page meanwhile.
  if (!existing || existing.revision !== revision || !existing.isCurrent()) return load();
  return existing.promise.then(() => {
    if (!isCurrent()) return;
    if (getSessionHistoryPromptCursor(sessionId) !== initialCursor) return;
    return load();
  });
}

async function loadSessionWithMessages(
  sessionId: string,
  isCurrent: () => boolean = () => true,
  directory = getSessionDirectory(sessionId)
): Promise<{
  session: Session;
  messages: MessageEntry[];
}> {
  // A transfer can refresh before its new directory is visible in the session store.
  const messagesPromise = fetchSessionMessages(sessionId, {
    isCurrent,
    directory,
  }).catch((err) => {
    if (isEmptyHistoryError(err)) return [];
    throw err;
  });
  const [session, messages] = await Promise.all([
    client.session.get(sessionId, { directory }),
    messagesPromise,
  ]);
  return { session, messages };
}

async function loadSessionMessagesAllowingEmpty(
  sessionId: string,
  isCurrent: () => boolean = () => true,
  signal?: AbortSignal,
  options?: MessageSyncOptions
): Promise<MessageEntry[]> {
  try {
    return await fetchSessionMessages(sessionId, { ...options, isCurrent, signal });
  } catch (err) {
    if (isEmptyHistoryError(err)) return [];
    throw err;
  }
}

function applyTheme(nextTheme: WebviewThemeKind) {
  applyWebviewTheme(nextTheme);
}

function getUsageLimitNoticeContext(
  sessionID: string,
  messages: MessageEntry[] = appStore.state.messages
) {
  return getUsageLimitNoticeContextForState({
    sessionId: sessionID,
    session: appStore.state.sessions.find((session) => session.id === sessionID),
    messages,
    selectedModelForSession: routingStore.getSelectedModelForSession(sessionID),
    providers: appStore.state.providers,
    providerDefaults: appStore.state.providerDefaults,
    fallbackSelectedModel: appStore.state.selectedModel,
  });
}

function settleLatestAssistantMessage(sessionId: string) {
  const info = selectUnsettledLatestAssistant(appStore.state.messages, sessionId);
  if (!info) return;
  sessionStore.upsertMessageInfo({ ...info, time: { ...info.time, completed: Date.now() } });
  sessionStore.finishMessageStreaming(info.id);
}

function getDefaultPrimaryAgentNameFromState() {
  return getDefaultPrimaryAgentName(appStore.state.agents);
}

function getBuildAgentNameFromState() {
  return getBuildAgentName(appStore.state.agents);
}

function postFocusState() {
  postFocusStateWithDependencies({
    sendMessage: postMessage,
    isVisible: () => document.visibilityState === 'visible',
    hasFocus: () => document.hasFocus(),
  });
}

function getActiveProviderSelection() {
  return getActiveProviderSelectionForState({
    activeSessionId: appStore.state.activeSessionId,
    selectedModel: appStore.state.selectedModel,
    providers: appStore.state.providers,
    providerDefaults: appStore.state.providerDefaults,
    getActiveRalphModel: (sessionId) => {
      const managerSessionId = ralphStore.isRalphSession(sessionId)
        ? sessionId
        : ralphStore.findManagerSessionIdForChild(sessionId);
      const model = managerSessionId ? ralphStore.getRun(managerSessionId)?.config.model : null;
      if (!model?.providerID) return null;
      return { providerID: model.providerID, modelID: model.modelID };
    },
  });
}

function resolvePermissionJudgeModel(sessionId: string) {
  return toPlainJudgeModel(
    routingStore.resolveSelectedModel(
      routingStore.getSelectedModelForSession(sessionId) || appStore.state.selectedModel,
      appStore.state.providers,
      appStore.state.providerDefaults
    )
  );
}

export function resetWorkspaceDerivedState(options?: {
  preserveWorkspaceCatalog?: boolean;
  preserveTranscript?: boolean;
}) {
  const preserveWorkspaceCatalog = options?.preserveWorkspaceCatalog === true;
  const queuedTreeSessionIds = new Set(
    appStore.state.queuedMessages.flatMap((message) => {
      const rootId = getSessionTreeRootId(message.sessionId) || message.sessionId;
      return [rootId, message.sessionId, ...getSessionTreeIds(rootId)];
    })
  );
  const queuedWorkingStatuses = Object.fromEntries(
    Object.entries(appStore.state.sessionStatus).filter(
      ([sessionId, status]) =>
        queuedTreeSessionIds.has(sessionId) && (status?.type === 'busy' || status?.type === 'retry')
    )
  );
  permissionsStore.resetQuestionResolutionState();
  if (!options?.preserveTranscript) {
    sessionStore.setActiveSessionId(null);
    sessionStore.persistActiveSessionId(null);
    sessionStore.clearMessages();
  }
  if (!preserveWorkspaceCatalog) {
    appStore.setState(storePath('sessions', []));
    appStore.setState(storePath('sessionsLoadError', null));
    appStore.setState(storePath('sessionsHasMore', false));
    appStore.setState(storePath('recycleBinEntries', []));
    appStore.setState(storePath('recycleBinLoadError', null));
    appStore.setState((draft) =>
      reconcileStoreField(draft, 'sessionStatus', queuedWorkingStatuses)
    );
    appStore.setState(storePath('failedSessionIds', []));
    appStore.setState(storePath('failedSessionUpdatedAt', {}));
    appStore.setState((draft) => reconcileStoreField(draft, 'sessionMessageCounts', {}));
    appStore.setState((draft) => reconcileStoreField(draft, 'sessionUsageLimits', {}));
  }
  appStore.setState(storePath('sessionsLoadingMore', false));
  appStore.setState(storePath('sessionsPaginationError', null));
  appStore.setState((draft) => {
    draft.messagesLoading = draft.pendingSessionSelectionId !== null;
  });
  appStore.setState(storePath('permissions', []));
  appStore.setState(storePath('questions', []));
  appStore.setState(storePath('compactingSessionIds', []));
  appStore.setState(storePath('queuedMessageDispatchingId', null));
  setQueuedMessageEdit(null);
  appStore.setState(storePath('interruptedSessionIds', []));

  // Keep the toolbar presentation stable while the new catalogs load. Sending
  // remains blocked by workspaceCatalogReloadPending until they are authoritative.
  appStore.setState(storePath('providersLoaded', false));
  appStore.setState(storePath('workspaceCatalogReloadPending', true));
  appStore.setState(storePath('agentsLoaded', false));
  appStore.setState(storePath('commandsLoaded', false));
  appStore.setState(storePath('commands', []));
  appStore.setState(storePath('lspStatus', []));
  appStore.setState(storePath('mcpDefaults', null));
  routingStore.resetDraftSelectedMcps();
  appStore.setState((draft) => reconcileStoreField(draft, 'sessionAutoPermissionCounts', {}));
  appStore.setState((draft) => reconcileStoreField(draft, 'sessionAutoPermissionActivity', {}));
  appStore.setState(storePath('autoPermissionCountsSince', Date.now()));
  appStore.setState((draft) => reconcileStoreField(draft, 'providerAuthMethods', {}));
  appStore.setState(storePath('workspaceStatuses', []));
  appStore.setState((draft) =>
    reconcileStoreField(draft, 'workspaceStatusSummary', { entries: [] })
  );
  appStore.setState(storePath('draftSelectedMcps', null));
  routingStore.setSelectedAgent(null, {
    persistGlobal: false,
  });
  routingStore.setSelectedModel(routingStore.getPersistedSelectedModel(), {
    persistGlobal: false,
  });

  if (!options?.preserveTranscript && appStore.state.draftScope === 'shared') {
    composerStore.clearContextFiles();
    composerStore.clearClipboardImages();
    composerStore.clearTerminalSelection();
    composerStore.clearAttachedDiagnostics();
    composerStore.resetPastedImageIndex();
  }
  uiStore.stopLoading();
  uiStore.setError(null);
  uiStore.setShowModelPicker(false);
  uiStore.setShowModels(false);

  appStore.defaultAppState.sessionTreeIndex.invalidate();
  appStore.defaultAppState.setSessionUsageLimitVersion((version) => version + 1);
  resetSessionStatusSnapshotTracking();
  if (!options?.preserveTranscript) {
    resetMessageEditState();
    resetToolCallExpansionState();
    resetMessageWindowState();
  }
}

export function createOpenCodeRuntime(): OpenCodeRuntime {
  const initialWebviewState = readInitialWebviewState();
  const initialPermissionAutomation = initialWebviewState.permissionAutomation;
  let permissionAutomationOwner =
    initialPermissionAutomation?.owner === true && initialPermissionAutomation.lease !== undefined;
  let permissionAutomationLease = initialPermissionAutomation?.lease;
  let initialized = false;
  let initializationAttemptGeneration = 0;
  let activeInitializationAttempt: number | null = null;
  let eventHandlerCleanups: Array<() => void> = [];
  let currentWorkspacePath = initialWebviewState.editorContext?.workspacePath;
  let workspaceGeneration = 0;
  let connectionGeneration = 0;
  let sessionSelectionGeneration = 0;
  let sessionActivationGeneration = 0;
  let sessionActivationController: AbortController | null = null;
  let sessionActivationDirectory: string | null = null;
  let sessionActivationPreserveTranscript = false;
  let initialRouteConsumed = false;
  let restoredPermissionsClassified = false;
  const permissionDecisionReferencesByTree = new Map<string, PermissionDecisionReference[]>();
  const permissionDecisionTurnsBySession = new Map<string, { id: string; created: number }>();

  function getPermissionDecisionTurnMessageId(sessionId: string): string | undefined {
    const rootId = getPermissionDecisionScopeId(sessionId);
    const isRootUserMessage = (entry: MessageEntry) =>
      entry.info.sessionID === rootId && entry.info.role === 'user';
    const message =
      appStore.state.messages.findLast(isRootUserMessage)?.info ??
      getCachedSessionMessages(rootId).findLast(isRootUserMessage)?.info;
    if (message) recordPermissionDecisionTurn(message);
    return permissionDecisionTurnsBySession.get(rootId)?.id;
  }

  function recordPermissionDecisionTurn(message: MessageEntry['info']) {
    const previous = permissionDecisionTurnsBySession.get(message.sessionID);
    if (
      !previous ||
      message.time.created > previous.created ||
      (message.time.created === previous.created && message.id > previous.id)
    ) {
      permissionDecisionTurnsBySession.set(message.sessionID, {
        id: message.id,
        created: message.time.created,
      });
    }
  }
  const permissionJudgeAttempts = new Map<string, PermissionJudgeAttempt>();
  // `always` hides a whole group after one confirmation. The other members stay here until
  // OpenCode confirms or omits them, so one it left pending can be shown again.
  const unconfirmedGroupPeers = new Map<string, Permission>();
  const pendingPermissionSnapshot = new Map<string, Permission>();
  // Full access keeps a failed automatic reply hidden while its rules settle, then retries it
  // through fresh pending snapshots and reveals it after the final retry.
  const fullAccessReplyRetries = new Map<
    string,
    {
      permission: Permission;
      attempts: number;
      exhausted?: boolean;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  /** Requests whose reply event arrived; a late failed automatic reply must not retry them. */
  const resolvedFullAccessReplies = new Set<string>();
  /**
   * Automatic replies in flight. Confirming Full access answers the known requests while the sync
   * that its broadcast starts answers the same ones, so both must wait for one reply.
   */
  const automaticPermissionReplies = new Map<string, Promise<boolean>>();
  let permissionSynchronization: { ready: Promise<void>; complete: Promise<void> } | null = null;
  let initializationOperation: Promise<void> | null = null;
  let startupStatusSnapshot: { workspace: number; snapshot: SessionStatusSnapshot } | null = null;
  const permissionSessionSyncs = new Map<string, Promise<Session>>();
  const questionSessionSyncs = new Set<string>();
  const hiddenRestoredPermissions = new Map<
    string,
    { permission: Permission; workspacePath: string | null }
  >();
  let permissionSyncGeneration = 0;
  let latestPermissionSyncGeneration = 0;
  let permissionSnapshotGeneration = 0;

  const fullHistoryLoads = new Map<
    string,
    {
      workspaceGeneration: number;
      selectionGeneration: number;
      revision: number;
      promise: Promise<void>;
    }
  >();
  const historyPageLoads = new Map<
    string,
    {
      workspaceGeneration: number;
      selectionGeneration: number;
      revision: number;
      promise: Promise<boolean>;
    }
  >();
  const pendingAbortRetryAttempts = new Map<string, number | null>();
  const statusSnapshotStartedAt = new WeakMap<Record<string, SessionStatus>, number>();
  const statusSnapshots = createSessionStatusSnapshotCoordinator(() => client.session.status());
  const messageSyncGenerations = createPerSessionMessageSyncGenerations();
  type MissedTranscript = {
    sessionId: string;
    failures: number;
    retryTimer?: ReturnType<typeof setTimeout>;
  };
  let missedTranscript: MissedTranscript | null = null;
  // Diagnostics only: why the running message-history request for each session was made.
  const activeMessageSyncReasons = new Map<string, readonly string[]>();
  const sessionMessageSyncCoordinator = createSessionMessageSyncCoordinator(runSessionMessageSync);
  const [documentVisible, setDocumentVisible] = createSignal(
    document.visibilityState === 'visible'
  );

  const todoSyncOperations = createTodoSyncOperations({
    loadSessionTodos: (sessionId, signal, directory = getSessionDirectory(sessionId)) =>
      client.session.todos(sessionId, { directory, signal }),
    resolveSessionDirectory: getSessionDirectory,
  });

  // Opening a session waits briefly for an unknown quota so its warning appears with the
  // transcript. It joins the polling read for the same model instead of asking twice.
  const providerLimitReads = new Map<string, Promise<ProviderLimitStatus>>();
  const readProviderLimit = (providerID: string, modelID?: string | null) => {
    const key = `${connectionGeneration}\n${providerID}\n${modelID ?? ''}`;
    const existing = providerLimitReads.get(key);
    if (existing) return existing;
    const read = client.config.providerLimit(providerID, modelID);
    providerLimitReads.set(key, read);
    const forget = () => {
      if (providerLimitReads.get(key) === read) providerLimitReads.delete(key);
    };
    read.then(forget, forget);
    return read;
  };
  const loadProviderLimitForReveal = () => {
    if (appStore.state.serverStatus.state !== 'running') return undefined;
    const target = getActiveProviderSelection();
    if (!target || routingStore.getProviderLimit(target.providerID, target.modelID))
      return undefined;
    const scope = connectionGeneration;
    return readProviderLimit(target.providerID, target.modelID).then((limit) => {
      if (scope === connectionGeneration)
        routingStore.setProviderLimit(target.providerID, target.modelID, limit);
    });
  };

  const {
    resetTodoSync,
    prefetchTodosForSession,
    syncTodosForSession,
    syncTodosFromMessages,
    handoffTodosToMessages,
  } = todoSyncOperations;

  const sessionStatusOperations = new SessionStatusOperations({
    pendingAbortRetryAttempts,
    deriveUsageLimitNoticeContext: getUsageLimitNoticeContext,
    refreshProviderLimit: (providerID, modelID) => refreshProviderLimit(providerID, modelID),
    isDocumentVisible: () => documentVisible(),
    shouldResyncSessionAfterIdle: (sessionId) => appStore.state.activeSessionId === sessionId,
    syncSession: (sessionId) => syncSession(sessionId),
    syncSessionMessages: (sessionId) => syncSessionMessages(sessionId, 'idle status recheck'),
    restartSessionMessages: (sessionId) =>
      sessionMessageSyncCoordinator.restart(sessionId, 'idle status recheck'),
    syncBusySessionMessages: (sessionId) =>
      // A healthy event stream delivers the transcript. This only asks whether the reply is over.
      syncPolledSessionMessages(sessionId, 'busy status recheck', {
        newestOnly: getEventStreamState() === 'healthy',
      }),
    loadSessionStatuses: loadSessionStatusesFromSnapshot,
    loadSessionStatusSnapshot: loadCurrentSessionStatusSnapshot,
    loadFreshSessionStatusSnapshot: () => {
      statusSnapshots.clear();
      return loadCurrentSessionStatusSnapshot();
    },
    loadSeparateSessionStatusSnapshot: async (signal) => {
      const generation = workspaceGeneration;
      const startedAt = captureSessionStatusSnapshotTime();
      const statuses = await client.session.status({ fresh: true, signal });
      if (generation !== workspaceGeneration) throw new WorkspaceLoadInvalidatedError();
      return { statuses, startedAt };
    },
    isActiveSession: (sessionId) => appStore.state.activeSessionId === sessionId,
    getMessages: () => appStore.state.messages,
    onSessionSettled: () => {
      void syncSessionMcps(getEffectiveComposerSessionId()).catch((err) =>
        logError('syncSessionMcpsAfterSessionSettled', err)
      );
    },
    logError,
  });

  const {
    setSessionStatusEntry,
    clearPendingAbort,
    clearPendingAbortTree,
    markPendingAbortTree,
    updateUsageLimitState,
    isSessionRunning,
    recheckSessionStatus: recheckSessionStatusWithState,
  } = sessionStatusOperations;

  const sessionLifecycleOperations = new SessionLifecycleOperations({
    getCurrentWorkspacePath: () => currentWorkspacePath ?? null,
    clearPendingAbort,
    clearPendingAbortTree,
    resetTodoSync,
    resetToolCallExpansionState,
    publishSessionModel,
  });

  const {
    applySessions,
    clearDeletedSessionState,
    hideDeletedSessionTree,
    upsertSession,
    upsertSessionChain,
  } = sessionLifecycleOperations;

  async function deleteSessionImmediately(id: string, options?: { directory?: string }) {
    await client.varro.session.deleteImmediately(id, {
      directory: options?.directory ?? getSessionDirectory(id),
    });
    hideDeletedSessionTree(id);
    clearQueuedMessagesForSession(id);
    clearSessionMessageWindowState(id);
    for (const sessionId of getSessionTreeIds(id)) sessionMessageSyncCoordinator.forget(sessionId);
  }
  const sessionTitleFallbacks = new Map<string, Promise<void>>();
  const deferredMessageRemovals = new DeferredMessageRemovals();

  function deferMessageRemovals(sessionId: string, messageIds: string[]) {
    return deferredMessageRemovals.defer(sessionId, messageIds);
  }

  function isMessageRemovalDeferred(sessionId: string, messageId: string) {
    return deferredMessageRemovals.isDeferred(sessionId, messageId);
  }

  function repairSessionTitle(sessionId: string): Promise<void> {
    const inFlight = sessionTitleFallbacks.get(sessionId);
    if (inFlight) return inFlight;
    const existing = appStore.state.sessions.find((session) => session.id === sessionId);
    if (existing && !isSessionTitleFallbackCandidate(existing.title)) return Promise.resolve();

    const fallback = (async () => {
      const renamed = await client.varro.session.renameIfUntitled(sessionId, {
        directory: getSessionDirectory(sessionId),
      });
      if (!renamed) return;
      const current = appStore.state.sessions.find((session) => session.id === sessionId);
      if (current) {
        if (!isSessionTitleFallbackCandidate(current.title)) return;
        upsertSession({ ...current, title: renamed.title });
        return;
      }
      await syncSession(sessionId);
    })().finally(() => {
      if (sessionTitleFallbacks.get(sessionId) === fallback) {
        sessionTitleFallbacks.delete(sessionId);
      }
    });
    sessionTitleFallbacks.set(sessionId, fallback);
    return fallback;
  }

  function ensureSessionEventHandlersRegistered() {
    if (eventHandlerCleanups.length > 0) return;

    const sessionEventHandlerOperations = new SessionEventHandlerOperations({
      todoSyncOperations,
      sessionLifecycleOperations,
      sessionStatusOperations,
      sessionSyncOperations: {
        syncSession: sessionSyncOperations.syncSession,
        syncSessionMessages: (sessionId, options) =>
          syncSessionMessages(sessionId, undefined, options),
        noteMessageSyncReason: sessionMessageSyncCoordinator.noteReason,
        expectMissedTranscript,
      },
      repairSessionTitle,
      userMessageUpdated: recordPermissionDecisionTurn,
      sessionApprovalOperations: {
        respondPermission: sessionApprovalOperations.respondPermission,
        respondAutomaticPermission: (sessionId, permissionId, response, options) =>
          sessionApprovalOperations.respondPermission(sessionId, permissionId, response, {
            ...options,
            automatic: true,
          }),
        judgePermission: judgeAndRespondPermission,
        permissionReplied: markPermissionJudgeResponded,
        permissionVisible: (permissionId) => {
          postMessage({ type: 'permission/reveal', payload: { permissionId } });
        },
        fullAccessReplyFailed: recoverFullAccessReply,
        isPermissionSessionKnown,
        syncPermissionSession: ensurePermissionSessionKnown,
      },
      syncPendingPermissions,
      reconcileServerState,
      invalidateMessageSync: messageSyncGenerations.invalidate,
      isMessageRemovalDeferred,
      abortRemoteSession: (sessionId: string, directory?: string) =>
        client.session.abort(sessionId, { directory: directory ?? getSessionDirectory(sessionId) }),
      continueInterruptedSession,
      providerRetries: {
        reserve: (sessionId, unsent) =>
          client.varro.session.reserveRetry(sessionId, {
            directory: getSessionDirectory(sessionId),
            unsent,
          }),
        claim: (sessionId, failedMessageID, messageID) =>
          client.varro.session.claimRetry(sessionId, failedMessageID, messageID, {
            directory: getSessionDirectory(sessionId),
          }),
      },
      logError,
      isPermissionAutomationOwner: () => permissionAutomationOwner,
    });

    eventHandlerCleanups = sessionEventHandlerOperations.registerSessionEventHandlers();
  }

  function useOpenCode() {
    onSettled(() => untrack(hideAutomaticallyHandledRestoredPermissions));
    // A question from a subagent this view has not loaded, such as a moved conversation's child
    // after a reload, renders only once that session joins its conversation tree.
    createEffect(
      () => [
        ...new Set(
          appStore.state.questions
            .map((question) => question.sessionID)
            .filter((sessionId) => !isQuestionSessionPlaced(sessionId))
        ),
      ],
      (sessionIds) => {
        for (const sessionId of sessionIds) {
          if (questionSessionSyncs.has(sessionId)) continue;
          questionSessionSyncs.add(sessionId);
          void untrack(() => ensureQuestionSessionPlaced(sessionId))
            // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Session reads may reject with arbitrary thrown values.
            .catch((error: unknown) => logError('question.session', error))
            .finally(() => questionSessionSyncs.delete(sessionId));
        }
      }
    );
    createEffect(
      getEffectiveComposerSessionId,
      (sessionId) => {
        if (initialized && sessionId === null) {
          void syncSessionMcps(null).catch((error) => logError('syncDraftMcps', error));
        }
      },
      { defer: true }
    );

    onSettled(() => {
      const cleanups: Array<() => void> = [];

      const initialTheme = syncWindowChatTheme({
        theme: initialWebviewState.theme ?? uiStore.theme(),
        windowChatTheme: initialWebviewState.windowChatTheme,
      });
      uiStore.setTheme(initialTheme);
      applyTheme(initialTheme);
      const webviewContext = readWebviewInstanceContext();
      if (webviewContext?.surface === 'editor') {
        writeStored(STORAGE_KEYS.editorViewId, webviewContext.viewId);
      }

      const mountBridgeOperations = createMountBridgeOperations({
        ensureConnectionInitialized,
        reloadSessionCatalog,
        getServerState: () => appStore.state.serverStatus.state,
        invalidateConnection,
        getCurrentWorkspacePath: () => currentWorkspacePath,
        setCurrentWorkspacePath: (path) => {
          currentWorkspacePath = path;
        },
        resetWorkspaceForChange,
        reloadWorkspaceAfterChange,
        isInitialized: () => initialized,
        createSession: (prefill) =>
          leaveSettingsPanel(() => {
            closeSettingsPanels();
            startNewChatDraft();
            if (prefill !== undefined) {
              composerStore.setInputText(prefill);
            }
          }),
        openSession: (sessionId, directory, preserveTranscript) => {
          if (preserveTranscript) {
            uiStore.setShowSessionPicker(false);
            void selectSession(sessionId, { directory, preserveTranscript });
            return;
          }
          // A notification or an explicit move asks for this chat, so nothing may stay over it.
          leaveSettingsPanel(() => {
            closeSettingsPanels();
            uiStore.setShowSessionPicker(false);
            if (isLoadedActiveSession(sessionId, directory)) {
              // Notifications reopen the chat already on screen. Like reselecting its list row, keep
              // the live transcript instead of reloading it, and land on the latest content at once.
              sessionStore.markSessionSeen(sessionId);
              uiStore.requestMessageListScrollToBottom(undefined, { immediate: true });
              return;
            }
            forgetReadingPosition(sessionId);
            void selectSession(sessionId, { directory });
          });
        },
        abortSession: () => {
          void abortSession(undefined, { hold: true }).catch(() => {});
        },
        refreshMcps: () => {
          void loadMcps({ fresh: true }).then((loaded) => {
            if (!loaded || !appStore.state.editorMcpName) return;
            // Enabling the integration or changing its alias replaces the host connection.
            const active = getEffectiveComposerSessionId();
            const roots = new Set<string>();
            if (active) roots.add(getSessionTreeRootId(active) || active);
            for (const [id, status] of Object.entries(appStore.state.sessionStatus)) {
              if (status?.type === 'busy' || status?.type === 'retry')
                roots.add(getSessionTreeRootId(id) || id);
            }
            for (const root of roots) void prepareEditorRoot(root, true);
          });
        },
        refreshLsps: () => {
          void loadLsps();
        },
        refreshProviders: () => {
          void refreshRoutingState();
        },
        revalidateProviderAuth: sessionSendOperations.revalidateProviderAuth,
        applyTheme,
        setPermissionAutomation: (owner, lease) => {
          const nextOwner = owner && lease !== undefined;
          const becameOwner = nextOwner && !permissionAutomationOwner;
          // A new lease rejects replies started under the old one, so reconcile them again.
          const leaseRotated = nextOwner && !becameOwner && lease !== permissionAutomationLease;
          permissionAutomationOwner = nextOwner;
          permissionAutomationLease = lease;
          if (owner) hideAutomaticallyHandledRestoredPermissions();
          if (becameOwner || leaseRotated) {
            void syncPendingPermissions().catch((err) => logError('permission.ownership', err));
          }
        },
        permissionModesSynced: () => {
          if (!permissionAutomationOwner) return;
          // An ask may have arrived during installation, after the in-flight list was taken.
          // That list deliberately skips intervening events, so it cannot retry this prompt.
          const fresh = appStore.state.permissions.length > 0;
          void syncPendingPermissions({ fresh }).catch((err) =>
            logError('permission.mode-sync', err)
          );
        },
        revealPermission: (permissionId) => {
          if (!permissionAutomationOwner) return;
          // The host echoes each revealed request, even when one prompt represents several.
          const visible = appStore.state.permissions.some((permission) =>
            permissionsStore
              .getPermissionGroupMembers(permission)
              .some((member) => member.id === permissionId)
          );
          if (visible) return;
          void syncPendingPermissions({ fresh: true }).catch((err) =>
            logError('permission.actionable', err)
          );
        },
        viewShown: () => {
          const sessionId = appStore.state.activeSessionId;
          if (sessionId) syncMissedTranscript(sessionId);
        },
        queueInterruptedSessionRecovery: (claimId, sessionIds) =>
          connectionBootstrapOperations.queueInterruptedSessionRecovery(claimId, sessionIds),
      });

      ensureSessionEventHandlersRegistered();

      const disposeBridge = onMessage((msg: ExtensionMessage) => {
        mountBridgeOperations.handleExtensionMessage(msg);
      });

      if (appStore.state.draftScope === 'perSession') {
        postMessage({
          type: 'composer/draft-select',
          payload: { key: appStore.defaultAppState.currentDraftKey(), restore: true },
        });
      }
      postMessage(
        initialWebviewState.documentId === undefined
          ? { type: 'ready' }
          : {
              type: 'ready',
              payload: {
                documentId: initialWebviewState.documentId,
                instanceId: crypto.randomUUID(),
              },
            }
      );
      if (
        webviewContext?.surface !== 'editor' &&
        initialWebviewState.sessionModelMigrationPending
      ) {
        postMessage({
          type: 'session-models/migrate',
          payload: {
            models: Object.fromEntries(
              Object.entries(appStore.state.sessionSelectedModels).map(([sessionId, model]) => [
                sessionId,
                {
                  providerID: model.providerID,
                  modelID: model.modelID,
                  variant: model.variant,
                },
              ])
            ),
          },
        });
      }
      if (
        webviewContext?.surface !== 'editor' &&
        initialWebviewState.modelPreferencesMigrationPending
      ) {
        postMessage({
          type: 'model-preferences/migrate',
          payload: getModelPreferencesSnapshot(),
        });
      }
      if (
        webviewContext?.surface !== 'editor' &&
        initialWebviewState.queuedMessages === undefined
      ) {
        syncQueuedMessages();
      }
      permissionsStore.syncSessionPermissionModesToHost();

      postFocusState();

      const disposeFocusTracking = registerFocusStateTracking({
        setDocumentVisible,
        postFocusState,
        isLoading: uiStore.isLoading,
        getActiveSessionId: () => appStore.state.activeSessionId,
        recheckSessionStatus: (sessionId) => {
          void recheckSessionStatus(sessionId);
        },
        syncSessionMessages: syncMissedTranscript,
        refreshProviders: () => {
          void refreshRoutingState();
        },
      });
      const disposeAttentionTracking = trackViewAttention(acknowledgeVisibleChat);
      cleanups.push(() => {
        disposeBridge();
        disposeFocusTracking();
        disposeAttentionTracking();
        for (const cleanup of eventHandlerCleanups) cleanup();
        eventHandlerCleanups = [];
        invalidateConnection();
        currentWorkspacePath = undefined;
        resetMessageWindowState();
        setDocumentVisible(document.visibilityState === 'visible');
      });

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    });

    registerLoadingStatusPollEffect({
      isLoading: uiStore.isLoading,
      getActiveSessionId: () => appStore.state.activeSessionId,
      isDocumentVisible: documentVisible,
      getEventStreamState,
      recheckSessionStatus,
      logError,
    });

    registerEventStreamRecoveryEffect({
      getEventStreamState,
      isLoading: uiStore.isLoading,
      getActiveSessionId: () => appStore.state.activeSessionId,
      recheckSessionStatus,
      logError,
    });

    registerProviderLimitRefreshEffect({
      getServerState: () => appStore.state.serverStatus.state,
      areProvidersLoaded: () => appStore.state.providersLoaded,
      isDocumentVisible: () => documentVisible() && isViewShownByHost(),
      isProviderWorking: (providerID) =>
        isProviderWorking(providerID, appStore.state.sessionStatus, (sessionId) => {
          const managerSessionId = ralphStore.isRalphSession(sessionId)
            ? sessionId
            : ralphStore.findManagerSessionIdForChild(sessionId);
          return (
            (managerSessionId
              ? ralphStore.getRun(managerSessionId)?.config.model?.providerID
              : null) ??
            routingStore.getSelectedModelForSession(sessionId)?.providerID ??
            (sessionId === appStore.state.activeSessionId
              ? appStore.state.selectedModel?.providerID
              : null) ??
            appStore.state.sessions.find((session) => session.id === sessionId)?.model?.providerID
          );
        }),
      getRequestScope: () => connectionGeneration,
      getActiveProviderSelection,
      getProviderLimit: routingStore.getProviderLimit,
      loadProviderLimit: readProviderLimit,
      setProviderLimit: routingStore.setProviderLimit,
      getPollIntervalMs: () => DEFAULT_PROVIDER_LIMIT_POLL_INTERVAL_SECONDS * 1000,
      logError,
    });

    registerVisibleRunningSessionSyncEffect({
      getServerState: () => appStore.state.serverStatus.state,
      isDocumentVisible: documentVisible,
      isViewShown: isViewShownByHost,
      getEventStreamState,
      getActiveSessionId: () => appStore.state.activeSessionId,
      getSessionStatuses: () => appStore.state.sessionStatus,
      loadSessions: async () => {
        await loadSessions();
      },
      hydrateSessionStatuses: async () => {
        await hydratePolledSessionStatuses();
      },
      loadQuestions: async () => {
        await loadQuestions();
      },
      loadPendingPermissions: syncPendingPermissions,
      syncSessionMessages: (sessionId) =>
        syncPolledSessionMessages(sessionId, 'visible running session'),
      logError,
    });

    registerStuckSessionWatchdogEffect({
      getServerState: () => appStore.state.serverStatus.state,
      // The host reconciles stuck sessions while VS Code hides the view.
      isDocumentVisible: () => documentVisible() && isViewShownByHost(),
      hasBusySession: () =>
        shouldRunStuckSessionWatchdog(
          uiStore.isLoading(),
          appStore.state.activeSessionId,
          isSessionTreeStatusWorking
        ),
      runReconcile: () => reconcileStuckSessions(),
    });

    return { client };
  }

  const stuckSessionTimers: StuckSessionTimers = new Map();

  async function forceReconcileIdleSession(sessionId: string, isCurrent: () => boolean) {
    await forceReconcileIdleSessionWithDependencies(
      {
        setSessionStatusEntry,
        clearPendingAbort,
        updateUsageLimitState,
        syncSessionMessages: (id) => syncSessionMessages(id, 'idle session reconcile'),
        settleLatestAssistantMessage,
        isActiveSession: (id) => appStore.state.activeSessionId === id,
        isTreeWorking: isSessionTreeStatusWorking,
        stopLoading: uiStore.stopLoading,
        logError,
      },
      sessionId,
      isCurrent
    );
  }

  async function reconcileStuckSessions() {
    await reconcileStuckSessionsWithDependencies(
      {
        loadSessionStatuses: loadSessionStatusesFromSnapshot,
        isStaleServerStatus: (sessionId, statuses) => {
          const startedAt = statusSnapshotStartedAt.get(statuses);
          return (
            startedAt !== undefined &&
            sessionStore.isSessionStatusSnapshotStale(sessionId, startedAt)
          );
        },
        getLocalSessionStatuses: () => appStore.state.sessionStatus,
        getActiveSessionId: () => appStore.state.activeSessionId,
        isLoading: uiStore.isLoading,
        isAwaitingInput: isSessionAwaitingInput,
        hasPendingAbort: (sessionId) => pendingAbortRetryAttempts.has(sessionId),
        forceReconcileIdleSession,
        logError,
        getMessages: () => appStore.state.messages,
        getProgressRevision: getSessionMessageSnapshotMutationRevision,
      },
      stuckSessionTimers
    );
  }

  async function loadSessionStatusesFromSnapshot(): Promise<Record<string, SessionStatus>> {
    const snapshot = await loadCurrentSessionStatusSnapshot();
    statusSnapshotStartedAt.set(snapshot.statuses, snapshot.startedAt);
    return snapshot.statuses;
  }

  async function loadCurrentSessionStatusSnapshot(): Promise<SessionStatusSnapshot> {
    const generation = workspaceGeneration;
    if (initializationOperation && startupStatusSnapshot?.workspace === generation)
      return startupStatusSnapshot.snapshot;
    const snapshot = await statusSnapshots.load();
    if (generation !== workspaceGeneration) throw new WorkspaceLoadInvalidatedError();
    return snapshot;
  }

  async function hydratePolledSessionStatuses(): Promise<boolean> {
    return await hydrateSessionStatusesWithDependencies(
      {
        loadSessionStatuses: () => client.session.status(),
        loadSessionStatusSnapshot: loadCurrentSessionStatusSnapshot,
        setSessionStatuses: sessionStore.setSessionStatuses,
        getSessions: () => appStore.state.sessions,
        updateUsageLimitState,
      },
      logError
    );
  }

  function recheckSessionStatus(
    sessionId: string,
    options?: SessionStatusCheckOptions
  ): Promise<SessionStatusCheck> {
    return recheckSessionStatusWithState(sessionId, options);
  }

  function syncPendingPermissions(options?: {
    waitForAutomation?: boolean;
    fresh?: boolean;
  }): Promise<void> {
    if (permissionSynchronization && !options?.fresh)
      return options?.waitForAutomation === false
        ? permissionSynchronization.ready
        : permissionSynchronization.complete;
    let ready!: () => void;
    let failed!: (error: Error) => void;
    const snapshot = new Promise<void>((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    // Ordinary callers await completion; still observe the snapshot's failure.
    void snapshot.catch(() => {});
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejections are an untyped asynchronous I/O boundary.
    const complete = performPendingPermissionSync(ready).catch((error: unknown) => {
      failed(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
    const synchronization = { ready: snapshot, complete };
    permissionSynchronization = synchronization;
    void snapshot.then(
      () => {
        if (permissionSynchronization === synchronization) permissionSynchronization = null;
      },
      () => {
        if (permissionSynchronization === synchronization) permissionSynchronization = null;
      }
    );
    if (options?.waitForAutomation !== false) return complete;
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Preserve arbitrary thrown values from background automation.
    void complete.catch((error: unknown) => logError('permission.automation', error));
    return snapshot;
  }

  async function performPendingPermissionSync(snapshotReady: () => void) {
    const syncGeneration = ++permissionSyncGeneration;
    const reconciliation = permissionsStore.beginPermissionReconciliation();
    const workspacePath = normalizeProjectPath(
      currentWorkspacePath === undefined
        ? initialWebviewState.editorContext?.workspacePath
        : currentWorkspacePath
    );
    const restoredPermissions = [...hiddenRestoredPermissions.values()]
      .filter((entry) => entry.workspacePath === workspacePath)
      .map((entry) => entry.permission);
    try {
      const snapshot = await client.permission.list();
      if (syncGeneration < latestPermissionSyncGeneration) {
        snapshotReady();
        return;
      }
      latestPermissionSyncGeneration = syncGeneration;
      const pendingPermissions = Array.isArray(snapshot) ? snapshot : snapshot.items;
      const unavailable = Array.isArray(snapshot)
        ? undefined
        : new Set(snapshot.unavailableSessionIDs);
      const normalizedPendingPermissions = pendingPermissions
        .map((item) => normalizePermissionEvent(item))
        .filter((permission): permission is Permission => permission !== null);
      const pendingPermissionIds = new Set(
        normalizedPendingPermissions.map((permission) => permission.id)
      );
      const resolvedByOmission = (permission: Permission) =>
        !pendingPermissionIds.has(permission.id) &&
        !reconciliation.changedPermissionIds.has(permission.id) &&
        !unavailable?.has(permission.sessionID);
      for (const [id, permission] of pendingPermissionSnapshot) {
        if (resolvedByOmission(permission)) pendingPermissionSnapshot.delete(id);
      }
      for (const [id, permission] of unconfirmedGroupPeers) {
        if (resolvedByOmission(permission)) unconfirmedGroupPeers.delete(id);
      }
      const skippedRetries: Permission[] = [];
      for (const [id, retry] of fullAccessReplyRetries) {
        if (pendingPermissionIds.has(id) || reconciliation.changedPermissionIds.has(id)) continue;
        if (!unavailable?.has(retry.permission.sessionID)) {
          clearFullAccessReplyRetry(id);
        } else if (!retry.timer && !retry.exhausted) {
          skippedRetries.push(retry.permission);
        }
      }
      for (const permission of normalizedPendingPermissions) {
        if (!reconciliation.changedPermissionIds.has(permission.id))
          pendingPermissionSnapshot.set(permission.id, permission);
      }
      for (const [permissionId, attempt] of permissionJudgeAttempts) {
        if (resolvedByOmission(attempt.permission)) {
          finishPermissionJudgeAttempt(attempt);
          clearReviewingAutoApproveActivity(attempt.permission);
          permissionJudgeAttempts.delete(permissionId);
        }
      }
      const snapshotGeneration = ++permissionSnapshotGeneration;
      const isCurrent = () => snapshotGeneration === permissionSnapshotGeneration;
      const visiblePermissions: Permission[] = [];
      const pendingPermissionHandlers: Promise<void>[] = [];

      if (unavailable) {
        // Only freshly listed permissions may start automatic work. Preserve each unanswered
        // member, including restored prompts hidden while waiting for the initial snapshot.
        const retain = (permission: Permission, reveal: boolean) => {
          if (!unavailable.has(permission.sessionID)) return;
          for (const member of permissionsStore.getPermissionGroupMembers(permission)) {
            if (
              pendingPermissionIds.has(member.id) ||
              reconciliation.changedPermissionIds.has(member.id) ||
              (reveal && resolvedFullAccessReplies.has(member.id))
            )
              continue;
            pendingPermissionIds.add(member.id);
            visiblePermissions.push({
              ...permission,
              ...member,
              groupMembers: undefined,
              duplicateIDs: undefined,
            });
            if (reveal)
              postMessage({ type: 'permission/reveal', payload: { permissionId: member.id } });
          }
        };
        for (const permission of appStore.state.permissions) retain(permission, false);
        for (const permission of restoredPermissions) retain(permission, true);
        for (const permission of unconfirmedGroupPeers.values()) {
          if (
            !unavailable.has(permission.sessionID) ||
            // This read began before the group was hidden, so leave the member to a newer one.
            reconciliation.changedPermissionIds.has(permission.id)
          )
            continue;
          releaseGroupPeer(permission.id);
          retain(permission, true);
        }
      }

      const respondFull = (permission: Permission) =>
        sessionApprovalOperations
          .respondPermission(permission.sessionID, permission.id, 'once', {
            rethrow: true,
            automatic: true,
            permissionAutomationLease,
          })
          .then(() => {
            clearFullAccessReplyRetry(permission.id);
            if (pendingPermissionSnapshot.get(permission.id) === permission)
              pendingPermissionSnapshot.delete(permission.id);
          })
          // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Reply transports may reject with arbitrary thrown values.
          .catch((error: unknown) => {
            if (permissionsStore.getPermissionModeForSession(permission.sessionID) === 'full') {
              recoverFullAccessReply(permission, error);
            } else if (isCurrent()) {
              permissionsStore.addPermission(permission);
              postMessage({ type: 'permission/reveal', payload: { permissionId: permission.id } });
            }
          });

      for (const permission of normalizedPendingPermissions) {
        if (!isCurrent()) break;
        if (reconciliation.changedPermissionIds.has(permission.id)) continue;
        const releasedPeer = releaseGroupPeer(permission.id);
        if (!isPermissionSessionKnown(permission.sessionID)) {
          // Unknown ancestry stays actionable while its read-only classification
          // continues. Never infer an automatic mode to make startup faster.
          visiblePermissions.push(permission);
          postMessage({ type: 'permission/reveal', payload: { permissionId: permission.id } });
          pendingPermissionHandlers.push(
            ensurePermissionSessionKnown(permission.sessionID)
              .then(async () => {
                if (
                  !isCurrent() ||
                  pendingPermissionSnapshot.get(permission.id) !== permission ||
                  reconciliation.changedPermissionIds.has(permission.id) ||
                  !isPermissionSessionKnown(permission.sessionID) ||
                  !permissionAutomationOwner ||
                  permission.recoveredIncomplete ||
                  permission.metadata?.required === true ||
                  permissionsStore.isSessionPermissionModePending(permission.sessionID) ||
                  permissionsStore.isPermissionModeRecoveryPending(permission.sessionID)
                )
                  return;
                const mode = permissionsStore.getPermissionModeForSession(permission.sessionID);
                if (
                  mode === 'auto' ||
                  (mode === 'default' &&
                    isEditorCandidate(permission.type, appStore.state.editorMcpName))
                )
                  await judgeAndRespondPermission(permission, true);
                else if (mode === 'full') await respondFull(permission);
              })
              // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Ancestry API reads may reject with arbitrary thrown values.
              .catch((error: unknown) => logError('permission.session', error))
          );
          continue;
        }
        const mode = permissionsStore.getPermissionModeForSession(permission.sessionID);
        const modePending = permissionsStore.isSessionPermissionModePending(permission.sessionID);
        const modeRecovering = permissionsStore.isPermissionModeRecoveryPending(
          permission.sessionID
        );
        const canAutomate =
          !permission.recoveredIncomplete &&
          permission.metadata?.required !== true &&
          permissionAutomationOwner &&
          !modePending &&
          !modeRecovering;
        if (canAutomate && mode === 'full') {
          // After its retries ran out, a full-access request stays a visible prompt.
          if (fullAccessReplyRetries.get(permission.id)?.exhausted) {
            visiblePermissions.push(permission);
            continue;
          }
          pendingPermissionHandlers.push(respondFull(permission));
          continue;
        }
        if (
          canAutomate &&
          (mode === 'auto' ||
            (mode === 'default' &&
              isEditorCandidate(permission.type, appStore.state.editorMcpName)))
        ) {
          const attempt = permissionJudgeAttempts.get(permission.id);
          if (attempt && releasedPeer)
            postMessage({ type: 'permission/reveal', payload: { permissionId: permission.id } });
          if (attempt && (attempt.status === 'visible' || attempt.replying))
            visiblePermissions.push(attempt.permission);
          else pendingPermissionHandlers.push(judgeAndRespondPermission(permission));
          continue;
        }
        visiblePermissions.push(permission);
        postMessage({ type: 'permission/reveal', payload: { permissionId: permission.id } });
      }

      if (isCurrent()) {
        permissionsStore.reconcilePermissions(visiblePermissions, reconciliation);
        // A skipped retry read counts toward the same bounded fallback as a failed read.
        // Reveal exhausted retries after reconciliation so the snapshot cannot erase them.
        for (const permission of skippedRetries) {
          recoverFullAccessReply(permission, new Error('Permission directory unavailable'));
        }
        for (const permission of restoredPermissions) {
          hiddenRestoredPermissions.delete(permission.id);
        }
      }
      snapshotReady();
      await Promise.all(pendingPermissionHandlers);
    } catch (err) {
      if (syncGeneration === permissionSyncGeneration) {
        for (const permission of restoredPermissions) {
          const mode = permissionsStore.getPermissionModeForSession(permission.sessionID);
          const modePending = permissionsStore.isSessionPermissionModePending(permission.sessionID);
          const hasJudgeAttempt = permissionsStore
            .getPermissionGroupMembers(permission)
            .some((member) => permissionJudgeAttempts.has(member.id));
          if ((modePending || mode !== 'full') && !hasJudgeAttempt) {
            permissionsStore.addPermission(permission);
            postMessage({ type: 'permission/reveal', payload: { permissionId: permission.id } });
          }
        }
        for (const id of unconfirmedGroupPeers.keys()) {
          const permission = releaseGroupPeer(id)!;
          permissionsStore.addPermission(permission);
          postMessage({ type: 'permission/reveal', payload: { permissionId: id } });
        }
      }
      throw err;
    } finally {
      permissionsStore.finishPermissionReconciliation(reconciliation);
    }
  }

  function hideAutomaticallyHandledRestoredPermissions() {
    if (restoredPermissionsClassified || !permissionAutomationOwner) return;
    restoredPermissionsClassified = true;

    const hasStoredAutomaticMode = Object.values(appStore.state.sessionPermissionModes).some(
      (mode) => mode !== 'default'
    );
    const restoredPermissions = appStore.state.permissions.filter(
      (permission) =>
        permission.metadata?.required !== true &&
        ((!isPermissionSessionKnown(permission.sessionID) && hasStoredAutomaticMode) ||
          permissionsStore.getPermissionModeForSession(permission.sessionID) !== 'default')
    );
    const workspacePath = normalizeProjectPath(initialWebviewState.editorContext?.workspacePath);
    for (const permission of restoredPermissions) {
      hiddenRestoredPermissions.set(permission.id, { permission, workspacePath });
      permissionsStore.removePermission(permission.id, { removeGroup: true });
    }
  }

  /** Reads one session for ancestry resolution; concurrent callers share the request. */
  function readAncestrySession(sessionId: string): Promise<Session> {
    const existing = permissionSessionSyncs.get(sessionId);
    if (existing) return existing;

    const sessionSync = client.session.get(sessionId, {
      directory: getSessionDirectory(sessionId),
    });
    permissionSessionSyncs.set(sessionId, sessionSync);
    void sessionSync.then(
      () => {
        if (permissionSessionSyncs.get(sessionId) === sessionSync) {
          permissionSessionSyncs.delete(sessionId);
        }
      },
      () => {
        if (permissionSessionSyncs.get(sessionId) === sessionSync) {
          permissionSessionSyncs.delete(sessionId);
        }
      }
    );
    return sessionSync;
  }

  function ensurePermissionSessionKnown(sessionId: string): Promise<void> {
    // A saved mode is enough to choose how a permission is handled.
    return loadSessionAncestry(
      sessionId,
      (currentSessionId) => Object.hasOwn(appStore.state.sessionPermissionModes, currentSessionId),
      'permission'
    );
  }

  /** Placing a question in its conversation tree needs every session row through the root. */
  function ensureQuestionSessionPlaced(sessionId: string): Promise<void> {
    return loadSessionAncestry(sessionId, () => false, 'question');
  }

  async function loadSessionAncestry(
    sessionId: string,
    isResolvedAt: (sessionId: string) => boolean,
    kind: 'permission' | 'question'
  ): Promise<void> {
    const ancestryResolution = (async () => {
      const generation = workspaceGeneration;
      const visited = new Set<string>();
      const fetched: Session[] = [];
      let currentSessionId: string | undefined = sessionId;

      while (currentSessionId && !visited.has(currentSessionId)) {
        visited.add(currentSessionId);

        const loaded = appStore.state.sessions.find((item) => item.id === currentSessionId);
        if (loaded) {
          if (isResolvedAt(currentSessionId)) break;
          currentSessionId = loaded.parentID;
          continue;
        }
        // Follow the fetched record: the store admits a subagent outside an open folder only
        // after its parent is loaded, so an unloaded grandchild's chain must come from the reads.
        // Keep reading past a session whose mode is already saved: until the chain reaches a
        // loaded row, its subagents cannot be admitted, and mode resolution could not find that
        // saved mode through them.
        const session = await readAncestrySession(currentSessionId);
        if (generation !== workspaceGeneration) return;
        fetched.push(session);
        currentSessionId = session.parentID;
      }
      // Another walk may have admitted sessions in this batch; commit those before reading the
      // store, and commit this chain before the next walk reads it.
      flush();
      upsertSessionChain(fetched.toReversed());
      flush();
    })();
    let timeout: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        ancestryResolution,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            reject(new Error(`Timed out resolving ${kind} session ancestry for ${sessionId}`));
          }, AUTO_APPROVE_JUDGE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async function applyPermissionJudgeOutcome(
    attempt: PermissionJudgeAttempt,
    outcome: PermissionJudgeOutcome,
    acceptVisible: boolean
  ): Promise<void> {
    const { permission } = attempt;
    if (permissionJudgeAttempts.get(permission.id) !== attempt) return;
    const wasVisible = attempt.status === 'visible';
    if (attempt.status !== 'judging' && !(acceptVisible && wasVisible)) return;

    const mode = permissionsStore.getPermissionModeForSession(permission.sessionID);
    const modePending = permissionsStore.isSessionPermissionModePending(permission.sessionID);
    if (
      modePending ||
      (mode !== 'auto' &&
        !(
          mode === 'default' &&
          attempt.editorOnly &&
          isEditorCandidate(permission.type, appStore.state.editorMcpName)
        ))
    ) {
      if (!wasVisible) {
        // Showing it also marks it visible. Setting that first would skip adding the prompt.
        if (modePending || mode === 'default') showPermissionAfterJudge(attempt);
        else attempt.status = 'responded';
      }
      finishPermissionJudgeAttempt(attempt);
      finishAutoApproveActivity(permission, 'auto-review-failed', 'Automatic review was stopped.');
      return;
    }
    if (outcome.type === 'timeout') {
      if (!wasVisible) showPermissionAfterJudge(attempt, 'Timed out before making a decision.');
      return;
    }
    if (outcome.type === 'error') {
      logError('autoApproveJudge', outcome.error);
      showPermissionAfterJudge(
        attempt,
        `Failed to evaluate this request: ${getPermissionJudgeErrorMessage(outcome.error)}`
      );
      finishPermissionJudgeAttempt(attempt);
      finishAutoApproveActivity(
        permission,
        'auto-review-failed',
        `Review failed: ${getPermissionJudgeErrorMessage(outcome.error)}`
      );
      return;
    }
    const staleRejection =
      outcome.response.decision === 'reject' &&
      attempt.decisionTurnMessageId !== getPermissionDecisionTurnMessageId(permission.sessionID);
    if (outcome.response.decision === 'ask' || staleRejection) {
      const reason = staleRejection
        ? 'A new user message arrived after this review. Please confirm this request.'
        : outcome.response.reason;
      showPermissionAfterJudge(attempt, reason, outcome.response.actionSummary);
      finishPermissionJudgeAttempt(attempt);
      finishAutoApproveActivity(
        permission,
        'approval-required',
        reason || 'Automatic review requested manual approval.',
        outcome.response.reviewerModel
      );
      return;
    }

    attempt.status = 'responded';
    try {
      await sessionApprovalOperations.respondPermission(
        permission.sessionID,
        permission.id,
        outcome.response.decision === 'allow' ? 'once' : 'reject',
        {
          rethrow: true,
          automatic: true,
          permissionAutomationLease: attempt.automationLease,
        }
      );
      if (pendingPermissionSnapshot.get(permission.id) === permission)
        pendingPermissionSnapshot.delete(permission.id);
      const key = outcome.response.decision === 'allow' ? 'approved' : 'rejected';
      updateSessionAutoPermissionCounts(permission.sessionID, (counts) => ({
        [key]: counts[key] + 1,
      }));
      finishAutoApproveActivity(
        permission,
        outcome.response.decision === 'allow' ? 'auto-approved' : 'auto-review-failed',
        outcome.response.reason ||
          (outcome.response.decision === 'allow'
            ? 'Approved by automatic review.'
            : 'Rejected by automatic review.'),
        outcome.response.reviewerModel
      );
    } catch (err) {
      logError('autoApproveJudge', err);
      if (permissionJudgeAttempts.get(permission.id) === attempt) {
        showPermissionAfterJudge(
          attempt,
          `Failed to apply the automatic decision: ${getPermissionJudgeErrorMessage(err)}`,
          outcome.response.actionSummary
        );
        finishAutoApproveActivity(
          permission,
          'auto-review-failed',
          `Could not apply the automatic decision: ${getPermissionJudgeErrorMessage(err)}`
        );
      } else if (permissionAutomationOwner) {
        // The hidden attempt was superseded before its reply failed. A fresh snapshot
        // re-judges the request if it is still pending and drops it if it resolved.
        void syncPendingPermissions({ fresh: true }).catch((error) =>
          logError('autoApproveJudge', error)
        );
      }
    } finally {
      finishPermissionJudgeAttempt(attempt);
    }
  }

  function judgeAndRespondPermission(
    permission: Permission,
    preserveVisible = false
  ): Promise<void> {
    if (!permissionAutomationOwner || permissionAutomationLease === undefined) {
      permissionsStore.addPermission(permission);
      postMessage({ type: 'permission/reveal', payload: { permissionId: permission.id } });
      return Promise.resolve();
    }
    const existingAttempt = permissionJudgeAttempts.get(permission.id);
    if (existingAttempt) return existingAttempt.promise;

    if (!preserveVisible) permissionsStore.removePermission(permission.id, { removeGroup: true });
    const attempt: PermissionJudgeAttempt = {
      editorOnly: isEditorCandidate(permission.type, appStore.state.editorMcpName),
      permission,
      automationLease: permissionAutomationLease,
      status: preserveVisible ? 'visible' : 'judging',
      countedInFlight: true,
      promise: Promise.resolve(),
    };
    permissionJudgeAttempts.set(permission.id, attempt);
    startAutoApproveActivity(permission);
    updateSessionAutoPermissionCounts(permission.sessionID, (counts) => ({
      inFlight: counts.inFlight + 1,
    }));

    const judgeRequest = Promise.resolve()
      .then(async (): Promise<PermissionJudgeOutcome> => {
        const model = resolvePermissionJudgeModel(permission.sessionID);
        const turnMessageId = getPermissionDecisionTurnMessageId(permission.sessionID);
        attempt.decisionTurnMessageId = turnMessageId;
        const references =
          permissionDecisionReferencesByTree.get(
            getPermissionDecisionScopeId(permission.sessionID)
          ) || [];
        const request: AutoApproveJudgeRequest = {
          permission,
          // A rejection blocks retries within this turn, not a later user request.
          approvedReferences: references
            .filter(
              ({ reference, turnMessageId: referenceTurn }) =>
                reference.response !== 'reject' || referenceTurn === turnMessageId
            )
            .map(({ reference }) => reference),
          model: model || undefined,
        };
        if (attempt.editorOnly) request.editorOnly = true;
        if (attempt.automationLease === undefined) {
          throw new Error('Permission automation lease is unavailable');
        }
        const response = await client.varro.judgePermission(request, {
          permissionAutomationLease: attempt.automationLease,
        });
        return { type: 'decision', response };
      })
      .catch((error): PermissionJudgeOutcome => ({ type: 'error', error }));
    let timedOut = false;
    let judgeTimeout: ReturnType<typeof setTimeout>;
    const judge = Promise.race([
      judgeRequest,
      new Promise<PermissionJudgeOutcome>((resolve) => {
        judgeTimeout = setTimeout(() => {
          timedOut = true;
          resolve({ type: 'timeout' });
        }, AUTO_APPROVE_JUDGE_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(judgeTimeout));

    attempt.promise = judge.then((outcome) =>
      applyPermissionJudgeOutcome(attempt, outcome, preserveVisible)
    );
    void judgeRequest.then(async (outcome) => {
      if (timedOut) await applyPermissionJudgeOutcome(attempt, outcome, true);
    });
    return attempt.promise;
  }

  function recheckVisiblePermissionsAfterAlways(permission: Permission) {
    const scopeId = getPermissionDecisionScopeId(permission.sessionID);
    const visibleAttempts = [...permissionJudgeAttempts.values()].filter(
      (attempt) =>
        attempt.status === 'visible' &&
        getPermissionDecisionScopeId(attempt.permission.sessionID) === scopeId &&
        !permissionsStore.isSessionPermissionModePending(attempt.permission.sessionID) &&
        permissionsStore.getPermissionModeForSession(attempt.permission.sessionID) === 'auto'
    );

    for (const attempt of visibleAttempts) {
      finishPermissionJudgeAttempt(attempt);
      permissionJudgeAttempts.delete(attempt.permission.id);
      void judgeAndRespondPermission(attempt.permission, true);
    }
  }

  function clearFullAccessReplyRetry(permissionId: string) {
    const retry = fullAccessReplyRetries.get(permissionId);
    if (retry?.timer) clearTimeout(retry.timer);
    fullAccessReplyRetries.delete(permissionId);
  }

  function recoverFullAccessReply(permission: Permission, cause: unknown) {
    logError('permission.full-access', cause);
    // A view that lost ownership leaves the request to the current owner, which
    // reconciles it from a fresh pending snapshot when it receives its lease. A late
    // failure for an already answered request must not start a new retry.
    if (!permissionAutomationOwner || resolvedFullAccessReplies.has(permission.id)) return;
    const retry = fullAccessReplyRetries.get(permission.id) ?? { permission, attempts: 0 };
    fullAccessReplyRetries.set(permission.id, retry);
    // Concurrent failures of the same request share the already scheduled retry.
    if (retry.timer) return;
    const delay = retry.exhausted ? undefined : FULL_ACCESS_REPLY_RETRY_DELAYS_MS[retry.attempts];
    if (delay === undefined) {
      // Stay visible until a reply or an authoritative omission; later snapshots keep it.
      retry.exhausted = true;
      permissionsStore.addPermission(permission);
      postMessage({ type: 'permission/reveal', payload: { permissionId: permission.id } });
      return;
    }
    retry.attempts += 1;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      if (fullAccessReplyRetries.get(permission.id) !== retry) return;
      // A failed snapshot read counts as a failed attempt and schedules the next one, unless
      // a reply or omission resolved the request while the read was in flight.
      void syncPendingPermissions({ fresh: true }).catch((err) => {
        if (fullAccessReplyRetries.get(permission.id) === retry) {
          recoverFullAccessReply(permission, err);
        }
      });
    }, delay);
  }

  /** Call before `always` removes a group, while its current members are still known. */
  function holdGroupPeers(permissionId: string) {
    for (const permission of appStore.state.permissions) {
      const members = permissionsStore.getPermissionGroupMembers(permission);
      if (!members.some((member) => member.id === permissionId)) continue;
      for (const member of members) {
        // Replies handled in the same batch may still appear in the group.
        if (member.id === permissionId || resolvedFullAccessReplies.has(member.id)) continue;
        unconfirmedGroupPeers.set(member.id, {
          ...permission,
          ...member,
          groupMembers: undefined,
          duplicateIDs: undefined,
        });
      }
    }
  }

  /** Makes a held request actionable again and returns it. */
  function releaseGroupPeer(permissionId: string): Permission | undefined {
    const permission = unconfirmedGroupPeers.get(permissionId);
    if (!permission) return undefined;
    unconfirmedGroupPeers.delete(permissionId);
    const attempt = permissionJudgeAttempts.get(permissionId);
    if (attempt) attempt.status = 'visible';
    return permission;
  }

  function markPermissionJudgeResponded(permissionId: string) {
    if (shouldRemovePermissionGroup(permissionId, false)) holdGroupPeers(permissionId);
    unconfirmedGroupPeers.delete(permissionId);
    clearFullAccessReplyRetry(permissionId);
    resolvedFullAccessReplies.add(permissionId);
    if (resolvedFullAccessReplies.size > RESOLVED_FULL_ACCESS_REPLY_LIMIT) {
      const oldest = resolvedFullAccessReplies.values().next().value;
      if (oldest !== undefined) resolvedFullAccessReplies.delete(oldest);
    }
    pendingPermissionSnapshot.delete(permissionId);
    const attempt = permissionJudgeAttempts.get(permissionId);
    if (!attempt) return;
    attempt.status = 'responded';
    attempt.replying = false;
    finishPermissionJudgeAttempt(attempt);
    clearReviewingAutoApproveActivity(attempt.permission);
  }

  function initConnection() {
    if (initializationOperation) return initializationOperation;
    const operation = connectionBootstrapOperations.initConnection().finally(() => {
      if (initializationOperation === operation) {
        initializationOperation = null;
        startupStatusSnapshot = null;
      }
    });
    initializationOperation = operation;
    return operation;
  }

  const dataLoaders = createStateBoundDataLoaderOperations({
    applySessions,
    updateUsageLimitState,
    logError,
  });

  const {
    loadMcps,
    loadQuestions,
    reloadWorkspaceCatalogs,
    loadCompatibilityState,
    refreshProviderLimit,
    loadSessions,
    loadMoreSessions,
    invalidateWorkspace,
  } = dataLoaders;
  let catalogReloads = 0;
  let recycleBinReconciliationPending = false;
  const loadRecycleBin = async () => {
    await dataLoaders.loadRecycleBin();
    reconcileRecycleBin();
  };
  const hydrateSessionStatuses = hydratePolledSessionStatuses;

  async function loadLsps() {
    const generation = workspaceGeneration;
    try {
      const status = await client.lsp.status();
      if (generation === workspaceGeneration) appStore.setState(storePath('lspStatus', status));
    } catch (err) {
      if (generation === workspaceGeneration) logError('loadLsps', err);
    }
  }

  let pendingRoutingRefreshes = 0;

  async function refreshRoutingState() {
    pendingRoutingRefreshes += 1;
    appStore.setState(storePath('providersRefreshing', true));
    try {
      await Promise.all([dataLoaders.refreshRoutingState(), loadCompatibilityState()]);
    } finally {
      pendingRoutingRefreshes -= 1;
      appStore.setState(storePath('providersRefreshing', pendingRoutingRefreshes > 0));
    }
  }

  function removeUnavailableSession(sessionId: string) {
    // A missing record on another server is not a deletion of its saved drafts or settings.
    sessionStore.setSessions(appStore.state.sessions.filter((session) => session.id !== sessionId));
    if (appStore.state.activeSessionId === sessionId) {
      sessionLifecycleOperations.clearActiveSessionState();
      uiStore.setShowSessionPicker(true);
    }
  }

  async function reconcileServerState() {
    // An initial SSE attachment must not supersede the snapshots bootstrap is
    // waiting for. Reconcile after that attempt, with fresh generation guards.
    if (
      !initialized &&
      (initializationOperation || appStore.state.serverStatus.state === 'running')
    ) {
      ensureConnectionInitialized();
      const workspace = workspaceGeneration;
      await initializationOperation;
      if (!initialized || workspace !== workspaceGeneration) return;
    }
    const activeSessionId = appStore.state.activeSessionId;
    const connection = connectionGeneration;
    const workspace = workspaceGeneration;
    const results = await Promise.allSettled([
      loadSessions(),
      loadRecycleBin(),
      hydrateSessionStatuses(),
      loadQuestions(),
      syncPendingPermissions({ waitForAutomation: false }),
      loadMcps(),
      loadLsps(),
      reloadWorkspaceCatalogs(),
      loadCompatibilityState(),
      ...(activeSessionId
        ? [
            syncSession(activeSessionId).catch((error) => {
              if (
                connection === connectionGeneration &&
                workspace === workspaceGeneration &&
                error instanceof Error &&
                /^404\b.*session not found/i.test(error.message)
              ) {
                removeUnavailableSession(activeSessionId);
                return;
              }
              throw error;
            }),
          ]
        : []),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') logError('reconcileServerState', result.reason);
    }
    if (
      connection === connectionGeneration &&
      workspace === workspaceGeneration &&
      appStore.state.mcpDefaults
    ) {
      await syncSessionMcps(getEffectiveComposerSessionId());
    }
  }

  async function prepareEditorRoot(root: string, requireKnownSession = false) {
    const directory = appStore.state.sessions.find((session) => session.id === root)?.directory;
    // A workspace-wide status event can include sessions belonging to another view.
    if (requireKnownSession && !directory) return;
    if (directory && !isSameWorkspacePath(directory, appStore.state.editorContext.workspacePath))
      return;
    try {
      await client.mcp.prepareEditor(root, directory);
    } catch (error) {
      logError('prepareEditorMcp', error);
    }
  }

  const sessionMcpOperations = new SessionMcpOperations({
    getSelectedMcpsForSession: routingStore.getSelectedMcpsForSession,
    getSharedMcpNames: () => {
      // A different project/view can be using this server without sharing its
      // selections with us. Never disconnect its live connections speculatively.
      const unknownRunningSession = Object.entries(appStore.state.sessionStatus).some(
        ([id, status]) => {
          if (status?.type !== 'busy' && status?.type !== 'retry') return false;
          const root = getSessionTreeRootId(id) || id;
          if (appStore.state.sessionSelectedMcps[id] || appStore.state.sessionSelectedMcps[root])
            return false;
          const session = appStore.state.sessions.find((candidate) => candidate.id === root);
          return (
            !session ||
            !isSameWorkspacePath(session.directory, appStore.state.editorContext.workspacePath)
          );
        }
      );
      return unknownRunningSession ? routingStore.getConnectedMcpNames() : [];
    },
    getRequiredMcpSessionIds: (targetSessionId) => [
      ...(targetSessionId ? [targetSessionId] : []),
      ...Object.entries(appStore.state.sessionStatus)
        .filter(([, status]) => status?.type === 'busy' || status?.type === 'retry')
        .flatMap(([sessionId]) => [sessionId, getSessionTreeRootId(sessionId) || sessionId]),
    ],
    getMcpStatus: () => appStore.state.mcpStatus,
    hasEditorBridge: () => appStore.state.editorMcpName !== null,
    prepareEditor: (id) => prepareEditorRoot(getSessionTreeRootId(id) || id),
    loadMcps,
    getAvailableMcpNames: routingStore.getAvailableMcpNames,
    connectMcp: (name) => client.mcp.connect(name),
    authenticateMcp: (name) => client.mcp.authenticate(name),
    disconnectMcp: (name) => client.mcp.disconnect(name),
    logError,
    setSelectedMcpsForSession: routingStore.setSelectedMcpsForSession,
    setDraftSelectedMcps: routingStore.setDraftSelectedMcps,
  });

  const { syncSessionMcps } = sessionMcpOperations;

  function invalidateInitializationAttempt() {
    initializationAttemptGeneration += 1;
    activeInitializationAttempt = null;
    initializationOperation = null;
    startupStatusSnapshot = null;
    uiStore.setStartupWaitingForPlugins(false);
    uiStore.setStartupAddonWarning(null);
  }

  /** Drops a cross-folder switch. Its request no longer owns the loading state it set. */
  function cancelSessionActivation() {
    sessionActivationGeneration += 1;
    const controller = sessionActivationController;
    if (!controller) return;
    sessionActivationController = null;
    sessionActivationDirectory = null;
    controller.abort();
    appStore.setState(storePath('pendingSessionSelectionId', null));
    appStore.setState(storePath('messagesLoading', false));
  }

  function invalidateWorkspaceAsyncWork(
    preserveWorkspaceCatalog = false,
    preserveSessionActivation = false
  ) {
    workspaceGeneration += 1;
    sessionSelectionGeneration += 1;
    permissionSyncGeneration += 1;
    latestPermissionSyncGeneration = permissionSyncGeneration;
    permissionSnapshotGeneration += 1;
    if (!preserveSessionActivation) cancelSessionActivation();
    invalidateWorkspace({ preserveSessionCatalog: preserveWorkspaceCatalog });
    statusSnapshots.clear();
    messageSyncGenerations.clear();
    sessionMessageSyncCoordinator.clear();
    clearTimeout(missedTranscript?.retryTimer);
    sessionMcpOperations.invalidate();
    pendingAbortRetryAttempts.clear();
    stuckSessionTimers.clear();
    sessionTitleFallbacks.clear();
    fullHistoryLoads.clear();
    historyPageLoads.clear();
    promptHistoryLoads.clear();
    historyPageRequests.clear();
    permissionDecisionReferencesByTree.clear();
    permissionDecisionTurnsBySession.clear();
    for (const attempt of permissionJudgeAttempts.values()) {
      finishPermissionJudgeAttempt(attempt);
      clearReviewingAutoApproveActivity(attempt.permission);
    }
    permissionJudgeAttempts.clear();
    unconfirmedGroupPeers.clear();
    pendingPermissionSnapshot.clear();
    for (const permissionId of fullAccessReplyRetries.keys()) {
      clearFullAccessReplyRetry(permissionId);
    }
    permissionSynchronization = null;
    permissionSessionSyncs.clear();
  }

  function invalidateConnection() {
    invalidateClientWorkspaceState();
    connectionGeneration += 1;
    invalidateInitializationAttempt();
    invalidateWorkspaceAsyncWork();
    initialized = false;
    uiStore.setConnectionInitialized(false);
  }

  function resetWorkspaceForChange(options?: {
    workspaceMembershipChanged?: boolean;
    nextWorkspacePath?: string | null;
    executionDirectoryChanged?: boolean;
  }) {
    if (options?.workspaceMembershipChanged && !options.executionDirectoryChanged) {
      cancelSessionActivation();
      invalidateClientWorkspaceState();
      workspaceGeneration += 1;
      appStore.setState(storePath('workspaceCatalogReloadPending', true));
      return;
    }
    const preserveSessionActivation = Boolean(
      sessionActivationController &&
      sessionActivationDirectory &&
      isSameWorkspacePath(sessionActivationDirectory, options?.nextWorkspacePath)
    );
    invalidateClientWorkspaceState();
    connectionGeneration += 1;
    invalidateInitializationAttempt();
    invalidateWorkspaceAsyncWork(true, preserveSessionActivation);
    resetWorkspaceDerivedState({
      preserveWorkspaceCatalog: true,
      preserveTranscript: preserveSessionActivation && sessionActivationPreserveTranscript,
    });
  }

  function reloadWorkspaceAfterChange(wasInitialized: boolean) {
    if (appStore.state.serverStatus.state !== 'running') return;
    if (wasInitialized) {
      void reconcileServerState();
      return;
    }
    ensureConnectionInitialized();
  }

  async function applySessionMcps(names: string[], sessionId = appStore.state.activeSessionId) {
    await sessionMcpOperations.applySessionMcps(names, sessionId);
  }

  async function refreshSessionMcps(sessionId = appStore.state.activeSessionId) {
    if ((await loadMcps({ fresh: true })) === false)
      throw new Error('Could not refresh MCP configuration');
    await syncSessionMcps(sessionId);
  }

  const connectionBootstrapOperations = createConnectionBootstrapOperations({
    health: client.health,
    loadInitialData: async () => {
      const workspace = workspaceGeneration;
      const load = () => {
        const reads = [
          dataLoaders.loadEssentialSnapshots({
            onWaitingForPlugins: (waiting) => {
              if (workspace !== workspaceGeneration) return;
              uiStore.setStartupWaitingForPlugins(waiting);
              if (!waiting) uiStore.setStartupAddonWarning(null);
            },
            onAddonWarning: (warning) => {
              if (workspace === workspaceGeneration) uiStore.setStartupAddonWarning(warning);
            },
          }),
          syncPendingPermissions({ waitForAutomation: false }),
          loadCurrentSessionStatusSnapshot(),
        ] as const;
        const loaded = Promise.all(reads).then(([snapshots, , statuses]) => {
          if (snapshots.state !== 'loaded')
            throw new Error(
              snapshots.state === 'superseded'
                ? 'Startup snapshots were superseded by a workspace change'
                : `Could not load ${snapshots.failed.join(', ')}${snapshots.error ? `: ${snapshots.error}` : ''}`
            );
          return statuses;
        });
        return { reads, loaded };
      };
      const first = load();
      let statuses: SessionStatusSnapshot;
      try {
        statuses = await first.loaded;
      } catch (error) {
        // A history mode that cannot be read must not block the folder's own chats.
        const retry =
          workspace === workspaceGeneration &&
          (await client.varro.sessionHistoryScope.showFoldersOnly().catch(() => false));
        if (!retry) throw error;
        // New reads would otherwise join the failing ones.
        await Promise.allSettled(first.reads);
        if (workspace !== workspaceGeneration) throw error;
        statuses = await load().loaded;
      }
      if (workspace === workspaceGeneration)
        startupStatusSnapshot = { workspace, snapshot: statuses };
    },
    loadBackgroundData: async () => {
      const workspace = workspaceGeneration;
      await Promise.all([loadCompatibilityState(), loadMcps(), loadLsps(), loadRecycleBin()]);
      if (workspace === workspaceGeneration && appStore.state.mcpDefaults)
        await syncSessionMcps(getEffectiveComposerSessionId());
    },
    hydrateSessionStatuses,
    getActiveSessionId: () => appStore.state.activeSessionId,
    getPersistedActiveSessionId: sessionStore.getPersistedActiveSessionId,
    getPersistedLastOpenedView: sessionStore.getPersistedLastOpenedView,
    getInitialRoute: () => {
      if (initialRouteConsumed) return null;
      const context = readWebviewInstanceContext();
      return context?.surface === 'editor' ? context.initialRoute : null;
    },
    markInitialRouteConsumed: () => {
      initialRouteConsumed = true;
    },
    getSessionCount: () => appStore.state.sessions.length,
    getOnlyPrimarySessionId: () => {
      const primarySessions = appStore.state.sessions.filter((session) => !session.parentID);
      return primarySessions.length === 1 ? primarySessions[0]?.id || null : null;
    },
    hasSession: (sessionId) => appStore.state.sessions.some((session) => session.id === sessionId),
    getSessionDirectory: (sessionId) =>
      appStore.state.sessions.find((session) => session.id === sessionId)?.directory,
    selectSession: (sessionId, directory) =>
      selectSession(sessionId, {
        directory,
        // Nobody asked for this chat to open, so an unwatched window must not acknowledge it.
        markSeen: 'attended',
        reportActivationError: false,
        throwOnLoadFailure: true,
        waitForMcpSync: false,
      }),
    startNewSession: startNewChatDraft,
    setShowSessionPicker: uiStore.setShowSessionPicker,
    setInitialized: (value) => {
      initialized = value;
      uiStore.setConnectionInitialized(value);
      if (value) appStore.setState(storePath('serverReconnecting', false));
    },
    setError: (message) => {
      uiStore.setError(message);
      if (message) uiStore.setErrorRetry(ensureConnectionInitialized);
    },
    getError: uiStore.error,
    recordStartupTiming: (timing, generation) =>
      postMessage({
        type: 'log',
        payload: { msg: `Startup ${JSON.stringify({ ...timing, generation })}`, level: 'info' },
      }),
    nextConnectionGeneration: () => ++connectionGeneration,
    isCurrentConnectionGeneration: (generation) =>
      isCurrentGeneration(generation, connectionGeneration),
    getCurrentConnectionGeneration: () => connectionGeneration,
    isInitialized: () => initialized,
    consumeInterruptedSessionIds: appStore.consumeInterruptedSessionIds,
    acknowledgeInterruptedSessionRecovery: (claimId, consumedSessionIds) =>
      postMessage({
        type: 'recovery/interrupted-sessions-ack',
        payload: { claimId, consumedSessionIds },
      }),
    getSessionStatus: (sessionId) => appStore.state.sessionStatus[sessionId],
    hasPendingQuestion: (sessionId) =>
      appStore.state.questions.some((item) => item.sessionID === sessionId),
    hasPendingPermission: (sessionId) =>
      [...appStore.state.permissions, ...pendingPermissionSnapshot.values()].some(
        (item) =>
          !isPermissionSessionKnown(item.sessionID) ||
          getPermissionDecisionScopeId(item.sessionID) === getPermissionDecisionScopeId(sessionId)
      ),
    loadSessionMessages: (sessionId) => {
      const generation = workspaceGeneration;
      return loadSessionMessagesAllowingEmpty(sessionId, () => generation === workspaceGeneration);
    },
    logError,
    syncSessionMcps,
    resolveModel: (id) =>
      routingStore.resolveSelectedModel(
        routingStore.getSelectedModelForSession(id),
        appStore.state.providers,
        appStore.state.providerDefaults
      ),
    resolveAgent: (id) =>
      routingStore.getSelectedAgentForSession(id) || getDefaultPrimaryAgentNameFromState(),
    sendAsync: (id, body, options) => {
      const directory = getSessionDirectory(id);
      return directory
        ? client.session.sendAsync(id, body, {
            directory,
            interruptedRecovery: options?.interruptedRecovery,
          })
        : options
          ? client.session.sendAsync(id, body, options)
          : client.session.sendAsync(id, body);
    },
    syncSession,
    recheckSessionStatus,
  });

  async function continueInterruptedSession(sessionId: string, options?: { messageID: string }) {
    await connectionBootstrapOperations.continueInterruptedSession(sessionId, options);
  }

  async function resumeSteering(sessionId: string): Promise<boolean> {
    const generation = workspaceGeneration;
    await syncSessionMcps(sessionId);
    if (generation !== workspaceGeneration) return false;
    clearPendingAbort(sessionId);
    const resumed = await client.session.resumeSteering(sessionId, {
      directory: getSessionDirectory(sessionId),
    });
    if (generation !== workspaceGeneration) return resumed;
    // Acknowledgement and reconciliation are separate, just as they are for
    // Stop. Refresh even for a no-op when another view already delivered it.
    await Promise.all([
      syncSessionMessages(sessionId, 'steering resume').catch((err) =>
        logError('syncSessionMessages after steering resume', err)
      ),
      recheckSessionStatus(sessionId).catch((err) =>
        logError('recheckSessionStatus after steering resume', err)
      ),
    ]);
    return resumed;
  }

  const sessionSendOperations = new SessionSendOperations({
    getWorkspaceGeneration: () => workspaceGeneration,
    createSession: (initialPermissionMode, workspaceTarget, selectedModel) =>
      createSession(undefined, initialPermissionMode, workspaceTarget, selectedModel),
    ensureSessionPermission: (sessionId, options) =>
      ensureSessionPermissionWithDependencies(
        {
          loadSession: (id) =>
            client.session.get(id, { directory: options?.directory ?? getSessionDirectory(id) }),
          buildPermissionRules: (mode) => getSessionPermissionRulesForMode(mode, 'update'),
          getPermissionMode: permissionsStore.getPermissionModeForSession,
          updateSessionPermission: (id, input) =>
            client.session.update(id, input, {
              directory: options?.directory ?? getSessionDirectory(id),
            }),
          upsertSession,
          setError: uiStore.setError,
        },
        sessionId
      ),
    clearPendingAbort,
    resetTodoSync,
    syncSessionMcps,
    sendAsync: (sessionId, body, options) => {
      const directory = options?.directory ?? getSessionDirectory(sessionId);
      return directory
        ? client.session.sendAsync(sessionId, body, { ...options, directory })
        : client.session.sendAsync(sessionId, body);
    },
    syncSession,
    syncSessionMessages: (sessionId) => syncSessionMessages(sessionId, 'prompt send'),
    recheckSessionStatus,
    isSessionRunning,
    setSessionStatusEntry,
    getMessageCount: (sessionId) => {
      const loadedCount = appStore.state.messages.filter(
        (entry) => entry.info.sessionID === sessionId
      ).length;
      return appStore.state.activeSessionId === sessionId || loadedCount > 0
        ? loadedCount
        : (appStore.state.sessionMessageCounts[sessionId] ?? 0);
    },
    continueInterruptedSession,
    logError,
  });

  function ensureConnectionInitialized() {
    ensureConnectionInitializedWithDependencies({
      isInitialized: () => initialized,
      isInitializing: () => activeInitializationAttempt !== null,
      initConnection,
      beginInitializing: () => {
        activeInitializationAttempt = ++initializationAttemptGeneration;
        return activeInitializationAttempt;
      },
      finishInitializing: (attempt) => {
        if (activeInitializationAttempt === attempt) activeInitializationAttempt = null;
      },
    });
  }

  const sessionSyncOperations = new SessionSyncOperations(
    {
      removeUnavailableSession,
      importLegacySession: (sessionId, directory) =>
        postMessage({ type: 'session/import-v1', payload: { sessionId, directory } }),
      getActiveSessionId: () => appStore.state.activeSessionId,
      setActiveSessionId: sessionStore.setActiveSessionId,
      clearPendingAbort,
      persistActiveSessionId: sessionStore.persistActiveSessionId,
      markSessionSeen: sessionStore.markSessionSeen,
      captureFollowupOpening: (id) => {
        const session = appStore.state.sessions.find((entry) => entry.id === id);
        const seenAt = appStore.state.lastSeenSessions[id] ?? 0;
        const updatedAt = Math.max(
          session?.time.updated ?? 0,
          appStore.state.completedSessionResponses[id] ?? 0
        );
        appStore.setState(
          storePath('followupOpening', updatedAt > seenAt ? { sessionId: id, seenAt } : null)
        );
      },
      clearDraftCurrentDocumentState: composerStore.clearDraftCurrentDocumentState,
      resetToolCallExpansionState,
      resolvePersistedAgent: (sessionId) => ({
        persistedAgent: routingStore.getOpeningAgentForSession(sessionId),
        fallbackAgent:
          routingStore.getPersistedSelectedAgent() || getDefaultPrimaryAgentNameFromState(),
      }),
      applySelectedAgent: (agent, sessionId) =>
        routingStore.setSelectedAgent(agent, {
          sessionId,
          persistGlobal: false,
          publishHost: false,
        }),
      getSession: (sessionId) =>
        appStore.state.sessions.find((session) => session.id === sessionId),
      resolveSessionModel: deriveSelectedModelFromSession,
      resolveSavedModel: routingStore.getSavedModelForSession,
      resolvePersistedModel: routingStore.getSelectedModelForSession,
      resolveFallbackModel: routingStore.getPersistedSelectedModel,
      applySelectedModel: (model, sessionId) =>
        routingStore.setSelectedModel(model, { sessionId, persistGlobal: false }),
      getConnectedMcpNames: routingStore.getConnectedMcpNames,
      hasSelectedMcps: (sessionId) => routingStore.getSelectedMcpsForSession(sessionId) !== null,
      setSelectedMcpsForSession: routingStore.setSelectedMcpsForSession,
      syncSessionMcps: async (sessionId) => {
        await syncSessionMcps(sessionId);
      },
      resetTodoSync,
      prefetchTodosForSession,
      // Matches the goal row's visibility: only v2 servers expose session goals.
      loadSessionGoal: (sessionId, directory, signal) =>
        appStore.state.serverStatus.state === 'running' &&
        appStore.state.serverStatus.apiVersion === 2
          ? readSessionGoal(sessionId, directory, { signal })
          : undefined,
      loadProviderLimitForReveal,
      clearMessages: sessionStore.clearMessages,
      setMessagesLoading: (loading) => appStore.setState(storePath('messagesLoading', loading)),
      loadSession: (sessionId, isCurrentSelection = () => true, directory) => {
        const generation = workspaceGeneration;
        return loadSessionWithMessages(
          sessionId,
          () => generation === workspaceGeneration && isCurrentSelection(),
          directory
        );
      },
      isCurrentSelectionGeneration: (generation) =>
        isCurrentGeneration(generation, sessionSelectionGeneration),
      upsertSession,
      setMessagesIncremental: (messages, options) => {
        const sessionId = appStore.state.activeSessionId ?? messages[0]?.info.sessionID;
        if (!sessionId) {
          sessionStore.setMessagesIncremental(messages, options);
          return;
        }
        setSessionMessagesIncremental(sessionId, messages, options, {
          syncReasons: ['session load'],
        });
      },
      syncFailedSessionsFromMessages: sessionStore.syncFailedSessionsFromMessages,
      requestMessageListScrollToBottom: uiStore.requestMessageListScrollToBottom,
      hasReadingPosition: (id) => getReadingPosition(id) !== null,
      deriveSelectedAgentFromMessages,
      deriveSelectedModelFromMessages: (messages) =>
        resolveMessagesSelectedModel(
          messages,
          appStore.state.providers,
          appStore.state.providerDefaults,
          deriveSelectedModelFromMessages
        ),
      syncTodosForSession,
      loadQuestions: async () => {
        await loadQuestions().catch((err) => logError('loadQuestions', err));
      },
      loadSessionStatuses: loadSessionStatusesFromSnapshot,
      mergeSessionStatuses: (statuses, options) =>
        sessionStore.setSessionStatuses(statuses, {
          snapshotStartedAt: statusSnapshotStartedAt.get(statuses) ?? options?.snapshotStartedAt,
        }),
      updateUsageLimitState,
      setSessionStatusEntry,
      startLoading: uiStore.startLoading,
      stopLoading: uiStore.stopLoading,
      setError: uiStore.setError,
      getSessionStatus: (id) => appStore.state.sessionStatus[id],
      isSessionInActiveTree: (sessionId) => {
        const activeSessionId = appStore.state.activeSessionId;
        if (!activeSessionId) return false;
        return (
          (getSessionTreeRootId(sessionId) || sessionId) ===
          (getSessionTreeRootId(activeSessionId) || activeSessionId)
        );
      },
      loadingStartedAt: uiStore.loadingStartedAt,
      loadSessionMessages: (sessionId, isCurrentSync = () => true, signal, options) => {
        const generation = workspaceGeneration;
        return loadSessionMessagesAllowingEmpty(
          sessionId,
          () => generation === workspaceGeneration && isCurrentSync(),
          signal,
          options
        );
      },
      setSessionMessagesIncremental: (sessionId, messages, options) => {
        prepareForTranscriptSync(sessionId);
        setSessionMessagesIncremental(sessionId, messages, options, {
          preserveSessionStreaming: sessionId !== appStore.state.activeSessionId,
          authoritativeSessionSnapshot: true,
          syncReasons: takeMessageSyncReasons(sessionId),
        });
      },
      handoffTodosToMessages,
      loadSessionMetadata: (id) => client.session.get(id, { directory: getSessionDirectory(id) }),
    },
    {
      nextSelection: () => ++sessionSelectionGeneration,
      isCurrentSync: messageSyncGenerations.isCurrent,
    }
  );

  const sessionControlOperations = new SessionControlOperations({
    getActiveSessionId: () => appStore.state.activeSessionId,
    sendMessage,
    getSessionTreeRootId: sessionStore.getSessionTreeRootId,
    getSessionTreeIds: sessionStore.getSessionTreeIds,
    getSelectedAgentForSession: routingStore.getSelectedAgentForSession,
    skipPlanSession: sessionStore.skipPlanSession,
    getSessionStatus: (sessionId) => appStore.state.sessionStatus[sessionId],
    getSessionUsageLimit: (sessionId) => appStore.state.sessionUsageLimits[sessionId],
    markPendingAbortTree,
    setSessionStatusEntry,
    stopLoading: uiStore.stopLoading,
    abortRemoteSession: (sessionId, options) =>
      client.session.abort(sessionId, {
        directory: getSessionDirectory(sessionId),
        hold: options?.hold,
      }),
    clearPendingAbortTree,
    setSessionUsageLimit: sessionStore.setSessionUsageLimit,
    logError,
    getMessages: () => appStore.state.messages,
    loadOlderSessionHistoryPage: (sessionId) => loadOlderSessionHistoryPage(sessionId),
    startLoading: () => {
      const sessionId = appStore.state.activeSessionId;
      const workspace = workspaceGeneration;
      const selection = sessionSelectionGeneration;
      const isLoadingCurrent = uiStore.startLoading();
      return (scope) =>
        appStore.state.activeSessionId === sessionId &&
        workspaceGeneration === workspace &&
        sessionSelectionGeneration === selection &&
        isLoadingCurrent(scope);
    },
    invalidateMessageSync: (sessionId) => messageSyncGenerations.invalidate(sessionId),
    deferMessageRemovals,
    pruneMessagesFrom: sessionStore.pruneMessagesFrom,
    getSessions: () => appStore.state.sessions,
    moveSessionTreeToRecycleBin: async (sessionId) => {
      const sessionIds = getSessionTreeIds(sessionId);
      await client.session.delete(sessionId, { directory: getSessionDirectory(sessionId) });
      hideDeletedSessionTree(sessionId);
      sessionStore.removeMessagesForSessions(sessionIds);
      await loadRecycleBin();
    },
    restoreSessionTreeFromRecycleBin: async (sessionId) => {
      const restored = await client.varro.recycleBin.restore(sessionId);
      if (restored) {
        await Promise.all([loadSessions(), loadRecycleBin(), hydrateSessionStatuses()]);
      }
      return restored;
    },
    deleteMessage: (sessionId, messageId) =>
      client.session.deleteMessage(sessionId, messageId, {
        directory: getSessionDirectory(sessionId),
      }),
    revertSession: (sessionId, messageId) =>
      client.session.revert(sessionId, messageId, {
        directory: getSessionDirectory(sessionId),
      }),
    syncSession,
    syncSessionMessages: (sessionId) => syncSessionMessages(sessionId, 'session control'),
    setError: uiStore.setError,
    isSessionWorking: (sessionId) => isSessionTreeStatusWorking(sessionId),
    sendEditedMessage: (text, sessionId, queuedAttachments) =>
      sessionSendOperations.sendMessage(text, { targetSessionId: sessionId, queuedAttachments }),
    prepareEditedMessageSend: (
      text,
      sessionId,
      queuedAttachments,
      selectedModel,
      selectedAgent,
      messageId,
      onUnconfirmed
    ) =>
      sessionSendOperations.prepareSendMessage(text, {
        messageId,
        onUnconfirmed,
        targetSessionId: sessionId,
        queuedAttachments,
        selectedModel,
        agent: selectedAgent,
        optimisticModel: selectedModel,
        preserveModelSelection: true,
      }),
    unrevertSession: (sessionId) =>
      client.session.unrevert(sessionId, { directory: getSessionDirectory(sessionId) }),
    upsertSession,
    clearPendingAbort,
    resolveSelectedModel: () =>
      routingStore.resolveSelectedModel(
        appStore.state.selectedModel,
        appStore.state.providers,
        appStore.state.providerDefaults
      ),
    setSessionCompacting: sessionStore.setSessionCompacting,
    compactRemoteSession: (sessionId, input) =>
      client.session.compact(sessionId, input, { directory: getSessionDirectory(sessionId) }),
    getSession: (sessionId) => appStore.state.sessions.find((session) => session.id === sessionId),
  });

  const sessionActionOperations = new SessionActionOperations({
    getActiveSessionId: () => appStore.state.activeSessionId,
    getBuildAgent: getBuildAgentNameFromState,
    setError: uiStore.setError,
    clearSkippedPlanSession: sessionStore.clearSkippedPlanSession,
    applySelectedAgent: (agent, sessionId) => {
      routingStore.setSelectedAgent(agent, { sessionId, persistGlobal: false });
    },
    resolveAgentModel: (agent, sessionId) =>
      resolveAgentSwitchModel({
        sessionId,
        previousAgent:
          routingStore.getSelectedAgentForSession(sessionId) ?? appStore.state.selectedAgent,
        nextAgent: agent,
        currentModel:
          routingStore.getSelectedModelForSession(sessionId) ?? appStore.state.selectedModel,
      }),
    sendMessage,
    openPlan: (content) => client.varro.openPlan(content),
    createSession: (workspaceTarget) =>
      createSession(undefined, permissionsStore.getPermissionModeForSession(null), workspaceTarget),
    getMessageCount: () => appStore.state.messages.length,
    hasCommand: routingStore.hasCommand,
    getCommandRouting: (sessionId = appStore.state.activeSessionId) => {
      const model =
        routingStore.getSelectedModelForSession(sessionId) ?? appStore.state.selectedModel;
      const variant = normalizeModelVariant(model?.modelID, model?.variant);
      const routing = {
        agent: appStore.state.selectedAgent ?? undefined,
        model: model ? `${model.providerID}/${model.modelID}` : undefined,
      };
      return variant ? { ...routing, variant } : routing;
    },
    startLoading: uiStore.startLoading,
    runSessionCommand: (sessionId, input) => {
      clearPendingAbort(sessionId);
      return client.session.command(sessionId, input, {
        directory: getSessionDirectory(sessionId),
      });
    },
    shouldApplyToActiveSession: (sessionId) => appStore.state.activeSessionId === sessionId,
    upsertMessageInfo: sessionStore.upsertMessageInfo,
    upsertPart: sessionStore.upsertPart,
    syncTodosFromMessages,
    requestMessageListScrollToBottom: uiStore.requestMessageListScrollToBottom,
    syncSession: async (sessionId) => {
      await Promise.all([
        syncSession(sessionId),
        syncSessionMessages(sessionId, 'session control'),
      ]);
    },
    recheckSessionStatus,
    isSessionRunning,
    stopLoading: uiStore.stopLoading,
  });

  const sessionApprovalOperations = new SessionApprovalOperations({
    respondRemotePermission: (sessionId, permissionId, response, options) =>
      options?.message
        ? client.session.respondPermission(sessionId, permissionId, response, {
            message: options.message,
          })
        : client.session.respondPermission(sessionId, permissionId, response),
    respondAutomaticPermission: (sessionId, permissionId, response, lease) => {
      const currentLease = lease ?? permissionAutomationLease;
      if (currentLease === undefined) {
        return Promise.reject(new Error('Permission automation lease is required'));
      }
      // The host rejects replies under an old lease, so a new lease must send its own.
      const key = `${String(currentLease)}:${response}:${permissionId}`;
      const existing = automaticPermissionReplies.get(key);
      if (existing) return existing;
      const reply = client.session
        .respondPermission(sessionId, permissionId, response, {
          permissionAutomationLease: currentLease,
        })
        .finally(() => automaticPermissionReplies.delete(key));
      automaticPermissionReplies.set(key, reply);
      return reply;
    },
    canAutomatePermissions: () => permissionAutomationOwner,
    removePermission: (permissionId, options) => {
      if (options?.removeGroup) holdGroupPeers(permissionId);
      permissionsStore.removePermission(permissionId, options);
    },
    setError: uiStore.setError,
    replyQuestion: (requestId, answers) => client.question.reply(requestId, answers),
    beginQuestionResponse: permissionsStore.beginQuestionResponse,
    cancelQuestionResponse: permissionsStore.cancelQuestionResponse,
    removeResolvedQuestion: permissionsStore.removeResolvedQuestion,
    rejectRemoteQuestion: (requestId) => client.question.reject(requestId),
    getPermissionModeForSession: permissionsStore.getPermissionModeForSession,
    getDraftPermissionMode: permissionsStore.draftPermissionMode,
    setPermissionModeForSession: permissionsStore.setPermissionModeForSession,
    setDraftPermissionMode: permissionsStore.setDraftPermissionMode,
    saveProjectPermissionMode: permissionsStore.saveProjectPermissionMode,
    updateSessionPermission: (sessionId, mode, input) =>
      client.varro.session.updatePermissionMode(sessionId, mode, {
        directory: getSessionDirectory(sessionId),
        defaultPermission: mode === 'default' ? input.permission : undefined,
      }),
    upsertSession,
    getPermissionsForSession: (sessionId) => {
      const sessionIds = new Set(getSessionTreeIds(sessionId));
      return appStore.state.permissions.filter(
        (permission) =>
          sessionIds.has(permission.sessionID) &&
          !permissionsStore.isSessionPermissionModePending(permission.sessionID) &&
          permissionsStore.getPermissionModeForSession(permission.sessionID) === 'full'
      );
    },
    syncPendingPermissions,
    setPendingSessionPermissionMode: permissionsStore.setPendingSessionPermissionMode,
  });

  const sessionManagementOperations = new SessionManagementOperations({
    getActiveSessionId: readLatestActiveSessionId,
    getWorkspaceGeneration: () => workspaceGeneration,
    getSessionSelectionGeneration: () => sessionSelectionGeneration,
    getNewChatDraftGeneration,
    createRemoteSession: (body, workspaceTarget) => {
      const workspaceScope =
        workspaceTarget?.scope ??
        (!manualWorkspaceSelection() &&
        (appStore.state.editorContext.workspaceFolders?.length ?? 0) > 1
          ? 'workspace'
          : 'folder');
      const directory = workspaceTarget
        ? (workspaceTarget.directory ?? undefined)
        : workspaceScope === 'workspace'
          ? (appStore.state.editorContext.workspaceDirectory ??
            appStore.state.editorContext.workspaceFolders?.[0]?.path ??
            undefined)
          : (appStore.state.editorContext.workspacePath ?? undefined);
      const metadata = createSessionWorkspaceMetadata(workspaceScope);
      const setup = takeNewChatDraftSetup();
      return client.session.create(
        { ...body, metadata: setup ? { varro: { ...metadata.varro, setup } } : metadata },
        { directory }
      );
    },
    updateRemoteSession: (sessionId, body) =>
      client.session.update(sessionId, body, { directory: getSessionDirectory(sessionId) }),
    setArchived: (id, archived) =>
      client.session.update(
        id,
        { time: { archived: archived ? Date.now() : null } },
        { directory: getSessionDirectory(id) }
      ),
    forgetSession: (id) => sessionMessageSyncCoordinator.forget(id),
    forkRemoteSession: (sessionId, messageID) =>
      client.session.fork(sessionId, messageID, { directory: getSessionDirectory(sessionId) }),
    getPermissionModeForSession: permissionsStore.getPermissionModeForSession,
    isPermissionModeStable: (sessionId) =>
      !permissionsStore.isSessionPermissionModePending(sessionId) &&
      !permissionsStore.isPermissionModeRecoveryPending(sessionId),
    buildCreatePermission: (mode) => getSessionPermissionRulesForMode(mode, 'create'),
    upsertSession,
    resetToolCallExpansionState,
    setActiveSessionId: (id) => {
      if (id) adoptPreparingPrompts(id);
      if (firstSendPending()) appStore.defaultAppState.activateCreatedSession(id);
      else sessionStore.setActiveSessionId(id);
    },
    clearDraftCurrentDocumentState: composerStore.clearDraftCurrentDocumentState,
    adoptDraftCurrentDocumentState: (sessionId) => {
      adoptFirstSend(sessionId);
      composerStore.adoptDraftCurrentDocumentState(sessionId);
    },
    setSessionStatusEntry,
    setSessionUsageLimit: sessionStore.setSessionUsageLimit,
    persistActiveSessionId: (sessionId, directory) => {
      sessionStore.persistActiveSessionId(sessionId);
      clearNewChatDraftDirectory();
      sessionStore.persistLastOpenedView(
        directory ? { type: 'session', sessionId, directory } : { type: 'session', sessionId }
      );
    },
    markSessionSeen: sessionStore.markSessionSeen,
    getDefaultSelectedModel: routingStore.getPersistedSelectedModel,
    setSelectedModel: routingStore.setSelectedModel,
    publishSessionModel,
    getEffectiveSessionModel: (sessionId) =>
      routingStore.getSelectedModelForSession(sessionId) ??
      (appStore.state.activeSessionId === sessionId ? appStore.state.selectedModel : null) ??
      deriveSelectedModelFromSession(
        appStore.state.sessions.find((session) => session.id === sessionId)
      ),
    // The session is created from the composer, so its visible agent wins over the default.
    resolveDefaultAgent: () => {
      const { agents, selectedAgent } = appStore.state;
      return agents.some((agent) => agent.name === selectedAgent)
        ? selectedAgent
        : getDefaultPrimaryAgentName(agents, routingStore.getPersistedSelectedAgent());
    },
    setSelectedAgent: routingStore.setSelectedAgent,
    getInitialMcpNames: () => appStore.state.draftSelectedMcps,
    setSelectedMcpsForSession: routingStore.setSelectedMcpsForSession,
    resetDraftSelectedMcps: routingStore.resetDraftSelectedMcps,
    setPermissionModeForSession: permissionsStore.setPermissionModeForSession,
    setPendingSessionPermissionMode: permissionsStore.setPendingSessionPermissionMode,
    persistConfirmedPermissionModeForSession: (sessionId, mode, directory) =>
      client.varro.session
        .updatePermissionMode(sessionId, mode, {
          directory,
          preconfigured: true,
        })
        .then(() => undefined),
    resetDraftPermissionMode: permissionsStore.resetDraftPermissionMode,
    resetTodoSync,
    clearMessages: sessionStore.clearMessages,
    stopLoading: uiStore.stopLoading,
    setError: uiStore.setError,
    getSessions: () => appStore.state.sessions,
    getDeletedSessionTreeIds,
    getNextSessionIdAfterDeletion: (sessions) =>
      uiStore.sessionListOwnsComposer() ? null : getNextSessionIdAfterDeletion(sessions),
    deleteRemoteSession: (sessionId) =>
      client.session.delete(sessionId, { directory: getSessionDirectory(sessionId) }),
    hideDeletedSessionTree,
    loadRecycleBin,
    selectSession,
    logError,
    restoreRecycleBinEntry: (rootID) => client.varro.recycleBin.restore(rootID),
    loadSessions,
    hydrateSessionStatuses,
    getRecycleBinEntries: () => appStore.state.recycleBinEntries,
    deleteRecycleBinEntry: (entry) => client.varro.recycleBin.delete(entry),
    clearDeletedSessionState,
    emptyRecycleBin: (entries) => client.varro.recycleBin.empty(entries),
  });

  function isLoadedActiveSession(id: string, directory?: string) {
    const state = appStore.state;
    return (
      state.activeSessionId === id &&
      !state.pendingSessionSelectionId &&
      !state.messagesLoading &&
      (!directory ||
        isSameWorkspacePath(directory, getSessionDirectory(id)) ||
        // The host sends the workspace folder when it does not know the chat's own directory.
        isSameWorkspacePath(directory, currentWorkspacePath)) &&
      state.messages.some((message) => message.info.sessionID === id)
    );
  }

  async function selectSession(id: string, options?: SessionSelectionOptions) {
    clearNewChatDraftDirectory();
    const draftGeneration = getNewChatDraftGeneration();
    const activation = ++sessionActivationGeneration;
    sessionActivationController?.abort();
    const activationController = new AbortController();
    sessionActivationController = activationController;
    const knownSession = appStore.state.sessions.find((session) => session.id === id);
    const readOnlyTransfer = knownSession?.transfer?.available === false;
    sessionActivationPreserveTranscript =
      options?.preserveTranscript === true && appStore.state.activeSessionId === id;
    const targetDirectory = options?.directory ?? knownSession?.directory;
    appStore.setState(storePath('pendingSessionSelectionId', null));
    sessionActivationDirectory = null;
    if (
      targetDirectory &&
      !readOnlyTransfer &&
      !isSameWorkspacePath(targetDirectory, currentWorkspacePath)
    ) {
      sessionActivationDirectory = targetDirectory;
      appStore.setState(storePath('pendingSessionSelectionId', id));
      appStore.setState(storePath('messagesLoading', true));
      try {
        const activatedSession = await client.session.activate(id, targetDirectory, {
          signal: activationController.signal,
        });
        if (
          activation !== sessionActivationGeneration ||
          getNewChatDraftGeneration() !== draftGeneration
        ) {
          if (sessionActivationController === activationController) {
            sessionActivationController = null;
            sessionActivationDirectory = null;
            appStore.setState(storePath('pendingSessionSelectionId', null));
            appStore.setState(storePath('messagesLoading', false));
          }
          return false;
        }
        upsertSession(activatedSession);
      } catch (err) {
        const missingDirectory =
          err instanceof Error && isMissingWorkspaceDirectoryMessage(err.message)
            ? targetDirectory
            : undefined;
        if (
          activation === sessionActivationGeneration &&
          getNewChatDraftGeneration() === draftGeneration &&
          !activationController.signal.aborted &&
          (options?.reportActivationError !== false || missingDirectory !== undefined)
        ) {
          uiStore.setError(
            missingDirectory !== undefined
              ? workspaceDirectoryRecoveryMessage(missingDirectory)
              : err instanceof Error
                ? err.message
                : String(err)
          );
        }
        if (sessionActivationController === activationController) {
          sessionActivationController = null;
          sessionActivationDirectory = null;
          appStore.setState(storePath('pendingSessionSelectionId', null));
          appStore.setState(storePath('messagesLoading', false));
        }
        if (
          activation === sessionActivationGeneration &&
          getNewChatDraftGeneration() === draftGeneration &&
          !activationController.signal.aborted &&
          options?.throwOnLoadFailure === true &&
          missingDirectory === undefined
        )
          throw err;
        return false;
      }
    }
    if (activation !== sessionActivationGeneration) return false;
    if (sessionActivationController === activationController) {
      sessionActivationController = null;
      sessionActivationDirectory = null;
    }
    messageSyncGenerations.invalidate(id);
    const selection = sessionSyncOperations.selectSession(id, options);
    if (appStore.state.pendingSessionSelectionId === id) {
      appStore.setState(storePath('pendingSessionSelectionId', null));
    }
    const result = await selection;
    if (result.state === 'failed' && options?.throwOnLoadFailure === true)
      throw new Error('Failed to load restored conversation history');
    // History loading selects the session before reading it. Don't leave the picker
    // pointing at an unloaded chat if the directory vanished after activation.
    if (
      result.state === 'unavailable' &&
      options?.throwOnLoadFailure === true &&
      activation === sessionActivationGeneration &&
      appStore.state.activeSessionId === id
    ) {
      sessionStore.setActiveSessionId(null);
    }
    const selected =
      result.state === 'loaded' &&
      activation === sessionActivationGeneration &&
      appStore.state.activeSessionId === id;
    if (selected) {
      const directory = getSessionDirectory(id);
      sessionStore.persistLastOpenedView(
        directory
          ? { type: 'session', sessionId: id, directory }
          : { type: 'session', sessionId: id }
      );
    }
    return selected;
  }

  function getEventStreamState() {
    const status = appStore.state.serverStatus;
    return status.state === 'running' ? status.eventStream : undefined;
  }

  async function runSessionMessageSync(
    sessionId: string,
    reasons: readonly string[],
    signal: AbortSignal,
    newestOnly: boolean
  ): Promise<boolean> {
    activeMessageSyncReasons.set(sessionId, reasons);
    const missed = missedTranscript?.sessionId === sessionId ? missedTranscript : null;
    let applied: boolean;
    try {
      applied = await messageSyncGenerations.run(sessionId, (token) =>
        // Missed output can lie anywhere in the transcript.
        sessionSyncOperations.syncSessionMessages(sessionId, token, signal, {
          newestOnly: newestOnly && !missed,
        })
      );
    } catch (err) {
      if (missed) retryFailedMissedTranscript(missed);
      throw err;
    }
    if (!missed || missed !== missedTranscript) return applied;
    if (applied) {
      clearTimeout(missed.retryTimer);
      missedTranscript = null;
      // Render the missed output while it still counts as missed.
      flush();
      setMissedTranscriptPending(sessionId, false);
    } else {
      // A new message discarded this reply. Each discard needs another event, so this cannot spin.
      requestMissedTranscript(missed);
    }
    return applied;
  }

  /**
   * Over a slow or replaced connection, output missed while away arrives well after the view is back
   * on screen. Only a transcript requested from here on includes all of it, so a failed, discarded,
   * or older request leaves the expectation in place and another request follows.
   */
  function expectMissedTranscript(sessionId: string) {
    clearTimeout(missedTranscript?.retryTimer);
    missedTranscript = { sessionId, failures: 0 };
    setMissedTranscriptPending(sessionId, true);
  }

  function syncMissedTranscript(sessionId: string) {
    expectMissedTranscript(sessionId);
    void syncSessionMessages(sessionId, 'visibility').catch((err) =>
      logError('visibilitySessionSync', err)
    );
  }

  function requestMissedTranscript(missed: MissedTranscript) {
    if (
      !initialized ||
      missed !== missedTranscript ||
      missed.sessionId !== appStore.state.activeSessionId
    )
      return;
    void syncSessionMessages(missed.sessionId, 'missed transcript retry').catch((err) =>
      logError('missedTranscriptSync', err)
    );
  }

  /** After the last retry the expectation stays, so any later sync still lands without easing. */
  function retryFailedMissedTranscript(missed: MissedTranscript) {
    if (!initialized || missed !== missedTranscript) return;
    const delay = MISSED_TRANSCRIPT_RETRY_DELAYS_MS[missed.failures];
    if (delay === undefined) return;
    missed.failures += 1;
    clearTimeout(missed.retryTimer);
    missed.retryTimer = setTimeout(() => requestMissedTranscript(missed), delay);
  }

  function takeMessageSyncReasons(sessionId: string): readonly string[] {
    const reasons = activeMessageSyncReasons.get(sessionId) ?? [];
    activeMessageSyncReasons.delete(sessionId);
    return reasons;
  }

  function syncSessionMessages(
    sessionId: string,
    reason?: string,
    options?: MessageSyncOptions
  ): Promise<void> {
    return sessionMessageSyncCoordinator.sync(sessionId, reason, options);
  }

  function syncPolledSessionMessages(
    sessionId: string,
    reason?: string,
    options?: MessageSyncOptions
  ): Promise<void> {
    return sessionMessageSyncCoordinator.syncIfStale(sessionId, reason, options);
  }

  async function syncSession(sessionId: string) {
    await sessionSyncOperations.syncSession(sessionId);
  }

  async function createSession(
    title?: string,
    initialPermissionMode = permissionsStore.getPermissionModeForSession(null),
    workspaceTarget?: SessionWorkspaceTarget,
    selectedModel?: SelectedModel | null
  ): Promise<string | null> {
    return sessionManagementOperations.createSession(
      title,
      initialPermissionMode,
      workspaceTarget,
      selectedModel
    );
  }

  async function loadFullSessionHistory(sessionId: string) {
    const existing = fullHistoryLoads.get(sessionId);
    const generation = workspaceGeneration;
    const selectionGeneration = sessionSelectionGeneration;
    const revision = getSessionMessageWindowRevision(sessionId);
    if (
      existing?.workspaceGeneration === generation &&
      existing.selectionGeneration === selectionGeneration &&
      existing.revision === revision
    ) {
      return existing.promise;
    }

    const isCurrent = () =>
      generation === workspaceGeneration &&
      selectionGeneration === sessionSelectionGeneration &&
      revision === getSessionMessageWindowRevision(sessionId) &&
      appStore.state.activeSessionId === sessionId;
    const load = (async () => {
      const visitedCursors = new Set<string>();
      while (isCurrent()) {
        const cursor = getSessionHistoryCursor(sessionId);
        if (!cursor) return;
        if (visitedCursors.has(cursor)) {
          setSessionHistoryCursor(sessionId);
          return;
        }
        visitedCursors.add(cursor);
        if (!(await loadOlderSessionHistoryPage(sessionId))) return;
      }
    })().finally(() => {
      if (fullHistoryLoads.get(sessionId)?.promise === load) fullHistoryLoads.delete(sessionId);
    });
    fullHistoryLoads.set(sessionId, {
      workspaceGeneration: generation,
      selectionGeneration,
      revision,
      promise: load,
    });
    return load;
  }

  function loadOlderSessionHistoryPage(
    sessionId: string,
    options?: { prefetchBoundaryPrompts?: boolean }
  ): Promise<boolean> {
    const existing = historyPageLoads.get(sessionId);
    const generation = workspaceGeneration;
    const selectionGeneration = sessionSelectionGeneration;
    const revision = getSessionMessageWindowRevision(sessionId);
    if (
      existing?.workspaceGeneration === generation &&
      existing.selectionGeneration === selectionGeneration &&
      existing.revision === revision
    ) {
      return existing.promise;
    }

    const isCurrent = () =>
      generation === workspaceGeneration &&
      selectionGeneration === sessionSelectionGeneration &&
      revision === getSessionMessageWindowRevision(sessionId) &&
      appStore.state.activeSessionId === sessionId;
    const load = (async () => {
      const cursor = getSessionHistoryCursor(sessionId);
      if (!cursor || !isCurrent()) return false;
      try {
        let page = takeCachedSessionHistoryPage(sessionId, cursor);
        if (!page) {
          const requested = await requestHistoryPage(sessionId, cursor, true).promise;
          if (!isCurrent()) return false;
          page = takeCachedSessionHistoryPage(sessionId, cursor) ?? requested;
        }
        const current = appStore.state.messages.filter(
          (entry) => entry.info.sessionID === sessionId
        );
        setSessionMessagesIncremental(sessionId, mergeOlderHistory(current, page), undefined, {
          preserveSessionStreaming: true,
        });
        const nextCursor = advanceSessionHistoryCursor(sessionId, cursor, page.nextCursor);
        if (getSessionHistoryPromptCursor(sessionId) === cursor) {
          mergeSessionHistoryPromptPage(sessionId, page);
          advanceSessionHistoryPromptCursor(sessionId, cursor, page.nextCursor);
        }
        markSessionHistoryLoadFailed(sessionId, false);
        if (nextCursor && options?.prefetchBoundaryPrompts !== false) {
          void loadSessionBoundaryPrompts(sessionId, nextCursor, isCurrent);
        }
        return page.length > 0 || nextCursor !== undefined;
      } catch (err) {
        if (isCurrent()) {
          markSessionHistoryLoadFailed(sessionId, true);
        }
        if (isCurrent()) logError('loadOlderSessionHistoryPage', err);
        return false;
      }
    })().finally(() => {
      if (historyPageLoads.get(sessionId)?.promise === load) historyPageLoads.delete(sessionId);
    });
    historyPageLoads.set(sessionId, {
      workspaceGeneration: generation,
      selectionGeneration,
      revision,
      promise: load,
    });
    return load;
  }

  async function forkSession(
    id: string,
    messageID?: string,
    options?: { select?: boolean }
  ): Promise<string | null> {
    return sessionManagementOperations.forkSession(id, messageID, options);
  }

  async function renameSession(id: string, title: string): Promise<boolean> {
    return sessionManagementOperations.renameSession(id, title);
  }

  async function deleteSession(id: string) {
    const sessionIds = getSessionTreeIds(id);
    await sessionManagementOperations.deleteSession(id);
    for (const sessionId of sessionIds) sessionMessageSyncCoordinator.forget(sessionId);
  }

  async function restoreSession(rootID: string) {
    await sessionManagementOperations.restoreSession(rootID);
  }

  async function deleteSessionPermanently(rootID: string) {
    const sessionIds = getSessionTreeIds(rootID);
    await sessionManagementOperations.deleteSessionPermanently(rootID);
    for (const sessionId of sessionIds) sessionMessageSyncCoordinator.forget(sessionId);
  }

  async function emptyRecycleBin(entries: readonly RecycleBinEntry[]) {
    await sessionManagementOperations.emptyRecycleBin(entries);
  }

  async function reloadSessions(options?: SessionLoadOptions) {
    await Promise.all([loadSessions(options), loadRecycleBin()]);
  }

  async function reloadSessionCatalog() {
    recycleBinReconciliationPending = true;
    catalogReloads += 1;
    try {
      await Promise.all([dataLoaders.reloadSessionsAfterChange(), loadRecycleBin()]);
    } finally {
      catalogReloads -= 1;
    }
    reconcileRecycleBin();
  }

  /** Drops chats that another window moved to the bin, once both sides have been reloaded. */
  function reconcileRecycleBin() {
    if (!recycleBinReconciliationPending || catalogReloads > 0) return;
    // An outdated bin can still list a chat that was just restored. If a newer load is running
    // or failed, the next successful one gets here again.
    if (!dataLoaders.isRecycleBinCurrent()) return;
    recycleBinReconciliationPending = false;
    // Another window can move a chat to the bin while it is loaded here. A partial session
    // page does not prove that an omitted chat is gone, so the reload alone would keep it.
    const { sessions, queuedMessages, activeSessionId, recycleBinEntries } = appStore.state;
    const inUse = new Set([
      activeSessionId,
      ...sessions.map((session) => session.id),
      ...queuedMessages.map((message) => message.sessionId),
    ]);
    const binned = new Set(
      recycleBinEntries.flatMap((entry) => entry.sessions.map((session) => session.id))
    );
    for (const id of binned) if (inUse.has(id)) clearDeletedSessionState(id);
    if (sessions.some((session) => binned.has(session.id)))
      sessionStore.setSessions(sessions.filter((session) => !binned.has(session.id)));
  }

  function loadOlderSessionPromptsForCurrentWorkspace(
    sessionId: string,
    isOwnerCurrent?: () => boolean
  ) {
    const generation = workspaceGeneration;
    return loadOlderSessionPrompts(
      sessionId,
      undefined,
      () => generation === workspaceGeneration && (isOwnerCurrent?.() ?? true),
      new Set(),
      isOwnerCurrent === undefined
    );
  }

  async function sendMessage(text: string, options?: SendMessageOptions): Promise<boolean> {
    return await sessionSendOperations.sendMessage(text, options);
  }

  async function retryMessage(messageId: string, sessionId = appStore.state.activeSessionId) {
    await sessionSendOperations.retryMessage(messageId, sessionId);
  }

  async function editMessage(messageId: string, text: string, options?: EditMessageOptions) {
    return await sessionControlOperations.editMessage(messageId, text, options);
  }

  async function implementPlan(prompt: string, sessionId = appStore.state.activeSessionId) {
    await sessionActionOperations.implementPlan(prompt, sessionId);
  }

  async function openPlan(markdown: string, sessionId = appStore.state.activeSessionId) {
    await sessionActionOperations.openPlan(markdown, sessionId);
  }

  async function abortSession(target?: string, options?: StopOptions) {
    const draft = uiStore.sessionListOwnsComposer() ? pendingDraftTarget() : undefined;
    const sessionId = target ?? (draft === undefined ? appStore.state.activeSessionId : draft);
    const root = sessionId && (sessionStore.getSessionTreeRootId(sessionId) || sessionId);
    const ids = root ? sessionStore.getSessionTreeIds(root) : [];
    return stopPrompts(
      ids,
      () => sessionControlOperations.abortSession(sessionId, options),
      options?.hold
    );
  }

  async function manageChildTask(
    sessionId: string,
    action: 'stop' | 'background'
  ): Promise<string> {
    const workspace = workspaceGeneration;
    const directory = getSessionDirectory(sessionId);
    const isCurrent = () => workspace === workspaceGeneration;
    const reconcileChild = async (id: string) => {
      if (!isCurrent()) return;
      await Promise.all([
        syncSessionMessages(id, 'child task control'),
        recheckSessionStatus(id),
        syncPendingPermissions({ fresh: true, waitForAutomation: false }),
        loadQuestions(),
      ]);
    };
    if (action === 'stop') {
      const result = await interruptChildWithDependencies(
        {
          isCurrent,
          markPendingAbort: sessionStatusOperations.markPendingAbort,
          interruptChild: (id) => client.session.interruptChild(id, directory),
          reconcile: reconcileChild,
          logError,
        },
        sessionId
      );
      return result.interrupted ? 'Child stop accepted.' : 'Child already idle. History refreshed.';
    }
    const snapshot = await client.session.childTaskControls(sessionId, directory);
    if (!isCurrent()) throw new Error('Workspace changed before background handoff');
    let backgrounded = false;
    try {
      backgrounded = (await client.session.backgroundParent(sessionId, directory)).backgrounded;
    } finally {
      if (isCurrent()) {
        const reconciliations = await Promise.allSettled([
          reconcileChild(sessionId),
          ...(snapshot.parentID ? [reconcileChild(snapshot.parentID)] : []),
        ]);
        for (const result of reconciliations) {
          if (result.status === 'rejected') logError('reconcile background handoff', result.reason);
        }
      }
    }
    return backgrounded
      ? 'Eligible blocking work moved to background.'
      : 'No background handoff confirmed. Work may have already finished.';
  }

  async function undoSession() {
    await sessionControlOperations.undoSession();
  }

  async function redoSession() {
    await sessionControlOperations.redoSession();
  }

  async function initSession() {
    return sessionActionOperations.initSession();
  }

  async function runSlashCommandByName(
    name: string,
    args: string,
    options?: SessionCommandOptions
  ) {
    return sessionActionOperations.runSlashCommandByName(name, args, options);
  }

  async function reviewSession() {
    return sessionControlOperations.reviewSession();
  }

  async function compactSession() {
    await sessionControlOperations.compactSession();
  }

  async function respondPermission(
    sessionId: string,
    permissionId: string,
    response: 'once' | 'always' | 'reject',
    options?: ManualPermissionResponseOptions
  ) {
    const permission = appStore.state.permissions.find((item) => item.id === permissionId);
    const groupMembers = permission ? permissionsStore.getPermissionGroupMembers(permission) : [];
    // `once` answers one request. The rest of its group stays pending and must stay actionable.
    const answeredMembers =
      response === 'once'
        ? groupMembers.filter((member) => member.id === permissionId)
        : groupMembers;
    // Feedback comes only from the user's own response, never from the tool call.
    const decisionReference = permission
      ? toApprovedPermissionReference(permission, response, options?.message)
      : null;
    const decisionTurnMessageId = getPermissionDecisionTurnMessageId(sessionId);
    try {
      for (const member of answeredMembers) {
        const attempt = permissionJudgeAttempts.get(member.id);
        if (!attempt) continue;
        attempt.status = 'responded';
        attempt.replying = true;
        finishPermissionJudgeAttempt(attempt);
      }
      await sessionApprovalOperations.respondPermission(sessionId, permissionId, response, {
        ...options,
        rethrow: true,
        groupMembers,
        onResolved: (id) => {
          pendingPermissionSnapshot.delete(id);
          unconfirmedGroupPeers.delete(id);
          const attempt = permissionJudgeAttempts.get(id);
          if (attempt) {
            attempt.status = 'responded';
            attempt.replying = false;
          }
        },
      });
      if (response === 'always') {
        for (const member of groupMembers) {
          pendingPermissionSnapshot.delete(member.id);
          const attempt = permissionJudgeAttempts.get(member.id);
          if (attempt) attempt.replying = false;
        }
      }
    } catch (err) {
      for (const member of answeredMembers) {
        const attempt = permissionJudgeAttempts.get(member.id);
        if (!attempt?.replying) continue;
        attempt.replying = false;
        attempt.status = 'visible';
      }
      if (options?.rethrow) throw err;
      return;
    } finally {
      // A member OpenCode left pending blocks its tool, so no later event is guaranteed to bring
      // its prompt back. A failed read shows every held member again.
      if (response === 'always' && unconfirmedGroupPeers.size > 0) {
        void syncPendingPermissions({ fresh: true, waitForAutomation: false }).catch((err) =>
          logError('permission.always', err)
        );
      }
    }
    if (permission && decisionReference) {
      recordPermissionDecisionReference(
        permission.sessionID,
        decisionReference,
        decisionTurnMessageId
      );
      for (const member of answeredMembers.length > 0 ? answeredMembers : [permission]) {
        finishAutoApproveActivity(
          member,
          response === 'reject' ? 'manually-rejected' : 'manually-approved',
          response === 'reject'
            ? options?.message?.trim()
              ? 'Rejected manually with instructions.'
              : 'Rejected manually.'
            : response === 'always'
              ? 'Approved manually for matching future requests.'
              : 'Approved manually once.'
        );
      }
      if (response === 'always') recheckVisiblePermissionsAfterAlways(permission);
    }
  }

  async function alwaysAllowPermissionForProject(
    sessionId: string,
    permissionId: string,
    patterns?: string[]
  ) {
    const status = appStore.state.serverStatus;
    // V2's always reply saves a second, durable database grant outside the config.
    const response = status.state === 'running' && status.apiVersion === 1 ? 'always' : 'once';
    const options: PermissionApprovalOptions = {
      directory: getSessionDirectory(sessionId),
    };
    if (patterns) options.patterns = patterns;
    await client.session.persistProjectPermissionAllow(sessionId, permissionId, options);
    await respondPermission(sessionId, permissionId, response, { rethrow: true });
  }

  async function alwaysAllowPermissionForSession(
    sessionId: string,
    permissionId: string,
    patterns?: string[]
  ) {
    const options: PermissionApprovalOptions = {
      directory: getSessionDirectory(sessionId),
    };
    if (patterns) options.patterns = patterns;
    await client.session.allowPermissionForSession(sessionId, permissionId, options);
    await respondPermission(sessionId, permissionId, 'once', { rethrow: true });
  }

  async function alwaysAllowPermissionForGlobal(
    sessionId: string,
    permissionId: string,
    patterns: string[]
  ) {
    await client.session.persistGlobalPermissionAllow(sessionId, permissionId, {
      directory: getSessionDirectory(sessionId),
      patterns,
    });
    await respondPermission(sessionId, permissionId, 'once', { rethrow: true });
  }

  function recordPermissionDecisionReference(
    sessionId: string,
    reference: AutoApproveJudgeReference,
    turnMessageId: string | undefined
  ) {
    const scopeId = getPermissionDecisionScopeId(sessionId);
    const references = permissionDecisionReferencesByTree.get(scopeId) || [];
    permissionDecisionReferencesByTree.set(
      scopeId,
      [...references, { reference, turnMessageId }].slice(-20)
    );
  }

  async function respondQuestion(
    requestID: string,
    answers: QuestionAnswer,
    options?: { rethrow?: boolean }
  ) {
    await sessionApprovalOperations.respondQuestion(requestID, answers, options);
  }

  async function updatePermissionModeForSession(
    mode: PermissionMode,
    sessionId = appStore.state.activeSessionId
  ) {
    const agentRules =
      mode === 'default' && sessionId
        ? getSelectedAgentPermissionRules(
            appStore.state,
            routingStore.getSelectedAgentForSession(sessionId)
          )
        : undefined;
    await sessionApprovalOperations.updatePermissionModeForSession(
      mode,
      agentRules ?? getSessionPermissionRulesForMode(mode, 'update'),
      sessionId
    );
  }

  async function rejectQuestion(requestID: string, options?: { rethrow?: boolean }) {
    await sessionApprovalOperations.rejectQuestion(requestID, options);
  }

  return {
    useOpenCode,
    recheckSessionStatus,
    refreshRoutingState,
    refreshProviderLimit,
    continueInterruptedSession,
    applySessionMcps,
    refreshSessionMcps,
    resumeSteering,
    selectSession,
    loadFullSessionHistory,
    loadOlderSessionHistoryPage,
    loadOlderSessionPrompts: loadOlderSessionPromptsForCurrentWorkspace,
    createSession,
    renameSession,
    forkSession,
    applySessionListAction: sessionManagementOperations.applySessionListAction,
    deleteSession,
    deleteSessionImmediately,
    restoreSession,
    deleteSessionPermanently,
    emptyRecycleBin,
    reloadSessions,
    loadMoreSessions,
    sendMessage,
    retryMessage,
    editMessage,
    implementPlan,
    openPlan,
    abortSession,
    manageChildTask,
    undoSession,
    redoSession,
    initSession,
    runSlashCommandByName,
    reviewSession,
    compactSession,
    respondPermission,
    alwaysAllowPermissionForProject,
    alwaysAllowPermissionForSession,
    alwaysAllowPermissionForGlobal,
    respondQuestion,
    updatePermissionModeForSession,
    rejectQuestion,
  };
}
