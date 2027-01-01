import { type Accessor } from 'solid-js';
import type { MessageEntry } from '../../types';
import {
  getFirstVisibleMessageIndexFromVirtualMetrics,
  type VisibleRange,
  type VirtualMetrics,
} from './virtualization';
import { recoverScrollAnchorDescendant } from './scrolling';
import { getThinkingLayoutSignatures } from './row-layout';
import type { createSegments } from './transcript-segments';

export const WIDTH_RESIZE_ANCHOR_INSET_PX = 20;

export function canWidthResizeOwnAnchor(owners: {
  bottomFollow: boolean;
  diffFocus: boolean;
  editing: boolean;
  expansion: boolean;
  history: boolean;
  stickyNavigation: boolean;
  structuralReconciliation: boolean;
}): boolean {
  return !Object.values(owners).some(Boolean);
}

export type VisibleScrollAnchor = {
  messageId: string;
  top: number;
  topPad: number;
  messageTop?: number;
  activityGroupKey?: string;
  renderKey?: string;
  element?: HTMLElement;
  elementTag?: string;
  elementOrdinal?: number;
  elementText?: string;
  diffHideDeficitEpoch?: number;
};

type PaintedScrollAnchorSelection = {
  candidate: { element: HTMLElement; renderItem: HTMLElement | null; rect: DOMRect } | null;
};
interface AnchorCaptureOptions {
  segments: Pick<ReturnType<typeof createSegments>, 'messageIndexById'>;
  readonly containerRef: HTMLDivElement | undefined;
  readonly directScrollInputEpoch: number;
  readonly thinkingReadingAnchor: { anchor: VisibleScrollAnchor; inputEpoch: number } | null;
  observedVisibleMessageBounds: Map<string, { top: number; bottom: number }>;
  mountedMessageRows: Map<string, HTMLDivElement>;
  messageIds: Accessor<string[]>;
  messages: Accessor<MessageEntry[]>;
  readonly lastVirtualContentOrigin: number;
  getVirtualScrollTop: (containerScrollTop: number) => number;
  getContainerScrollTopForVirtualOffset: (offset: number) => number;
  shouldVirtualize: Accessor<boolean>;
  virtualMetrics: Accessor<VirtualMetrics>;
  visibleRange: Accessor<VisibleRange>;
  getMessageJumpTopInset: () => number;
}

export function createAnchorCapture(host: AnchorCaptureOptions) {
  const {
    observedVisibleMessageBounds,
    mountedMessageRows,
    messageIds,
    messages,
    getVirtualScrollTop,
    getContainerScrollTopForVirtualOffset,
    shouldVirtualize,
    virtualMetrics,
    visibleRange,
    getMessageJumpTopInset,
  } = host;
  const { messageIndexById } = host.segments;

  function captureMountedVisibleScrollAnchorWithTopPad(
    topPad: number,
    preferStableRenderItem = false,
    options?: {
      maxRenderItemTopClip?: number;
      restrictToFirstVisibleRow?: boolean;
      skipThinkingRenderItems?: boolean;
    }
  ) {
    if (!host.containerRef) return null;

    const containerRect = host.containerRef.getBoundingClientRect();
    let firstVisibleRow: VisibleScrollAnchor | null = null;
    for (const row of host.containerRef.querySelectorAll<HTMLElement>('[data-msg-id]')) {
      const rect = row.getBoundingClientRect();
      if (rect.top >= containerRect.bottom) break;
      if (rect.bottom <= containerRect.top) continue;
      const messageId = row.dataset.msgId;
      if (!messageId) continue;
      const rowAnchor = {
        messageId,
        top: rect.top - containerRect.top,
        topPad,
      };
      if (row.classList.contains('interactive-request')) return rowAnchor;
      if (!preferStableRenderItem) return rowAnchor;
      firstVisibleRow ??= rowAnchor;

      // Compact activity summaries can move to an older owner after a prepend. Follow their
      // preserved group identity across rows; otherwise prefer stable transcript content.
      for (const element of row.querySelectorAll<HTMLElement>('[data-assistant-render-key]')) {
        if (options?.skipThinkingRenderItems && element.querySelector('.chat-thinking-box')) {
          continue;
        }
        const renderKey = element.dataset.assistantRenderKey;
        if (!renderKey || element.getClientRects().length === 0) continue;
        const elementRect = element.getBoundingClientRect();
        if (
          elementRect.bottom <= containerRect.top ||
          elementRect.top >= containerRect.bottom ||
          elementRect.height <= 0 ||
          elementRect.top <
            containerRect.top - (options?.maxRenderItemTopClip ?? Number.POSITIVE_INFINITY)
        ) {
          continue;
        }
        const activityGroupKey = element.dataset.assistantActivityGroupKey;
        if (renderKey.startsWith('activity-group:')) {
          if (!activityGroupKey) continue;
          return {
            messageId,
            activityGroupKey,
            top: elementRect.top - containerRect.top,
            messageTop: rowAnchor.top,
            topPad,
          };
        }
        return {
          messageId,
          renderKey,
          top: elementRect.top - containerRect.top,
          messageTop: rowAnchor.top,
          topPad,
        };
      }
      if (options?.restrictToFirstVisibleRow) return firstVisibleRow;
    }
    return firstVisibleRow;
  }

  function captureWidthResizeVisibleScrollAnchor(
    predictedMovement = 0,
    preferFullyVisible = false
  ) {
    if (!host.containerRef) return null;

    if (!preferFullyVisible) {
      const exactAnchor = captureExactPaintedVisibleScrollAnchor(predictedMovement);
      if (exactAnchor) return exactAnchor;
    }

    const containerRect = host.containerRef.getBoundingClientRect();
    let firstVisibleRow: VisibleScrollAnchor | null = null;
    for (const row of host.containerRef.querySelectorAll<HTMLElement>('[data-msg-id]')) {
      const rect = row.getBoundingClientRect();
      const predictedTop = rect.top - predictedMovement;
      const predictedBottom = rect.bottom - predictedMovement;
      if (predictedBottom <= containerRect.top || predictedTop >= containerRect.bottom) continue;
      const messageId = row.dataset.msgId;
      if (!messageId) continue;
      const anchor = {
        messageId,
        top: predictedTop - containerRect.top,
        topPad: 0,
      };
      firstVisibleRow ??= anchor;
      if (!preferFullyVisible) break;
      if (predictedTop >= containerRect.top && predictedBottom <= containerRect.bottom) {
        return { ...anchor, element: row };
      }
    }

    return refineTallRenderItemScrollAnchor(firstVisibleRow, WIDTH_RESIZE_ANCHOR_INSET_PX, {
      includeCompact: true,
    });
  }

  function captureExactPaintedVisibleScrollAnchor(
    predictedMovement = 0,
    skipThinking = false,
    belowStickyPrompt = false,
    scope?: HTMLElement
  ): VisibleScrollAnchor | null {
    if (!host.containerRef) return null;
    const root = scope ?? host.containerRef;
    const containerRect = host.containerRef.getBoundingClientRect();
    // A paragraph behind the sticky prompt is not a painted destination. Pinning it
    // during deferred hydration lets its growing diff push the visible prose below it.
    // The fade and collision safety margin still expose transcript content.
    // Only diff-preview owners opt in: width reflow and thinking anchors must keep the
    // topmost transcript block, or a resize after PageDown moves the reader's text.
    const stickySolidGap = belowStickyPrompt
      ? host.containerRef.querySelector<HTMLElement>(
          '.latest-user-message-sticky-overlay .latest-user-message-sticky-bottom-solid'
        )
      : null;
    const visibleTop = Math.max(
      containerRect.top + 8,
      stickySolidGap?.getBoundingClientRect().bottom ?? containerRect.top
    );
    const selector = 'p, h1, h2, h3, h4, h5, h6, pre, table, tr, li';
    const selection: PaintedScrollAnchorSelection = { candidate: null };
    const consider = (element: HTMLElement, renderItem: HTMLElement | null) => {
      const rect = element.getBoundingClientRect();
      if (
        rect.top - predictedMovement >= visibleTop &&
        rect.bottom - predictedMovement <= containerRect.bottom - 8 &&
        rect.height > 8 &&
        (!selection.candidate || rect.top < selection.candidate.rect.top)
      ) {
        selection.candidate = { element, renderItem, rect };
      }
      return rect.top;
    };
    // Preserve assistant-before-user ordering for ties without sorting or rereading rectangles.
    for (const renderItem of root.querySelectorAll<HTMLElement>('[data-assistant-render-key]')) {
      const blocks = renderItem.querySelectorAll<HTMLElement>(selector);
      // Block tops, including a table and its rows, follow document order.
      // Hidden blocks, reordered headers and blocks in adjacent cells can break it.
      const markdown = blocks.length > 16 && blocks[0]!.closest('.rendered-markdown');
      const ordered =
        markdown &&
        markdown.contains(blocks[blocks.length - 1]!) &&
        !markdown.querySelector(`details, [hidden], tbody ~ thead, :is(td, th) :is(${selector})`);
      let low = 0;
      if (ordered) {
        let high = blocks.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (blocks[middle]!.getBoundingClientRect().top - predictedMovement < visibleTop)
            low = middle + 1;
          else high = middle;
        }
      }
      for (let i = low; i < blocks.length; i++) {
        const element = blocks[i]!;
        if (skipThinking && element.closest('.chat-thinking-box')) continue;
        const top = consider(element, renderItem);
        if (
          ordered &&
          (top - predictedMovement >= containerRect.bottom ||
            (selection.candidate && top >= selection.candidate.rect.top))
        )
          break;
      }
    }
    for (const element of root.querySelectorAll<HTMLElement>('.user-message-card')) {
      consider(element, null);
    }
    const selected = selection.candidate;
    const row = selected?.element.closest<HTMLElement>('[data-msg-id]');
    const messageId = row?.dataset.msgId;
    if (!selected || !row || !messageId) return null;

    const rect = selected.rect;
    const sameTag = selected.renderItem
      ? Array.from(selected.renderItem.querySelectorAll<HTMLElement>(selected.element.tagName))
      : [];
    return {
      messageId,
      renderKey: selected.renderItem?.dataset.assistantRenderKey,
      element: selected.element,
      elementTag: selected.renderItem ? selected.element.tagName : undefined,
      elementOrdinal: selected.renderItem ? sameTag.indexOf(selected.element) : undefined,
      elementText: selected.renderItem
        ? (selected.element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
        : undefined,
      top: rect.top - predictedMovement - containerRect.top,
      messageTop: row.getBoundingClientRect().top - predictedMovement - containerRect.top,
      topPad: 0,
    };
  }

  function captureThinkingVisibleScrollAnchor() {
    const viewport = host.containerRef?.getBoundingClientRect();
    const saved =
      host.thinkingReadingAnchor?.inputEpoch === host.directScrollInputEpoch
        ? host.thinkingReadingAnchor.anchor
        : null;
    if (saved && viewport) {
      const element = getMountedScrollAnchorElement(saved);
      const bounds = element?.getBoundingClientRect();
      // Toggling can expose earlier content. Keep the same reading block on the
      // inverse toggle if it still paints at the saved position.
      if (
        element &&
        element.tagName === saved.elementTag &&
        !element.closest('.chat-thinking-box') &&
        bounds &&
        bounds.top >= viewport.top + 8 &&
        bounds.bottom <= viewport.bottom - 8 &&
        Math.abs(bounds.top - viewport.top - saved.top) <= 1
      ) {
        return saved;
      }
    }
    const painted = captureExactPaintedVisibleScrollAnchor(0, true);
    return captureThinkingResponseAnchor(painted) ?? painted;
  }

  function captureThinkingResponseAnchor(prompt: VisibleScrollAnchor | null) {
    if (
      !prompt?.element?.classList.contains('user-message-card') ||
      prompt.top <= getMessageJumpTopInset() + 1
    ) {
      return null;
    }
    // Keep a prompt aligned for reading at the top. Farther down, if a Thinking box can
    // shift that prompt's visible answer, keep the answer rather than the prompt above it.
    const promptIndex = messageIndexById().get(prompt.messageId);
    if (promptIndex === undefined) return null;
    const entries = messages();
    for (let index = promptIndex + 1; index < entries.length; index += 1) {
      const response = entries[index]!;
      const row = mountedMessageRows.get(response.info.id);
      if (!row || response.info.role === 'user') break;
      if (
        response.info.parentID !== prompt.messageId ||
        getThinkingLayoutSignatures([response], true).size === 0
      ) {
        continue;
      }
      const readingAnchor = captureExactPaintedVisibleScrollAnchor(0, true, false, row);
      if (readingAnchor) return readingAnchor;
    }
    return null;
  }

  function replaceClippedRequestWidthResizeAnchor(anchor: VisibleScrollAnchor | null) {
    if (!anchor) return null;
    const row = mountedMessageRows.get(anchor.messageId);
    const anchorTop = anchor.messageTop ?? anchor.top;
    return row?.classList.contains('interactive-request') && anchorTop < 0
      ? (captureWidthResizeVisibleScrollAnchor(0, true) ?? anchor)
      : anchor;
  }

  function captureVisibleScrollAnchor(options?: { preferStableRenderItem?: boolean }) {
    if (!host.containerRef) return null;

    const mountedAnchor = captureMountedVisibleScrollAnchorWithTopPad(
      visibleRange().topPad,
      options?.preferStableRenderItem
    );
    if (mountedAnchor) return mountedAnchor;

    if (observedVisibleMessageBounds.size > 0) {
      const ids = messageIds();
      const range = visibleRange();
      for (let i = range.start; i < range.end && i < ids.length; i += 1) {
        const id = ids[i]!;
        const bounds = observedVisibleMessageBounds.get(id);
        if (bounds && bounds.bottom > 0) {
          return { messageId: id, top: bounds.top, topPad: range.topPad };
        }
      }
    }

    if (!shouldVirtualize()) return null;

    const metrics = virtualMetrics();
    const index = getFirstVisibleMessageIndexFromVirtualMetrics({
      metrics,
      scrollTop: getVirtualScrollTop(host.containerRef.scrollTop),
    });
    const messageId = index === null ? null : messageIds()[index];
    if (index !== null && messageId) {
      return {
        messageId,
        top:
          getContainerScrollTopForVirtualOffset(metrics.prefix.at(index) ?? 0) -
          host.containerRef.scrollTop,
        topPad: visibleRange().topPad,
      };
    }
    return null;
  }

  /**
   * The oldest loaded turn can start on the page above. Its visible steps then join a tool group in
   * an earlier row and lose their own. The next prompt always keeps its row.
   */
  function captureHistoryScrollAnchor() {
    const anchor = captureVisibleScrollAnchor({ preferStableRenderItem: true });
    const index = anchor && messageIndexById().get(anchor.messageId);
    if (!host.containerRef || index === null || index === undefined) return anchor;
    const prompt = messages().find(
      ({ info }) =>
        info.role === 'user' &&
        mountedMessageRows.get(info.id)?.classList.contains('interactive-request')
    );
    if (!prompt || messageIndexById().get(prompt.info.id)! <= index) return anchor;
    const promptAnchor = captureMessageScrollAnchor(prompt.info.id);
    return promptAnchor && promptAnchor.top < host.containerRef.clientHeight
      ? promptAnchor
      : anchor;
  }

  function captureMountedVisibleScrollAnchor() {
    return captureMountedVisibleScrollAnchorWithTopPad(0);
  }

  function captureLastRetainedVisibleScrollAnchor(
    previousIds: readonly string[] | null,
    currentIds: readonly string[]
  ) {
    if (!host.containerRef || !previousIds) return null;
    let sharedPrefixLength = 0;
    while (
      sharedPrefixLength < previousIds.length &&
      previousIds[sharedPrefixLength] === currentIds[sharedPrefixLength]
    ) {
      sharedPrefixLength += 1;
    }

    const containerRect = host.containerRef.getBoundingClientRect();
    for (let index = sharedPrefixLength - 1; index >= 0; index -= 1) {
      const messageId = previousIds[index];
      if (!messageId) continue;
      const row =
        mountedMessageRows.get(messageId) ??
        host.containerRef.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`);
      if (!row) continue;
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= containerRect.top || rect.top >= containerRect.bottom) continue;
      return captureMessageScrollAnchor(messageId);
    }
    return null;
  }

  function captureDetachedVisibleScrollAnchor(containerScrollTop: number) {
    if (!shouldVirtualize()) return captureMountedVisibleScrollAnchor();

    const metrics = virtualMetrics();
    const index = getFirstVisibleMessageIndexFromVirtualMetrics({
      metrics,
      scrollTop: containerScrollTop - host.lastVirtualContentOrigin,
    });
    const messageId = index === null ? null : messageIds()[index];
    if (index === null || !messageId) return null;
    return {
      messageId,
      top: host.lastVirtualContentOrigin + (metrics.prefix.at(index) ?? 0) - containerScrollTop,
      topPad: 0,
    };
  }

  function capturePaintedVisibleScrollAnchorFromIndex(startIndex: number) {
    if (!host.containerRef) return null;
    const startMessageId = messageIds()[startIndex];
    if (!startMessageId) return null;
    const containerRect = host.containerRef.getBoundingClientRect();
    let fallback: VisibleScrollAnchor | null = null;
    // Prefix lookup can land on a row whose gap is visible after its content has cleared the viewport.
    let row: HTMLElement | null = mountedMessageRows.get(startMessageId) ?? null;
    while (row) {
      const rowRect = row.getBoundingClientRect();
      if (rowRect.top >= containerRect.bottom) break;
      const messageId = row.dataset.msgId;
      if (messageId && rowRect.bottom > containerRect.top) {
        fallback ??= { messageId, top: rowRect.top - containerRect.top, topPad: 0 };
        for (const element of row.querySelectorAll<HTMLElement>('[data-assistant-render-key]')) {
          const renderKey = element.dataset.assistantRenderKey;
          if (!renderKey) continue;
          const elementRect = element.getBoundingClientRect();
          if (
            elementRect.height <= 0 ||
            elementRect.bottom <= containerRect.top ||
            elementRect.top >= containerRect.bottom
          ) {
            continue;
          }
          const activityGroupKey = element.dataset.assistantActivityGroupKey;
          return {
            messageId,
            ...(renderKey.startsWith('activity-group:') && activityGroupKey
              ? { activityGroupKey }
              : { renderKey }),
            top: elementRect.top - containerRect.top,
            messageTop: rowRect.top - containerRect.top,
            topPad: 0,
          };
        }
        for (const child of row.children) {
          if (!(child instanceof HTMLElement)) continue;
          const childRect = child.getBoundingClientRect();
          if (
            childRect.height > 0 &&
            childRect.bottom > containerRect.top &&
            childRect.top < containerRect.bottom
          ) {
            return { messageId, top: rowRect.top - containerRect.top, topPad: 0 };
          }
        }
      }
      row = row.nextElementSibling instanceof HTMLElement ? row.nextElementSibling : null;
    }
    return fallback;
  }

  function captureVisibleUserMessageScrollAnchor() {
    if (!host.containerRef) return null;
    const containerRect = host.containerRef.getBoundingClientRect();
    for (const card of host.containerRef.querySelectorAll<HTMLElement>('.user-message-card')) {
      const row = card.closest<HTMLElement>('[data-msg-id]');
      const messageId = row?.dataset.msgId;
      if (!row || !messageId) continue;
      const cardRect = card.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      if (
        cardRect.bottom <= containerRect.top ||
        cardRect.top >= containerRect.top + host.containerRef.clientHeight / 3 ||
        cardRect.bottom <= rowRect.top ||
        cardRect.top >= rowRect.bottom
      ) {
        continue;
      }
      return {
        messageId,
        element: card,
        top: cardRect.top - containerRect.top,
        messageTop: rowRect.top - containerRect.top,
        topPad: 0,
      };
    }
    return null;
  }

  function refineTallRenderItemScrollAnchor(
    anchor: VisibleScrollAnchor | null,
    preferredViewportOffset = 0,
    options?: { includeCompact?: boolean }
  ) {
    if (!host.containerRef || !anchor) return anchor;
    const containerRect = host.containerRef.getBoundingClientRect();
    const preferredTop = Math.min(
      containerRect.bottom - 1,
      containerRect.top + Math.max(0, preferredViewportOffset)
    );
    // Refine within the whole render item. Keeping the descendant recovery tag would
    // resolve the old block again and prevent advancing after it scrolls out of view.
    const renderItem = getMountedScrollAnchorElement({
      ...anchor,
      element: undefined,
      elementTag: undefined,
    });
    if (
      !renderItem ||
      (!options?.includeCompact &&
        renderItem.getBoundingClientRect().height <= host.containerRef.clientHeight)
    ) {
      return anchor;
    }
    if (!options?.includeCompact) {
      for (const userCard of host.containerRef.querySelectorAll<HTMLElement>(
        '.user-message-card'
      )) {
        const rect = userCard.getBoundingClientRect();
        if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) return anchor;
      }
    }

    const candidates = Array.from(
      renderItem.querySelectorAll<HTMLElement>(
        '.rendered-markdown :is(p, li, pre, tr, blockquote, h1, h2, h3, h4, h5, h6)'
      )
    );
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (candidates[middle]!.getBoundingClientRect().bottom <= preferredTop) low = middle + 1;
      else high = middle;
    }
    let element = candidates[low];
    if (!element) return anchor;
    let rect = element.getBoundingClientRect();
    while (rect.top <= preferredTop && candidates[low + 1]) {
      const next = candidates[low + 1]!;
      const nextRect = next.getBoundingClientRect();
      if (nextRect.top >= containerRect.bottom) break;
      low += 1;
      element = next;
      rect = nextRect;
    }
    if (rect.height <= 0 || rect.top >= containerRect.bottom) return anchor;

    const row = mountedMessageRows.get(anchor.messageId);
    const sameTag = Array.from(renderItem.querySelectorAll<HTMLElement>(element.tagName));
    return {
      ...anchor,
      element,
      elementTag: element.tagName,
      elementOrdinal: sameTag.indexOf(element),
      elementText: (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
      top: rect.top - containerRect.top,
      messageTop: row ? row.getBoundingClientRect().top - containerRect.top : undefined,
    };
  }

  function captureMessageScrollAnchor(messageId: string) {
    if (!host.containerRef) return null;
    const row =
      mountedMessageRows.get(messageId) ??
      host.containerRef.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`);
    if (!row) return null;
    return {
      messageId,
      top: row.getBoundingClientRect().top - host.containerRef.getBoundingClientRect().top,
      topPad: visibleRange().topPad,
    };
  }

  function getMountedScrollAnchorElement(anchor: VisibleScrollAnchor) {
    if (!host.containerRef) return null;
    if (anchor.element?.isConnected && host.containerRef.contains(anchor.element))
      return anchor.element;
    const row =
      mountedMessageRows.get(anchor.messageId) ??
      host.containerRef.querySelector<HTMLElement>(
        `[data-msg-id="${CSS.escape(anchor.messageId)}"]`
      );
    const renderItem = anchor.activityGroupKey
      ? (row?.querySelector<HTMLElement>(
          `[data-assistant-activity-group-key="${CSS.escape(anchor.activityGroupKey)}"]`
        ) ?? row)
      : anchor.renderKey
        ? (row?.querySelector<HTMLElement>(
            `[data-assistant-render-key="${CSS.escape(anchor.renderKey)}"]`
          ) ?? row)
        : row;
    if (renderItem && anchor.elementTag) {
      return (
        recoverScrollAnchorDescendant({
          renderItem,
          elementTag: anchor.elementTag,
          elementOrdinal: anchor.elementOrdinal,
          elementText: anchor.elementText,
        }) ?? renderItem
      );
    }
    return renderItem;
  }
  return {
    captureMountedVisibleScrollAnchorWithTopPad,
    captureWidthResizeVisibleScrollAnchor,
    captureExactPaintedVisibleScrollAnchor,
    captureThinkingVisibleScrollAnchor,
    captureThinkingResponseAnchor,
    replaceClippedRequestWidthResizeAnchor,
    captureVisibleScrollAnchor,
    captureHistoryScrollAnchor,
    captureMountedVisibleScrollAnchor,
    captureLastRetainedVisibleScrollAnchor,
    captureDetachedVisibleScrollAnchor,
    capturePaintedVisibleScrollAnchorFromIndex,
    captureVisibleUserMessageScrollAnchor,
    refineTallRenderItemScrollAnchor,
    captureMessageScrollAnchor,
    getMountedScrollAnchorElement,
  };
}
