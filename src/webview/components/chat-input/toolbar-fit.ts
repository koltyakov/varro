import { TOOLBAR_COMPACT_MODES } from './toolbar-compact';
import type { ToolbarCompactMode } from './toolbar-compact';

export type ToolbarFitPorts = {
  /** The toolbar row whose content width (client width minus padding) is the space budget. */
  getToolbar: () => HTMLElement | undefined;
  /** Left group; measured by scrollWidth so its natural width survives shrinking. */
  getLeftGroup: () => HTMLElement | undefined;
  /** Right group; measured by its rendered width. */
  getRightGroup: () => HTMLElement | undefined;
  /** Availability is independent of whether the current compact mode hides the mic. */
  isMicAvailable: () => boolean;
  setMode: (mode: ToolbarCompactMode) => void;
};

export type ToolbarFitter = {
  /** Re-runs the fit on the next animation frame, superseding any pending run. */
  schedule: (options?: { contentChanged?: boolean }) => void;
  /** Abandons a pending or in-flight fit, e.g. on unmount. */
  cancel: () => void;
};

/**
 * Steps the composer toolbar down through {@link TOOLBAR_COMPACT_MODES} until its controls stop
 * overflowing. Each step has to be re-measured after the DOM applies the previous mode, so the
 * walk is spread across microtasks and guarded by a request id: a newer `schedule()` invalidates
 * an in-flight walk instead of letting two walks fight over the mode.
 */
export function createToolbarFitter(ports: ToolbarFitPorts): ToolbarFitter {
  let frame = 0;
  let requestId = 0;
  let currentModeIndex = 0;
  let hasAppliedMode = false;
  let lastAvailableWidth: number | null = null;
  const failedLooserRequiredWidths = new Map<number, number>();

  const parsePixels = (value: string) => {
    const pixels = Number.parseFloat(value);
    return Number.isFinite(pixels) ? pixels : 0;
  };

  const getRequiredWidth = (gap: number) => {
    const left = ports.getLeftGroup();
    const right = ports.getRightGroup();
    if (!left || !right) return null;
    const leftWidth = left.scrollWidth;
    const rightWidth = right.getBoundingClientRect().width;
    return leftWidth + rightWidth + gap;
  };

  const isOverflowing = (availableWidth: number, gap: number) =>
    (getRequiredWidth(gap) ?? 0) > availableWidth + 1;

  const applyMode = (modeIndex: number, activeRequestId: number, next: () => void) => {
    if (activeRequestId !== requestId) return;
    const boundedIndex = Math.max(0, Math.min(modeIndex, TOOLBAR_COMPACT_MODES.length - 1));
    if (hasAppliedMode && boundedIndex === currentModeIndex) {
      next();
      return;
    }

    currentModeIndex = boundedIndex;
    hasAppliedMode = true;
    ports.setMode(TOOLBAR_COMPACT_MODES[currentModeIndex]!);
    queueMicrotask(() => {
      if (activeRequestId !== requestId) return;
      next();
    });
  };

  const nextModeIndex = (direction: -1 | 1) => {
    const index = currentModeIndex + direction;
    const mode = TOOLBAR_COMPACT_MODES[index];
    if ((mode === 'hide-inactive-mic' || mode === 'hide-mic') && !ports.isMicAvailable()) {
      return index + direction;
    }
    return index;
  };

  const fitTighter = (activeRequestId: number, availableWidth: number, gap: number) => {
    if (currentModeIndex >= TOOLBAR_COMPACT_MODES.length - 1) return;
    applyMode(nextModeIndex(1), activeRequestId, () => {
      if (isOverflowing(availableWidth, gap)) fitTighter(activeRequestId, availableWidth, gap);
    });
  };

  const fitLooser = (activeRequestId: number, availableWidth: number, gap: number) => {
    if (activeRequestId !== requestId || currentModeIndex <= 0) return;
    const lastFittingModeIndex = currentModeIndex;
    const looserModeIndex = nextModeIndex(-1);
    const knownRequiredWidth = failedLooserRequiredWidths.get(looserModeIndex);
    if (knownRequiredWidth !== undefined && knownRequiredWidth > availableWidth + 1) return;

    applyMode(looserModeIndex, activeRequestId, () => {
      const requiredWidth = getRequiredWidth(gap);
      if (requiredWidth !== null && requiredWidth > availableWidth + 1) {
        failedLooserRequiredWidths.set(looserModeIndex, requiredWidth);
        applyMode(lastFittingModeIndex, activeRequestId, () => {});
        return;
      }
      failedLooserRequiredWidths.delete(looserModeIndex);
      fitLooser(activeRequestId, availableWidth, gap);
    });
  };

  const fit = (activeRequestId: number) => {
    if (activeRequestId !== requestId) return;
    const toolbar = ports.getToolbar();
    if (!toolbar) {
      applyMode(currentModeIndex, activeRequestId, () => {});
      return;
    }
    const styles = window.getComputedStyle(toolbar);
    // clientWidth includes padding, which the groups cannot use.
    const availableWidth =
      toolbar.clientWidth - parsePixels(styles.paddingLeft) - parsePixels(styles.paddingRight);
    const widthShrank = lastAvailableWidth !== null && availableWidth < lastAvailableWidth;
    lastAvailableWidth = availableWidth;
    const gap = parsePixels(styles.columnGap || styles.gap);

    applyMode(currentModeIndex, activeRequestId, () => {
      if (isOverflowing(availableWidth, gap)) {
        fitTighter(activeRequestId, availableWidth, gap);
        return;
      }
      if (!widthShrank) fitLooser(activeRequestId, availableWidth, gap);
    });
  };

  return {
    schedule(options) {
      if (options?.contentChanged) failedLooserRequiredWidths.clear();
      if (frame) cancelAnimationFrame(frame);
      const activeRequestId = ++requestId;
      frame = requestAnimationFrame(() => {
        frame = 0;
        fit(activeRequestId);
      });
    },
    cancel() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      requestId++;
    },
  };
}
