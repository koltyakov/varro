import { createEffect, For, Show, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import type { MessageEntry } from '../../types';
import type { VirtualMetrics, VisibleRange } from './virtualization';
import type { MessageBlockBoundary } from './row-layout';
import { MessageRow, getUserMessageSeriesEndId, type MessageRowSharedProps } from './MessageRows';
import { projectAutomaticActionMessage } from '../message/UserMessageContent';

export function VirtualizedContent(
  props: {
    messages: MessageEntry[];
    /** Immutable views of `messages`, in the same order. For range scans only; rows use `messages`. */
    messageSnapshots: readonly MessageEntry[];
    visibleRange?: Partial<VisibleRange>;
    virtualMetrics?: VirtualMetrics;
    renderEmptyMessageIds?: ReadonlySet<string>;
    messageBlockBoundaryMap?: ReadonlyMap<string, MessageBlockBoundary>;
    forceVirtualContent?: (messageId: string) => boolean;
    canReleaseVirtualPlaceholders?: () => boolean;
    outerListVirtualized?: boolean;
  } & MessageRowSharedProps
) {
  const visibleRange = createMemo<VisibleRange>(() => ({
    start: props.visibleRange?.start ?? 0,
    end: props.visibleRange?.end ?? props.messages.length,
    topPad: props.visibleRange?.topPad ?? 0,
    bottomPad: props.visibleRange?.bottomPad ?? 0,
    coreStart: props.visibleRange?.coreStart ?? 0,
    coreEnd: props.visibleRange?.coreEnd ?? props.messages.length,
    pinnedIndex: props.visibleRange?.pinnedIndex,
    pinnedGapStart: props.visibleRange?.pinnedGapStart,
    pinnedGapEnd: props.visibleRange?.pinnedGapEnd,
    selectedStart: props.visibleRange?.selectedStart,
    selectedEnd: props.visibleRange?.selectedEnd,
  }));
  const mountedStart = createMemo(() => visibleRange().start);
  const mountedEnd = createMemo(() => visibleRange().end);
  const coreStart = createMemo(() => visibleRange().coreStart);
  const coreEnd = createMemo(() => visibleRange().coreEnd);
  const pinnedIndex = createMemo(() => visibleRange().pinnedIndex);
  const pinnedGapStart = createMemo(() => visibleRange().pinnedGapStart);
  const pinnedGapEnd = createMemo(() => visibleRange().pinnedGapEnd);
  const selectedStart = createMemo(() => visibleRange().selectedStart ?? 0);
  const selectedEnd = createMemo(() => visibleRange().selectedEnd ?? 0);
  const hasPinnedGap = createMemo(
    () =>
      pinnedGapStart() !== undefined &&
      pinnedGapEnd() !== undefined &&
      pinnedGapStart()! < pinnedGapEnd()!
  );
  type PinnedSegment =
    | { type: 'gap'; start: number; end: number }
    | { type: 'message'; index: number; messageId: string };
  type MessageRenderItem = { type: 'message'; messageId: string };
  type RenderItem = { type: 'gap'; start: number; end: number } | MessageRenderItem;
  const messageRenderItems = new Map<string, MessageRenderItem>();
  const getMessageRenderItem = (messageId: string) => {
    let item = messageRenderItems.get(messageId);
    if (!item) {
      item = { type: 'message', messageId };
      messageRenderItems.set(messageId, item);
    }
    return item;
  };
  const pinnedActivityGroupKeys = createMemo(() => {
    const keys = new Set<string>();
    if (!hasPinnedGap()) return keys;
    const range = visibleRange();
    // Only groups connected to real viewport/anchor rows can require content inside the inert gap.
    // Map membership alone includes unrelated completed activity throughout the entire history.
    const segments: readonly (readonly [number, number])[] = [
      [range.start, pinnedGapStart()!],
      [pinnedGapEnd()!, range.end],
    ];
    for (const [start, end] of segments) {
      for (let index = start; index < end; index += 1) {
        const messageId = props.messages[index]?.info.id;
        if (!messageId) continue;
        for (const group of props.assistantActivityGroupMap?.get(messageId) ?? []) {
          keys.add(group.key);
        }
      }
    }
    return keys;
  });
  const needsPinnedActivityContent = (messageId: string) =>
    props.assistantActivityGroupMap
      ?.get(messageId)
      ?.some((group) => pinnedActivityGroupKeys().has(group.key)) ?? false;
  // Keep live rows mounted through the activity debounce. Collapsed history still
  // participates in grouping and absolute geometry without mounting every member.
  // Takes a snapshot: a scan of canonical records subscribes to several fields of every row in range.
  const canOmitRow = (message: MessageEntry, index: number) => {
    const { info } = message;
    if (!props.outerListVirtualized || !props.renderEmptyMessageIds?.has(info.id)) return false;
    const groups = props.assistantActivityGroupMap?.get(info.id);
    // Only automatic actions join activity groups from user records. They have no
    // assistant completion timestamp, but their collapsed non-owner rows are empty too.
    if (info.role === 'user' ? !groups?.length : info.time.completed === undefined) return false;
    return (
      index !== pinnedIndex() &&
      !props.forceVirtualContent?.(info.id) &&
      !groups?.some((group) => group.ownerMessageId === info.id)
    );
  };
  const pinnedSegments = createMemo<PinnedSegment[]>(() => {
    if (!hasPinnedGap()) return [];
    const start = pinnedGapStart()!;
    const end = pinnedGapEnd()!;
    const segments: PinnedSegment[] = [];
    let gapStart = start;
    for (let index = start; index < end; index += 1) {
      const message = props.messageSnapshots[index];
      if (!message || canOmitRow(message, index)) continue;
      const forceContent =
        !!props.forceVirtualContent?.(message.info.id) ||
        needsPinnedActivityContent(message.info.id);
      if (!forceContent) continue;
      if (gapStart < index) segments.push({ type: 'gap', start: gapStart, end: index });
      segments.push({ type: 'message', index, messageId: message.info.id });
      gapStart = index + 1;
    }
    if (gapStart < end) segments.push({ type: 'gap', start: gapStart, end });
    return segments;
  });
  const renderItems = createMemo<RenderItem[]>(() => {
    const items: RenderItem[] = [];
    const appendRows = (start: number, end: number) => {
      for (let index = start; index < end; index++) {
        const message = props.messageSnapshots[index];
        if (message && !canOmitRow(message, index))
          items.push(getMessageRenderItem(message.info.id));
      }
    };
    appendRows(mountedStart(), hasPinnedGap() ? pinnedGapStart()! : mountedEnd());
    if (!hasPinnedGap()) return items;
    for (const segment of pinnedSegments()) {
      if (segment.type === 'gap') {
        items.push({ type: 'gap', start: segment.start, end: segment.end });
      } else {
        items.push(getMessageRenderItem(segment.messageId));
      }
    }
    appendRows(pinnedGapEnd()!, mountedEnd());
    return items;
  });
  const messageIndexes = createMemo(
    () => new Map(props.messages.map((message, index) => [message.info.id, index] as const))
  );
  const previousVisibleIndexes = createMemo(() => {
    const empty = props.renderEmptyMessageIds;
    if (!empty?.size) return undefined;
    let previous = -1;
    return props.messages.map((message, index) => {
      const before = previous;
      if (!empty.has(message.info.id)) previous = index;
      return before;
    });
  });
  // Keep the temporary gap inert through pin removal, then hydrate its bounded remainder when input is idle.
  const retainedPinnedPlaceholderMessageIds = new Set<string>();
  const [retainedPlaceholderVersion, setRetainedPlaceholderVersion] = createSignal(0);
  let releaseRetainedPlaceholdersRaf = 0;
  let releaseRetainedPlaceholdersTimer: ReturnType<typeof setTimeout> | 0 = 0;
  const cancelRetainedPlaceholderRelease = () => {
    if (releaseRetainedPlaceholdersRaf) cancelAnimationFrame(releaseRetainedPlaceholdersRaf);
    if (releaseRetainedPlaceholdersTimer) clearTimeout(releaseRetainedPlaceholdersTimer);
    releaseRetainedPlaceholdersRaf = 0;
    releaseRetainedPlaceholdersTimer = 0;
  };
  const scheduleRetainedPlaceholderRelease = () => {
    if (
      releaseRetainedPlaceholdersRaf ||
      releaseRetainedPlaceholdersTimer ||
      retainedPinnedPlaceholderMessageIds.size === 0
    ) {
      return;
    }
    if (props.canReleaseVirtualPlaceholders && !props.canReleaseVirtualPlaceholders()) {
      releaseRetainedPlaceholdersTimer = setTimeout(() => {
        releaseRetainedPlaceholdersTimer = 0;
        scheduleRetainedPlaceholderRelease();
      }, 50);
      return;
    }
    releaseRetainedPlaceholdersRaf = requestAnimationFrame(() => {
      releaseRetainedPlaceholdersRaf = 0;
      if (props.canReleaseVirtualPlaceholders && !props.canReleaseVirtualPlaceholders()) {
        scheduleRetainedPlaceholderRelease();
        return;
      }
      retainedPinnedPlaceholderMessageIds.clear();
      setRetainedPlaceholderVersion((version) => version + 1);
    });
  };
  createEffect(
    () => ({
      messageIds: props.messages.map((message) => message.info.id),
      // A thumb measurement gap has no pinned anchor. Fill it before paint
      // instead of retaining its placeholders until input is idle.
      segments: pinnedIndex() === undefined ? [] : pinnedSegments(),
    }),
    ({ messageIds, segments }) => {
      const currentMessageIds = new Set(messageIds);
      for (const messageId of messageRenderItems.keys()) {
        if (!currentMessageIds.has(messageId)) messageRenderItems.delete(messageId);
      }
      for (const messageId of retainedPinnedPlaceholderMessageIds) {
        if (!currentMessageIds.has(messageId))
          retainedPinnedPlaceholderMessageIds.delete(messageId);
      }
      if (segments.length > 0) {
        for (const segment of segments) {
          if (segment.type !== 'gap') continue;
          for (let index = segment.start; index < segment.end; index += 1) {
            const messageId = messageIds[index];
            if (messageId) retainedPinnedPlaceholderMessageIds.add(messageId);
          }
        }
        cancelRetainedPlaceholderRelease();
        return;
      }
      // Scheduling checks the current release gate; it does not subscribe this effect to it.
      untrack(scheduleRetainedPlaceholderRelease);
    }
  );
  onCleanup(cancelRetainedPlaceholderRelease);

  const renderMessage = (
    messageId: string,
    initialMessage: MessageEntry,
    absoluteIndex: () => number
  ) => {
    // A row's entry can vanish from props.messages (transcript cleared, message
    // pruned) before <For> disposes the row, while row-internal computations
    // invalidated by the same batch still re-run; serve the last seen entry in
    // that window so nothing dereferences undefined mid-flush.
    let lastMessage = initialMessage;
    // Memoized: dozens of row computations read the entry, and each uncached store read
    // through props.messages adds tracking work on every streamed update.
    const message = createMemo(() => {
      const index = absoluteIndex();
      const current = index >= 0 ? props.messages[index] : undefined;
      if (current?.info.id === messageId) {
        lastMessage = current;
      }
      return lastMessage;
    });
    const isSelected = createMemo(() => {
      const index = absoluteIndex();
      return index >= selectedStart() && index < selectedEnd();
    });
    // Leaving the core rewrites code blocks without colors, which would drop a selection
    // inside them. A selected row keeps the rendering it was selected in.
    const nearViewport = createMemo<boolean>((wasNear) => {
      const index = absoluteIndex();
      return (
        (index >= coreStart() && index < coreEnd()) ||
        index === pinnedIndex() ||
        (!!wasNear && isSelected())
      );
    });
    const virtualHeight = createMemo(() => {
      const metrics = props.virtualMetrics;
      if (!metrics) return undefined;
      const index = absoluteIndex();
      if (index < 0) return undefined;
      return metrics.prefix.at(index + 1)! - metrics.prefix.at(index)!;
    });
    const forceVirtualContent = createMemo(
      () =>
        !!props.forceVirtualContent?.(messageId) ||
        needsPinnedActivityContent(messageId) ||
        isSelected()
    );
    const previousVisibleIndex = createMemo(() => {
      const index = absoluteIndex();
      return previousVisibleIndexes()?.[index] ?? index - 1;
    });
    const presentationRole = createMemo(() => projectAutomaticActionMessage(message()).info.role);
    const previousPresentationRole = createMemo(() => {
      const index = previousVisibleIndex();
      return index < 0
        ? undefined
        : projectAutomaticActionMessage(props.messages[index]!).info.role;
    });
    const followsVisibleAssistantResponse = createMemo(() => {
      const previousIndex = previousVisibleIndex();
      return (
        presentationRole() === 'assistant' &&
        previousIndex >= 0 &&
        previousPresentationRole() === 'assistant'
      );
    });
    const followsVisibleUserRequest = createMemo(() => {
      if (presentationRole() !== 'assistant' || previousPresentationRole() !== 'user') return false;
      const previousId = props.messages[previousVisibleIndex()]!.info.id;
      // Only full prompts and expanded panels need the extra space before a reply.
      return !props.messageBlockBoundaryMap?.get(previousId)?.endsWithCompactAction;
    });
    const followsBorderedBlock = createMemo(() => {
      const previousIndex = previousVisibleIndex();
      if (previousIndex < 0) return false;
      const previousMessageId = props.messages[previousIndex]!.info.id;
      return (
        props.messageBlockBoundaryMap?.get(previousMessageId)?.endsBordered === true &&
        props.messageBlockBoundaryMap?.get(messageId)?.startsBordered === true
      );
    });
    const continuesVisibleActivityGroup = createMemo(() => {
      const previousIndex = previousVisibleIndex();
      if (presentationRole() !== 'assistant' || previousIndex < 0) return false;
      const previousMessage = props.messages[previousIndex]!;
      if (previousPresentationRole() !== 'assistant') return false;
      const currentGroups = props.assistantActivityGroupMap?.get(messageId);
      const previousGroups = props.assistantActivityGroupMap?.get(previousMessage.info.id);
      if (!currentGroups || !previousGroups) return false;
      const previousKeys = new Set(previousGroups.map((group) => group.key));
      return currentGroups.some((group) => previousKeys.has(group.key));
    });
    const virtualPlaceholder = createMemo(() => {
      retainedPlaceholderVersion();
      if (forceVirtualContent()) {
        retainedPinnedPlaceholderMessageIds.delete(messageId);
        return false;
      }
      return retainedPinnedPlaceholderMessageIds.has(messageId);
    });
    return (
      <MessageRow
        presentation={props.presentation}
        msg={message()}
        nearViewport={nearViewport()}
        virtualHeight={virtualHeight()}
        virtualPlaceholder={virtualPlaceholder()}
        renderEmpty={props.renderEmptyMessageIds?.has(messageId)}
        userMessageSeriesEndId={getUserMessageSeriesEndId(props.messages, absoluteIndex())}
        followsVisibleUserRequest={followsVisibleUserRequest()}
        followsVisibleAssistantResponse={followsVisibleAssistantResponse()}
        followsBorderedBlock={followsBorderedBlock()}
        continuesVisibleActivityGroup={continuesVisibleActivityGroup()}
        modelChangeMap={props.modelChangeMap}
        modelChangeAfterSummaryMessageIds={props.modelChangeAfterSummaryMessageIds}
        sessionPauseMap={props.sessionPauseMap}
        promptNumberMap={props.promptNumberMap}
        promptNumberLabels={props.promptNumberLabels}
        steeringMessageIds={props.steeringMessageIds}
        promptGroupFirstMessageIds={props.promptGroupFirstMessageIds}
        messagePromptGroupIds={props.messagePromptGroupIds}
        hoveredTurnId={props.hoveredTurnId}
        onTurnHoverChange={props.onTurnHoverChange}
        onResponseHoverChange={props.onResponseHoverChange}
        showPromptNumbers={props.showPromptNumbers}
        showSentTimestamps={props.showSentTimestamps}
        revealedSentTimestampMessageId={props.revealedSentTimestampMessageId}
        revealedWorkedSummaryPromptMessageId={props.revealedWorkedSummaryPromptMessageId}
        showWorkedSummaryTimes={props.showWorkedSummaryTimes}
        suppressTimestampAnimations={props.suppressTimestampAnimations}
        lastAssistantID={props.lastAssistantID}
        errorActionMessageID={props.errorActionMessageID}
        quotaResetMessageId={props.quotaResetMessageId}
        assistantRetryStates={props.assistantRetryStates}
        previousTrailingFileEventSignatureMap={props.previousTrailingFileEventSignatureMap}
        assistantDialogSummaryMap={props.assistantDialogSummaryMap}
        isFinalAssistantMessage={props.isFinalAssistantMessage}
        assistantActivityGroupMap={props.assistantActivityGroupMap}
        retainedActivityPartKeys={props.retainedActivityPartKeys}
        exitingActivityPartKeys={props.exitingActivityPartKeys}
        visibleActiveActivityPartKeys={props.visibleActiveActivityPartKeys}
        groupedActiveActivityPartKeys={props.groupedActiveActivityPartKeys}
        inlineThinkingMessageIds={props.inlineThinkingMessageIds}
        expandedThinkingMessageIds={props.expandedThinkingMessageIds}
        hasBuildAgent={props.hasBuildAgent}
        latestPlanImplementationMessageId={props.latestPlanImplementationMessageId}
        outerListVirtualized={props.outerListVirtualized}
        claimMessageEntrance={props.claimMessageEntrance}
        claimAssistantItemReveal={props.claimAssistantItemReveal}
        observeMeasuredRow={props.observeMeasuredRow}
        questionRequestForTool={props.questionRequestForTool}
        permissionMatchForTool={props.permissionMatchForTool}
        awaitingRejection={props.awaitingRejection}
        onWorkedSummaryHoverChange={props.onWorkedSummaryHoverChange}
        answerStartJump={props.answerStartJump}
        onUserMessageHoverChange={props.onUserMessageHoverChange}
      />
    );
  };

  return (
    <>
      <Show when={visibleRange().topPad > 0}>
        <div
          class="virtual-spacer virtual-spacer-top"
          style={{ height: `${visibleRange().topPad}px` }}
          aria-hidden="true"
        />
      </Show>
      <For each={renderItems()}>
        {(item) => {
          if (item.type === 'gap') {
            return (
              <div
                class="virtual-spacer virtual-pinned-gap"
                style={{
                  height: `${(props.virtualMetrics?.prefix.at(item.end) ?? 0) - (props.virtualMetrics?.prefix.at(item.start) ?? 0)}px`,
                }}
                aria-hidden="true"
              />
            );
          }

          // The captured entry is only the fallback while a pruned row is being disposed.
          // All live reads in renderMessage use the current ID-to-index map.
          const initialMessage = untrack(() => {
            const index = messageIndexes().get(item.messageId);
            const entry = index === undefined ? undefined : props.messages[index];
            return entry?.info.id === item.messageId ? entry : undefined;
          });
          if (!initialMessage) return null;
          return renderMessage(
            item.messageId,
            initialMessage,
            () => messageIndexes().get(item.messageId) ?? -1
          );
        }}
      </For>
      <Show when={visibleRange().bottomPad > 0}>
        <div
          class="virtual-spacer virtual-spacer-bottom"
          style={{ height: `${visibleRange().bottomPad}px` }}
          aria-hidden="true"
        />
      </Show>
    </>
  );
}
