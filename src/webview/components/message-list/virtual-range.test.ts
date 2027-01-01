import { createMemo, createRoot, createSignal, flush } from 'solid-js';
import { describe, expect, it } from 'vitest';

import type { MessageEntry } from '../../types';
import { createVirtualWindow } from './virtual-range';
import { buildVirtualMetrics } from './virtualization';

const EMPTY_OWNERS = new Map();
const EMPTY_ZERO_HEIGHT_IDS: ReadonlySet<string> = new Set();

function pageIds(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
}

function historyMessage(id: string, index: number): MessageEntry {
  // SAFETY: The window reads only message count and ids from this accessor.
  return {
    info: {
      id,
      sessionID: 'session-1',
      role: index % 2 ? 'assistant' : 'user',
      time: { created: index },
    },
    parts: [
      {
        id: `${id}-text`,
        sessionID: 'session-1',
        messageID: id,
        type: 'text',
        text: 'History row',
      },
    ],
  } as MessageEntry;
}

function createWindowHarness(jump: 'measure' | 'held' | null = null) {
  const current = pageIds('current', 60);
  const older = pageIds('older', 10);
  const oldest = pageIds('oldest', 10);
  const measuredHeights = new Map(
    [...current, ...older, ...oldest].map((id) => [id, 100] as const)
  );
  let dispose!: () => void;
  const harness = createRoot((stop) => {
    dispose = stop;
    const [ids, setIds] = createSignal<string[]>(current, { ownedWrite: true });
    const [scrollTop, setScrollTop] = createSignal(1_000, { ownedWrite: true });
    const messages = createMemo<MessageEntry[]>(() =>
      ids().map((id, index) => historyMessage(id, index))
    );
    return {
      ids,
      setIds,
      setScrollTop,
      ...createVirtualWindow({
        segments: {
          messageIndexById: createMemo(
            () => new Map(ids().map((id, index) => [id, index] as const))
          ),
        },
        autoScroll: () => false,
        initialPositioningSessionId: () => null,
        openingRange: () => 'buffer',
        readingAnchor: () => null,
        directScrollInputEpoch: 0,
        touchScrollEpoch: 0,
        userScrollOwnershipEpoch: 0,
        pinnedToBottom: false,
        getCurrentPendingHistoryAnchor: () => undefined,
        pendingStructuralScrollAnchor: null,
        nativeScrollbarActive: jump !== null,
        widthResizeIncludesFontChange: false,
        pendingWidthMeasurementPublish: false,
        widthResizeAnchor: null,
        widthResizePinnedMessageId: () => null,
        scrollTop,
        fastThumbJump: () => jump,
        viewportHeight: () => 400,
        loadingOlderHistoryOwners: () => EMPTY_OWNERS,
        mountedMessageRows: new Map(),
        messageSnapshots: messages,
        messageIds: ids,
        messages,
        measuredHeights,
        getVirtualScrollTop: (value) => value,
        changedLayoutAnchor: () => null,
        pendingInlineDiffLoads: new Set(),
        shouldVirtualize: () => true,
        virtualMetrics: createMemo(() => buildVirtualMetrics({ itemIds: ids(), measuredHeights })),
        selectedRows: () => null,
        heldPrependHeadId: undefined,
        knownZeroHeightMessageIds: () => EMPTY_ZERO_HEIGHT_IDS,
        forgetDetachedAnchor: () => {},
      }),
    };
  });

  return { harness, dispose, older, oldest, current };
}

describe('thumb jumps', () => {
  it.each(['measure', 'held'] as const)(
    'limits mounts when only overscan reaches the tail during %s',
    (jump) => {
      const { harness, dispose } = createWindowHarness(jump);
      try {
        harness.setScrollTop(5_200);
        flush();
        const range = harness.visibleRange();
        expect(range.coreStart).toBe(52);
        expect(range.coreEnd).toBeLessThan(60);
        expect(range.start).toBeGreaterThanOrEqual(50);
        expect(range.end).toBeLessThan(60);
        harness.setScrollTop(5_600);
        flush();
        expect(harness.visibleRange().end).toBe(60);
      } finally {
        dispose();
      }
    }
  );
});

describe('prepend row limits', () => {
  it('keeps an unfinished limit when another page load begins', () => {
    const { harness, dispose, older, oldest, current } = createWindowHarness();
    try {
      const firstStep = harness.beginPrepend();
      expect(firstStep).toEqual({ headId: 'current-0', rows: 0 });

      harness.setIds([...older, ...current]);
      harness.setScrollTop(2_000);
      flush();
      expect(harness.visibleRange().start).toBe(10);

      const advancedStep = harness.advancePrepend(firstStep!);
      expect(advancedStep).toEqual({ headId: 'current-0', rows: 2 });
      flush();
      expect(harness.visibleRange().start).toBe(8);

      const secondStep = harness.beginPrepend();
      expect(secondStep).toEqual({ headId: 'older-8', rows: 0 });

      harness.setIds([...oldest, ...older, ...current]);
      harness.setScrollTop(3_000);
      flush();
      const range = harness.visibleRange();
      expect(range.start).toBe(18);
      expect(harness.ids()[range.start]).toBe('older-8');
    } finally {
      dispose();
    }
  });
});
