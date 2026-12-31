import { createMemo, untrack, type Accessor } from 'solid-js';
import {
  isSessionAwaitingInput,
  state,
  loadingStartedAt,
  messageStructureVersion,
  messageInfoVersion,
  groupActiveEdits,
} from '../../lib/state';
import {
  isAssistantEditActivityPart,
  shouldCompactAssistantActivityPart,
} from '../../lib/assistant-activity';
import { isAssistantMessage } from '../../lib/message-metrics';
import {
  isPendingEditAwaitingMerge,
  isWorkspaceDirectoryText,
  shouldShowAssistantPartInline,
} from '../../lib/part-utils';
import type { MessageEntry, Part } from '../../types';
import { collapseLeadingFileEventsInOrder } from '../../lib/message-event-collapse';
import { getSubagentSessionIds } from './sticky-preview';
import {
  findStreamingPart,
  getCommittedVisibleTextLastPartKey,
  hasVisibleBlockingStreamingPart,
} from './streaming';
import { hasVisibleRunningToolPart } from './thread-visibility';
import { getLatestPlanImplementationMessageId } from './plan-actions';
import {
  getFrozenSegmentBoundary,
  getHistorySegmentEnd,
  mergeSegmentMaps,
  sameFrozenSegmentBoundary,
  type FrozenSegmentBoundary,
  restrictMessageIds,
  restrictPartKeys,
  restrictStreamingProjection,
  sameEntries,
  sameKeys,
  sameStreamingProjection,
} from './history-segments';
import type { StreamingPresentation } from './streaming-presentation';
import type { StreamingLayoutProjection } from './row-layout';

interface SegmentsOptions {
  presentation: StreamingPresentation;
  retainedActivityPartKeys: Accessor<ReadonlySet<string>>;
  exitingActivityPartKeys: Accessor<ReadonlySet<string>>;
  visibleActiveActivityPartKeys: Accessor<ReadonlySet<string>>;
  loadingRowCommittedTextKey: Accessor<string | null>;
  subagentsWorking: Accessor<boolean>;
  messageSnapshots: Accessor<MessageEntry[]>;
  messageIds: Accessor<string[]>;
  messages: Accessor<MessageEntry[]>;
}

export function createSegments(host: SegmentsOptions) {
  const {
    presentation,
    retainedActivityPartKeys,
    exitingActivityPartKeys,
    visibleActiveActivityPartKeys,
    loadingRowCommittedTextKey,
    subagentsWorking,
    messageSnapshots,
    messageIds,
    messages,
  } = host;

  // Both derive from the same visible thread instead of refiltering the whole transcript.
  const lastAssistantID = createMemo(() => {
    const msgs = messages();
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (isAssistantMessage(msgs[i]!.info)) return msgs[i]!.info.id;
    }
    return null;
  });
  const shouldShowEmptyChat = createMemo(() => {
    if (state.messagesLoading) return false;
    const sessionId = state.activeSessionId;
    if (messages().length > 0) return false;
    if (!sessionId) return true;

    const session = state.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) return false;
    if (state.queuedMessages.some((item) => item.sessionId === sessionId)) return false;
    if (isSessionAwaitingInput(sessionId)) return false;

    const statusType = state.sessionStatus[sessionId]?.type;
    if (statusType === 'busy' || statusType === 'retry') return false;

    return session.time.created === session.time.updated;
  });
  const latestPlanImplementationMessageId = createMemo(() => {
    messageInfoVersion();
    const visibleMessages = messages();
    return untrack(() => getLatestPlanImplementationMessageId(visibleMessages));
  });
  // Settled history before the last user message is derived once and reused while the trailing
  // turn streams. A sticky frozen boundary splits it again, so a new turn only rederives the
  // recent segment. Segment derivations must read their restricted views, not trailing-turn state.
  const historySegmentEnd = createMemo(() => getHistorySegmentEnd(messageSnapshots()));
  const historyMessages = createMemo(() => messages().slice(0, historySegmentEnd()), {
    equals: sameEntries,
  });
  const tailMessages = createMemo(
    () => {
      const snapshots = messageSnapshots();
      const start = historySegmentEnd();
      return messages()
        .slice(start)
        .map((entry, index) => {
          const view = snapshots[start + index]!;
          // Completed steps can use cached scan views. Unfinished steps must retain their
          // canonical identity and fine-grained fields throughout presentation and measurement.
          return view.info.role === 'assistant' && view.info.time.completed ? view : entry;
        });
    },
    { equals: sameEntries }
  );
  // Presentation probes need canonical live parts. A derived snapshot may settle after the
  // structural-version notification and cannot be the authority for an in-flight stream.
  const liveTailMessages = createMemo(() => messages().slice(historySegmentEnd()));
  const errorActionMessageID = createMemo(
    () => tailMessages().findLast((message) => isAssistantMessage(message.info))?.info.id ?? null
  );
  const frozenSegmentBoundary = createMemo<FrozenSegmentBoundary>(
    (previous = { entry: null, index: 0 }) =>
      getFrozenSegmentBoundary(messages(), historySegmentEnd(), previous),
    { equals: sameFrozenSegmentBoundary }
  );
  const createHistorySegment = (range: Accessor<readonly [number, number]>) => {
    const entries = createMemo(() => messageSnapshots().slice(...range()), { equals: sameEntries });
    const segmentIds = createMemo<ReadonlySet<string>>(
      () => new Set(entries().map((message) => message.info.id)),
      { equals: sameKeys }
    );
    // First occurrence wins, matching a forward transcript scan.
    const partsById = createMemo(() => {
      const parts = new Map<string, Part>();
      for (const message of entries()) {
        for (const part of message.parts) if (!parts.has(part.id)) parts.set(part.id, part);
      }
      return parts;
    });
    const partIds = createMemo<ReadonlySet<string>>(() => new Set(partsById().keys()), {
      equals: sameKeys,
    });
    return {
      entries,
      offset: () => range()[0],
      messageIds: segmentIds,
      partsById,
      restrictParts: (keys: Accessor<ReadonlySet<string>>) =>
        createMemo<ReadonlySet<string>>(() => restrictPartKeys(keys(), segmentIds()), {
          equals: sameKeys,
        }),
      restrictMessages: (ids: Accessor<Iterable<string>>) =>
        createMemo<ReadonlySet<string>>(() => restrictMessageIds(ids(), segmentIds()), {
          equals: sameKeys,
        }),
      restrictStreaming: (projection: Accessor<StreamingLayoutProjection>) =>
        createMemo<StreamingLayoutProjection>(
          () => restrictStreamingProjection(projection(), partIds(), segmentIds()),
          { equals: sameStreamingProjection }
        ),
    };
  };
  type HistorySegment = ReturnType<typeof createHistorySegment>;
  // Frozen history first, then recent history; each continues from the one before it.
  const historySegments: readonly HistorySegment[] = [
    createHistorySegment(() => [0, frozenSegmentBoundary().index]),
    createHistorySegment(() => [frozenSegmentBoundary().index, historySegmentEnd()]),
  ];
  const mapHistorySegments = <T>(derive: (segment: HistorySegment, index: number) => T) =>
    historySegments.map(derive);
  /** Chains a derivation through the segments, each seeded by the previous segment's result. */
  const chainHistorySegments = <T>(
    derive: (segment: HistorySegment, previous: Accessor<T> | null) => Accessor<T>
  ) => {
    const results: Accessor<T>[] = [];
    for (const segment of historySegments) {
      results.push(derive(segment, results.at(-1) ?? null));
    }
    return results;
  };
  const mergeHistorySegmentMaps = <T>(maps: readonly Accessor<ReadonlyMap<string, T>>[]) =>
    createMemo(() =>
      maps.reduce<Map<string, T>>((merged, map) => mergeSegmentMaps(merged, map()), new Map())
    );
  const streamingPart = createMemo(() => {
    const streamingPartId = state.streamingPartId;
    messageStructureVersion();
    const historyParts = historySegments.map((segment) => segment.partsById());
    const tail = liveTailMessages();
    return untrack(
      () =>
        (streamingPartId &&
          historyParts
            .map((parts) => parts.get(streamingPartId))
            .find((part) => part !== undefined)) ||
        findStreamingPart(tail, streamingPartId)
    );
  });
  const streamingTextLength = createMemo(() => state.streamingText.length);
  const streamingLayoutProjection = createMemo<StreamingLayoutProjection>(
    () => {
      const partId = state.streamingPartId;
      const text = state.streamingText;
      const projectedText =
        text.trim().length === 0
          ? ''
          : isWorkspaceDirectoryText(text)
            ? '[Working directory:'
            : 'x';
      return {
        partId,
        text: projectedText,
        textByPartId: presentation.textGeometry(),
        hiddenPartKeys: presentation.hiddenParts(),
      };
    },
    {
      equals: (previous, current) =>
        previous.partId === current.partId &&
        previous.text === current.text &&
        previous.textByPartId === current.textByPartId &&
        previous.hiddenPartKeys === current.hiddenPartKeys,
    }
  );
  const historySegmentPresentation = mapHistorySegments((segment) => ({
    visibleActive: segment.restrictParts(visibleActiveActivityPartKeys),
    retained: segment.restrictParts(retainedActivityPartKeys),
    exiting: segment.restrictParts(exitingActivityPartKeys),
    hiddenParts: segment.restrictParts(() => presentation.hiddenParts()),
    streaming: segment.restrictStreaming(streamingLayoutProjection),
  }));
  // Only while it is still the last visible part of the latest, unfinished reply.
  const interruptedStreamingTextPart = createMemo(() => {
    const partId = state.interruptedStreamingPartId;
    if (!partId) return null;
    const { info, parts } = messages().at(-1) ?? {};
    if (!info || info.role !== 'assistant' || info.time.completed !== undefined || info.error)
      return null;
    const lastVisible = parts?.findLast((candidate) => shouldShowAssistantPartInline(candidate));
    return lastVisible?.id === partId ? lastVisible : null;
  });
  const visibleBlockingStreamingPart = createMemo(() => {
    const part = streamingPart();
    // Arriving text groups the preceding tool preview before its first paced chunk paints.
    // Count the queued text as visible so Thinking cannot flash for the frames between them.
    // A part that started empty reads as '' until the queue takes its first delta.
    const streamingText =
      (part && (presentation.textForPart(part) || presentation.targetTextForPart(part))) ||
      state.streamingText;
    if (hasVisibleBlockingStreamingPart(streamingPart(), streamingText)) return true;
    // A history merge ends the live stream, but the reply's text is still arriving.
    return hasVisibleBlockingStreamingPart(interruptedStreamingTextPart(), '');
  });
  // History scans are tracked so they stay current whenever the untracked tail scan runs.
  const historyVisibleRunningToolPart = mapHistorySegments((segment) =>
    createMemo(() => hasVisibleRunningToolPart(segment.entries()))
  );
  const visibleRunningToolPart = createMemo(() => {
    messageStructureVersion();
    const historyRunning = historyVisibleRunningToolPart.map((running) => running());
    const tail = liveTailMessages();
    return untrack(() => historyRunning.some(Boolean) || hasVisibleRunningToolPart(tail));
  });
  // Thinking hands off only to an edit the transcript renders, so scan the same collapsed parts.
  const scanVisibleRunningInlineFileEdit = (
    entries: readonly MessageEntry[],
    initialSignature: string | null,
    keepEditInline: boolean
  ) => {
    const collapsed = collapseLeadingFileEventsInOrder(entries, initialSignature);
    return {
      running: collapsed.parts.some((parts) =>
        parts.some(
          (part, index) =>
            part.type === 'tool' &&
            (part.state.status === 'pending' || part.state.status === 'running') &&
            shouldShowAssistantPartInline(part) &&
            !isPendingEditAwaitingMerge(parts, index) &&
            isAssistantEditActivityPart(part) &&
            !shouldCompactAssistantActivityPart(part, {
              keepEditInline,
              keepReasoningInline: false,
              groupActiveEdits: !keepEditInline,
            })
        )
      ),
      trailingSignature: collapsed.trailingSignature,
    };
  };
  const historyVisibleRunningInlineFileEdit = chainHistorySegments<
    ReturnType<typeof scanVisibleRunningInlineFileEdit>
  >((segment, previous) =>
    createMemo(() =>
      scanVisibleRunningInlineFileEdit(
        segment.entries(),
        previous?.().trailingSignature ?? null,
        !groupActiveEdits()
      )
    )
  );
  const visibleRunningInlineFileEdit = createMemo(() => {
    messageStructureVersion();
    const history = historyVisibleRunningInlineFileEdit.map((scan) => scan());
    const tail = liveTailMessages();
    const keepEditInline = !groupActiveEdits();
    return untrack(
      () =>
        history.some((scan) => scan.running) ||
        scanVisibleRunningInlineFileEdit(
          tail,
          history.at(-1)?.trailingSignature ?? null,
          keepEditInline
        ).running
    );
  });
  const committedTextBlockKey = createMemo(() => {
    messageStructureVersion();
    const currentStreamingPartId = state.streamingPartId;
    const currentLoadingStartedAt = loadingStartedAt();
    const visibleMessages = messages();
    return untrack(() =>
      getCommittedVisibleTextLastPartKey(
        visibleMessages,
        currentStreamingPartId,
        currentLoadingStartedAt
      )
    );
  });
  const committedTextBlocksReappear = createMemo(() => {
    const key = committedTextBlockKey();
    return !subagentsWorking() && key !== null && loadingRowCommittedTextKey() !== key;
  });
  const messageIndexById = createMemo(() => {
    const result = new Map<string, number>();
    for (const [index, id] of messageIds().entries()) result.set(id, index);
    return result;
  });
  const historySubagentSessionIds = mapHistorySegments((segment) =>
    createMemo(() => getSubagentSessionIds(segment.entries()))
  );
  const subagentSessionIds = createMemo<ReadonlySet<string>>(
    () =>
      new Set([
        ...historySubagentSessionIds.flatMap((ids) => [...ids()]),
        ...getSubagentSessionIds(tailMessages()),
      ]),
    { equals: sameKeys }
  );
  return {
    lastAssistantID,
    shouldShowEmptyChat,
    latestPlanImplementationMessageId,
    historyMessages,
    tailMessages,
    errorActionMessageID,
    historySegments,
    mapHistorySegments,
    chainHistorySegments,
    mergeHistorySegmentMaps,
    streamingPart,
    streamingTextLength,
    streamingLayoutProjection,
    historySegmentPresentation,
    visibleBlockingStreamingPart,
    visibleRunningToolPart,
    visibleRunningInlineFileEdit,
    committedTextBlockKey,
    committedTextBlocksReappear,
    messageIndexById,
    subagentSessionIds,
  };
}
