import { type Accessor, type Setter } from 'solid-js';
import { state } from '../../lib/state';
import {
  getSessionHistoryCursor,
  getSessionMessageWindowStateVersion,
  isSessionHistoryLoadFailed,
  isSessionHistoryTruncated,
  markSessionHistoryLoadFailed,
} from '../../lib/message-window';
import { loadOlderSessionHistoryPage } from '../../hooks/useOpenCode';
import type { VisibleScrollAnchor, createAnchorCapture } from './anchor-capture';
import { waitForAnimationFrame } from './scrolling';
import type { createSegments } from './transcript-segments';
import type { PrependStep } from './virtual-range';

const INITIAL_HISTORY_HYDRATION_BATCH_SIZE = 16;
export type HistoryLoadingOwner = { windowVersion: number };
export type PendingOlderHistoryAnchor = {
  anchor: VisibleScrollAnchor | null;
  firstMessageId: string | undefined;
  anchorIndex: number | undefined;
  generation: number;
  invalidated: boolean;
  batchNativePrependMounts?: true;
  owner: 'history' | 'edit';
  previousScrollHeight: number;
  previousScrollTop: number;
  ownershipEpoch: number;
  inputEpoch: number;
  releaseAlignment?: () => void;
  windowVersion: number;
};
interface HistoryLoadingOptions {
  segments: Pick<ReturnType<typeof createSegments>, 'messageIndexById'>;
  anchorCapture: Pick<ReturnType<typeof createAnchorCapture>, 'captureHistoryScrollAnchor'>;
  readonly containerRef: HTMLDivElement | undefined;
  readonly trackRef: HTMLDivElement | undefined;
  readonly directScrollInputEpoch: number;
  readonly userScrollOwnershipEpoch: number;
  readonly activeSessionGeneration: number;
  historyAnchorSettleOwner: { sessionId: string; generation: number; windowVersion: number } | null;
  activeOlderHistoryLoads: Map<
    string,
    { generation: number; windowVersion: number; promise: Promise<void>; initialFill: boolean }
  >;
  pendingOlderHistoryAnchors: Map<string, PendingOlderHistoryAnchor>;
  readonly nativeScrollbarActive: boolean;
  setMeasurementVersion: Setter<number>;
  stickyNavigationOwnsScroll: () => boolean;
  messageIds: Accessor<string[]>;
  measuredHeights: Map<string, number>;
  forcedVirtualContentMessageIds: Set<string>;
  shouldVirtualize: Accessor<boolean>;
  measureVisibleItems: () => void;
  restorePendingHistoryAnchorIfMounted: () => boolean;
  restoreVisibleScrollAnchor: (
    anchor: VisibleScrollAnchor | null,
    options?: {
      useMessageOffsetFallback?: boolean;
      reserveBottomOverflow?: boolean;
      followsMovement?: boolean;
    }
  ) => boolean;
  setPreservedScrollTop: (nextScrollTop: number) => void;
  knownZeroHeightMessageIds: Accessor<ReadonlySet<string>>;
  loadingOlderHistory: (sessionId?: string | null) => boolean;
  setLoadingOlderHistory: (sessionId: string, loading: boolean, owner: HistoryLoadingOwner) => void;
  releasePlaceholders: () => void;
  beginPrepend: () => PrependStep | null;
  advancePrepend: (step: PrependStep) => PrependStep | null;
  finishPrepend: (step: PrependStep) => void;
}

export function createHistoryLoading(host: HistoryLoadingOptions) {
  const {
    activeOlderHistoryLoads,
    pendingOlderHistoryAnchors,
    setMeasurementVersion,
    stickyNavigationOwnsScroll,
    messageIds,
    measuredHeights,
    forcedVirtualContentMessageIds,
    shouldVirtualize,
    measureVisibleItems,
    restorePendingHistoryAnchorIfMounted,
    restoreVisibleScrollAnchor,
    setPreservedScrollTop,
    knownZeroHeightMessageIds,
    loadingOlderHistory,
    setLoadingOlderHistory,
    beginPrepend,
    advancePrepend,
    finishPrepend,
  } = host;
  const { messageIndexById } = host.segments;
  const { captureHistoryScrollAnchor } = host.anchorCapture;

  function handleLoadOlderHistory(options?: {
    requireExactFill?: boolean;
  }): Promise<void> | undefined {
    const sessionId = state.activeSessionId;
    const container = host.containerRef;
    if (!sessionId || !container) return;
    const generation = host.activeSessionGeneration;
    const windowVersion = getSessionMessageWindowStateVersion(sessionId);
    const existing = activeOlderHistoryLoads.get(sessionId);
    if (existing?.generation === generation && existing.windowVersion === windowVersion) {
      return existing.promise;
    }
    if (loadingOlderHistory(sessionId) && (!existing || existing.windowVersion === windowVersion)) {
      return;
    }
    const loadingOwner: HistoryLoadingOwner = { windowVersion };
    // A prefetched page can publish synchronously. Let the native wheel/scroll event finish first,
    // then capture history ownership before the cached page is allowed to mutate the DOM.
    const load = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() =>
      loadOlderHistoryPreservingScroll(
        sessionId,
        generation,
        windowVersion,
        loadingOwner,
        container,
        options?.requireExactFill === true
      )
    );
    const activeLoad = {
      generation,
      windowVersion,
      promise: load,
      initialFill: options?.requireExactFill === true,
    };
    activeOlderHistoryLoads.set(sessionId, activeLoad);
    const clearActiveLoad = () => {
      if (activeOlderHistoryLoads.get(sessionId) === activeLoad) {
        activeOlderHistoryLoads.delete(sessionId);
      }
    };
    void load.then(clearActiveLoad, clearActiveLoad);
    return load;
  }

  /** Builds the rest of the buffer above the reader, a few rows per frame. */
  async function mountPrependedRows(first: PrependStep, isCurrentWindow: () => boolean) {
    let step = first;
    try {
      while (true) {
        await waitForAnimationFrame();
        if (!isCurrentWindow()) return;
        const next = advancePrepend(step);
        if (!next) return;
        step = next;
      }
    } finally {
      finishPrepend(step);
    }
  }

  async function loadOlderHistoryPreservingScroll(
    sessionId: string,
    generation: number,
    windowVersion: number,
    loadingOwner: HistoryLoadingOwner,
    container: HTMLDivElement,
    requireExactFill: boolean
  ): Promise<void> {
    const isCurrentWindow = () =>
      generation === host.activeSessionGeneration &&
      state.activeSessionId === sessionId &&
      getSessionMessageWindowStateVersion(sessionId) === windowVersion;
    if (!isCurrentWindow()) return;
    markSessionHistoryLoadFailed(sessionId, false);
    const anchor = captureHistoryScrollAnchor();
    const pendingAnchor: PendingOlderHistoryAnchor = {
      anchor,
      firstMessageId: messageIds()[0],
      anchorIndex: anchor ? messageIndexById().get(anchor.messageId) : undefined,
      generation,
      invalidated: false,
      owner: 'history' as const,
      previousScrollHeight: container.scrollHeight,
      previousScrollTop: container.scrollTop,
      ownershipEpoch: host.userScrollOwnershipEpoch,
      inputEpoch: host.directScrollInputEpoch,
      windowVersion,
    };
    pendingOlderHistoryAnchors.set(sessionId, pendingAnchor);
    setLoadingOlderHistory(sessionId, true, loadingOwner);
    let settleOwner: typeof host.historyAnchorSettleOwner = null;
    let historyRestoreRafId = 0;
    let prepend: PrependStep | null = null;
    const initialMessageIds = messageIds();
    const historyStructureChanged = () => messageIds() !== initialMessageIds;
    const canAlignHistoryAnchor = () =>
      isCurrentWindow() &&
      pendingOlderHistoryAnchors.get(sessionId) === pendingAnchor &&
      !pendingAnchor.invalidated &&
      host.userScrollOwnershipEpoch === pendingAnchor.ownershipEpoch &&
      (!settleOwner || host.historyAnchorSettleOwner === settleOwner);
    /** Rows of the previous page must not wait for this request, which can be slow. */
    const mountWaitingRows = async () => {
      while (prepend) {
        await waitForAnimationFrame();
        // Only the requested page changes the head. Messages can also arrive at the bottom.
        const loaded = messageIds()[0] !== initialMessageIds[0];
        if (!isCurrentWindow() || loaded || !prepend) return;
        prepend = advancePrepend(prepend) ?? prepend;
      }
    };
    let historyMutationObserver: MutationObserver | null = null;
    let historyAlignmentReleased = false;
    const releaseHistoryAlignment = () => {
      if (historyAlignmentReleased) return;
      historyAlignmentReleased = true;
      if (historyRestoreRafId) {
        cancelAnimationFrame(historyRestoreRafId);
        historyRestoreRafId = 0;
      }
      historyMutationObserver?.disconnect();
      if (pendingAnchor.releaseAlignment === releaseHistoryAlignment) {
        pendingAnchor.releaseAlignment = undefined;
      }
    };
    historyMutationObserver = new MutationObserver(() => {
      if (!canAlignHistoryAnchor()) {
        releaseHistoryAlignment();
        return;
      }
      if (!historyStructureChanged()) return;
      measureVisibleItems();
      restorePendingHistoryAnchorIfMounted();
      // The first mounted row can restore while Solid is still flushing the prepended range.
      // Recheck after that update turn so the complete reconciled geometry is aligned pre-paint.
      queueMicrotask(() => {
        if (canAlignHistoryAnchor()) restorePendingHistoryAnchorIfMounted();
      });
    });
    if (host.trackRef)
      historyMutationObserver.observe(host.trackRef, { childList: true, subtree: true });
    pendingAnchor.releaseAlignment = releaseHistoryAlignment;
    const keepHistoryAnchorAlignedBeforePaint = () => {
      historyRestoreRafId = requestAnimationFrame(() => {
        historyRestoreRafId = 0;
        if (!canAlignHistoryAnchor()) {
          releaseHistoryAlignment();
          return;
        }
        if (historyStructureChanged()) {
          measureVisibleItems();
          restorePendingHistoryAnchorIfMounted();
        }
        keepHistoryAnchorAlignedBeforePaint();
      });
    };
    keepHistoryAnchorAlignedBeforePaint();
    try {
      const exactRowsFillViewport = (ids: readonly string[]) => {
        let exactHeight = 0;
        for (const messageId of ids) {
          exactHeight += measuredHeights.get(messageId) ?? 0;
          if (exactHeight >= container.clientHeight - 1) return true;
        }
        return false;
      };
      const hydrateUntilExactFill = async (ids: readonly string[]) => {
        if (exactRowsFillViewport(ids)) return true;
        const unknownIds = ids.filter(
          (messageId) =>
            !measuredHeights.has(messageId) && !knownZeroHeightMessageIds().has(messageId)
        );
        let forcedIds: string[] = [];
        try {
          for (
            let offset = 0;
            offset < unknownIds.length;
            offset += INITIAL_HISTORY_HYDRATION_BATCH_SIZE
          ) {
            for (const messageId of forcedIds) forcedVirtualContentMessageIds.delete(messageId);
            forcedIds = unknownIds
              .slice(offset, offset + INITIAL_HISTORY_HYDRATION_BATCH_SIZE)
              .filter((messageId) => !forcedVirtualContentMessageIds.has(messageId));
            for (const messageId of forcedIds) forcedVirtualContentMessageIds.add(messageId);
            setMeasurementVersion((version) => version + 1);
            await waitForAnimationFrame();
            if (!isCurrentWindow()) return false;
            measureVisibleItems();
            if (exactRowsFillViewport(ids)) return true;
          }
          return false;
        } finally {
          for (const messageId of forcedIds) forcedVirtualContentMessageIds.delete(messageId);
          if (forcedIds.length > 0) setMeasurementVersion((version) => version + 1);
        }
      };
      let loadedAnyPage = false;
      // An initial fill needs exact heights right away, and nothing is scrolling yet.
      if (!requireExactFill) {
        prepend = beginPrepend();
        void mountWaitingRows();
      }
      let staleRetryCount = 0;
      while (true) {
        if (!isCurrentWindow()) return;
        const cursorBeforeLoad = getSessionHistoryCursor(sessionId);
        const idsBefore = messageIds();
        const loaded = await loadOlderSessionHistoryPage(sessionId, {
          prefetchBoundaryPrompts: !requireExactFill,
        });
        if (!isCurrentWindow()) return;
        if (!loaded) {
          if (
            staleRetryCount >= 2 ||
            getSessionHistoryCursor(sessionId) !== cursorBeforeLoad ||
            !isSessionHistoryTruncated(sessionId) ||
            isSessionHistoryLoadFailed(sessionId)
          ) {
            return;
          }
          staleRetryCount += 1;
          await Promise.resolve();
          continue;
        }

        loadedAnyPage = true;
        staleRetryCount = 0;
        const idsAfter = messageIds();
        const structureChanged =
          idsBefore.length !== idsAfter.length ||
          idsBefore.some((messageId, index) => messageId !== idsAfter[index]);
        if (!isSessionHistoryTruncated(sessionId)) break;
        if (structureChanged && container.scrollHeight > container.clientHeight + 1) {
          if (!requireExactFill) break;
          if (!shouldVirtualize() || (await hydrateUntilExactFill(idsAfter))) break;
        }
      }
      if (!loadedAnyPage) return;
      settleOwner = { sessionId, generation, windowVersion };
      host.historyAnchorSettleOwner = settleOwner;
      const canRestoreAnchor = () =>
        isCurrentWindow() &&
        host.historyAnchorSettleOwner === settleOwner &&
        !!host.containerRef &&
        !host.nativeScrollbarActive &&
        !stickyNavigationOwnsScroll() &&
        pendingOlderHistoryAnchors.get(sessionId) === pendingAnchor &&
        !pendingAnchor.invalidated &&
        host.userScrollOwnershipEpoch === pendingAnchor.ownershipEpoch;
      // The pinned range contains the old viewport. Replace provisional prefix heights and align
      // its stable render item synchronously so the browser never paints the estimated position.
      measureVisibleItems();
      restorePendingHistoryAnchorIfMounted();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await waitForAnimationFrame();
        if (!canRestoreAnchor()) return;
        measureVisibleItems();
        restorePendingHistoryAnchorIfMounted();
      }
      if (!canRestoreAnchor()) return;
      const currentContainer = host.containerRef;
      if (!currentContainer) return;
      const anchorOptions = { useMessageOffsetFallback: true, followsMovement: true };
      if (!restoreVisibleScrollAnchor(pendingAnchor.anchor, anchorOptions)) {
        const heightDelta = currentContainer.scrollHeight - pendingAnchor.previousScrollHeight;
        setPreservedScrollTop(pendingAnchor.previousScrollTop + Math.max(0, heightDelta));
      }
    } finally {
      // Outlives this load: the reader can keep scrolling, or reach the next page.
      const remaining = prepend;
      prepend = null;
      if (remaining) void mountPrependedRows(remaining, isCurrentWindow);
      releaseHistoryAlignment();
      if (
        settleOwner &&
        host.historyAnchorSettleOwner === settleOwner &&
        host.userScrollOwnershipEpoch === pendingAnchor.ownershipEpoch &&
        host.directScrollInputEpoch === pendingAnchor.inputEpoch &&
        !pendingAnchor.invalidated
      ) {
        host.releasePlaceholders();
      }
      if (settleOwner && host.historyAnchorSettleOwner === settleOwner) {
        host.historyAnchorSettleOwner = null;
      }
      if (pendingOlderHistoryAnchors.get(sessionId) === pendingAnchor) {
        pendingOlderHistoryAnchors.delete(sessionId);
      }
      setLoadingOlderHistory(sessionId, false, loadingOwner);
    }
  }
  return { handleLoadOlderHistory };
}
