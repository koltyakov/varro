import { createEffect, createMemo, onCleanup, untrack } from 'solid-js';
import {
  state,
  messageStructureVersion,
  messageInfoVersion,
  groupActiveEdits,
} from '../../lib/state';
import { isAssistantMessage } from '../../lib/message-metrics';
import type { AssistantMessage, MessageEntry } from '../../types';
import { modelSupportsReasoning } from '../../lib/model-capabilities';
import { formatLabelWithProvider, formatModelName, formatVariantLabel } from '../../lib/format';
import { getTrailingFileEventSignature } from '../../lib/message-event-collapse';
import {
  collectFileEditTotals,
  publishFileEditTotals,
  sameFileEditTotalsMap,
  type FileEditTotals,
} from '../../lib/file-edit-totals';
import { type ModelChangeInfo } from './MessageRows';
import { mergeSegmentMaps } from './history-segments';
import type { createSegments } from './transcript-segments';

interface RowMetadataOptions {
  segments: Pick<ReturnType<typeof createSegments>, 'tailMessages' | 'chainHistorySegments'>;
}

export function createRowMetadata(host: RowMetadataOptions) {
  const { tailMessages, chainHistorySegments } = host.segments;

  const getModelChangeSegment = (
    entries: readonly MessageEntry[],
    providerMap: ReadonlyMap<string, (typeof state.providers)[number]>,
    initialPrevious: AssistantMessage | undefined
  ) => {
    const result = new Map<string, ModelChangeInfo>();
    let previous = initialPrevious;
    for (const msg of entries) {
      if (!isAssistantMessage(msg.info)) continue;
      // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
      const cur = msg.info as AssistantMessage;
      if (cur.mode === 'subagent') continue;
      if (msg.parts.some((part) => part.type === 'compaction')) continue;
      // Model-less status rows neither announce a switch nor replace the last known model.
      if (!cur.providerID || !cur.modelID) continue;
      if (
        previous &&
        (previous.providerID !== cur.providerID ||
          previous.modelID !== cur.modelID ||
          previous.variant !== cur.variant)
      ) {
        const previousProvider = providerMap.get(previous.providerID);
        const currentProvider = providerMap.get(cur.providerID);
        const fromProvider = previousProvider?.name || previous.providerID;
        const toProvider = currentProvider?.name || cur.providerID;
        const fromModel = formatModelName(
          previousProvider?.models[previous.modelID]?.name || previous.modelID
        );
        const toModel = formatModelName(currentProvider?.models[cur.modelID]?.name || cur.modelID);
        const fromReasoning = previous.variant
          ? formatVariantLabel(previous.variant)
          : modelSupportsReasoning(previous.providerID, previous.modelID, state.providers)
            ? 'Default'
            : 'No thinking';
        const toReasoning = cur.variant
          ? formatVariantLabel(cur.variant)
          : modelSupportsReasoning(cur.providerID, cur.modelID, state.providers)
            ? 'Default'
            : 'No thinking';
        const providerChanged = previous.providerID !== cur.providerID;
        const modelChanged = previous.modelID !== cur.modelID;
        const reasoningChanged = fromReasoning !== toReasoning;

        if (providerChanged || modelChanged || reasoningChanged) {
          const normalFrom = providerChanged
            ? formatLabelWithProvider(`${fromModel} ${fromReasoning}`, fromProvider)
            : `${fromModel} ${fromReasoning}`;
          const normalTo = providerChanged
            ? formatLabelWithProvider(`${toModel} ${toReasoning}`, toProvider)
            : modelChanged
              ? `${toModel} ${toReasoning}`
              : toReasoning;
          const narrowFrom = providerChanged
            ? formatLabelWithProvider(fromModel, fromProvider)
            : modelChanged
              ? fromModel
              : fromReasoning;
          const narrowTo = providerChanged
            ? formatLabelWithProvider(
                `${toModel}${reasoningChanged ? ` ${toReasoning}` : ''}`,
                toProvider
              )
            : modelChanged
              ? `${toModel}${reasoningChanged ? ` ${toReasoning}` : ''}`
              : toReasoning;
          result.set(msg.info.id, {
            normalFrom,
            normalTo,
            narrowFrom,
            narrowTo,
            from: formatLabelWithProvider(`${fromModel} ${fromReasoning}`, fromProvider),
            to: formatLabelWithProvider(`${toModel} ${toReasoning}`, toProvider),
          });
        }
      }
      previous = cur;
    }
    return { result, previous };
  };
  // Tracked so it is current whenever the version-driven tail pass reads it.
  const historyModelChangeSegments = chainHistorySegments<ReturnType<typeof getModelChangeSegment>>(
    (segment, previous) =>
      createMemo(() =>
        getModelChangeSegment(
          segment.entries(),
          new Map(state.providers.map((p) => [p.id, p])),
          previous?.().previous
        )
      )
  );
  const historyModelChanges = createMemo(() => ({
    result: historyModelChangeSegments.reduce(
      (merged, segment) => mergeSegmentMaps(merged, segment().result),
      new Map<string, ModelChangeInfo>()
    ),
    previous: historyModelChangeSegments.at(-1)!().previous,
  }));
  const modelChangeMap = createMemo(() => {
    messageInfoVersion();
    const providerMap = new Map(state.providers.map((p) => [p.id, p]));
    const tail = tailMessages();
    // Tracked: a new user record moves the boundary, and an untracked read in that flush
    // returns history from before the move and never reruns when it settles.
    const history = historyModelChanges();
    return untrack(() => {
      return mergeSegmentMaps(
        history.result,
        getModelChangeSegment(tail, providerMap, history.previous).result
      );
    });
  });

  const getTrailingFileEventSignatureSegment = (
    entries: readonly MessageEntry[],
    initialSignature: string | null
  ) => {
    const result = new Map<string, string | null>();
    let previousTrailingSignature = initialSignature;

    for (const msg of entries) {
      result.set(msg.info.id, previousTrailingSignature);

      if (!isAssistantMessage(msg.info)) {
        previousTrailingSignature = null;
        continue;
      }

      previousTrailingSignature = getTrailingFileEventSignature(msg.parts);
    }

    return { result, trailingSignature: previousTrailingSignature };
  };
  // Tracked so it is current whenever the version-driven tail pass reads it.
  const historyTrailingFileEventSignatureSegments = chainHistorySegments<
    ReturnType<typeof getTrailingFileEventSignatureSegment>
  >((segment, previous) =>
    createMemo(() =>
      getTrailingFileEventSignatureSegment(
        segment.entries(),
        previous?.().trailingSignature ?? null
      )
    )
  );
  const historyTrailingFileEventSignatures = createMemo(() => ({
    result: historyTrailingFileEventSignatureSegments.reduce(
      (merged, segment) => mergeSegmentMaps(merged, segment().result),
      new Map<string, string | null>()
    ),
    trailingSignature: historyTrailingFileEventSignatureSegments.at(-1)!().trailingSignature,
  }));
  const noTrailingFileEventSignatures = new Map<string, string | null>();
  const previousTrailingFileEventSignatureMap = createMemo(() => {
    // Grouped edits behave like other tools: a leading same-file edit keeps its own activity row
    // instead of collapsing into the previous step's edit.
    if (groupActiveEdits()) return noTrailingFileEventSignatures;
    messageStructureVersion();
    const tail = tailMessages();
    // Tracked for the same reason as modelChangeMap: a new user record moves the boundary.
    const history = historyTrailingFileEventSignatures();
    return untrack(() => {
      return mergeSegmentMaps(
        history.result,
        getTrailingFileEventSignatureSegment(tail, history.trailingSignature).result
      );
    });
  });
  // Combined counts for edit cards. Settled history keeps its results while the tail updates, and a
  // tail edit that collapses into a history card overrides that card's entry.
  const historyFileEditTotals = chainHistorySegments<ReturnType<typeof collectFileEditTotals>>(
    (segment, previous) =>
      createMemo((prior?: ReturnType<typeof collectFileEditTotals>) =>
        collectFileEditTotals(
          segment.entries(),
          previous?.().chain ?? null,
          prior?.totals,
          !groupActiveEdits()
        )
      )
  );
  const fileEditTotals = createMemo(
    (previous?: ReadonlyMap<string, FileEditTotals>) => {
      messageStructureVersion();
      const history = historyFileEditTotals.map((segment) => segment());
      const tail = tailMessages();
      const merge = !groupActiveEdits();
      return untrack(() =>
        mergeSegmentMaps(
          history.reduce<ReadonlyMap<string, FileEditTotals>>(
            (merged, segment) => mergeSegmentMaps(merged, segment.totals),
            new Map()
          ),
          collectFileEditTotals(tail, history.at(-1)?.chain ?? null, previous, merge).totals
        )
      );
    },
    { equals: sameFileEditTotalsMap }
  );
  createEffect(fileEditTotals, (totals) => publishFileEditTotals(totals));
  onCleanup(() => publishFileEditTotals(null));
  return { modelChangeMap, previousTrailingFileEventSignatureMap };
}
