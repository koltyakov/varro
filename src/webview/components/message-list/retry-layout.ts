import { createEffect, createMemo, type Accessor } from 'solid-js';
import { state, messageInfoVersion } from '../../lib/state';
import type { MessageEntry } from '../../types';
import {
  getAssistantErrorDetailsExpansionKey,
  getMessageBlockExpanded,
  trackMessageBlockExpansionState,
} from '../../lib/tool-call-expansion-state';
import {
  sameAssistantRetryScanState,
  scanAssistantRetryStates,
  type AssistantRetryScanState,
  type AssistantRetryState,
} from './assistant-retry';
import { getErrorDetailsLayoutSignatures } from './row-layout';
import { mergeSegmentMaps } from './history-segments';
import type { VisibleScrollAnchor } from './anchor-capture';
import type { createSegments } from './transcript-segments';

interface RetryLayoutOptions {
  segments: Pick<
    ReturnType<typeof createSegments>,
    | 'tailMessages'
    | 'errorActionMessageID'
    | 'historySegments'
    | 'mapHistorySegments'
    | 'mergeHistorySegmentMaps'
  >;
  scheduleChangedLayoutRowMeasurements: (
    previous: ReadonlyMap<string, string>,
    current: ReadonlyMap<string, string>,
    preferredAnchor?: VisibleScrollAnchor | null,
    layout?: 'activity-group'
  ) => void;
}

export function createRetryLayout(host: RetryLayoutOptions) {
  const { scheduleChangedLayoutRowMeasurements } = host;
  const {
    tailMessages,
    errorActionMessageID,
    historySegments,
    mapHistorySegments,
    mergeHistorySegmentMaps,
  } = host.segments;

  // Retry states scan newest to oldest: the tail scan seeds the cached history scan.
  const tailAssistantRetryScan = createMemo(() => {
    messageInfoVersion();
    return scanAssistantRetryStates(tailMessages(), state.sessionStatus);
  });
  const retainRetryScanState = (scanState: Accessor<AssistantRetryScanState>) =>
    createMemo<AssistantRetryScanState>(scanState, { equals: sameAssistantRetryScanState });
  // Newest segment first: each older segment continues from the state its newer neighbor left.
  const historyAssistantRetryScans: Accessor<ReturnType<typeof scanAssistantRetryStates>>[] = [];
  let newerRetryScanState = retainRetryScanState(() => tailAssistantRetryScan().state);
  for (let index = historySegments.length - 1; index >= 0; index -= 1) {
    const segment = historySegments[index]!;
    const seed = newerRetryScanState;
    const scan = createMemo(() =>
      scanAssistantRetryStates(segment.entries(), state.sessionStatus, seed())
    );
    historyAssistantRetryScans[index] = scan;
    newerRetryScanState = retainRetryScanState(() => scan().state);
  }
  const historyAssistantRetryStates = createMemo(() =>
    historyAssistantRetryScans.reduceRight<Map<string, AssistantRetryState>>(
      (merged, scan) => mergeSegmentMaps(merged, scan().states),
      new Map()
    )
  );
  const assistantRetryStates = createMemo(() =>
    mergeSegmentMaps(tailAssistantRetryScan().states, historyAssistantRetryStates())
  );
  const getErrorDetailsLayoutSegment = (
    entries: readonly MessageEntry[],
    retries: ReadonlyMap<string, string>
  ) => {
    trackMessageBlockExpansionState();
    const expandedMessageIds = new Set(
      entries.flatMap((message) =>
        getMessageBlockExpanded(getAssistantErrorDetailsExpansionKey(message.info.id))
          ? [message.info.id]
          : []
      )
    );
    const signatures = getErrorDetailsLayoutSignatures(entries, expandedMessageIds);
    for (const [id, signature] of signatures) {
      signatures.set(id, `${signature}:${retries.get(id) ?? 'error'}`);
    }
    return signatures;
  };
  const historyErrorDetailsLayoutSignatures = mergeHistorySegmentMaps(
    mapHistorySegments((segment, index) =>
      createMemo(() =>
        getErrorDetailsLayoutSegment(segment.entries(), historyAssistantRetryScans[index]!().states)
      )
    )
  );
  const errorDetailsLayoutSignatures = createMemo(() => {
    const signatures = mergeSegmentMaps(
      historyErrorDetailsLayoutSignatures(),
      getErrorDetailsLayoutSegment(tailMessages(), tailAssistantRetryScan().states)
    );
    const actionMessageID = errorActionMessageID();
    if (actionMessageID && signatures.has(actionMessageID)) {
      signatures.set(
        actionMessageID,
        `${signatures.get(actionMessageID)}:action:${state.selectedModel?.providerID ?? ''}`
      );
    }
    return signatures;
  });
  let previousErrorDetailsLayoutSignatures = new Map<string, string>();
  createEffect(errorDetailsLayoutSignatures, (current) => {
    scheduleChangedLayoutRowMeasurements(previousErrorDetailsLayoutSignatures, current);
    previousErrorDetailsLayoutSignatures = new Map(current);
  });
  return { assistantRetryStates };
}
