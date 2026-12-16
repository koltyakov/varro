import { createEffect, createMemo, type Accessor } from 'solid-js';
import { state, showThinking } from '../../lib/state';
import {
  getAssistantActivityPartKey,
  type AssistantActivityGroupInfo,
} from '../../lib/assistant-activity';
import { isAssistantMessage } from '../../lib/message-metrics';
import type { MessageEntry } from '../../types';
import {
  getMessageBlockExpanded,
  trackMessageBlockExpansionState,
} from '../../lib/tool-call-expansion-state';
import { type ModelChangeInfo } from './MessageRows';
import {
  getBorderedAdjacencyLayoutSegment,
  getMessageBlockBoundaryMap,
  sameMessageBlockBoundaries,
} from './row-layout';
import {
  deriveHistoryBoundaries,
  type HistoryBoundaries,
  mergeSegmentMaps,
} from './history-segments';
import type { createRequests } from './pending-requests';
import type { VisibleScrollAnchor } from './anchor-capture';
import type { createDialogSummaries } from './dialog-summaries';
import type { ActivitySegmentState, createActivityGroups } from './activity-groups';
import type { createSegments } from './transcript-segments';
import type { createActivityLayout } from './activity-layout';

interface RowBoundariesOptions {
  segments: Pick<
    ReturnType<typeof createSegments>,
    | 'tailMessages'
    | 'historySegments'
    | 'mapHistorySegments'
    | 'chainHistorySegments'
    | 'mergeHistorySegmentMaps'
  >;
  requests: Pick<
    ReturnType<typeof createRequests>,
    'permissionRequestsByToolCall' | 'getQuestionRequestForTool' | 'getPermissionMatchForTool'
  >;
  activityLayout: Pick<
    ReturnType<typeof createActivityLayout>,
    'historyCompactActivityMessages' | 'tailCompactActivityMessages' | 'historySegmentActivity'
  >;
  activityGroups: Pick<
    ReturnType<typeof createActivityGroups>,
    'tailActivitySegmentState' | 'historyActivity' | 'tailAssistantActivityGroupMap'
  >;
  dialogSummaries: Pick<
    ReturnType<typeof createDialogSummaries>,
    'rowAssistantDialogSummaryMap' | 'knownZeroHeightMessageIds'
  >;
  scheduleChangedLayoutRowMeasurements: (
    previous: ReadonlyMap<string, string>,
    current: ReadonlyMap<string, string>,
    preferredAnchor?: VisibleScrollAnchor | null,
    layout?: 'activity-group'
  ) => void;
  modelChangeMap: Accessor<Map<string, ModelChangeInfo>>;
}

export function createRowBoundaries(host: RowBoundariesOptions) {
  const { scheduleChangedLayoutRowMeasurements, modelChangeMap } = host;
  const {
    tailMessages,
    historySegments,
    mapHistorySegments,
    chainHistorySegments,
    mergeHistorySegmentMaps,
  } = host.segments;
  const { permissionRequestsByToolCall, getQuestionRequestForTool, getPermissionMatchForTool } =
    host.requests;
  const { historyCompactActivityMessages, tailCompactActivityMessages, historySegmentActivity } =
    host.activityLayout;
  const { tailActivitySegmentState, historyActivity, tailAssistantActivityGroupMap } =
    host.activityGroups;
  const { rowAssistantDialogSummaryMap, knownZeroHeightMessageIds } = host.dialogSummaries;

  const getMessageBlockBoundarySegment = (
    activityMessages: readonly MessageEntry[],
    groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
    segment: ActivitySegmentState,
    rowIds: {
      renderEmpty: ReadonlySet<string>;
      modelChanges: ReadonlySet<string>;
      dialogSummaries: ReadonlySet<string>;
    }
  ) => {
    trackMessageBlockExpansionState();
    const waitingActivityPartKeys = new Set<string>();
    const trailingPermissionMessageIds = new Set<string>();
    const checkPermissions = !state.messagesLoading && permissionRequestsByToolCall().size > 0;
    for (const message of checkPermissions ? activityMessages : []) {
      if (!isAssistantMessage(message.info)) continue;
      for (const part of message.parts) {
        if (part.type !== 'tool') continue;
        const match = getPermissionMatchForTool(part);
        if (!match) continue;
        waitingActivityPartKeys.add(getAssistantActivityPartKey(part));
        if (!getQuestionRequestForTool(part) && match.isActive && match.isPrimaryOwner) {
          trailingPermissionMessageIds.add(message.info.id);
        }
      }
    }
    return getMessageBlockBoundaryMap(activityMessages, groups, {
      delayedActivityPartKeys: segment.hiddenParts(),
      expandedActivityGroup: (key) => getMessageBlockExpanded(key) ?? false,
      renderEmptyMessageIds: rowIds.renderEmpty,
      showThinking: showThinking(),
      streaming: segment.streaming(),
      visibleActiveActivityPartKeys: segment.visibleActive(),
      retainedActivityPartKeys: segment.retained(),
      trailingPermissionMessageIds,
      exitingActivityPartKeys: segment.exiting(),
      waitingActivityPartKeys,
      modelChangeMessageIds: rowIds.modelChanges,
      dialogSummaryMessageIds: rowIds.dialogSummaries,
    });
  };
  const historyMessageBlockBoundarySegments = mapHistorySegments((segment, index) => {
    const renderEmpty = segment.restrictMessages(knownZeroHeightMessageIds);
    const modelChanges = segment.restrictMessages(() => modelChangeMap().keys());
    const dialogSummaries = segment.restrictMessages(() => rowAssistantDialogSummaryMap().keys());
    const layout = createMemo<HistoryBoundaries>((previous) => {
      const activity = historyActivity[index]!();
      return deriveHistoryBoundaries(
        previous,
        activity,
        historyCompactActivityMessages[index]!(),
        {
          renderEmpty: renderEmpty(),
          modelChanges: modelChanges(),
          dialogSummaries: dialogSummaries(),
        },
        (entries, rows) =>
          getMessageBlockBoundarySegment(
            entries,
            activity.groups,
            historySegmentActivity[index]!,
            rows
          )
      );
    });
    return { renderEmpty, boundaries: () => layout().boundaries };
  });
  const historyMessageBlockBoundaryMap = mergeHistorySegmentMaps(
    historyMessageBlockBoundarySegments.map(({ boundaries }) => boundaries)
  );
  // Paced text can change without changing row boundaries. Compare the bounded tail before
  // merging it with history, so those updates do not copy and invalidate the full transcript.
  const tailMessageBlockBoundaryMap = createMemo(
    () =>
      getMessageBlockBoundarySegment(
        tailCompactActivityMessages(),
        tailAssistantActivityGroupMap(),
        tailActivitySegmentState,
        {
          renderEmpty: knownZeroHeightMessageIds(),
          modelChanges: new Set(modelChangeMap().keys()),
          dialogSummaries: new Set(rowAssistantDialogSummaryMap().keys()),
        }
      ),
    { equals: sameMessageBlockBoundaries }
  );
  const messageBlockBoundaryMap = createMemo(() =>
    mergeSegmentMaps(historyMessageBlockBoundaryMap(), tailMessageBlockBoundaryMap())
  );
  const historyBorderedAdjacency = chainHistorySegments<
    ReturnType<typeof getBorderedAdjacencyLayoutSegment>
  >((segment, previous) => {
    const index = historySegments.indexOf(segment);
    const { boundaries, renderEmpty } = historyMessageBlockBoundarySegments[index]!;
    return createMemo(() =>
      getBorderedAdjacencyLayoutSegment(
        segment.entries(),
        boundaries(),
        renderEmpty(),
        previous?.().lastVisible ?? null
      )
    );
  });
  const borderedAdjacencyLayoutSignatures = createMemo(() => {
    const history = historyBorderedAdjacency.map((adjacency) => adjacency());
    return [
      ...history.map(({ signatures }) => signatures),
      getBorderedAdjacencyLayoutSegment(
        tailMessages(),
        messageBlockBoundaryMap(),
        knownZeroHeightMessageIds(),
        history.at(-1)?.lastVisible ?? null
      ).signatures,
    ].reduce<Map<string, string>>(
      (merged, signatures) => mergeSegmentMaps(merged, signatures),
      new Map()
    );
  });
  let previousBorderedAdjacencyLayoutSignatures: Map<string, string> | null = null;

  createEffect(borderedAdjacencyLayoutSignatures, (current) => {
    if (previousBorderedAdjacencyLayoutSignatures === null) {
      previousBorderedAdjacencyLayoutSignatures = new Map(current);
      return;
    }
    scheduleChangedLayoutRowMeasurements(previousBorderedAdjacencyLayoutSignatures, current);
    previousBorderedAdjacencyLayoutSignatures = new Map(current);
  });
  return { messageBlockBoundaryMap };
}
