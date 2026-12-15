import { createMemo, type Accessor } from 'solid-js';
import type { AssistantActivityGroupInfo } from '../../lib/assistant-activity';
import type { MessageEntry } from '../../types';
import { projectAutomaticActionMessage } from '../message/UserMessageContent';
import type { MessageBlockBoundary, StreamingLayoutProjection } from './row-layout';

// Activity grouping, row boundaries, and empty-row classification never cross a user message.
// Splitting at the last one lets settled history be derived once while the trailing turn streams.
// History derivations must read history-restricted views of transient trailing-turn state so they
// rerun only when something that can affect a history row actually changes.

// Automatic-action prompts render as assistant activity and can join the previous group.
function startsSegment(message: MessageEntry) {
  return projectAutomaticActionMessage(message).info.role === 'user';
}

export function getHistorySegmentEnd(messages: readonly MessageEntry[]) {
  for (let index = messages.length - 1; index > 0; index -= 1) {
    if (startsSegment(messages[index]!)) return index;
  }
  return 0;
}

type ActivityGroups = Map<string, AssistantActivityGroupInfo[]>;

export type HistoryActivity = {
  snapshots: readonly MessageEntry[];
  presentation: symbol | null;
  groups: ActivityGroups;
  empty: Set<string>;
  // Identify the exact derivation extended by this pass without retaining a chain of old maps.
  version: symbol;
  reused?: { version: symbol; end: number };
};

// Compare immutable scan views, not the store proxies or the newly projected assistant wrappers.
// A prepend can extend an incomplete turn, including synthetic actions. Only a projected user
// resets both grouping and the preceding file-edit signature.
export function deriveHistoryActivity(
  previous: HistoryActivity | undefined,
  snapshots: readonly MessageEntry[],
  projected: readonly MessageEntry[],
  presentation: symbol | null,
  claimed: ReadonlySet<string>,
  published: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
  group: (entries: readonly MessageEntry[]) => ActivityGroups,
  classify: (entries: readonly MessageEntry[], groups: ActivityGroups) => Set<string>
): HistoryActivity {
  const version = Symbol();
  const full = () => {
    const groups = group(projected);
    return { snapshots, presentation, groups, empty: classify(projected, groups), version };
  };
  if (!previous || !presentation || presentation !== previous.presentation) return full();
  const added = snapshots.length - previous.snapshots.length;
  // An unchanged recent segment may still be notified by the new frozen segment's key claims.
  if (added < 0 || (added === 0 && snapshots !== previous.snapshots)) return full();
  let end = projected.length;
  for (let i = added; i < snapshots.length; i++) {
    if (snapshots[i] !== previous.snapshots[i - added]) return full();
    if (end === projected.length && projected[i]!.info.role === 'user') end = i;
  }
  if (end === projected.length) return full();

  const prefix = projected.slice(0, end);
  const groups = group(prefix);
  const taken = new Set(claimed);
  for (const list of groups.values()) for (const item of list) taken.add(item.key);
  const empty = classify(prefix, groups);
  for (let i = end; i < projected.length; i++) {
    const id = projected[i]!.info.id;
    const list = previous.groups.get(id);
    if (published.get(id) !== list) return full();
    if (list) {
      for (const item of list) {
        if (item.ownerMessageId !== id) continue;
        // A pinned owner must be reconsidered, and earlier groups get first choice of keys.
        const first = item.parts[0]!;
        if (first.messageID !== id || first.id !== item.ownerPartId || taken.has(item.key)) {
          return full();
        }
        taken.add(item.key);
      }
      groups.set(id, list);
    }
    if (previous.empty.has(id)) empty.add(id);
  }
  return {
    snapshots,
    presentation,
    groups,
    empty,
    version,
    reused: { version: previous.version, end },
  };
}

type BoundaryRows = {
  renderEmpty: ReadonlySet<string>;
  modelChanges: ReadonlySet<string>;
  dialogSummaries: ReadonlySet<string>;
};

export type HistoryBoundaries = {
  version: symbol;
  rows: BoundaryRows;
  boundaries: Map<string, MessageBlockBoundary>;
};

export function deriveHistoryBoundaries(
  previous: HistoryBoundaries | undefined,
  activity: HistoryActivity,
  projected: readonly MessageEntry[],
  rows: BoundaryRows,
  derive: (
    entries: readonly MessageEntry[],
    rows: BoundaryRows
  ) => Map<string, MessageBlockBoundary>
): HistoryBoundaries {
  const { version, reused } = activity;
  if (previous && reused?.version === previous.version) {
    const before = previous.rows;
    const boundaries = derive(projected.slice(0, reused.end), rows);
    for (let i = reused.end; i < projected.length; i++) {
      const id = projected[i]!.info.id;
      const boundary = previous.boundaries.get(id);
      if (
        !boundary ||
        before.renderEmpty.has(id) !== rows.renderEmpty.has(id) ||
        before.modelChanges.has(id) !== rows.modelChanges.has(id) ||
        before.dialogSummaries.has(id) !== rows.dialogSummaries.has(id)
      ) {
        return { version, rows, boundaries: derive(projected, rows) };
      }
      boundaries.set(id, boundary);
    }
    return { version, rows, boundaries };
  }
  return { version, rows, boundaries: derive(projected, rows) };
}

export type FrozenSegmentBoundary = { entry: MessageEntry | null; index: number };

const RECENT_HISTORY_WINDOW = 400;

/**
 * History is split again so a new turn only rederives a bounded recent segment. The frozen
 * boundary stays put until about two windows of newer history accumulate, and moves whenever its
 * message shifts or stops starting a segment.
 */
export function getFrozenSegmentBoundary(
  messages: readonly MessageEntry[],
  historyEnd: number,
  previous: FrozenSegmentBoundary,
  isBoundary: (message: MessageEntry) => boolean = startsSegment
): FrozenSegmentBoundary {
  if (previous.index <= historyEnd && historyEnd - previous.index < 2 * RECENT_HISTORY_WINDOW) {
    if (previous.index === 0) return previous;
    const entry = messages[previous.index];
    if (entry === previous.entry && isBoundary(entry)) return previous;
  }
  for (let index = historyEnd - RECENT_HISTORY_WINDOW; index > 0; index -= 1) {
    const entry = messages[index]!;
    if (isBoundary(entry)) return { entry, index };
  }
  return { entry: null, index: 0 };
}

export function sameFrozenSegmentBoundary(
  previous: FrozenSegmentBoundary,
  next: FrozenSegmentBoundary
) {
  return previous.index === next.index && previous.entry === next.entry;
}

/**
 * Settled history ranges for accumulators that continue from one range into the next. A new turn
 * only changes the recent range; the frozen range changes when its sticky boundary moves.
 */
export function createSettledHistoryRanges(entries: Accessor<readonly MessageEntry[]>) {
  const historyEnd = createMemo(() => getHistorySegmentEnd(entries()));
  const frozenBoundary = createMemo<FrozenSegmentBoundary>(
    (previous = { entry: null, index: 0 }) =>
      getFrozenSegmentBoundary(entries(), historyEnd(), previous),
    { equals: sameFrozenSegmentBoundary }
  );
  const frozen = createMemo(() => entries().slice(0, frozenBoundary().index), {
    equals: sameEntries,
  });
  const recent = createMemo(() => entries().slice(frozenBoundary().index, historyEnd()), {
    equals: sameEntries,
  });
  return { frozen, recent, historyEnd };
}

export function sameEntries<T>(previous: readonly T[], next: readonly T[]) {
  return previous.length === next.length && previous.every((entry, index) => entry === next[index]);
}

export function sameKeys(previous: ReadonlySet<string>, next: ReadonlySet<string>) {
  if (previous.size !== next.size) return false;
  for (const key of next) if (!previous.has(key)) return false;
  return true;
}

export function sameValues<T>(previous: ReadonlyMap<string, T>, next: ReadonlyMap<string, T>) {
  if (previous.size !== next.size) return false;
  for (const [key, value] of next) {
    if (previous.get(key) !== value || (value === undefined && !previous.has(key))) return false;
  }
  return true;
}

/** Restricts `${messageID}\u0000${partID}` keys to parts owned by the given messages. */
export function restrictPartKeys(keys: ReadonlySet<string>, messageIds: ReadonlySet<string>) {
  const restricted = new Set<string>();
  for (const key of keys) {
    const separator = key.indexOf('\u0000');
    if (messageIds.has(separator === -1 ? key : key.slice(0, separator))) restricted.add(key);
  }
  return restricted;
}

export function restrictMessageIds(ids: Iterable<string>, messageIds: ReadonlySet<string>) {
  const restricted = new Set<string>();
  for (const id of ids) if (messageIds.has(id)) restricted.add(id);
  return restricted;
}

export function restrictStreamingProjection(
  projection: StreamingLayoutProjection,
  partIds: ReadonlySet<string>,
  messageIds: ReadonlySet<string>
): StreamingLayoutProjection {
  const owned = projection.partId !== null && partIds.has(projection.partId);
  const restricted: StreamingLayoutProjection = {
    partId: owned ? projection.partId : null,
    text: owned ? projection.text : '',
  };
  if (projection.textByPartId) {
    const textByPartId = new Map<string, string>();
    for (const [partId, text] of projection.textByPartId) {
      if (partIds.has(partId)) textByPartId.set(partId, text);
    }
    restricted.textByPartId = textByPartId;
  }
  if (projection.hiddenPartKeys) {
    restricted.hiddenPartKeys = restrictPartKeys(projection.hiddenPartKeys, messageIds);
  }
  return restricted;
}

export function sameStreamingProjection(
  previous: StreamingLayoutProjection,
  next: StreamingLayoutProjection
) {
  return (
    previous.partId === next.partId &&
    previous.text === next.text &&
    (previous.textByPartId === next.textByPartId ||
      (!!previous.textByPartId &&
        !!next.textByPartId &&
        sameValues(previous.textByPartId, next.textByPartId))) &&
    (previous.hiddenPartKeys === next.hiddenPartKeys ||
      (!!previous.hiddenPartKeys &&
        !!next.hiddenPartKeys &&
        sameKeys(previous.hiddenPartKeys, next.hiddenPartKeys)))
  );
}

/** Joins per-message results in transcript order: every history message precedes the tail. */
export function mergeSegmentMaps<T>(history: ReadonlyMap<string, T>, tail: ReadonlyMap<string, T>) {
  const merged = new Map(history);
  for (const [messageId, value] of tail) merged.set(messageId, value);
  return merged;
}

type DialogSessionProjection = {
  id: string;
  parentID?: string;
  title: string;
  time: { created: number };
  cost?: number;
  tokens?: { input: number; output: number };
};

export function sameDialogSessions(
  previous: readonly DialogSessionProjection[],
  next: readonly DialogSessionProjection[]
) {
  return (
    previous.length === next.length &&
    next.every((session, index) => {
      const earlier = previous[index]!;
      return (
        earlier.id === session.id &&
        earlier.parentID === session.parentID &&
        earlier.title === session.title &&
        earlier.time.created === session.time.created &&
        Object.is(earlier.cost, session.cost) &&
        earlier.tokens?.input === session.tokens?.input &&
        earlier.tokens?.output === session.tokens?.output &&
        !earlier.tokens === !session.tokens
      );
    })
  );
}

export function sameChildRuns<T extends MessageEntry>(
  previous: ReadonlyMap<string, readonly T[]>,
  next: ReadonlyMap<string, readonly T[]>
) {
  if (previous.size !== next.size) return false;
  for (const [parentId, runs] of next) {
    const earlier = previous.get(parentId);
    if (
      !earlier ||
      earlier.length !== runs.length ||
      runs.some(
        (run, index) => run.info !== earlier[index]!.info || run.parts !== earlier[index]!.parts
      )
    ) {
      return false;
    }
  }
  return true;
}
