import { createEffect, createMemo, type Accessor } from 'solid-js';
import { state, groupActiveEdits, showThinking } from '../../lib/state';
import {
  isAssistantActivityPart,
  isAssistantActivityPartRunning,
  shouldCompactAssistantActivityPart,
  type AssistantActivityPart,
} from '../../lib/assistant-activity';
import { isAssistantMessage } from '../../lib/message-metrics';
import { shouldShowAssistantPartInline } from '../../lib/part-utils';
import type { MessageEntry } from '../../types';
import { projectAutomaticActionMessage } from '../message/UserMessageContent';
import { collapseLeadingDuplicateFileEvents } from '../../lib/message-event-collapse';
import { getToolCallLookupKey } from '../../lib/tool-call-matching';
import { trackMessageBlockExpansionState } from '../../lib/tool-call-expansion-state';
import { deduplicateFileEdits } from '../message/AssistantMessageContent';
import { sameValues } from './history-segments';
import type { StreamingLayoutProjection } from './row-layout';
import type { createRequests } from './pending-requests';
import type { createSegments } from './transcript-segments';
import type { createResponseStatus } from './response-status';

interface ActivityLayoutOptions {
  segments: Pick<
    ReturnType<typeof createSegments>,
    'tailMessages' | 'mapHistorySegments' | 'mergeHistorySegmentMaps' | 'historySegmentPresentation'
  >;
  responseStatus: Pick<ReturnType<typeof createResponseStatus>, 'trailingAssistantTurn'>;
  requests: Pick<
    ReturnType<typeof createRequests>,
    | 'activeSessionRootId'
    | 'questionRequestsByToolCall'
    | 'permissionRequestsByToolCall'
    | 'awaitingRejection'
  >;
  exitingActivityPartKeys: Accessor<ReadonlySet<string>>;
  activeSessionWorking: Accessor<boolean>;
  getMessageEntryRenderGeometrySignature: (
    message: MessageEntry,
    context: {
      streaming: StreamingLayoutProjection;
      canCompact: (part: AssistantActivityPart) => boolean;
    }
  ) => string;
  preserveActivityExitReserve: () => void;
  previousTrailingFileEventSignatureMap: Accessor<Map<string, string | null>>;
  inlineEditMessageIds: Accessor<ReadonlySet<string>>;
  inlineThinkingMessageIds: Accessor<ReadonlySet<string>>;
}

export function createActivityLayout(host: ActivityLayoutOptions) {
  const {
    exitingActivityPartKeys,
    activeSessionWorking,
    getMessageEntryRenderGeometrySignature,
    preserveActivityExitReserve,
    previousTrailingFileEventSignatureMap,
    inlineEditMessageIds,
    inlineThinkingMessageIds,
  } = host;
  const { tailMessages, mapHistorySegments, mergeHistorySegmentMaps, historySegmentPresentation } =
    host.segments;
  const { trailingAssistantTurn } = host.responseStatus;
  const {
    activeSessionRootId,
    questionRequestsByToolCall,
    permissionRequestsByToolCall,
    awaitingRejection,
  } = host.requests;

  const projectCompactActivityMessages = (
    entries: readonly MessageEntry[],
    previousSignatures: ReadonlyMap<string, string | null>
  ) =>
    entries.map((message) =>
      isAssistantMessage(message.info)
        ? {
            info: message.info,
            parts: deduplicateFileEdits(
              collapseLeadingDuplicateFileEvents(
                message.parts,
                previousSignatures.get(message.info.id) ?? null
              )
            ),
          }
        : projectAutomaticActionMessage(message)
    );
  const historyCompactActivityMessages = mapHistorySegments((segment) => {
    const trailingFileEventSignatures = createMemo<ReadonlyMap<string, string | null>>(
      () => {
        const signatures = previousTrailingFileEventSignatureMap();
        const segmentIds = segment.messageIds();
        const restricted = new Map<string, string | null>();
        for (const [messageId, signature] of signatures) {
          if (segmentIds.has(messageId)) restricted.set(messageId, signature);
        }
        return restricted;
      },
      { equals: sameValues }
    );
    return createMemo(() =>
      projectCompactActivityMessages(segment.entries(), trailingFileEventSignatures())
    );
  });
  const tailCompactActivityMessages = createMemo(() =>
    projectCompactActivityMessages(tailMessages(), previousTrailingFileEventSignatureMap())
  );
  const compactActivityMessages = createMemo(() => [
    ...historyCompactActivityMessages.flatMap((segmentMessages) => segmentMessages()),
    ...tailCompactActivityMessages(),
  ]);
  const trailingActivityTurnState = createMemo<{
    sessionId: string | null;
    userMessageId: string | null;
    hasWorked: boolean;
    messageIds: ReadonlySet<string>;
  }>(
    (
      previous = {
        sessionId: null,
        userMessageId: null,
        hasWorked: false,
        messageIds: new Set<string>(),
      }
    ) => {
      const sessionId = state.activeSessionId;
      const turn = trailingAssistantTurn();
      const userMessageId = turn?.userMessageId ?? null;
      const working = activeSessionWorking();
      return {
        sessionId,
        userMessageId,
        hasWorked:
          working ||
          (previous.sessionId === sessionId &&
            previous.userMessageId === userMessageId &&
            previous.hasWorked),
        messageIds: turn?.assistantMessageIds ?? new Set<string>(),
      };
    }
  );
  const activeActivityMessageIds = createMemo<ReadonlySet<string>>(() => {
    if (!activeSessionWorking()) return new Set<string>();
    return trailingActivityTurnState().messageIds;
  });
  const activeToolActivityMessageIds = createMemo<ReadonlySet<string>>(() => {
    const turn = trailingActivityTurnState();
    return activeSessionWorking() || !turn.hasWorked ? turn.messageIds : new Set<string>();
  });
  createEffect(exitingActivityPartKeys, (keys) => {
    if (keys.size === 0) preserveActivityExitReserve();
  });

  // Read the shared state once per segment, not once per tool in each layout pass.
  const createCanCompactActivityPart = (
    keepEditInlineMessageIds: Accessor<ReadonlySet<string>>,
    keepReasoningInlineMessageIds: Accessor<ReadonlySet<string>>
  ) => {
    const predicate = createMemo(() => {
      const edits = keepEditInlineMessageIds();
      const reasoning = keepReasoningInlineMessageIds();
      const groupEdits = groupActiveEdits();
      const questions = questionRequestsByToolCall();
      const permissions = permissionRequestsByToolCall();
      const rootId = activeSessionRootId();
      const checkRequests = !state.messagesLoading && (questions.size > 0 || permissions.size > 0);
      return (part: AssistantActivityPart) => {
        if (!shouldShowAssistantPartInline(part)) return false;
        if (part.type === 'tool' && awaitingRejection(part)) return false;
        if (checkRequests && part.type === 'tool') {
          const key = getToolCallLookupKey(rootId, part.messageID, part.callID);
          if (key && (questions.has(key) || permissions.has(key))) return false;
        }
        return shouldCompactAssistantActivityPart(part, {
          keepEditInline: edits.has(part.messageID),
          keepReasoningInline: reasoning.has(part.messageID),
          groupActiveEdits: groupEdits,
        });
      };
    });
    return predicate;
  };
  const tailCompaction = createCanCompactActivityPart(
    inlineEditMessageIds,
    inlineThinkingMessageIds
  );
  const canCompactActivityPart = (part: AssistantActivityPart) => tailCompaction()(part);
  const historySegmentActivity = mapHistorySegments((segment, index) => {
    const compaction = createCanCompactActivityPart(
      segment.restrictMessages(inlineEditMessageIds),
      segment.restrictMessages(inlineThinkingMessageIds)
    );
    const activity = {
      ...historySegmentPresentation[index]!,
      activeMessageIds: segment.restrictMessages(activeActivityMessageIds),
      canCompact: (part: AssistantActivityPart) => compaction()(part),
    };
    // Compaction can leave completed steps of the active turn in history. Only a running
    // part in that turn needs the presentation queue's per-part membership lookup.
    const hasRunningActivity = createMemo(() => {
      const active = activity.activeMessageIds();
      return (
        active.size > 0 &&
        segment
          .entries()
          .some(
            (entry) =>
              active.has(entry.info.id) &&
              entry.parts.some(
                (part) => isAssistantActivityPart(part) && isAssistantActivityPartRunning(part)
              )
          )
      );
    });
    // Only settled history can skip per-part reads. Keep their reactive inputs subscribed
    // even when the new prefix has no tools, reasoning, or expanded groups.
    const settledPresentation = createMemo(() => {
      trackMessageBlockExpansionState();
      showThinking();
      compaction();
      activity.activeMessageIds();
      const streaming = activity.streaming();
      if (
        hasRunningActivity() ||
        activity.hiddenParts().size ||
        activity.visibleActive().size ||
        activity.retained().size ||
        activity.exiting().size ||
        streaming.partId !== null ||
        streaming.hiddenPartKeys?.size ||
        permissionRequestsByToolCall().size ||
        questionRequestsByToolCall().size
      )
        return null;
      return Symbol();
    });
    return { ...activity, settledPresentation };
  });
  const historyMessageRenderGeometrySignatures = mergeHistorySegmentMaps(
    mapHistorySegments((segment, index) => {
      return createMemo(() => {
        const context = {
          streaming: historySegmentActivity[index]!.streaming(),
          canCompact: historySegmentActivity[index]!.canCompact,
        };
        return new Map(
          segment
            .entries()
            .map((message) => [
              message.info.id,
              getMessageEntryRenderGeometrySignature(message, context),
            ])
        );
      });
    })
  );
  return {
    historyCompactActivityMessages,
    tailCompactActivityMessages,
    compactActivityMessages,
    trailingActivityTurnState,
    activeActivityMessageIds,
    activeToolActivityMessageIds,
    canCompactActivityPart,
    historySegmentActivity,
    historyMessageRenderGeometrySignatures,
  };
}
