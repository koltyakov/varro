import {
  isMissingWorkspaceDirectoryMessage,
  workspaceDirectoryRecoveryMessage,
} from '../../../shared/workspace-directory-error';
import {
  readSessionAgentMetadata,
  readSessionModelMetadata,
} from '../../../shared/session-selection-metadata';
import type { SelectedModel, SessionSelectionOptions } from '../../lib/app-state-types';
import {
  captureSessionStatusSnapshotTime,
  type SessionStatusSnapshotOptions,
} from '../../lib/stores/session-store';
import {
  latestAssistantFinished,
  latestAssistantFinishedBeforeLoading,
} from '../../lib/message-metrics';
import type { MessageSyncOptions } from '../../lib/message-window';
import { isViewAttended } from '../../lib/view-attention';
import type { MessageEntry, Session, SessionStatus } from '../../types';
import type { SessionGoal } from '../../../shared/session-goal';
import {
  STARTUP_GOAL_TIMEOUT_MS,
  STARTUP_PROVIDER_LIMIT_TIMEOUT_MS,
  withStartupDeadline,
} from '../../../shared/startup';

type SessionSelectionDeps = {
  getActiveSessionId(): string | null;
  loadingStartedAt(): number | null;
  setActiveSessionId(id: string): void;
  clearPendingAbort(sessionId: string): void;
  persistActiveSessionId(id: string): void;
  markSessionSeen(id: string): void;
  captureFollowupOpening?(id: string): void;
  clearDraftCurrentDocumentState(): void;
  resetToolCallExpansionState(): void;
  resolvePersistedAgent(id: string): {
    persistedAgent: string | null;
    fallbackAgent: string | null;
  };
  applySelectedAgent(agent: string, id: string): void;
  getSession(id: string): Session | undefined;
  resolveSessionModel(session: Session): SelectedModel | null;
  /** The choice saved with the session. Unlike the persisted model, opening a chat never changes it. */
  resolveSavedModel?(id: string): SelectedModel | null;
  resolvePersistedModel(id: string): SelectedModel | null;
  resolveFallbackModel(): SelectedModel | null;
  applySelectedModel(model: SelectedModel, id: string | null): void;
  getConnectedMcpNames(): string[];
  hasSelectedMcps(sessionId: string): boolean;
  setSelectedMcpsForSession(sessionId: string, names: string[]): void;
  syncSessionMcps(sessionId: string): Promise<void>;
  resetTodoSync(): void;
  prefetchTodosForSession?(sessionId: string, directory?: string): void;
  /** Starts the session goal read shared with the goal row; `undefined` when goals are unsupported. */
  loadSessionGoal?(
    sessionId: string,
    directory: string | undefined,
    signal: AbortSignal
  ): Promise<SessionGoal | null> | undefined;
  /**
   * Reads the selected model's quota when none is known, so a low-quota warning appears with
   * the transcript; `undefined` when the quota is known or no model can be resolved.
   */
  loadProviderLimitForReveal?(): Promise<void> | undefined;
  clearMessages(): void;
  setMessagesLoading?(loading: boolean): void;
  loadSession(
    id: string,
    isCurrent?: () => boolean,
    directory?: string
  ): Promise<{ session: Session; messages: MessageEntry[] }>;
  isCurrentSelectionGeneration(generation: number): boolean;
  upsertSession(session: Session): void;
  setMessagesIncremental(
    messages: MessageEntry[],
    options?: { preserveExtraParts?: boolean }
  ): void;
  syncFailedSessionsFromMessages(messages: MessageEntry[]): void;
  requestMessageListScrollToBottom(): void;
  /** True when the transcript will reopen where the reader left it instead of at the bottom. */
  hasReadingPosition?(sessionId: string): boolean;
  deriveSelectedAgentFromMessages(messages: MessageEntry[]): string | null;
  deriveSelectedModelFromMessages(messages: MessageEntry[]): SelectedModel | null;
  syncTodosForSession(sessionId: string, messages: MessageEntry[]): Promise<void>;
  loadQuestions(): Promise<void>;
  loadSessionStatuses(): Promise<Record<string, SessionStatus>>;
  mergeSessionStatuses(
    statuses: Record<string, SessionStatus>,
    options?: SessionStatusSnapshotOptions
  ): Record<string, SessionStatus> | null;
  getSessionStatus?(sessionId: string): SessionStatus | null | undefined;
  updateUsageLimitState(
    sessionId: string,
    status: SessionStatus | null | undefined,
    messages: MessageEntry[]
  ): void;
  startLoading(): void;
  stopLoading(): void;
  setError(message: string): void;
  removeUnavailableSession?(sessionId: string): void;
  importLegacySession?(sessionId: string, directory: string): void;
};

export type SessionSelectionResult = {
  state: 'loaded' | 'failed' | 'unavailable' | 'superseded';
};

/** Waits for an optional hydration read without letting it fail or prolong the reveal. */
async function waitForReveal(
  read: Promise<object | null | void> | undefined,
  timeoutMs: number,
  phase: string
): Promise<void> {
  if (!read) return;
  await withStartupDeadline(() => read, timeoutMs, phase).catch(() => {});
}

function isV1Session(session: Session | undefined): boolean {
  return Boolean(session && /^v?1(?:\.|$)/i.test(session.version.trim()));
}

export async function selectSessionWithDependencies(
  deps: SessionSelectionDeps,
  generationRef: { next(): number },
  id: string,
  options?: SessionSelectionOptions
): Promise<SessionSelectionResult> {
  const generation = generationRef.next();
  const preserveTranscript =
    options?.preserveTranscript === true && deps.getActiveSessionId() === id;
  let persistedAgent: string | null = null;
  let persistedModel: SelectedModel | null = null;
  if (!preserveTranscript && (options?.markSeen ?? true)) deps.captureFollowupOpening?.(id);
  if (!preserveTranscript) {
    deps.clearDraftCurrentDocumentState();
    deps.resetToolCallExpansionState();
  }
  // The local spinner belongs to the outgoing selection. The destination
  // already has its own tree status while the new snapshot is in flight.
  if (deps.getActiveSessionId() !== id && deps.loadingStartedAt() !== null) deps.stopLoading();
  deps.setActiveSessionId(id);
  deps.clearPendingAbort(id);

  const resolvedAgent = deps.resolvePersistedAgent(id);
  persistedAgent = resolvedAgent.persistedAgent;
  if (resolvedAgent.persistedAgent) {
    deps.applySelectedAgent(resolvedAgent.persistedAgent, id);
  } else if (resolvedAgent.fallbackAgent) {
    deps.applySelectedAgent(resolvedAgent.fallbackAgent, id);
  }

  persistedModel = deps.resolvePersistedModel(id);
  const knownSession = deps.getSession(id);
  // The list row names the model that last ran, which can differ from the choice saved since then.
  const sessionModel =
    deps.resolveSavedModel?.(id) ??
    options?.selectedModel ??
    persistedModel ??
    (knownSession ? deps.resolveSessionModel(knownSession) : null);
  if (sessionModel) {
    deps.applySelectedModel(sessionModel, id);
  } else {
    const fallbackModel = deps.resolveFallbackModel();
    if (fallbackModel) {
      deps.applySelectedModel(fallbackModel, null);
    }
  }

  deps.resetTodoSync();
  if (!preserveTranscript) deps.clearMessages();
  deps.setMessagesLoading?.(true);

  deps.prefetchTodosForSession?.(id, options?.directory);
  // The goal row mounts with the composer and shares this read, so the goal is known
  // before the transcript is revealed instead of shifting it afterwards.
  const goalReadController = new AbortController();
  const goalRead = deps
    .loadSessionGoal?.(
      id,
      options?.directory ?? deps.getSession(id)?.directory,
      goalReadController.signal
    )
    ?.catch(() => {});
  // A waiting question replaces a saved reading position, so it has to be known before the reveal.
  const questionRead = deps.hasReadingPosition?.(id)
    ? deps.loadQuestions().catch(() => {})
    : undefined;
  // Start an unknown quota read for the model chosen so far; it joins provider polling.
  void deps.loadProviderLimitForReveal?.()?.catch(() => {});
  const mcpSync = deps.syncSessionMcps(id).catch(() => {});
  const statusSnapshotStartedAt = captureSessionStatusSnapshotTime();
  const statusSync = deps.loadSessionStatuses().catch(() => null);

  const isCurrentSelection = () =>
    deps.isCurrentSelectionGeneration(generation) && deps.getActiveSessionId() === id;
  const clearMessagesLoadingIfOwned = () => {
    if (deps.isCurrentSelectionGeneration(generation)) {
      deps.setMessagesLoading?.(false);
    }
  };

  let loaded: { session: Session; messages: MessageEntry[] };
  try {
    loaded = await deps.loadSession(id, isCurrentSelection, options?.directory);
  } catch (error) {
    goalReadController.abort();
    if (!isCurrentSelection()) {
      clearMessagesLoadingIfOwned();
      return { state: 'superseded' };
    }
    clearMessagesLoadingIfOwned();
    if (error instanceof Error && isMissingWorkspaceDirectoryMessage(error.message)) {
      const directory = options?.directory ?? deps.getSession(id)?.directory ?? 'unknown location';
      deps.setError(workspaceDirectoryRecoveryMessage(directory));
      return { state: 'unavailable' };
    }
    if (error instanceof Error && /^404\b.*session not found/i.test(error.message)) {
      const legacySession = deps.getSession(id);
      const directory = options?.directory ?? legacySession?.directory;
      deps.removeUnavailableSession?.(id);
      if (directory && isV1Session(legacySession)) {
        deps.importLegacySession?.(id, directory);
        return { state: 'unavailable' };
      }
      deps.setError('This conversation is unavailable on the connected OpenCode server.');
      return { state: 'unavailable' };
    }
    deps.setError(
      error instanceof Error && error.message.startsWith('Conversation moved to ')
        ? error.message
        : 'Failed to load messages'
    );
    return { state: 'failed' };
  }

  if (!isCurrentSelection()) {
    goalReadController.abort();
    clearMessagesLoadingIfOwned();
    return { state: 'superseded' };
  }

  const { session, messages } = loaded;
  deps.upsertSession(session);
  deps.persistActiveSessionId(id);
  const markSeen = options?.markSeen ?? true;
  if (markSeen === 'attended' ? isViewAttended() : markSeen) {
    deps.markSessionSeen(id);
  }
  const todoSync = (() => {
    deps.setMessagesIncremental(messages);
    return deps.syncTodosForSession(id, messages).catch(() => {});
  })();
  deps.syncFailedSessionsFromMessages(messages);

  const inferredAgent = deps.deriveSelectedAgentFromMessages(messages);
  const metadataAgent = readSessionAgentMetadata(session.metadata);
  if (metadataAgent) {
    deps.applySelectedAgent(metadataAgent, id);
  } else if (!persistedAgent && inferredAgent) {
    deps.applySelectedAgent(inferredAgent, id);
  }

  const loadedModel =
    readSessionModelMetadata(session.metadata) ??
    options?.selectedModel ??
    persistedModel ??
    deps.deriveSelectedModelFromMessages(messages) ??
    deps.resolveSessionModel(session);
  if (loadedModel) {
    deps.applySelectedModel(loadedModel, id);
  }

  // These reads started with the transcript load; bound only the extra wait after messages.
  // The loaded model may differ from the one chosen before messages, so ask again: the same
  // model joins the read in flight, and a known quota needs no wait.
  await Promise.all([
    todoSync,
    waitForReveal(questionRead, STARTUP_GOAL_TIMEOUT_MS, 'Question lookup'),
    waitForReveal(goalRead, STARTUP_GOAL_TIMEOUT_MS, 'Session goal lookup'),
    waitForReveal(
      deps.loadProviderLimitForReveal?.(),
      STARTUP_PROVIDER_LIMIT_TIMEOUT_MS,
      'Provider quota lookup'
    ),
  ]);
  // A mounted goal row keeps its own claim on the read if it is still running.
  goalReadController.abort();
  if (!isCurrentSelection()) return { state: 'superseded' };
  clearMessagesLoadingIfOwned();
  if (!preserveTranscript && !deps.hasReadingPosition?.(id)) {
    deps.requestMessageListScrollToBottom();
  }

  const statuses = await statusSync;
  if (!isCurrentSelection()) return { state: 'superseded' };
  if (statuses) {
    const reconciledStatuses = deps.mergeSessionStatuses(statuses, {
      snapshotStartedAt: statusSnapshotStartedAt,
    });
    const status = reconciledStatuses?.[id] ?? deps.getSessionStatus?.(id);
    deps.updateUsageLimitState(id, status, messages);
    const statusType = status?.type;
    if (
      persistedAgent &&
      !metadataAgent &&
      inferredAgent &&
      statusType !== 'idle' &&
      !latestAssistantFinished(messages)
    ) {
      deps.applySelectedAgent(inferredAgent, id);
    }
    if (statusType === 'retry') {
      deps.startLoading();
    } else if (latestAssistantFinished(messages)) {
      deps.stopLoading();
    } else if (statusType === 'busy') {
      deps.startLoading();
    } else {
      deps.stopLoading();
    }
  }

  // Sending still reconciles MCPs before dispatch. Startup can render restored
  // history while this already-started, error-handled reconciliation finishes.
  if (options?.waitForMcpSync !== false) await mcpSync;
  if (!isCurrentSelection()) return { state: 'superseded' };
  await (questionRead ?? deps.loadQuestions().catch(() => {}));
  if (!isCurrentSelection()) return { state: 'superseded' };
  return { state: 'loaded' };
}

export async function syncSessionMessagesWithDependencies(
  deps: {
    getActiveSessionId(): string | null;
    getSessionStatus(sessionId: string): SessionStatus | null | undefined;
    isSessionInActiveTree(sessionId: string): boolean;
    loadingStartedAt(): number | null;
    loadSessionMessages(
      sessionId: string,
      isCurrent?: () => boolean,
      signal?: AbortSignal,
      options?: MessageSyncOptions
    ): Promise<MessageEntry[]>;
    updateUsageLimitState(
      sessionId: string,
      status: SessionStatus | null | undefined,
      messages: MessageEntry[]
    ): void;
    setSessionStatusEntry(sessionId: string, status: SessionStatus): void;
    setSessionMessagesIncremental(
      sessionId: string,
      messages: MessageEntry[],
      options?: { preserveExtraParts?: boolean }
    ): void;
    stopLoading(): void;
    syncFailedSessionsFromMessages(messages: MessageEntry[]): void;
    handoffTodosToMessages(messages: MessageEntry[]): void;
  },
  generationRef: { next(): number; isCurrent(generation: number): boolean },
  sessionId: string,
  signal?: AbortSignal,
  options?: MessageSyncOptions
) {
  const generation = generationRef.next();
  const messages = await deps.loadSessionMessages(
    sessionId,
    () => generationRef.isCurrent(generation),
    signal,
    options
  );
  if (!generationRef.isCurrent(generation)) return;

  const status = deps.getSessionStatus(sessionId);
  deps.updateUsageLimitState(sessionId, status, messages);
  if (sessionId === deps.getActiveSessionId()) {
    const latestFinished = latestAssistantFinishedBeforeLoading(messages, deps.loadingStartedAt());
    deps.setSessionMessagesIncremental(sessionId, messages, {
      preserveExtraParts: !latestFinished,
    });
    if (latestFinished && status?.type !== 'busy' && status?.type !== 'retry') deps.stopLoading();
    deps.syncFailedSessionsFromMessages(messages);
    deps.handoffTodosToMessages(messages);
  } else if (deps.isSessionInActiveTree(sessionId)) {
    const latestFinished = latestAssistantFinished(messages);
    deps.setSessionMessagesIncremental(sessionId, messages, {
      preserveExtraParts: !latestFinished,
    });
    deps.syncFailedSessionsFromMessages(messages);
  } else if (latestAssistantFinished(messages)) {
    deps.syncFailedSessionsFromMessages(messages);
  }
}

export async function syncSessionWithDependencies(
  deps: { loadSession(sessionId: string): Promise<Session>; upsertSession(session: Session): void },
  sessionId: string,
  options?: { shouldApply(): boolean }
) {
  const session = await deps.loadSession(sessionId);
  if (options && !options.shouldApply()) return;
  deps.upsertSession(session);
}
