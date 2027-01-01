import { createMemo, createSignal, untrack, type Accessor } from 'solid-js';
import { state } from '../../lib/state';
import type { MessageEntry } from '../../types';
import { editingMessage } from '../../lib/message-edit-state';
import {
  calculateVirtualRangeFromMetrics,
  type VisibleRange,
  type VirtualMetrics,
} from './virtualization';
import type { VisibleScrollAnchor } from './anchor-capture';
import type { HistoryLoadingOwner, PendingOlderHistoryAnchor } from './history-loading';
import type { HeldRows } from './selection-hold';
import type { createSegments } from './transcript-segments';

/** Visible rows built per frame above the reader after an older page arrives. */
const PREPEND_ROWS_PER_FRAME = 2;

/** How many visible rows may be built above a message that was already there. */
export type PrependStep = { headId: string; rows: number };

function visibleRangesEqual(previous: VisibleRange, next: VisibleRange) {
  return (
    previous.start === next.start &&
    previous.end === next.end &&
    previous.topPad === next.topPad &&
    previous.bottomPad === next.bottomPad &&
    previous.coreStart === next.coreStart &&
    previous.coreEnd === next.coreEnd &&
    previous.pinnedIndex === next.pinnedIndex &&
    previous.pinnedGapStart === next.pinnedGapStart &&
    previous.pinnedGapEnd === next.pinnedGapEnd &&
    previous.selectedStart === next.selectedStart &&
    previous.selectedEnd === next.selectedEnd
  );
}
interface VirtualWindowOptions {
  segments: Pick<ReturnType<typeof createSegments>, 'messageIndexById'>;
  autoScroll: Accessor<boolean>;
  initialPositioningSessionId: Accessor<string | null>;
  openingRange: Accessor<'buffer' | 'tail' | 'viewport'>;
  /** Saved position a reopening transcript is settling on behind its loading cover. */
  readingAnchor: Accessor<VisibleScrollAnchor | null>;
  readonly directScrollInputEpoch: number;
  readonly touchScrollEpoch: number;
  readonly userScrollOwnershipEpoch: number;
  readonly pinnedToBottom: boolean;
  getCurrentPendingHistoryAnchor: (sessionId: string) => PendingOlderHistoryAnchor | undefined;
  readonly pendingStructuralScrollAnchor: {
    sessionId: string | null;
    ownershipEpoch: number;
    anchor: VisibleScrollAnchor;
  } | null;
  readonly nativeScrollbarActive: boolean;
  readonly widthResizeIncludesFontChange: boolean;
  readonly pendingWidthMeasurementPublish: boolean;
  readonly widthResizeAnchor: VisibleScrollAnchor | null;
  widthResizePinnedMessageId: Accessor<string | null>;
  scrollTop: Accessor<number>;
  fastThumbJump: Accessor<'held' | 'measure' | null>;
  viewportHeight: Accessor<number>;
  loadingOlderHistoryOwners: Accessor<ReadonlyMap<string, HistoryLoadingOwner>>;
  mountedMessageRows: Map<string, HTMLDivElement>;
  messageSnapshots: Accessor<MessageEntry[]>;
  messageIds: Accessor<string[]>;
  messages: Accessor<MessageEntry[]>;
  measuredHeights: Map<string, number>;
  getVirtualScrollTop: (containerScrollTop: number) => number;
  changedLayoutAnchor: Accessor<VisibleScrollAnchor | null>;
  pendingInlineDiffLoads: Set<object>;
  shouldVirtualize: Accessor<boolean>;
  virtualMetrics: Accessor<VirtualMetrics>;
  selectedRows: Accessor<HeldRows | null>;
  heldPrependHeadId: string | undefined;
  knownZeroHeightMessageIds: Accessor<ReadonlySet<string>>;
  forgetDetachedAnchor: () => void;
}

export function createVirtualWindow(host: VirtualWindowOptions) {
  const {
    autoScroll,
    initialPositioningSessionId,
    openingRange,
    readingAnchor,
    getCurrentPendingHistoryAnchor,
    widthResizePinnedMessageId,
    scrollTop,
    fastThumbJump,
    viewportHeight,
    loadingOlderHistoryOwners,
    mountedMessageRows,
    messageSnapshots,
    messageIds,
    messages,
    measuredHeights,
    getVirtualScrollTop,
    changedLayoutAnchor,
    pendingInlineDiffLoads,
    shouldVirtualize,
    virtualMetrics,
    selectedRows,
    knownZeroHeightMessageIds,
  } = host;
  const { messageIndexById } = host.segments;

  // Collapsed tool steps have no height, so the buffer above the reader can cover a whole page.
  // Building all of it with the prepend holds up a touch scroll. Later frames build it in steps.
  const [prependStep, setPrependStep] = createSignal<PrependStep | null>(null);
  let prependIncomplete = false;

  function limitPrependedRows(
    range: VisibleRange,
    ids: readonly string[],
    metrics: VirtualMetrics
  ) {
    const step = prependStep();
    // A held thumb limits its own buffer.
    if (!step || host.nativeScrollbarActive) return range;
    const head = messageIndexById().get(step.headId);
    if (head === undefined || range.start >= head) return range;
    const zeroHeightIds = knownZeroHeightMessageIds();
    let start = head;
    for (let rows = 0; start > range.start && rows < step.rows;) {
      start -= 1;
      if (!zeroHeightIds.has(ids[start]!)) rows += 1;
    }
    // Rows on screen never wait.
    start = Math.min(start, range.coreStart);
    if (start <= range.start) return range;
    prependIncomplete = true;
    return { ...range, start, topPad: metrics.prefix.at(start) ?? 0 };
  }

  /** Call before older messages arrive. The step ends with `finishPrepend`. */
  function beginPrepend(): PrependStep | null {
    // Keep an unfinished step's limit, or its remaining rows mount at once.
    const headId = untrack(() => {
      const start = prependStep() && viewportRange().start;
      return messageIds()[start && prependIncomplete ? start : 0];
    });
    const step = headId === undefined ? null : { headId, rows: 0 };
    setPrependStep(step);
    return step;
  }

  /** Allows the next rows above the ones that are mounted. Returns null once none are left. */
  function advancePrepend(step: PrependStep): PrependStep | null {
    return untrack(() => {
      if (prependStep() !== step) return null;
      const range = visibleRange();
      const headId = messageIds()[range.start];
      if (!prependIncomplete || headId === undefined) return null;
      const next = { headId, rows: PREPEND_ROWS_PER_FRAME };
      setPrependStep(next);
      return next;
    });
  }

  function finishPrepend(step: PrependStep) {
    if (untrack(prependStep) === step) setPrependStep(null);
  }

  let rangeMessageIds: readonly string[] | undefined;
  const viewportRange = createMemo<VisibleRange>(
    (previous) => {
      const msgs = messages();
      const ids = messageIds();
      const sameRows = rangeMessageIds === ids;
      if (host.heldPrependHeadId !== ids[0]) host.heldPrependHeadId = undefined;
      const retainCoveredHead = host.heldPrependHeadId !== undefined;
      rangeMessageIds = ids;
      loadingOlderHistoryOwners();
      prependIncomplete = false;
      const sessionId = state.activeSessionId;
      const pendingAnchor = sessionId ? getCurrentPendingHistoryAnchor(sessionId) : undefined;
      if (
        host.nativeScrollbarActive &&
        pendingAnchor?.owner === 'history' &&
        !pendingAnchor.invalidated &&
        (pendingAnchor.firstMessageId !== msgs[0]?.info.id ||
          (pendingAnchor.anchor &&
            pendingAnchor.anchorIndex !== messageIndexById().get(pendingAnchor.anchor.messageId)))
      ) {
        // A prepend must not restore an old content coordinate against Chromium's held thumb.
        // Yield before pinning/mounting that obsolete viewport, and permanently invalidate this
        // owner so a release in the same update cannot replay its correction afterward.
        pendingAnchor.invalidated = true;
        pendingAnchor.batchNativePrependMounts = true;
        host.heldPrependHeadId = ids[0];
        pendingAnchor.releaseAlignment?.();
        // The prepend can change the painted rows without a scroll event. A later
        // resize must not restore the detached row remembered before the prepend.
        host.forgetDetachedAnchor();
      }
      if (!shouldVirtualize() || msgs.length === 0) {
        return {
          start: 0,
          end: msgs.length,
          topPad: 0,
          bottomPad: 0,
          coreStart: 0,
          coreEnd: msgs.length,
        };
      }
      const metrics = virtualMetrics();
      // Initial follow opens at the tail. Keep its range there as provisional heights become
      // exact; selecting against scrollTop=0 would mount the head before immediately discarding it.
      const positioningAtBottom =
        !!sessionId && initialPositioningSessionId() === sessionId && autoScroll();
      // A width-only reflow pins the DOM to its new bottom before the new row heights are
      // published. Select the tail in the same prefix snapshot as the range, or the
      // new scrollTop can evict overscan rows inside ResizeObserver delivery.
      const resizingAtBottom =
        host.pendingWidthMeasurementPublish &&
        !host.widthResizeIncludesFontChange &&
        autoScroll() &&
        host.pinnedToBottom;
      const viewport = {
        metrics,
        scrollTop:
          positioningAtBottom || resizingAtBottom
            ? Math.max(0, metrics.totalHeight - viewportHeight())
            : getVirtualScrollTop(scrollTop()),
        viewportHeight: viewportHeight(),
      };
      const structuralAnchor =
        host.pendingStructuralScrollAnchor?.sessionId === sessionId &&
        host.pendingStructuralScrollAnchor.ownershipEpoch === host.userScrollOwnershipEpoch
          ? host.pendingStructuralScrollAnchor.anchor
          : null;
      const reading = readingAnchor();
      const readingIndex = reading ? messageIndexById().get(reading.messageId) : undefined;
      const widthAnchorMessageId = widthResizePinnedMessageId();
      const layoutAnchor = changedLayoutAnchor();
      const layoutAnchorMessageId = layoutAnchor?.messageId;
      const editedMessageId = editingMessage()?.messageId;
      const anchorIndex = editedMessageId
        ? messageIndexById().get(editedMessageId)
        : pendingAnchor && !pendingAnchor.invalidated && pendingAnchor.anchor
          ? messageIndexById().get(pendingAnchor.anchor.messageId)
          : readingIndex !== undefined
            ? readingIndex
            : structuralAnchor
              ? messageIndexById().get(structuralAnchor.messageId)
              : widthAnchorMessageId
                ? messageIndexById().get(widthAnchorMessageId)
                : layoutAnchorMessageId
                  ? messageIndexById().get(layoutAnchorMessageId)
                  : undefined;
      // After a prepend the new prefix is ahead of scrollTop. Select the reader's
      // neighbors directly instead of mounting the page head and discarding it
      // when the DOM anchor restores. A held thumb keeps its numeric destination.
      const historyAnchor =
        pendingAnchor?.owner === 'history' &&
        !pendingAnchor.invalidated &&
        pendingAnchor.ownershipEpoch === host.userScrollOwnershipEpoch &&
        pendingAnchor.firstMessageId !== ids[0] &&
        !positioningAtBottom
          ? pendingAnchor.anchor
          : null;
      // Width reflow and partially loaded diffs can instead move scrollTop before
      // their new heights reach the prefix. A reopened transcript has no scrollTop yet.
      const rangeAnchor =
        historyAnchor ??
        reading ??
        (widthAnchorMessageId
          ? host.widthResizeAnchor
          : pendingInlineDiffLoads.size > 0
            ? layoutAnchor
            : null);
      if (rangeAnchor && anchorIndex !== undefined && ids[anchorIndex] === rangeAnchor.messageId) {
        viewport.scrollTop =
          (metrics.prefix.at(anchorIndex) ?? 0) - (rangeAnchor.messageTop ?? rangeAnchor.top);
      }
      const opening =
        positioningAtBottom && anchorIndex === undefined
          ? openingRange()
          : readingIndex !== undefined && openingRange() !== 'buffer'
            ? 'viewport'
            : 'buffer';
      // Keep the snapshot task small. The loader covers this single tail row
      // until its measurement, the rest of the viewport and the buffer settle.
      // A grouped tool can have no row of its own. In that case measure the
      // viewport so the activity owner is mounted on the first pass.
      if (opening === 'tail' && !knownZeroHeightMessageIds().has(ids[msgs.length - 1]!)) {
        const start = msgs.length - 1;
        return {
          start,
          end: msgs.length,
          coreStart: start,
          coreEnd: msgs.length,
          topPad: metrics.prefix.at(start) ?? 0,
          bottomPad: 0,
        };
      }
      const bufferedRange = calculateVirtualRangeFromMetrics({
        ...viewport,
        // Measure the opening viewport before building the normal history
        // buffer. A tall tail can displace that entire buffer on first layout.
        overscan: opening !== 'buffer' ? 0 : undefined,
        retain:
          sameRows &&
          anchorIndex === undefined &&
          host.touchScrollEpoch === host.directScrollInputEpoch
            ? previous
            : undefined,
      });
      // An edited prompt keeps the prepended rows as light placeholders instead.
      const range = editedMessageId
        ? bufferedRange
        : limitPrependedRows(bufferedRange, ids, metrics);
      if (anchorIndex === undefined) {
        const jump = fastThumbJump();
        // A jump can land above the tail while normal overscan already reaches
        // it. Keep the probe compact until the viewport itself needs the tail.
        if (jump && range.coreEnd < msgs.length) {
          const compact = calculateVirtualRangeFromMetrics({ ...viewport, overscan: 1 });
          // Keep the head mounted through a cached prepend. The old head may be
          // replaced on the next task, so do not materialize a full page below it.
          if (range.start === 0) {
            // Short prepended rows consume the lower buffer. Once the new head
            // covers the viewport, don't mount another row just to refill it.
            // The track origin can put physical zero at a negative virtual top.
            if (
              retainCoveredHead &&
              viewport.scrollTop <= 0 &&
              previous?.start === 0 &&
              previous.end >= compact.coreEnd &&
              previous.end < compact.end
            ) {
              const end = previous.end;
              return { ...range, end, bottomPad: metrics.totalHeight - metrics.prefix.at(end)! };
            }
            return { ...range, end: compact.end, bottomPad: compact.bottomPad };
          }
          // Fill a probe gap through any retained overlap. A disjoint probe only
          // needs the corrected viewport, not every row after a tall answer.
          if (jump === 'held')
            return previous?.pinnedGapEnd !== undefined && previous.pinnedGapEnd < previous.end
              ? range
              : compact;
          const zeroHeightIds = knownZeroHeightMessageIds();
          // A single long answer can fill the entire provisional range. Limit the first
          // batch to roughly two characters per pixel of top overscan and viewport. This
          // only orders measurement; source length never enters the height cache.
          let budget = 2 * (viewport.scrollTop + viewport.viewportHeight - range.topPad);
          const snapshots = untrack(messageSnapshots);
          for (let i = range.start; i < compact.end; i++) {
            const id = ids[i]!;
            if (measuredHeights.has(id) || zeroHeightIds.has(id)) continue;
            for (const part of snapshots[i]!.parts) {
              if (part.type === 'text') budget -= part.text.length;
            }
            const end = i + 1;
            if (budget > 0 || end === compact.end) continue;
            // Keep any overlap with the previous viewport mounted. Only skip the
            // unmounted gap between the probe and those rows until the second pass.
            let gapEnd = end;
            while (gapEnd < range.end && !mountedMessageRows.has(ids[gapEnd]!)) gapEnd++;
            if (gapEnd === end) return range;
            return {
              ...range,
              coreStart: Math.min(i, range.coreStart),
              coreEnd: Math.min(end, range.coreEnd),
              pinnedGapStart: end,
              pinnedGapEnd: gapEnd,
            };
          }
          // Probe the same small window on the first traversal as on repeat jumps.
          return compact;
        }
        return range;
      }

      // A prepend can temporarily place the old viewport thousands of provisional pixels away.
      // Keep its real anchor mounted so exact DOM geometry is available before the next paint.
      const start = Math.min(range.start, anchorIndex);
      const end = Math.max(range.end, anchorIndex + 1);
      const pinnedGapStart =
        anchorIndex < range.start
          ? anchorIndex + 1
          : anchorIndex >= range.end
            ? range.end
            : undefined;
      const pinnedGapEnd =
        anchorIndex < range.start
          ? range.start
          : anchorIndex >= range.end
            ? anchorIndex
            : undefined;
      return {
        start,
        end,
        coreStart: range.coreStart,
        coreEnd: range.coreEnd,
        pinnedIndex: anchorIndex,
        pinnedGapStart,
        pinnedGapEnd,
        topPad: metrics.prefix.at(start) ?? 0,
        bottomPad: metrics.totalHeight - (metrics.prefix.at(end) ?? 0),
      };
    },
    { equals: visibleRangesEqual, lazy: true }
  );

  // Kept apart from the viewport range so a released selection leaves no rows behind.
  const visibleRange = createMemo<VisibleRange>(
    () => {
      const range = viewportRange();
      const held = selectedRows();
      if (!held || !shouldVirtualize()) return range;
      const count = messageIds().length;
      const selectedStart = messageIndexById().get(held.first);
      const lastIndex = held.last === null ? count - 1 : messageIndexById().get(held.last);
      if (selectedStart === undefined || lastIndex === undefined) return range;
      const metrics = virtualMetrics();
      const selectedEnd = lastIndex + 1;
      const start = Math.min(range.start, selectedStart);
      const end = Math.max(range.end, selectedEnd);
      // Fill any pinned gap. The rows between the selection and the viewport are the ones
      // a drag extends across next.
      return {
        start,
        end,
        coreStart: range.coreStart,
        coreEnd: range.coreEnd,
        pinnedIndex: range.pinnedIndex,
        selectedStart,
        selectedEnd,
        topPad: metrics.prefix.at(start) ?? 0,
        bottomPad: metrics.totalHeight - (metrics.prefix.at(end) ?? 0),
      };
    },
    { equals: visibleRangesEqual, lazy: true }
  );
  return { visibleRange, beginPrepend, advancePrepend, finishPrepend };
}
