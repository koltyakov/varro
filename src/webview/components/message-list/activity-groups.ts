import { createRenderEffect, createEffect, createMemo, untrack, type Accessor } from 'solid-js';
import {
  getAssistantActivityPartKey,
  getAssistantActivityGroupMap,
  isAssistantActivityPart,
  isAssistantActivityPartRunning,
  preserveAssistantActivityGroupKeys,
  type AssistantActivityGroupInfo,
  type AssistantActivityPart,
} from '../../lib/assistant-activity';
import { shouldShowAssistantPartInline } from '../../lib/part-utils';
import type { MessageEntry, Part } from '../../types';
import {
  getMessageBlockExpanded,
  trackMessageBlockExpansionState,
} from '../../lib/tool-call-expansion-state';
import {
  getCompactActivityDisclosureLayoutSignatures,
  getRenderEmptyMessageIds,
  hasVisibleProjectedText,
} from './row-layout';
import {
  deriveHistoryActivity,
  type HistoryActivity,
  mergeSegmentMaps,
  sameKeys,
} from './history-segments';
import type { StreamingPresentation } from './streaming-presentation';
import type { StreamingLayoutProjection } from './row-layout';
import type { VisibleScrollAnchor } from './anchor-capture';
import type { createSegments } from './transcript-segments';
import type { createActivityLayout } from './activity-layout';

export type ActivitySegmentState = {
  activeMessageIds: Accessor<ReadonlySet<string>>;
  canCompact: (part: AssistantActivityPart) => boolean;
  hiddenParts: Accessor<ReadonlySet<string>>;
  visibleActive: Accessor<ReadonlySet<string>>;
  retained: Accessor<ReadonlySet<string>>;
  exiting: Accessor<ReadonlySet<string>>;
  streaming: Accessor<StreamingLayoutProjection>;
};
interface ActivityGroupsOptions {
  segments: Pick<
    ReturnType<typeof createSegments>,
    | 'historySegments'
    | 'mapHistorySegments'
    | 'mergeHistorySegmentMaps'
    | 'streamingLayoutProjection'
  >;
  activityLayout: Pick<
    ReturnType<typeof createActivityLayout>,
    | 'historyCompactActivityMessages'
    | 'tailCompactActivityMessages'
    | 'activeActivityMessageIds'
    | 'canCompactActivityPart'
    | 'historySegmentActivity'
  >;
  presentation: StreamingPresentation;
  retainedActivityPartKeys: Accessor<ReadonlySet<string>>;
  exitingActivityPartKeys: Accessor<ReadonlySet<string>>;
  visibleActiveActivityPartKeys: Accessor<ReadonlySet<string>>;
  scheduleChangedLayoutRowMeasurements: (
    previous: ReadonlyMap<string, string>,
    current: ReadonlyMap<string, string>,
    preferredAnchor?: VisibleScrollAnchor | null,
    layout?: 'activity-group'
  ) => void;
  reserveCollapsedActivityGroupSpace: (groupKeys: ReadonlySet<string>) => void;
}

export function createActivityGroups(host: ActivityGroupsOptions) {
  const {
    presentation,
    retainedActivityPartKeys,
    exitingActivityPartKeys,
    visibleActiveActivityPartKeys,
    scheduleChangedLayoutRowMeasurements,
    reserveCollapsedActivityGroupSpace,
  } = host;
  const {
    historySegments,
    mapHistorySegments,
    mergeHistorySegmentMaps,
    streamingLayoutProjection,
  } = host.segments;
  const {
    historyCompactActivityMessages,
    tailCompactActivityMessages,
    activeActivityMessageIds,
    canCompactActivityPart,
    historySegmentActivity,
  } = host.activityLayout;

  const tailActivitySegmentState: ActivitySegmentState = {
    activeMessageIds: activeActivityMessageIds,
    canCompact: canCompactActivityPart,
    hiddenParts: () => presentation.hiddenParts(),
    visibleActive: visibleActiveActivityPartKeys,
    retained: retainedActivityPartKeys,
    exiting: exitingActivityPartKeys,
    streaming: streamingLayoutProjection,
  };
  // Both segments preserve keys against the latest combined map, as one full pass would.
  let previousAssistantActivityGroupMap: ReadonlyMap<
    string,
    readonly AssistantActivityGroupInfo[]
  > = new Map();
  const getAssistantActivityGroupSegment = (
    activityMessages: readonly MessageEntry[],
    segment: ActivitySegmentState,
    claimedKeys?: ReadonlySet<string>
  ) => {
    trackMessageBlockExpansionState();
    const activeMessageIds = segment.activeMessageIds();
    const streaming = segment.streaming();
    const hiddenParts = segment.hiddenParts();
    const isBoundaryPart = (part: Part) =>
      isAssistantActivityPart(part) && segment.canCompact(part)
        ? false
        : part.type === 'text'
          ? hasVisibleProjectedText(part, streaming)
          : shouldShowAssistantPartInline(part);
    const isNormallyIncluded = (part: AssistantActivityPart) => {
      if (!segment.canCompact(part)) return false;
      const key = getAssistantActivityPartKey(part);
      if (hiddenParts.has(key)) return false;
      return (
        !isAssistantActivityPartRunning(part) ||
        !activeMessageIds.has(part.messageID) ||
        segment.visibleActive().has(key) ||
        // Stop groups the preview before the part ends. Late progress can make the
        // turn active again, but the grouped part no longer has a tray to return to.
        presentation.isGroupedActivity(key)
      );
    };
    // Within one message the tray carries the summary above its tool. Pinning it to a later part
    // would put it below the tray and drop the tray by a row once the first part groups.
    const ownerIsTransitioning = (
      group: AssistantActivityGroupInfo,
      previousGroup: AssistantActivityGroupInfo
    ) => {
      if (group.ownerMessageId === previousGroup.ownerMessageId) return false;
      const ownerKey = `${group.ownerMessageId}\u0000${group.ownerPartId}`;
      return segment.retained().has(ownerKey) || segment.exiting().has(ownerKey);
    };
    // Every group is indexed under each message it spans, so this segment's own entries hold
    // every previous group that can match one of its parts.
    const previous = new Map<string, readonly AssistantActivityGroupInfo[]>();
    for (const message of activityMessages) {
      const groups = previousAssistantActivityGroupMap.get(message.info.id);
      if (groups) previous.set(message.info.id, groups);
    }
    return preserveAssistantActivityGroupKeys(
      getAssistantActivityGroupMap(activityMessages, isNormallyIncluded, isBoundaryPart),
      previous,
      { pinPreviousOwner: ownerIsTransitioning, claimedKeys }
    );
  };
  const getRenderEmptySegment = (
    activityMessages: readonly MessageEntry[],
    groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
    segment: ActivitySegmentState
  ) =>
    getRenderEmptyMessageIds(
      activityMessages,
      groups,
      (key) => getMessageBlockExpanded(key) ?? false,
      {
        delayed: segment.hiddenParts(),
        visibleActive: segment.visibleActive(),
        retained: segment.retained(),
        exiting: segment.exiting(),
      },
      segment.streaming()
    );
  // Each segment treats keys claimed by earlier groups as taken, as one full pass would.
  const historyActivity: Accessor<HistoryActivity>[] = [];
  let historyActivityGroupKeys: Accessor<ReadonlySet<string>> = () => new Set<string>();
  for (const index of historySegments.keys()) {
    const claimedKeys = historyActivityGroupKeys;
    const segment = historySegmentActivity[index]!;
    const activity = createMemo<HistoryActivity>((previous) => {
      trackMessageBlockExpansionState();
      const claimed = claimedKeys();
      return deriveHistoryActivity(
        previous,
        historySegments[index]!.entries(),
        historyCompactActivityMessages[index]!(),
        segment.settledPresentation(),
        claimed,
        previousAssistantActivityGroupMap,
        (entries) => getAssistantActivityGroupSegment(entries, segment, claimed),
        (entries, groups) => getRenderEmptySegment(entries, groups, segment)
      );
    });
    historyActivity.push(activity);
    historyActivityGroupKeys = createMemo<ReadonlySet<string>>(
      () =>
        new Set([
          ...claimedKeys(),
          ...[...activity().groups.values()].flatMap((segmentGroups) =>
            segmentGroups.map(({ key }) => key)
          ),
        ]),
      { equals: sameKeys }
    );
  }
  const historyAssistantActivityGroupMap = mergeHistorySegmentMaps(
    historyActivity.map((activity) => () => activity().groups)
  );
  const tailAssistantActivityGroupMap = createMemo(() =>
    getAssistantActivityGroupSegment(
      tailCompactActivityMessages(),
      tailActivitySegmentState,
      historyActivityGroupKeys()
    )
  );
  const assistantActivityGroupMap = createMemo(() => {
    const current = mergeSegmentMaps(
      historyAssistantActivityGroupMap(),
      tailAssistantActivityGroupMap()
    );
    previousAssistantActivityGroupMap = current;
    return current;
  });
  type ActivityGroupMaps = Record<
    'history' | 'tail' | 'combined',
    ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>
  >;
  let previousActivityGroupMaps: ActivityGroupMaps = {
    history: new Map(),
    tail: new Map(),
    combined: new Map(),
  };
  createRenderEffect(
    () => {
      const previous = previousActivityGroupMaps;
      const current = assistantActivityGroupMap();
      const history = historyAssistantActivityGroupMap();
      const tail = tailAssistantActivityGroupMap();
      // Unchanged history keeps its group objects and keys, so only tail groups can disappear.
      const historyUnchanged = history === previous.history;
      const currentGroups = new Set([...(historyUnchanged ? tail : current).values()].flat());
      const currentKeys = new Set([...currentGroups].map(({ key }) => key));
      if (historyUnchanged) for (const key of historyActivityGroupKeys()) currentKeys.add(key);
      const currentPartKeys = new Set(
        [...currentGroups].flatMap((group) => group.parts.map(getAssistantActivityPartKey))
      );
      const disappearedKeys = new Set<string>();
      const previousGroups = historyUnchanged ? previous.tail : previous.combined;
      for (const group of new Set([...previousGroups.values()].flat())) {
        if (
          !currentKeys.has(group.key) &&
          group.parts.every((part) => currentPartKeys.has(getAssistantActivityPartKey(part)))
        ) {
          disappearedKeys.add(group.key);
        }
      }
      return { history, tail, combined: current, disappearedKeys };
    },
    ({ disappearedKeys, ...maps }) => {
      // Sample scroll ownership once at the merge, before the old summaries unmount.
      if (disappearedKeys.size) untrack(() => reserveCollapsedActivityGroupSpace(disappearedKeys));
      previousActivityGroupMaps = maps;
    }
  );
  const getCompactActivityDisclosureLayoutSegment = (
    groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
    segment: ActivitySegmentState
  ) => {
    trackMessageBlockExpansionState();
    return getCompactActivityDisclosureLayoutSignatures(
      groups,
      (key) => getMessageBlockExpanded(key) ?? false,
      (part) => {
        const key = getAssistantActivityPartKey(part);
        if (segment.visibleActive().has(key)) return 'active';
        if (segment.retained().has(key)) return 'retained';
        if (segment.exiting().has(key)) return 'exiting';
        return 'grouped';
      }
    );
  };
  const historyCompactActivityDisclosureLayoutSignatures = mergeHistorySegmentMaps(
    mapHistorySegments((_segment, index) =>
      createMemo(() =>
        getCompactActivityDisclosureLayoutSegment(
          historyActivity[index]!().groups,
          historySegmentActivity[index]!
        )
      )
    )
  );
  const compactActivityDisclosureLayoutSignatures = createMemo(() =>
    mergeSegmentMaps(
      historyCompactActivityDisclosureLayoutSignatures(),
      getCompactActivityDisclosureLayoutSegment(
        tailAssistantActivityGroupMap(),
        tailActivitySegmentState
      )
    )
  );
  let previousCompactActivityDisclosureLayoutSignatures = new Map<string, string>();

  createEffect(compactActivityDisclosureLayoutSignatures, (current) => {
    scheduleChangedLayoutRowMeasurements(
      previousCompactActivityDisclosureLayoutSignatures,
      current,
      undefined,
      'activity-group'
    );
    previousCompactActivityDisclosureLayoutSignatures = new Map(current);
  });
  return {
    tailActivitySegmentState,
    getRenderEmptySegment,
    historyActivity,
    tailAssistantActivityGroupMap,
    assistantActivityGroupMap,
  };
}
