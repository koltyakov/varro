import { flush } from 'solid-js';
import { alignBlockSizeToPixel } from './virtualization';
import type { VisibleScrollAnchor } from './anchor-capture';

interface RowAlignmentOptions {
  readonly trackRef: HTMLDivElement | undefined;
  readonly disposed: boolean;
  readonly widthResizeAnchor: VisibleScrollAnchor | null;
  readonly pendingThinkingLayoutAnchor: VisibleScrollAnchor | null;
  widthResizeCanOwnScroll: () => boolean;
  restoreVisibleScrollAnchor: (
    anchor: VisibleScrollAnchor | null,
    options?: { useMessageOffsetFallback?: boolean; reserveBottomOverflow?: boolean }
  ) => boolean;
  reconcileAppendBottomReserve: () => void;
  onAligned: () => void;
}

export function createRowAlignment(host: RowAlignmentOptions) {
  const { widthResizeCanOwnScroll, restoreVisibleScrollAnchor, reconcileAppendBottomReserve } =
    host;

  const appliedRowHeightCorrections = new WeakMap<HTMLElement, number>();
  const pendingRowHeightCorrections = new Map<HTMLElement, number>();
  let rowHeightCorrectionScheduled = false;
  let rowHeightCorrectionFrame = 0;

  function flushRowHeightCorrections() {
    rowHeightCorrectionScheduled = false;
    rowHeightCorrectionFrame = 0;
    if (host.disposed || pendingRowHeightCorrections.size === 0) return;
    // Rounding is a layout mutation too. Preserve an explicit view-change or
    // width owner without competing with ordinary measurement compensation.
    const detachedAnchor = widthResizeCanOwnScroll()
      ? (host.pendingThinkingLayoutAnchor ?? host.widthResizeAnchor)
      : null;
    // Account for pending rounding reductions before they shrink the physical scroll range.
    reconcileAppendBottomReserve();
    if (!host.trackRef?.querySelector('.append-scroll-bottom-reserve')) {
      for (const [element, correction] of pendingRowHeightCorrections) {
        if (!element.isConnected || correction >= (appliedRowHeightCorrections.get(element) ?? 0))
          continue;
        // A consumed reserve has no mounted spacer to grow imperatively. Commit its
        // replacement before a smaller correction can clamp the viewport backward.
        flush();
        // Effects committed above can enqueue more rounding. The mounted spacer can
        // now absorb that additional reduction before any correction writes.
        reconcileAppendBottomReserve();
        break;
      }
    }
    let changed = false;
    for (const [element, correction] of pendingRowHeightCorrections) {
      if (!element.isConnected) continue;
      if (Math.abs((appliedRowHeightCorrections.get(element) ?? 0) - correction) < 0.001) {
        continue;
      }
      if (correction > 0) {
        element.style.setProperty('--interactive-item-block-correction', `${correction}px`);
      } else {
        element.style.removeProperty('--interactive-item-block-correction');
      }
      appliedRowHeightCorrections.set(element, correction);
      changed = true;
    }
    pendingRowHeightCorrections.clear();
    if (changed && detachedAnchor && widthResizeCanOwnScroll()) {
      restoreVisibleScrollAnchor(detachedAnchor);
    }
    if (changed) host.onAligned();
  }

  function alignRowsBeforeScrollDestination() {
    if (pendingRowHeightCorrections.size === 0) return;
    if (rowHeightCorrectionFrame) cancelAnimationFrame(rowHeightCorrectionFrame);
    flushRowHeightCorrections();
  }

  function alignMeasuredRowBlockSize(
    element: HTMLElement,
    measuredBlockSize: number,
    deferCorrection = false
  ) {
    const appliedCorrection = appliedRowHeightCorrections.get(element) ?? 0;
    const naturalBlockSize = Math.max(0, measuredBlockSize - appliedCorrection);
    const alignedBlockSize = alignBlockSizeToPixel(naturalBlockSize);
    const correction = Math.max(0, alignedBlockSize - naturalBlockSize);
    const pendingCorrection = pendingRowHeightCorrections.get(element);
    if (pendingCorrection !== undefined && Math.abs(pendingCorrection - correction) < 0.001) {
      return alignedBlockSize;
    }
    // At fractional editor zoom an integer CSS height can fall between two
    // representable sizes. Chasing ResizeObserver's last 1/64 px then flips
    // the spacer back and forth every frame. Still align new rows exactly.
    const tolerance = deferCorrection && appliedCorrection > 0 && correction > 0 ? 1 / 64 : 0.001;
    if (pendingCorrection === undefined && Math.abs(appliedCorrection - correction) <= tolerance) {
      return alignedBlockSize;
    }
    pendingRowHeightCorrections.set(element, correction);
    if (!deferCorrection && (!rowHeightCorrectionScheduled || rowHeightCorrectionFrame)) {
      // Mount and explicit layout measurements must align before paint. Deferring these by a frame
      // publishes integer prefixes while the mounted rows still have fractional heights.
      if (rowHeightCorrectionFrame) cancelAnimationFrame(rowHeightCorrectionFrame);
      rowHeightCorrectionFrame = 0;
      rowHeightCorrectionScheduled = true;
      queueMicrotask(flushRowHeightCorrections);
      return alignedBlockSize;
    }
    if (!rowHeightCorrectionScheduled) {
      rowHeightCorrectionScheduled = true;
      // A microtask still runs inside resize delivery. Correcting the observed row there
      // invalidates both its size and the shallower track observer in the same delivery loop.
      rowHeightCorrectionFrame = requestAnimationFrame(flushRowHeightCorrections);
    }
    return alignedBlockSize;
  }
  return {
    appliedRowHeightCorrections,
    pendingRowHeightCorrections,
    cancelFrame() {
      if (rowHeightCorrectionFrame) cancelAnimationFrame(rowHeightCorrectionFrame);
      rowHeightCorrectionFrame = 0;
    },
    alignRowsBeforeScrollDestination,
    alignMeasuredRowBlockSize,
  };
}
