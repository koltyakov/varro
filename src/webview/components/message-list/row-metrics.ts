import { createMemo, onCleanup, type Accessor } from 'solid-js';
import { state } from '../../lib/state';
import { getSessionMessageWindowStateVersion } from '../../lib/message-window';
import { buildVirtualMetrics, type VirtualMetrics } from './virtualization';
import { RetainedRowHeights } from './retained-row-heights';
import { isNumber } from '../../lib/runtime-values';
import type { createSegments } from './transcript-segments';

const retainedRowHeights = new RetainedRowHeights();
interface RowMetricsOptions {
  segments: Pick<ReturnType<typeof createSegments>, 'messageIndexById'>;
  measurementVersion: Accessor<number>;
  messageIds: Accessor<string[]>;
  measuredHeights: Map<string, number>;
  shouldVirtualize: Accessor<boolean>;
  knownZeroHeightMessageIds: Accessor<ReadonlySet<string>>;
}

export function createRowMetrics(host: RowMetricsOptions) {
  const {
    measurementVersion,
    messageIds,
    measuredHeights,
    shouldVirtualize,
    knownZeroHeightMessageIds,
  } = host;
  const { messageIndexById } = host.segments;

  let cachedVirtualMetrics: VirtualMetrics | null = null;
  let cachedVirtualMetricsItemIds: string[] | null = null;
  let cachedVirtualZeroIds: ReadonlySet<string> | null = null;
  let dirtyVirtualMetricsFromIndex = Number.POSITIVE_INFINITY;

  function markVirtualMetricsDirty(messageId: string) {
    if (dirtyVirtualMetricsFromIndex === 0) return;
    const index = messageIndexById().get(messageId);
    if (!isNumber(index)) return;
    if (index < dirtyVirtualMetricsFromIndex) {
      dirtyVirtualMetricsFromIndex = index;
    }
  }

  const rowHeightSessionKey = () => {
    const sessionId = state.activeSessionId;
    return sessionId ? `${sessionId}:${getSessionMessageWindowStateVersion(sessionId)}` : null;
  };
  let estimatedHeightSessionKey: string | null = null;
  let restoredRowHeights: Map<string, number> | null = null;
  const estimatedRowHeights = createMemo(() => {
    const sessionKey = rowHeightSessionKey();
    if (estimatedHeightSessionKey !== sessionKey) {
      estimatedHeightSessionKey = sessionKey;
      restoredRowHeights = null;
    }
    return (restoredRowHeights ??= retainedRowHeights.restore(sessionKey, messageIds()));
  });
  let lastVirtualSnapshot: {
    sessionKey: string;
    itemIds: string[];
    metrics: VirtualMetrics;
  } | null = null;
  function retainVirtualSnapshot() {
    if (!lastVirtualSnapshot) return;
    const { sessionKey, itemIds, metrics } = lastVirtualSnapshot;
    retainedRowHeights.remember(sessionKey, itemIds, metrics);
    lastVirtualSnapshot = null;
  }
  onCleanup(retainVirtualSnapshot);

  // An anchor transaction needs the updated prefix before its version signal commits.
  // Both readers share the same immutable prefix cache and dirty suffix.
  function readVirtualMetrics(): VirtualMetrics {
    const sessionKey = rowHeightSessionKey();
    if (lastVirtualSnapshot && lastVirtualSnapshot.sessionKey !== sessionKey)
      retainVirtualSnapshot();
    if (!shouldVirtualize()) {
      cachedVirtualMetrics = null;
      cachedVirtualMetricsItemIds = null;
      cachedVirtualZeroIds = null;
      dirtyVirtualMetricsFromIndex = Number.POSITIVE_INFINITY;
      return { prefix: [0], totalHeight: 0, itemCount: 0 } satisfies VirtualMetrics;
    }

    measurementVersion();
    const ids = messageIds();
    const zeroIds = knownZeroHeightMessageIds();
    // A disclosure can change heights without changing IDs. Invalidate the shared prefix
    // before its first read, not in the later effect that clears obsolete measurements.
    if (
      cachedVirtualZeroIds &&
      cachedVirtualZeroIds !== zeroIds &&
      cachedVirtualMetricsItemIds?.[0] === ids[0]
    ) {
      for (const id of cachedVirtualZeroIds) if (!zeroIds.has(id)) markVirtualMetricsDirty(id);
      for (const id of zeroIds) if (!cachedVirtualZeroIds.has(id)) markVirtualMetricsDirty(id);
    }
    const previous =
      cachedVirtualMetrics && cachedVirtualMetricsItemIds
        ? { metrics: cachedVirtualMetrics, itemIds: cachedVirtualMetricsItemIds }
        : undefined;
    const result = buildVirtualMetrics({
      itemIds: ids,
      measuredHeights,
      estimatedHeights: estimatedRowHeights() ?? undefined,
      knownZeroHeightIds: zeroIds,
      previous,
      dirtyFromIndex: previous ? Math.min(dirtyVirtualMetricsFromIndex, ids.length) : undefined,
    });
    cachedVirtualMetrics = result;
    cachedVirtualMetricsItemIds = ids;
    cachedVirtualZeroIds = zeroIds;
    dirtyVirtualMetricsFromIndex = ids.length;
    if (sessionKey) lastVirtualSnapshot = { sessionKey, itemIds: ids, metrics: result };
    return result;
  }
  return {
    invalidateAll() {
      dirtyVirtualMetricsFromIndex = 0;
    },
    markVirtualMetricsDirty,
    estimatedRowHeights,
    readVirtualMetrics,
  };
}
