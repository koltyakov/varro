import { createEffect, createMemo, untrack, type Accessor } from 'solid-js';

import type { MessageEntry } from '../../types';
import { loadOlderSessionPrompts } from '../../hooks/useOpenCode';
import { isDeliveredLocalPrompt } from '../../lib/message-steering';
import {
  getSessionHistoryPromptCursor,
  getSessionMessageWindowStateVersion,
  isSessionMessageWindowResetPending,
} from '../../lib/message-window';
import { state } from '../../lib/state';
import {
  getStickyUserMessagePreview,
  isMessageHiddenBehindStickyPreview,
  ownsStickyPreview,
  STICKY_PREVIEW_MIN_VIEWPORT_HEIGHT_PX,
  shouldShowStickyUserMessagePreview,
  type StickyUserMessagePreview,
} from './sticky-preview';
import {
  calculateVirtualRangeFromMetrics,
  getFirstVisibleMessageIndexFromVirtualMetrics,
  type VisibleRange,
  type VirtualMetrics,
} from './virtualization';
import { isPlanImplementationMessage } from './plan-actions';
import { getFollowupActionTitle } from '../../../shared/followups';
import type { createTurnPreviews } from './turn-previews';
import type { createSegments } from './transcript-segments';

const STICKY_PREVIEW_COLLISION_BUFFER_PX = 8;
const BOUNDARY_PROMPT_LOAD_ATTEMPTS = 3;
interface StickySelectionOptions {
  segments: Pick<ReturnType<typeof createSegments>, 'messageIndexById' | 'subagentSessionIds'>;
  turnPreviews: Pick<
    ReturnType<typeof createTurnPreviews>,
    'olderPromptsOutsideTranscript' | 'steeringMessageIds'
  >;
  readonly containerRef: HTMLDivElement | undefined;
  readonly previousStickyPreviewId: string | null;
  readonly previousStickyPreviewBounds: { top: number; bottom: number } | null;
  widthResizePinnedMessageId: Accessor<string | null>;
  scrollTop: Accessor<number>;
  viewportHeight: Accessor<number>;
  stickyPreviewGeometryVersion: Accessor<number>;
  stickyPreviewScrollTop: Accessor<number>;
  stickyPreviewViewportHeight: Accessor<number>;
  activeSessionWorking: Accessor<boolean>;
  mountedMessageRows: Map<string, HTMLDivElement>;
  messageSnapshots: Accessor<MessageEntry[]>;
  messages: Accessor<MessageEntry[]>;
  scheduleStickyPreviewGeometryRefresh: (options?: { force?: boolean }) => void;
  getVirtualScrollTop: (containerScrollTop: number) => number;
  shouldVirtualize: Accessor<boolean>;
  virtualMetrics: Accessor<VirtualMetrics>;
  visibleRange: Accessor<VisibleRange>;
  userScrollRecentlyActive: () => boolean;
}

export function createStickySelection(host: StickySelectionOptions) {
  const {
    widthResizePinnedMessageId,
    scrollTop,
    viewportHeight,
    stickyPreviewGeometryVersion,
    stickyPreviewScrollTop,
    stickyPreviewViewportHeight,
    activeSessionWorking,
    mountedMessageRows,
    messageSnapshots,
    messages,
    scheduleStickyPreviewGeometryRefresh,
    getVirtualScrollTop,
    shouldVirtualize,
    virtualMetrics,
    visibleRange,
    userScrollRecentlyActive,
  } = host;
  const { messageIndexById, subagentSessionIds } = host.segments;
  const { olderPromptsOutsideTranscript, steeringMessageIds } = host.turnPreviews;

  const stickyPreviewGeometry = createMemo(() => {
    // Sticky state must follow current painted geometry. IntersectionObserver bounds can remain
    // stale while a fully visible prompt moves or an assistant row grows. Geometry changes are
    // explicitly coalesced so row measurement publication does not rerun this DOM pass by itself.
    stickyPreviewGeometryVersion();
    const throttledViewportHeight = stickyPreviewViewportHeight();
    const currentViewportHeight =
      throttledViewportHeight > 0 ? throttledViewportHeight : viewportHeight();
    const currentScrollTop = throttledViewportHeight > 0 ? stickyPreviewScrollTop() : scrollTop();
    if (!host.containerRef || currentViewportHeight < STICKY_PREVIEW_MIN_VIEWPORT_HEIGHT_PX) {
      return null;
    }

    const virtualized = shouldVirtualize();
    // The pinned range already accounts for width compensation. Looking up the
    // corrected scrollTop in the old prefixes can briefly select an earlier prompt.
    const currentVisibleRange = untrack(() =>
      virtualized && !widthResizePinnedMessageId()
        ? (() => {
            const metrics = virtualMetrics();
            return calculateVirtualRangeFromMetrics({
              metrics,
              scrollTop: getVirtualScrollTop(currentScrollTop),
              viewportHeight: currentViewportHeight,
            });
          })()
        : visibleRange()
    );
    const containerRect = host.containerRef.getBoundingClientRect();
    let firstVisibleMessageIndex: number | null = null;
    const visibleMessages = messageSnapshots();
    const mountedStart = virtualized ? currentVisibleRange.start : 0;
    const mountedEnd = virtualized ? currentVisibleRange.end : visibleMessages.length;

    for (let index = mountedStart; index < mountedEnd; index += 1) {
      const row = mountedMessageRows.get(visibleMessages[index]?.info.id ?? '');
      if (!row) continue;
      const rowRect = row.getBoundingClientRect();
      const rowTop = rowRect.top - containerRect.top;
      const rowBottom = rowRect.bottom - containerRect.top;
      if (rowBottom <= 0 || rowTop >= currentViewportHeight) continue;
      firstVisibleMessageIndex =
        index > 0 && rowTop > 0 && isDeliveredLocalPrompt(visibleMessages[index]?.info)
          ? index - 1
          : index;
      break;
    }

    const painted = firstVisibleMessageIndex !== null;
    if (!painted && virtualized) {
      const metrics = untrack(virtualMetrics);
      firstVisibleMessageIndex = getFirstVisibleMessageIndexFromVirtualMetrics({
        metrics,
        scrollTop: getVirtualScrollTop(currentScrollTop),
      });
    }

    return {
      firstVisibleMessageIndex,
      painted,
      virtualized,
      currentVisibleRange,
      containerRect,
      currentViewportHeight,
    };
  });
  const stickyFirstVisibleMessageIndex = createMemo(
    () => stickyPreviewGeometry()?.firstVisibleMessageIndex ?? null
  );
  // Scrolling within a row changes its geometry, not its prompt. Keep prompt parsing reactive
  // to content and history changes without repeating the transcript search on every frame.
  const stickyPreviewSelection = createMemo(() => {
    const firstVisibleMessageIndex = stickyFirstVisibleMessageIndex();
    const visibleMessages = messageSnapshots();
    let preview = getStickyUserMessagePreview(
      visibleMessages,
      firstVisibleMessageIndex,
      subagentSessionIds(),
      steeringMessageIds()
    );
    let usesBoundaryPrompt = false;
    if (
      !preview &&
      firstVisibleMessageIndex !== null &&
      visibleMessages[firstVisibleMessageIndex]
    ) {
      const loadedMessageIds = messageIndexById();
      const boundaryPrompts = (olderPromptsOutsideTranscript() ?? [])
        .filter(
          (entry) => isDeliveredLocalPrompt(entry.info) && !loadedMessageIds.has(entry.info.id)
        )
        .toSorted((left, right) => left.info.time.created - right.info.time.created);
      if (boundaryPrompts.length > 0) {
        const boundaryPreview = getStickyUserMessagePreview(
          [...boundaryPrompts, visibleMessages[firstVisibleMessageIndex]!],
          boundaryPrompts.length,
          subagentSessionIds(),
          steeringMessageIds()
        );
        if (boundaryPreview) {
          preview = { ...boundaryPreview, index: -1 };
          usesBoundaryPrompt = true;
        }
      }
    }
    return preview ? { preview, usesBoundaryPrompt } : null;
  });
  // Opening a chat searches only a little way above its own window. Look further once the reader
  // scrolls up to rows that belong to a turn starting before the prompts found so far.
  let scrolledUpWindow: string | null = null;
  function readerScrolledUp(window: string) {
    const list = host.containerRef;
    if (
      list &&
      userScrollRecentlyActive() &&
      list.scrollHeight - list.clientHeight - list.scrollTop > 1
    )
      scrolledUpWindow = window;
    return scrolledUpWindow === window;
  }
  const boundaryPromptRequest = createMemo(
    () => {
      const sessionId = state.activeSessionId;
      // Metrics alone can name the head while an opening chat is still moving to its tail.
      const index = stickyPreviewGeometry()?.painted ? stickyFirstVisibleMessageIndex() : null;
      if (
        !sessionId ||
        index === null ||
        state.messagesLoading ||
        isSessionMessageWindowResetPending(sessionId)
      )
        return null;
      const cursor = getSessionHistoryPromptCursor(sessionId);
      const entry = messageSnapshots()[index];
      if (!cursor || !entry) return null;

      const selection = stickyPreviewSelection();
      if (selection?.usesBoundaryPrompt) return null;
      const ownerIndex =
        selection?.preview.index ??
        (ownsStickyPreview(entry, subagentSessionIds(), steeringMessageIds()) ? index : -1);
      // Without older rows, steering at the head looks like the start of a turn.
      if (ownerIndex > 0 || (ownerIndex === 0 && olderPromptsOutsideTranscript())) return null;
      const windowVersion = getSessionMessageWindowStateVersion(sessionId);
      if (!readerScrolledUp(`${sessionId}\u0000${windowVersion}`)) return null;
      return { sessionId, cursor, windowVersion };
    },
    {
      equals: (previous, next) =>
        previous === next ||
        (!!previous &&
          !!next &&
          previous.sessionId === next.sessionId &&
          previous.cursor === next.cursor &&
          previous.windowVersion === next.windowVersion),
    }
  );
  createEffect(boundaryPromptRequest, (request) => {
    if (!request) return;
    let current = true;
    void (async () => {
      // A live message can discard a page in flight. Each new cursor starts its own request.
      for (let attempt = 0; attempt < BOUNDARY_PROMPT_LOAD_ATTEMPTS; attempt += 1) {
        if (await untrack(() => loadOlderSessionPrompts(request.sessionId, () => current))) return;
        if (!current || getSessionHistoryPromptCursor(request.sessionId) !== request.cursor) return;
      }
    })();
    return () => {
      current = false;
    };
  });
  const stickyUserMessagePreviewCandidate = createMemo(() => {
    const geometry = stickyPreviewGeometry();
    const selection = stickyPreviewSelection();
    if (!geometry || !selection) return null;
    const { virtualized, currentVisibleRange, containerRect, currentViewportHeight } = geometry;
    const { preview, usesBoundaryPrompt } = selection;

    const previewElement = getStickyUserMessageSourceElement(preview.id);
    const rowRect = previewElement?.getBoundingClientRect();
    const currentPreviewIndex = messageIndexById().get(preview.id) ?? preview.index;
    const nextUserMessageTop = getStickyUserMessageNextUserMessageTop(
      currentPreviewIndex,
      containerRect
    );
    // On an upward handoff the preceding prompt can be selected while the later card
    // still crosses the overlay. Wait for that card to clear the last painted bounds.
    if (
      host.previousStickyPreviewId !== preview.id &&
      host.previousStickyPreviewBounds &&
      nextUserMessageTop !== null &&
      nextUserMessageTop <= host.previousStickyPreviewBounds.bottom
    ) {
      return null;
    }
    const stickyPreviewBounds =
      host.previousStickyPreviewId === preview.id
        ? (getStickyUserMessagePreviewBounds(containerRect) ?? host.previousStickyPreviewBounds)
        : null;
    const shouldShow = shouldShowStickyUserMessagePreview({
      preview,
      shouldVirtualize: virtualized || usesBoundaryPrompt,
      visibleRange: currentVisibleRange,
      rowTop: rowRect ? rowRect.top - containerRect.top : null,
      rowBottom: rowRect ? rowRect.bottom - containerRect.top : null,
      nextUserMessageTop,
      viewportHeight: currentViewportHeight,
      previousPreviewId: host.previousStickyPreviewId,
      stickyPreviewTop: stickyPreviewBounds?.top ?? null,
      stickyPreviewBottom: stickyPreviewBounds?.bottom ?? null,
    });
    // Collision/handoff effects must still run for new painted geometry, even when the
    // selected prompt is unchanged. Only the content lookup is cached.
    return shouldShow ? { ...preview } : null;
  });

  function getStickyUserMessagePreviewBounds(containerRect: DOMRect) {
    if (!host.containerRef) return null;
    // The solid gap and fade paint below the card. Leave room for a row measurement that settles
    // between the scroll event and the next paint so the prompt cannot enter the overlay for a frame.
    const sticky = host.containerRef.querySelector<HTMLElement>(
      '.latest-user-message-sticky-overlay'
    );
    const stickyRect = sticky?.getBoundingClientRect();
    if (!stickyRect) return null;

    return {
      top: stickyRect.top - containerRect.top,
      bottom: stickyRect.bottom - containerRect.top + STICKY_PREVIEW_COLLISION_BUFFER_PX,
    };
  }

  function handleStickyPreviewGeometryChange() {
    scheduleStickyPreviewGeometryRefresh();
  }

  function getStickyUserMessageSourceElement(messageId: string) {
    const row = mountedMessageRows.get(messageId);
    return row?.querySelector<HTMLElement>('.user-message-card') ?? row;
  }

  function getStickyUserMessageNextUserMessageTop(messageIndex: number, containerRect: DOMRect) {
    if (!host.containerRef) return null;
    const currentMessages = messageSnapshots();
    const steeringIds = steeringMessageIds();
    for (let index = messageIndex + 1; index < currentMessages.length; index += 1) {
      const nextMessage = currentMessages[index];
      if (!isDeliveredLocalPrompt(nextMessage?.info)) continue;
      if (steeringIds.has(nextMessage.info.id)) continue;
      if (isPlanImplementationMessage(nextMessage.info, nextMessage.parts)) continue;
      if (getFollowupActionTitle(nextMessage.info, nextMessage.parts) !== null) continue;

      const nextRow = mountedMessageRows.get(nextMessage.info.id);
      if (!nextRow) return null;
      // Inline editing replaces the prompt card but still blocks the preceding sticky preview.
      // Automatic notices and child-session handoffs have neither prompt surface.
      const nextElement = nextRow.querySelector<HTMLElement>(
        '.user-message-card, .inline-edit-composer-slot'
      );
      if (!nextElement) continue;
      const nextRect = nextElement?.getBoundingClientRect();
      if (!nextRect) return null;

      const nextTop = nextRect.top - containerRect.top;
      const nextBottom = nextRect.bottom - containerRect.top;
      if (nextBottom <= 0) continue;

      return nextTop;
    }

    return null;
  }

  function getNextMountedUserMessageTop(messageId: string, containerRect: DOMRect) {
    if (!host.containerRef) return null;
    const steeringIds = steeringMessageIds();
    for (const row of host.containerRef.querySelectorAll<HTMLElement>('.interactive-request')) {
      const rowMessageId = row.dataset.msgId;
      if (rowMessageId === messageId) continue;
      if (rowMessageId && steeringIds.has(rowMessageId)) continue;
      const rowMessageIndex = rowMessageId ? messageIndexById().get(rowMessageId) : undefined;
      const rowMessage = rowMessageIndex === undefined ? undefined : messages()[rowMessageIndex];
      if (rowMessage && !isDeliveredLocalPrompt(rowMessage.info)) continue;
      if (rowMessage && isPlanImplementationMessage(rowMessage.info, rowMessage.parts)) continue;
      if (rowMessage && getFollowupActionTitle(rowMessage.info, rowMessage.parts) !== null)
        continue;
      const source = row.querySelector<HTMLElement>(
        '.user-message-card, .inline-edit-composer-slot'
      );
      if (!source) continue;
      const rect = source.getBoundingClientRect();
      if (rect.bottom <= containerRect.top) continue;
      return rect.top - containerRect.top;
    }
    return null;
  }

  function getStickyUserMessagePreviewHideReason(
    preview: StickyUserMessagePreview | null,
    geometry?: {
      containerRect: DOMRect;
      stickyBounds: { top: number; bottom: number };
    }
  ): 'next-prompt' | 'source' | null {
    if (!host.containerRef || !preview) return null;

    const containerRect = geometry?.containerRect ?? host.containerRef.getBoundingClientRect();
    const stickyBounds = geometry?.stickyBounds ?? getStickyUserMessagePreviewBounds(containerRect);
    if (!stickyBounds) return null;

    const currentPreviewIndex = messageIndexById().get(preview.id) ?? preview.index;
    const nextUserMessageTop =
      getNextMountedUserMessageTop(preview.id, containerRect) ??
      getStickyUserMessageNextUserMessageTop(currentPreviewIndex, containerRect);
    if (
      nextUserMessageTop !== null &&
      nextUserMessageTop !== undefined &&
      nextUserMessageTop <= stickyBounds.bottom
    ) {
      return 'next-prompt';
    }

    const row = getStickyUserMessageSourceElement(preview.id);
    if (!row) return null;

    if (host.containerRef.clientHeight <= 0) return null;

    const rowRect = row.getBoundingClientRect();
    const rowBottom = rowRect.bottom - containerRect.top;
    return isMessageHiddenBehindStickyPreview({
      rowBottom,
      nextUserMessageTop,
      stickyPreviewBottom: stickyBounds.bottom,
    })
      ? null
      : 'source';
  }

  function shouldHideStickyUserMessagePreviewImmediately(
    preview: StickyUserMessagePreview | null,
    geometry?: {
      containerRect: DOMRect;
      stickyBounds: { top: number; bottom: number };
    }
  ) {
    return getStickyUserMessagePreviewHideReason(preview, geometry) !== null;
  }

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function shouldHideStickyUserMessagePreviewAfterLayout(
    ...args: Parameters<typeof shouldHideStickyUserMessagePreviewAfterLayoutNow>
  ) {
    return untrack(() => shouldHideStickyUserMessagePreviewAfterLayoutNow(...args));
  }
  function shouldHideStickyUserMessagePreviewAfterLayoutNow(
    preview: StickyUserMessagePreview | null,
    geometry?: {
      containerRect: DOMRect;
      stickyBounds: { top: number; bottom: number };
    }
  ) {
    const reason = getStickyUserMessagePreviewHideReason(preview, geometry);
    if (reason !== 'source') return reason === 'next-prompt';
    if (preview?.index === 0 && host.containerRef) {
      const source = getStickyUserMessageSourceElement(preview.id);
      if (
        source &&
        source.getBoundingClientRect().top >= host.containerRef.getBoundingClientRect().top
      ) {
        return true;
      }
    }
    return !(activeSessionWorking() && !userScrollRecentlyActive());
  }
  return {
    stickyUserMessagePreviewCandidate,
    getStickyUserMessagePreviewBounds,
    handleStickyPreviewGeometryChange,
    getStickyUserMessageSourceElement,
    getStickyUserMessagePreviewHideReason,
    shouldHideStickyUserMessagePreviewImmediately,
    shouldHideStickyUserMessagePreviewAfterLayout,
  };
}
