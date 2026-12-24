import { createMemo, onCleanup, type Accessor } from 'solid-js';
import { state } from '../../lib/state';
import { getSessionMessageWindowStateVersion } from '../../lib/message-window';
import { isAssistantMessage } from '../../lib/message-metrics';
import type { MessageEntry } from '../../types';
import { buildVirtualMetrics, VIRTUALIZE_THRESHOLD, type VirtualMetrics } from './virtualization';
import { RetainedRowHeights } from './retained-row-heights';
import { isNumber } from '../../lib/runtime-values';
import type { createSegments } from './transcript-segments';

const retainedRowHeights = new RetainedRowHeights();

function rowHeightSessionKey() {
  const sessionId = state.activeSessionId;
  return sessionId ? `${sessionId}:${getSessionMessageWindowStateVersion(sessionId)}` : null;
}

// Choose once per populated window. Appends and streaming must neither rescan
// Markdown nor change scroll ownership in the middle of a short conversation.
export function createCodeRowEstimates(rows: Accessor<readonly MessageEntry[]>) {
  let key: string | null = null;
  let heights: Map<string, number> | null = null;
  return createMemo(() => {
    const entries = rows();
    const next = entries.length ? rowHeightSessionKey() : null;
    if (next !== key) {
      key = next;
      heights = next ? shortCodeRowEstimates(entries) : null;
    }
    return heights;
  });
}

// With the default 160px estimate a 16-row chat can mount 48 code blocks
// before the first measurement. Sample a bounded prefix of completed answers.
function shortCodeRowEstimates(rows: readonly MessageEntry[]) {
  if (rows.length < 16 || rows.length >= VIRTUALIZE_THRESHOLD) return null;
  const heights = new Map<string, number>();
  for (const { info, parts } of rows) {
    if (!isAssistantMessage(info) || !info.time.completed) continue;
    let remaining = 16384;
    for (const part of parts.slice(0, 8)) {
      if (!remaining) break;
      if (part.type !== 'text') continue;
      const sample = part.text.slice(0, remaining);
      remaining -= sample.length;
      if (!/^ {0,3}(```|~~~)/m.test(sample)) continue;
      const lines = sample.split('\n', 160);
      let fence: string | undefined;
      let codeLines = 0;
      for (const line of lines) {
        const marker = /^ {0,3}(```|~~~)/.exec(line)?.[1];
        if (marker && !fence) fence = marker;
        else if (marker && marker === fence) fence = undefined;
        else if (fence) codeLines++;
      }
      if (codeLines < 64) continue;
      heights.set(info.id, lines.length * 18);
      break;
    }
  }
  return heights.size >= 4 ? heights : null;
}

interface RowMetricsOptions {
  segments: Pick<ReturnType<typeof createSegments>, 'messageIndexById'>;
  measurementVersion: Accessor<number>;
  messageIds: Accessor<string[]>;
  codeRowHeights: Accessor<Map<string, number> | null>;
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

  let estimatedHeightSessionKey: string | null = null;
  let restoredRowHeights: Map<string, number> | null = null;
  const estimatedRowHeights = createMemo(() => {
    const sessionKey = rowHeightSessionKey();
    if (estimatedHeightSessionKey !== sessionKey) {
      estimatedHeightSessionKey = sessionKey;
      restoredRowHeights = null;
    }
    return (
      (restoredRowHeights ??= retainedRowHeights.restore(sessionKey, messageIds())) ??
      host.codeRowHeights()
    );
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
