import { createMemo, type Accessor } from 'solid-js';
import {
  isAbortedAssistantError,
  isPermissionRejectedToolError,
  isQuestionSkippedToolError,
} from '../../../shared/error-classification';
import {
  state,
  hasActiveQuestion,
  hasActivePermission,
  loadingStartedAt,
  messageStructureVersion,
  messageInfoVersion,
  groupActiveEdits,
} from '../../lib/state';
import { isAssistantMessage, isContinuationAssistantFinish } from '../../lib/message-metrics';
import {
  getFinalAssistantTextPartId,
  isPendingEditAwaitingMerge,
  isWorkspaceDirectoryText,
  shouldShowAssistantPartInline,
} from '../../lib/part-utils';
import { isSessionResumeMessage } from '../../../shared/session-pauses';
import type { MessageEntry } from '../../types';
import { hasUserMessageContent, parseUserMessageContent } from '../../lib/user-message-content';
import {
  collapseLeadingDuplicateFileEvents,
  getTrailingFileEventSignature,
} from '../../lib/message-event-collapse';
import type { StreamingPresentation } from './streaming-presentation';
import type { createSessionActivity } from './session-activity';
import type { createSegments } from './transcript-segments';

interface ResponseStatusOptions {
  sessionActivity: Pick<
    ReturnType<typeof createSessionActivity>,
    | 'activeUsageLimit'
    | 'managedChildWorking'
    | 'activeSessionWorking'
    | 'subagentsWorking'
    | 'backgroundWorkPending'
    | 'activePermissionReviewInFlight'
  >;
  segments: Pick<
    ReturnType<typeof createSegments>,
    | 'visibleBlockingStreamingPart'
    | 'visibleRunningInlineFileEdit'
    | 'committedTextBlocksReappear'
    | 'messageIndexById'
  >;
  presentation: StreamingPresentation;
  hasVisibleActivityTrayRows: () => boolean;
  trailingSummaryOwner: Accessor<{ sessionId: string; messageId: string } | null>;
  messageSnapshots: Accessor<MessageEntry[]>;
  messages: Accessor<MessageEntry[]>;
}

export function createResponseStatus(host: ResponseStatusOptions) {
  const {
    presentation,
    hasVisibleActivityTrayRows,
    trailingSummaryOwner,
    messageSnapshots,
    messages,
  } = host;
  const {
    activeUsageLimit,
    managedChildWorking,
    activeSessionWorking,
    subagentsWorking,
    backgroundWorkPending,
    activePermissionReviewInFlight,
  } = host.sessionActivity;
  const {
    visibleBlockingStreamingPart,
    visibleRunningInlineFileEdit,
    committedTextBlocksReappear,
    messageIndexById,
  } = host.segments;

  const hasIncompleteLatestVisibleAssistantReply = createMemo(() => {
    messageInfoVersion();
    const latest = messages().at(-1)?.info;
    return !!latest && isAssistantMessage(latest) && !latest.time.completed && !latest.error;
  });

  const structurallyTrailingFinalResponseCandidateMessageId = createMemo(() => {
    messageStructureVersion();
    messageInfoVersion();

    const entries = messages();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.info.role === 'user') {
        if (
          !isSessionResumeMessage(entry.parts) &&
          !hasUserMessageContent(parseUserMessageContent(entry.parts))
        )
          continue;
        return null;
      }
      if (entry.info.mode === 'subagent') continue;
      if (isContinuationAssistantFinish(entry.info.finish)) return null;
      // A completed failed attempt does not finish the turn while its retry is active.
      if (entry.info.error && entry.info.retry && activeSessionWorking()) return null;

      const finalTextPartId = getFinalAssistantTextPartId(entry.parts, true);
      if (!finalTextPartId) return null;
      const finalTextPartIndex = entry.parts.findIndex((part) => part.id === finalTextPartId);
      const finalTextPart = entry.parts[finalTextPartIndex];
      return finalTextPart?.type === 'text' &&
        !isWorkspaceDirectoryText(finalTextPart.text.trimStart()) &&
        !entry.parts.slice(finalTextPartIndex + 1).some((part) => part.type === 'tool')
        ? entry.info.id
        : null;
    }
    return null;
  });
  const structurallyTrailingFinalResponseMessageId = createMemo(() => {
    const messageId = structurallyTrailingFinalResponseCandidateMessageId();
    if (!messageId) return null;
    const info = messages().find((entry) => entry.info.id === messageId)?.info;
    return info && isAssistantMessage(info) && info.time.completed ? messageId : null;
  });
  const trailingFinalResponseMessageId = createMemo(() => {
    if (state.streamingPartId || state.streamingText.length > 0 || presentation.pending())
      return null;
    return structurallyTrailingFinalResponseMessageId();
  });
  const structurallyTrailingRejectedInteractionMessageId = createMemo(() => {
    messageStructureVersion();
    messageInfoVersion();

    const entries = messages();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.info.role === 'user') return null;
      if (entry.info.mode === 'subagent') continue;
      return entry.info.time.completed &&
        entry.parts.some(
          (part) =>
            part.type === 'tool' &&
            (isPermissionRejectedToolError(part.state) || isQuestionSkippedToolError(part.state))
        )
        ? entry.info.id
        : null;
    }
    return null;
  });
  const structurallyTrailingInterruptedMessageId = createMemo(() => {
    messageStructureVersion();
    messageInfoVersion();

    const entries = messages();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.info.role === 'user') return null;
      if (entry.info.mode === 'subagent') continue;
      return isAbortedAssistantError(entry.info.error) ? entry.info.id : null;
    }
    return null;
  });
  const backgroundResponse = createMemo<{
    sessionId: string | null;
    messageId: string | null;
  } | null>((previous = null) => {
    if (backgroundWorkPending())
      return {
        sessionId: state.activeSessionId,
        messageId: structurallyTrailingFinalResponseCandidateMessageId(),
      };
    return previous?.sessionId === state.activeSessionId && activeSessionWorking()
      ? previous
      : null;
  });
  const waitingForBackground = createMemo(() => {
    if (backgroundWorkPending()) return true;
    const response = backgroundResponse();
    return (
      !!response?.messageId &&
      response.messageId === structurallyTrailingFinalResponseCandidateMessageId()
    );
  });
  const trailingTurnInProgress = createMemo(
    () =>
      activeSessionWorking() ||
      !!state.streamingPartId ||
      state.streamingText.length > 0 ||
      presentation.pending() ||
      waitingForBackground() ||
      subagentsWorking()
  );
  const trailingSummaryMessageId = createMemo(() =>
    trailingTurnInProgress()
      ? null
      : (structurallyTrailingInterruptedMessageId() ??
        structurallyTrailingRejectedInteractionMessageId() ??
        trailingSummaryOwner()?.messageId ??
        trailingFinalResponseMessageId() ??
        null)
  );

  const trailingAssistantTurn = createMemo(() => {
    messageInfoVersion();
    const visibleMessages = messages();
    let userMessageId: string | null = null;

    for (let index = visibleMessages.length - 1; index >= 0; index -= 1) {
      const { info, parts } = visibleMessages[index]!;
      if (info.role === 'user') {
        // Automatic notices and metadata-only arrivals do not start a new turn.
        // Switching away and back would requeue already-visible assistant content.
        if (
          !isSessionResumeMessage(parts) &&
          !hasUserMessageContent(parseUserMessageContent(parts))
        )
          continue;
        userMessageId = info.id;
        break;
      }
      if (info.mode !== 'subagent') {
        userMessageId = info.parentID;
        break;
      }
    }

    if (!userMessageId) return null;

    const assistantMessageIds = new Set<string>();
    let latestIndex = -1;
    for (const [index, entry] of messageSnapshots().entries()) {
      if (
        entry.info.role !== 'assistant' ||
        entry.info.mode === 'subagent' ||
        entry.info.parentID !== userMessageId
      ) {
        continue;
      }
      assistantMessageIds.add(entry.info.id);
      latestIndex = index;
    }

    // Keep the live reply reactive without subscribing to each historical step.
    const latest = visibleMessages[latestIndex]?.info;
    return {
      userMessageId,
      assistantMessageIds,
      latestAssistant: latest?.role === 'assistant' ? latest : null,
    };
  });

  const loadingRowEligible = createMemo(
    () =>
      !!state.activeSessionId &&
      (activeSessionWorking() ||
        activePermissionReviewInFlight() ||
        hasIncompleteLatestVisibleAssistantReply()) &&
      !hasActiveQuestion() &&
      !hasActivePermission() &&
      !activeUsageLimit()
  );

  const waitingForTools = createMemo(() => {
    if (!loadingRowEligible()) return false;
    const turn = trailingAssistantTurn();
    if (!turn) return false;
    const entries = messages();
    const indexes = messageIndexById();
    return [...turn.assistantMessageIds].some((messageId) => {
      const index = indexes.get(messageId);
      if (index === undefined) return false;
      const message = entries[index];
      if (!message || message.info.role !== 'assistant' || message.info.error) return false;
      // Match the rendered projection: a leading call may collapse into the previous message.
      // Grouped edits never merge, so their calls are always shown.
      const merge = !groupActiveEdits();
      const previous = entries[index - 1];
      const parts = collapseLeadingDuplicateFileEvents(
        message.parts,
        merge && previous && isAssistantMessage(previous.info)
          ? getTrailingFileEventSignature(previous.parts)
          : null
      );
      return parts.some(
        (part, partIndex) =>
          part.type === 'tool' &&
          (part.state.status === 'pending' || part.state.status === 'running') &&
          shouldShowAssistantPartInline(part) &&
          !(merge && isPendingEditAwaitingMerge(parts, partIndex))
      );
    });
  });

  const loadingTurnStartedAt = createMemo(() => {
    messageInfoVersion();
    const startedAt = loadingStartedAt();
    if (startedAt !== null) return startedAt;
    const turn = trailingAssistantTurn();
    const index = turn ? messageIndexById().get(turn.userMessageId) : undefined;
    return (
      (index === undefined ? undefined : messages()[index]?.info.time.created) ??
      turn?.latestAssistant?.time.created
    );
  });

  const loadingElapsedStartedAt = createMemo(() => {
    messageInfoVersion();
    const turn = trailingAssistantTurn();
    let completedAt: number | undefined;
    const entries = messageSnapshots();
    const indexes = messageIndexById();
    const recordCompletion = (end: number | undefined) => {
      if (end !== undefined && Number.isFinite(end)) {
        completedAt = Math.max(completedAt ?? end, end);
      }
    };
    for (const messageId of turn?.assistantMessageIds ?? []) {
      const index = indexes.get(messageId);
      const entry = index === undefined ? undefined : entries[index];
      if (!entry || entry.info.role !== 'assistant') continue;
      recordCompletion(entry.info.time.completed);
      for (const part of entry.parts) {
        if (part.type === 'text' || part.type === 'reasoning') {
          recordCompletion(part.time?.end);
        } else if (
          part.type === 'tool' &&
          (part.state.status === 'completed' || part.state.status === 'error')
        ) {
          recordCompletion(part.state.time.end);
        }
      }
    }
    return completedAt ?? loadingTurnStartedAt();
  });

  const shouldShowLoadingRow = createMemo(
    () =>
      loadingRowEligible() &&
      (managedChildWorking() ||
        (!visibleBlockingStreamingPart() &&
          !committedTextBlocksReappear() &&
          !visibleRunningInlineFileEdit() &&
          !hasVisibleActivityTrayRows()))
  );
  return {
    structurallyTrailingFinalResponseCandidateMessageId,
    trailingFinalResponseMessageId,
    waitingForBackground,
    trailingTurnInProgress,
    trailingSummaryMessageId,
    trailingAssistantTurn,
    loadingRowEligible,
    waitingForTools,
    loadingTurnStartedAt,
    loadingElapsedStartedAt,
    shouldShowLoadingRow,
  };
}
