import { type Accessor, type Setter } from 'solid-js';
import { state } from '../../lib/state';
import type { MessageEntry } from '../../types';
import { type VirtualMetrics } from './virtualization';
import { waitForAnimationFrame } from './scrolling';

export const STICKY_NAVIGATION_SETTLE_FRAME_LIMIT = 32;
interface TurnDestinationOptions {
  readonly containerRef: HTMLDivElement | undefined;
  setScrollTop: Setter<number>;
  measurementVersion: Accessor<number>;
  setStickyPreviewScrollTop: Setter<number>;
  mountedMessageRows: Map<string, HTMLDivElement>;
  messages: Accessor<MessageEntry[]>;
  finishWidthResizeNow: () => void;
  getContainerScrollTopForVirtualOffset: (offset: number) => number;
  shouldMeasureRows: Accessor<boolean>;
  shouldVirtualize: Accessor<boolean>;
  virtualMetrics: Accessor<VirtualMetrics>;
  setPreservedScrollTop: (nextScrollTop: number) => void;
  getMessageJumpTopInset: () => number;
}

export function createTurnDestination(host: TurnDestinationOptions) {
  const {
    setScrollTop,
    measurementVersion,
    setStickyPreviewScrollTop,
    mountedMessageRows,
    messages,
    finishWidthResizeNow,
    getContainerScrollTopForVirtualOffset,
    shouldMeasureRows,
    shouldVirtualize,
    virtualMetrics,
    setPreservedScrollTop,
    getMessageJumpTopInset,
  } = host;

  async function waitForMessageRow(
    preview: { id: string },
    isCurrent: () => boolean = () => true
  ): Promise<HTMLElement | null> {
    finishWidthResizeNow();
    const container = host.containerRef;
    if (!container) return null;
    const sessionId = state.activeSessionId;
    const findRow = () => {
      const row = mountedMessageRows.get(preview.id);
      return row?.classList.contains('interactive-item-virtual-placeholder') ? undefined : row;
    };
    let previousMeasurementVersion = -1;
    let settleFrames = 0;
    while (state.activeSessionId === sessionId && isCurrent()) {
      const messageIndex = messages().findIndex((entry) => entry.info.id === preview.id);
      if (messageIndex < 0) return null;

      const row = findRow();
      if (!row) {
        previousMeasurementVersion = -1;
        if (shouldVirtualize()) {
          const metrics = virtualMetrics();
          const nextScrollTop =
            getContainerScrollTopForVirtualOffset(metrics.prefix.at(messageIndex) ?? 0) -
            getMessageJumpTopInset();
          container.scrollTop = nextScrollTop;
          setScrollTop(nextScrollTop);
          setStickyPreviewScrollTop(nextScrollTop);
        }
        settleFrames += 1;
        if (settleFrames >= STICKY_NAVIGATION_SETTLE_FRAME_LIMIT) return null;
        await waitForAnimationFrame();
        continue;
      }

      if (shouldMeasureRows()) alignMountedMessage(preview);

      const currentMeasurementVersion = measurementVersion();
      if (
        currentMeasurementVersion === previousMeasurementVersion ||
        settleFrames >= STICKY_NAVIGATION_SETTLE_FRAME_LIMIT - 1
      )
        return row;
      previousMeasurementVersion = currentMeasurementVersion;
      settleFrames += 1;
      await waitForAnimationFrame();
    }
    return null;
  }

  function alignMountedMessage(preview: { id: string }): boolean {
    const row = mountedMessageRows.get(preview.id);
    if (!row || row.classList.contains('interactive-item-virtual-placeholder')) return false;
    const target = row.querySelector<HTMLElement>('.user-message-card, .chat-turn-content') ?? row;
    if (host.containerRef && target) {
      const containerRect = host.containerRef.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const offset = targetRect.top - containerRect.top - getMessageJumpTopInset();
      if (Math.abs(offset) > 0.5) setPreservedScrollTop(host.containerRef.scrollTop + offset);
      return true;
    }
    row.scrollIntoView({ block: 'start' });
    return true;
  }
  return { waitForMessageRow, alignMountedMessage };
}
