import type { Message, Part, Session, SessionStatus } from '../../types';
import type { QueuedAttachmentSnapshot, UnconfirmedPromptHandler } from './session-send';
import type { UsageLimitNotice } from '../../lib/usage-limit';
import { resolveTaskSessionId } from '../../lib/task-session';
import { flushMessagePresentation } from '../../lib/message-list-layout';
import { collectSteeringMessages } from '../../lib/message-steering';
import { getSessionHistoryPromptEntries } from '../../lib/message-window';
import type { ChildInterruptResult } from '../../../shared/child-task-controls';
import { isMessageAtOrAfter } from '../../../shared/message-order';
import { createOpenCodeMessageID } from '../../../shared/opencode-id';
import { beginPrompt, promptStopped } from '../../lib/prompt-admission';

type ResolvedModel = { providerID: string; modelID: string; variant?: string };
type SessionUsageLimitSnapshot =
  | UsageLimitNotice
  | Pick<UsageLimitNotice, 'sessionID' | 'attempt'>
  | null
  | undefined;

export async function interruptChildWithDependencies(
  deps: {
    isCurrent(): boolean;
    markPendingAbort(sessionId: string): void;
    interruptChild(sessionId: string): Promise<ChildInterruptResult>;
    reconcile(sessionId: string): Promise<void>;
    logError(context: string, cause: unknown): void;
  },
  sessionId: string
): Promise<ChildInterruptResult> {
  // Admission is not settlement. Keep status and pending prompts authoritative.
  flushMessagePresentation(sessionId);
  let result: ChildInterruptResult;
  try {
    result = await deps.interruptChild(sessionId);
  } catch (error) {
    if (deps.isCurrent()) {
      try {
        await deps.reconcile(sessionId);
      } catch (cause) {
        deps.logError('reconcile failed child interrupt', cause);
      }
    }
    throw error;
  }
  if (deps.isCurrent()) {
    if (result.interrupted) deps.markPendingAbort(sessionId);
    try {
      await deps.reconcile(sessionId);
    } catch (cause) {
      deps.logError('reconcile acknowledged child interrupt', cause);
    }
  }
  return result;
}

export const REVIEW_PROMPT = 'review the current changes in my code and provide feedback';

export async function reviewSessionWithDependencies(
  deps: {
    sendMessage(prompt: string): Promise<void | boolean | object>;
  },
  prompt = REVIEW_PROMPT
) {
  return (await deps.sendMessage(prompt)) !== false;
}

/** `hold` is for a Stop by a person: queued prompts and automatic retries then wait too. */
export type StopOptions = { hold?: boolean };

export async function abortSessionWithDependencies(
  deps: {
    getActiveSessionId(): string | null;
    getSessionTreeRootId(sessionId: string): string | null;
    getSessionTreeIds(sessionId: string): string[];
    getSelectedAgentForSession(sessionId: string): string | null;
    skipPlanSession(sessionId: string): void;
    getSessionStatus(sessionId: string): SessionStatus | undefined;
    getSessionUsageLimit(sessionId: string): SessionUsageLimitSnapshot;
    markPendingAbortTree(sessionIds: string[]): void;
    setSessionStatusEntry(sessionId: string, status: SessionStatus): void;
    stopLoading(): void;
    abortRemoteSession(sessionId: string, options?: StopOptions): Promise<void | boolean | object>;
    syncSessionMessages?(sessionId: string): Promise<void | boolean | object>;
    clearPendingAbortTree(sessionIds: string[]): void;
    setSessionUsageLimit(sessionId: string, notice: SessionUsageLimitSnapshot): void;
    setError?(message: string): void;
    logError(context: string, cause: unknown): void;
  },
  targetSessionId = deps.getActiveSessionId(),
  options?: StopOptions
) {
  const sessionId = targetSessionId;
  if (!sessionId) return;

  const rootSessionId = deps.getSessionTreeRootId(sessionId) || sessionId;
  const sessionTreeIds = deps.getSessionTreeIds(rootSessionId);
  if (deps.getSelectedAgentForSession(rootSessionId) === 'plan') {
    deps.skipPlanSession(rootSessionId);
  }

  deps.markPendingAbortTree(sessionTreeIds);
  for (const id of sessionTreeIds) flushMessagePresentation(id);

  const results = await Promise.allSettled(
    sessionTreeIds.map(async (id) => {
      await deps.abortRemoteSession(id, options);
      deps.setSessionStatusEntry(id, { type: 'idle' });
      if (id === sessionId && deps.getActiveSessionId() === id) deps.stopLoading();
      // An acknowledged stop must reconcile even if its SSE completion was lost.
      // A refresh failure is not an abort failure and must not restore busy state.
      void deps.syncSessionMessages?.(id).catch((err) => {
        deps.logError('syncSessionMessages after abort', err);
      });
    })
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) {
    const err: unknown = failure.reason;
    deps.clearPendingAbortTree(
      sessionTreeIds.filter((_, index) => results[index]?.status === 'rejected')
    );
    deps.setError?.(
      err instanceof Error ? `Failed to stop the run: ${err.message}` : 'Failed to stop the run'
    );
    deps.logError('abortSession', err);
    throw err;
  }
}

export async function undoSessionWithDependencies(deps: {
  getActiveSessionId(): string | null;
  getMessages(): Array<{ info: Message }>;
  getSession(sessionId: string): Pick<Session, 'revert'> | undefined;
  /** Resolves to false at the start of history, after a failure, or once the session changes. */
  loadOlderSessionHistoryPage(sessionId: string): Promise<boolean>;
  startLoading(): (scope?: 'latest-start') => boolean;
  revertSession(sessionId: string, messageId: string): Promise<void | boolean | object>;
  syncSession(sessionId: string): Promise<void | boolean | object>;
  syncSessionMessages(sessionId: string): Promise<void | boolean | object>;
  stopLoading(): void;
  setError(message: string): void;
}) {
  const sessionId = deps.getActiveSessionId();
  if (!sessionId) return;

  const getBoundary = () => deps.getSession(sessionId)?.revert?.messageID;
  const boundary = getBoundary();
  // OpenCode keeps rewound messages until the rewind is committed. All assistant steps in a turn
  // share a prompt, even if it is on an older page.
  const findPrompt = () => {
    const answer = deps
      .getMessages()
      .findLast(
        ({ info }) =>
          info.role === 'assistant' &&
          info.sessionID === sessionId &&
          (boundary === undefined || !isMessageAtOrAfter(info.id, boundary))
      )?.info;
    return answer?.role === 'assistant' ? answer.parentID : undefined;
  };
  let promptId = findPrompt();
  if (!promptId && boundary === undefined) return;

  const isCurrent = deps.startLoading();
  try {
    // The rewound messages can fill every loaded page.
    while (!promptId && (await deps.loadOlderSessionHistoryPage(sessionId))) {
      // An idle reconciliation may have stopped the spinner while this page was in flight.
      if (!isCurrent('latest-start') || getBoundary() !== boundary) break;
      promptId = findPrompt();
    }
    if (promptId) {
      await deps.revertSession(sessionId, promptId);
      await Promise.all([deps.syncSession(sessionId), deps.syncSessionMessages(sessionId)]);
    }
    if (isCurrent()) deps.stopLoading();
  } catch (err) {
    if (isCurrent()) {
      deps.stopLoading();
      deps.setError(err instanceof Error ? err.message : 'Failed to undo');
    }
  }
}

export async function editMessageWithDependencies(
  deps: {
    getActiveSessionId(): string | null;
    getMessages(): Array<{ info: Message; parts?: Part[] }>;
    isSessionWorking(sessionId: string): boolean;
    abortSession(sessionId: string): Promise<void | boolean | object>;
    startLoading(): void;
    invalidateMessageSync?(sessionId: string): void;
    deferMessageRemovals?(sessionId: string, messageIds: string[]): () => void;
    pruneMessagesFrom?(sessionId: string, messageId: string): (() => void) | null;
    getSessions?(): Session[];
    getSessionTreeIds?(sessionId: string): string[];
    abortActiveSessionTree?(sessionId: string): Promise<void>;
    moveSessionTreeToRecycleBin?(sessionId: string): Promise<void>;
    restoreSessionTreeFromRecycleBin?(sessionId: string): Promise<void | boolean>;
    deleteMessage(sessionId: string, messageId: string): Promise<void | boolean | object>;
    syncSessionMessages(sessionId: string): Promise<void | boolean | object>;
    sendEditedMessage(
      text: string,
      sessionId: string,
      queuedAttachments?: QueuedAttachmentSnapshot
    ): Promise<boolean>;
    prepareEditedMessageSend?(
      text: string,
      sessionId: string,
      queuedAttachments?: QueuedAttachmentSnapshot,
      selectedModel?: ResolvedModel,
      selectedAgent?: string,
      messageId?: string,
      onUnconfirmed?: UnconfirmedPromptHandler
    ): (beforeOptimisticPublish?: () => void) => Promise<boolean>;
    stopLoading(): void;
    setError(message: string): void;
  },
  messageId: string,
  text: string,
  options?: {
    allowEmptyText?: boolean;
    queuedAttachments?: QueuedAttachmentSnapshot;
    selectedModel?: ResolvedModel;
    selectedAgent?: string;
    onUnconfirmed?: UnconfirmedPromptHandler;
    onOptimisticPublish?: () => void;
  }
) {
  const sessionId = deps.getActiveSessionId();
  if (!sessionId || (!options?.allowEmptyText && !text.trim())) return false;

  const messages = deps.getMessages();
  const targetIndex = messages.findIndex(
    (entry) => entry.info.role === 'user' && entry.info.id === messageId
  );
  const target = messages[targetIndex];
  if (!target || target.info.role !== 'user' || target.info.sessionID !== sessionId) return false;
  if (target.info.originSessionID) {
    deps.setError('Messages from another session cannot be edited.');
    return false;
  }
  const loadedIds = new Set(messages.map((entry) => entry.info.id));
  const earlier = collectSteeringMessages(
    getSessionHistoryPromptEntries(sessionId).filter((entry) => !loadedIds.has(entry.info.id))
  );
  if (
    target.info.pendingDelivery === 'steer' ||
    target.info.delivery === 'steer' ||
    collectSteeringMessages(messages, earlier).ids.has(messageId)
  ) {
    deps.setError(
      'Sent steering messages cannot be edited. Send another steering message to correct the instruction.'
    );
    return false;
  }

  const messagesToDelete = messages
    .slice(targetIndex)
    .filter((entry) => entry.info.sessionID === sessionId)
    .toReversed();
  const childSessions = getDiscardedTaskSessions(
    messagesToDelete,
    messages,
    deps.getSessions?.() ?? [],
    sessionId,
    deps.getSessionTreeIds
  );
  const selectedModel = options?.selectedModel ?? target.info.model;
  const selectedAgent = options?.selectedAgent ?? target.info.agent;
  const replacementId = createOpenCodeMessageID();
  let sendEditedMessage: (beforeOptimisticPublish?: () => void) => Promise<boolean>;
  try {
    sendEditedMessage = deps.prepareEditedMessageSend
      ? deps.prepareEditedMessageSend(
          text,
          sessionId,
          options?.queuedAttachments,
          selectedModel,
          selectedAgent,
          replacementId,
          options?.onUnconfirmed
        )
      : (beforeOptimisticPublish?: () => void) => {
          beforeOptimisticPublish?.();
          return deps.sendEditedMessage(text, sessionId, options?.queuedAttachments);
        };
  } catch (err) {
    deps.setError(err instanceof Error ? err.message : 'Failed to prepare edited message');
    return false;
  }
  let historyPruned = false;
  const pruneHistory = () => {
    if (historyPruned) return;
    historyPruned = true;
    deps.pruneMessagesFrom?.(sessionId, messageId);
  };
  let releaseDeferredRemovals: (() => void) | undefined;
  let removalsReleased = false;
  const releaseRemovals = () => {
    if (removalsReleased) return;
    removalsReleased = true;
    releaseDeferredRemovals?.();
  };
  let replacementPublished = false;
  let successfulParentDeletions = 0;
  let parentDeletionStarted = false;
  const recycleAttempts: Array<{
    sessionId: string;
    launchMessageId: string;
    confirmed: boolean;
  }> = [];
  const recoverRecycledChildren = async (attempts: typeof recycleAttempts, failures: string[]) => {
    const restoredSessionIds = new Set<string>();
    for (const attempt of attempts.toReversed()) {
      try {
        const restored = await deps.restoreSessionTreeFromRecycleBin?.(attempt.sessionId);
        if (restored === false && attempt.confirmed) {
          throw new Error('restore returned false');
        }
        if (restored === false) continue;
        restoredSessionIds.add(attempt.sessionId);
        for (const restoredSessionId of deps.getSessionTreeIds?.(attempt.sessionId) ?? []) {
          restoredSessionIds.add(restoredSessionId);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unknown restore error';
        failures.push(`restore ${attempt.sessionId}: ${message}`);
      }
    }
    const sessionIdsToSync = [...restoredSessionIds];
    const syncResults = await Promise.allSettled(
      sessionIdsToSync.map((sessionIdToSync) => deps.syncSessionMessages(sessionIdToSync))
    );
    for (const [index, result] of syncResults.entries()) {
      if (result.status === 'fulfilled') continue;
      const message = result.reason instanceof Error ? result.reason.message : 'unknown sync error';
      failures.push(`sync ${sessionIdsToSync[index]}: ${message}`);
    }
  };
  const publishReplacement = () => {
    if (replacementPublished) return;
    replacementPublished = true;
    options?.onOptimisticPublish?.();
    pruneHistory();
    releaseRemovals();
  };
  let finish: (() => void) | undefined;
  try {
    deps.startLoading();
    deps.invalidateMessageSync?.(sessionId);
    // The edit's own interrupt precedes the replacement. A user Stop during
    // the interrupt or history deletion must also cover the replacement.
    const abort = deps.isSessionWorking(sessionId) ? deps.abortSession(sessionId) : undefined;
    finish = beginPrompt(replacementId, sessionId);
    if (abort) await abort;
    if (promptStopped(replacementId)) throw new Error('Edit stopped before sending.');
    if (childSessions.length > 0) {
      if (
        !deps.abortActiveSessionTree ||
        !deps.moveSessionTreeToRecycleBin ||
        !deps.restoreSessionTreeFromRecycleBin
      ) {
        throw new Error('Cannot safely remove child sessions launched by this message');
      }
      for (const childSession of childSessions) {
        await deps.abortActiveSessionTree(childSession.sessionId);
        const attempt = { ...childSession, confirmed: false };
        recycleAttempts.push(attempt);
        await deps.moveSessionTreeToRecycleBin(childSession.sessionId);
        attempt.confirmed = true;
      }
    }
    releaseDeferredRemovals = deps.deferMessageRemovals?.(
      sessionId,
      messagesToDelete.map((message) => message.info.id)
    );
    // Session revert also restores filesystem snapshots; direct history deletion does not.
    for (const message of messagesToDelete) {
      if (promptStopped(replacementId)) throw new Error('Edit stopped before sending.');
      parentDeletionStarted = true;
      await deps.deleteMessage(sessionId, message.info.id);
      successfulParentDeletions += 1;
    }
  } catch (err) {
    finish?.();
    releaseRemovals();
    const recoveryFailures: string[] = [];
    let parentSyncSucceeded = false;
    try {
      await deps.syncSessionMessages(sessionId);
      parentSyncSucceeded = true;
    } catch (syncErr) {
      const message = syncErr instanceof Error ? syncErr.message : 'unknown sync error';
      recoveryFailures.push(`sync ${sessionId}: ${message}`);
    }
    let attemptsToRestore = recycleAttempts;
    if (parentDeletionStarted && successfulParentDeletions > 0 && parentSyncSucceeded) {
      const remainingMessageIds = new Set(
        deps
          .getMessages()
          .filter((entry) => entry.info.sessionID === sessionId)
          .map((entry) => entry.info.id)
      );
      attemptsToRestore = recycleAttempts.filter((attempt) =>
        remainingMessageIds.has(attempt.launchMessageId)
      );
    }
    await recoverRecycledChildren(attemptsToRestore, recoveryFailures);
    const recoveryError =
      recoveryFailures.length > 0
        ? new Error(
            `Rollback failed for recycled child sessions (${recoveryFailures.join('; ')}). Check the recycle bin and reload the affected sessions.`
          )
        : undefined;
    if (deps.getActiveSessionId() === sessionId) {
      deps.stopLoading();
      const editError = err instanceof Error ? err.message : 'Failed to edit message';
      const recoveryMessage =
        recoveryError instanceof Error ? recoveryError.message : 'Rollback failed';
      deps.setError(
        recoveryError ? `${editError}. Rollback also failed: ${recoveryMessage}` : editError
      );
    }
    return false;
  }

  try {
    if (!promptStopped(replacementId) && (await sendEditedMessage(publishReplacement))) {
      releaseRemovals();
      return true;
    }
  } catch (err) {
    if (deps.getActiveSessionId() === sessionId) {
      deps.setError(err instanceof Error ? err.message : 'Failed to send edited message');
    }
  } finally {
    finish();
  }
  pruneHistory();
  releaseRemovals();
  await Promise.allSettled([deps.syncSessionMessages(sessionId)]);
  if (deps.getActiveSessionId() === sessionId) deps.stopLoading();
  return false;
}

function getDiscardedTaskSessions(
  discardedMessages: Array<{ info: Message; parts?: Part[] }>,
  allMessages: Array<{ info: Message; parts?: Part[] }>,
  sessions: Session[],
  parentSessionId: string,
  getSessionTreeIds?: (sessionId: string) => string[]
) {
  const normalizedMessages = allMessages.map((entry) => ({
    info: entry.info,
    parts: entry.parts ?? [],
  }));
  const discardedKeys = new Set(
    discardedMessages.map((entry) => `${entry.info.sessionID}\0${entry.info.id}`)
  );
  const resolved = new Map<string, { sessionId: string; launchMessageId: string }>();

  for (const entry of normalizedMessages) {
    if (!discardedKeys.has(`${entry.info.sessionID}\0${entry.info.id}`)) continue;
    const nextUserCreated = normalizedMessages.find(
      (candidate) =>
        candidate.info.sessionID === entry.info.sessionID &&
        candidate.info.role === 'user' &&
        candidate.info.time.created > entry.info.time.created
    )?.info.time.created;
    for (const part of entry.parts) {
      if (part.type !== 'tool') continue;
      const childSessionId = resolveTaskSessionId(
        part,
        normalizedMessages,
        sessions,
        nextUserCreated
      );
      if (childSessionId && isSessionDescendantOf(childSessionId, parentSessionId, sessions)) {
        resolved.set(childSessionId, {
          sessionId: childSessionId,
          launchMessageId: entry.info.id,
        });
      }
    }
  }

  const branches = [...resolved.values()];
  if (!getSessionTreeIds || branches.length < 2) return branches;
  return branches.filter(
    (branch) =>
      !branches.some(
        (other) =>
          other.sessionId !== branch.sessionId &&
          getSessionTreeIds(other.sessionId).includes(branch.sessionId)
      )
  );
}

function isSessionDescendantOf(sessionId: string, parentSessionId: string, sessions: Session[]) {
  const sessionById = new Map(sessions.map((session) => [session.id, session] as const));
  const visited = new Set<string>();
  let current = sessionById.get(sessionId);
  while (current?.parentID && !visited.has(current.id)) {
    if (current.parentID === parentSessionId) return true;
    visited.add(current.id);
    current = sessionById.get(current.parentID);
  }
  return false;
}

export async function redoSessionWithDependencies(deps: {
  getActiveSessionId(): string | null;
  startLoading(): () => boolean;
  unrevertSession(sessionId: string): Promise<Session>;
  upsertSession(session: Session): void;
  syncSession(sessionId: string): Promise<void | boolean | object>;
  syncSessionMessages(sessionId: string): Promise<void | boolean | object>;
  stopLoading(): void;
  setError(message: string): void;
}) {
  const sessionId = deps.getActiveSessionId();
  if (!sessionId) return;

  const isCurrent = deps.startLoading();
  try {
    const session = await deps.unrevertSession(sessionId);
    deps.upsertSession(session);
    await Promise.all([deps.syncSession(sessionId), deps.syncSessionMessages(sessionId)]);
    if (isCurrent()) deps.stopLoading();
  } catch (err) {
    if (isCurrent()) {
      deps.stopLoading();
      deps.setError(err instanceof Error ? err.message : 'Failed to redo');
    }
  }
}

export async function compactSessionWithDependencies(deps: {
  getActiveSessionId(): string | null;
  clearPendingAbort(sessionId: string): void;
  resolveSelectedModel(): ResolvedModel | null;
  setError(message: string): void;
  setSessionCompacting(sessionId: string, compacting: boolean): void;
  startLoading(): () => boolean;
  compactRemoteSession(
    sessionId: string,
    input: { providerID: string; modelID: string }
  ): Promise<void | boolean | object>;
  syncSession(sessionId: string): Promise<void | boolean | object>;
  syncSessionMessages(sessionId: string): Promise<void | boolean | object>;
  getSession(sessionId: string): Session | undefined;
  stopLoading(): void;
}) {
  const sessionId = deps.getActiveSessionId();
  if (!sessionId) return;

  deps.clearPendingAbort(sessionId);
  const effectiveModel = deps.resolveSelectedModel();
  if (!effectiveModel) {
    deps.setError('Select a model before compacting the session');
    return;
  }

  const isCurrent = deps.startLoading();
  try {
    deps.setSessionCompacting(sessionId, true);
    await deps.compactRemoteSession(sessionId, {
      providerID: effectiveModel.providerID,
      modelID: effectiveModel.modelID,
    });
    await Promise.all([deps.syncSession(sessionId), deps.syncSessionMessages(sessionId)]);
    const compacting = deps.getSession(sessionId)?.time.compacting;
    if (!compacting) {
      deps.setSessionCompacting(sessionId, false);
    }
    if (isCurrent()) deps.stopLoading();
  } catch (err) {
    deps.setSessionCompacting(sessionId, false);
    if (isCurrent()) {
      deps.stopLoading();
      deps.setError(err instanceof Error ? err.message : 'Failed to compact session');
    }
  }
}

type SessionControlDependencies = {
  getActiveSessionId(): string | null;
  sendMessage(prompt: string): Promise<void | boolean | object>;
  getSessionTreeRootId(sessionId: string): string | null;
  getSessionTreeIds(sessionId: string): string[];
  getSelectedAgentForSession(sessionId: string): string | null;
  skipPlanSession(sessionId: string): void;
  getSessionStatus(sessionId: string): SessionStatus | undefined;
  getSessionUsageLimit(sessionId: string): SessionUsageLimitSnapshot;
  markPendingAbortTree(sessionIds: string[]): void;
  setSessionStatusEntry(sessionId: string, status: SessionStatus): void;
  stopLoading(): void;
  abortRemoteSession(sessionId: string, options?: StopOptions): Promise<void | boolean | object>;
  clearPendingAbortTree(sessionIds: string[]): void;
  setSessionUsageLimit(sessionId: string, notice: SessionUsageLimitSnapshot): void;
  logError(context: string, cause: unknown): void;
  getMessages(): Array<{ info: Message; parts?: Part[] }>;
  loadOlderSessionHistoryPage(sessionId: string): Promise<boolean>;
  startLoading(): (scope?: 'latest-start') => boolean;
  revertSession(sessionId: string, messageId: string): Promise<void | boolean | object>;
  syncSession(sessionId: string): Promise<void | boolean | object>;
  syncSessionMessages(sessionId: string): Promise<void | boolean | object>;
  setError(message: string): void;
  isSessionWorking(sessionId: string): boolean;
  sendEditedMessage(
    text: string,
    sessionId: string,
    queuedAttachments?: QueuedAttachmentSnapshot
  ): Promise<boolean>;
  prepareEditedMessageSend?(
    text: string,
    sessionId: string,
    queuedAttachments?: QueuedAttachmentSnapshot,
    selectedModel?: ResolvedModel,
    selectedAgent?: string,
    messageId?: string,
    onUnconfirmed?: UnconfirmedPromptHandler
  ): (beforeOptimisticPublish?: () => void) => Promise<boolean>;
  invalidateMessageSync(sessionId: string): void;
  deferMessageRemovals(sessionId: string, messageIds: string[]): () => void;
  pruneMessagesFrom(sessionId: string, messageId: string): (() => void) | null;
  getSessions(): Session[];
  moveSessionTreeToRecycleBin(sessionId: string): Promise<void>;
  restoreSessionTreeFromRecycleBin(sessionId: string): Promise<void | boolean>;
  deleteMessage(sessionId: string, messageId: string): Promise<void | boolean | object>;
  unrevertSession(sessionId: string): Promise<Session>;
  upsertSession(session: Session): void;
  clearPendingAbort(sessionId: string): void;
  resolveSelectedModel(): ResolvedModel | null;
  setSessionCompacting(sessionId: string, compacting: boolean): void;
  compactRemoteSession(
    sessionId: string,
    input: { providerID: string; modelID: string }
  ): Promise<void | boolean | object>;
  getSession(sessionId: string): Session | undefined;
};

export class SessionControlOperations {
  constructor(private readonly deps: SessionControlDependencies) {}

  readonly reviewSession = async () => {
    return reviewSessionWithDependencies(this.deps);
  };

  readonly abortSession = async (
    sessionId = this.deps.getActiveSessionId(),
    options?: StopOptions
  ) => {
    if (!sessionId) return;
    await abortSessionWithDependencies(this.deps, sessionId, options);
  };

  private readonly abortActiveSessionTree = async (sessionId: string) => {
    const activeSessionIds = this.deps.getSessionTreeIds(sessionId).filter((id) => {
      const status = this.deps.getSessionStatus(id);
      return status?.type === 'busy' || status?.type === 'retry';
    });
    if (activeSessionIds.length === 0) return;

    const previousStatuses = new Map(
      activeSessionIds.map((id) => [id, this.deps.getSessionStatus(id)] as const)
    );
    this.deps.markPendingAbortTree(activeSessionIds);
    for (const id of activeSessionIds) {
      this.deps.setSessionStatusEntry(id, { type: 'idle' });
    }
    try {
      await Promise.all(activeSessionIds.map((id) => this.deps.abortRemoteSession(id)));
    } catch (err) {
      this.deps.clearPendingAbortTree(activeSessionIds);
      for (const id of activeSessionIds) {
        const previousStatus = previousStatuses.get(id);
        if (previousStatus) this.deps.setSessionStatusEntry(id, previousStatus);
      }
      throw err;
    }
  };

  readonly undoSession = async () => {
    await undoSessionWithDependencies(this.deps);
  };

  readonly editMessage = async (
    messageId: string,
    text: string,
    options?: {
      allowEmptyText?: boolean;
      queuedAttachments?: QueuedAttachmentSnapshot;
      selectedModel?: ResolvedModel;
      selectedAgent?: string;
      onUnconfirmed?: UnconfirmedPromptHandler;
      onOptimisticPublish?: () => void;
    }
  ) => {
    return await editMessageWithDependencies(
      {
        ...this.deps,
        abortSession: this.abortSession,
        abortActiveSessionTree: this.abortActiveSessionTree,
      },
      messageId,
      text,
      options
    );
  };

  readonly redoSession = async () => {
    await redoSessionWithDependencies(this.deps);
  };

  readonly compactSession = async () => {
    await compactSessionWithDependencies(this.deps);
  };
}
