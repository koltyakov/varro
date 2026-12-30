import { createSignal, untrack, type Accessor, type SignalOptions } from 'solid-js';

import { isFunction } from '../../lib/runtime-values';
import { isWorkspaceDirectoryText } from '../../lib/part-utils';
import type { Part } from '../../types';

const COLLECT_MS = 100;
const ACTIVITY_ADMISSION_MS = 120;
const MAX_VISIBLE_ACTIVITY_PER_SEGMENT = 1;
const SHORT_ACTIVITY_MS = 500;
const LONG_TOOL_MS = 3_000;
const TOOL_ROTATION_MS = 1_000;
const ACTIVITY_PAINT_FALLBACK_MS = 250;
const MIN_ACTIVITY_PREVIEW_MS = 600;
const PREVIEW_MS = 1_200;
const INITIAL_PREVIEW_MS = 2_000;
const TEXT_INTERVAL_MS = 32;
const TEXT_CATCHUP_MS = 256;
const OVERLAPPING_TEXT_QUIET_MS = 500;
const MAX_WAIT_MS = 2_000;
const ACTIVITY_EXIT_MS = 420;
const ACTIVITY_EXIT_GRACE_MS = 250;

type ItemIdentity = { key: string; partId: string };
export type PresentationItem = ItemIdentity &
  (
    | { kind: 'text'; text: string; streamingMessageId?: string }
    | {
        kind: 'activity';
        running: boolean;
        active: boolean;
        expanded: boolean;
        /** The provider may keep reasoning open while the answer is already streaming. */
        groupOnContent?: boolean;
        animateExit: boolean;
        /** Finished before it became compactable, so it groups without a preview. */
        settled?: boolean;
        /**
         * Activities with the same key share their segment's preview slot: they are admitted next
         * to each other and leave it together, instead of replacing each other one at a time.
         */
        accumulateKey?: string;
        startedAt?: number;
        durationMs?: number;
      }
    | { kind: 'instant' }
  );
type Burst = {
  showAt: number;
  visibleAt: number | null;
  duration: number;
  nextAdmissionAt: number;
  pendingPaintKey: string | null;
  paintDeadline: number;
};
type Entry = {
  item: PresentationItem;
  arrivedAt: number;
  admitted: boolean;
  text: Accessor<string>;
  currentText: Accessor<string>;
  setText(value: string): void;
  pending: Accessor<boolean>;
  setPending(value: boolean): void;
  target: string;
  textChangedAt: number;
  catchupAt: number | null;
  nextTextAt: number;
  showAt: number;
  queuedActivity: boolean;
  visibleAt: number | null;
  previewUntil: number | null;
  burst: Burst | null;
  phase: 'delayed' | 'visible' | 'paused' | 'exiting' | 'grouped';
  exitDeadline: number;
  exitGeneration: number;
};

type ToolRotation = {
  anchorKey: string;
  currentKey: string;
  lastQueuedKey: string;
  until: number;
};

/** Activities between content boundaries. Each segment paints in its own place and owns one slot. */
type ActivitySegment = {
  key: string;
  entries: Entry[];
  slots: number;
};

export function getPresentationPartKey(part: Pick<Part, 'messageID' | 'id'>): string {
  return `${part.messageID}\u0000${part.id}`;
}

function isContentBoundary(item: PresentationItem): boolean {
  return item.kind === 'instant' || (item.kind === 'text' && item.text.trim() !== '');
}

function activityPreviewDeadline(entry: Entry, now: number): number {
  if (entry.previewUntil !== null) return entry.previewUntil;
  return Math.max(
    (entry.burst?.visibleAt ?? now) + (entry.burst?.duration ?? PREVIEW_MS),
    (entry.visibleAt ?? now) + MIN_ACTIVITY_PREVIEW_MS
  );
}

function getAccumulateKey(entry: Entry): string | undefined {
  return entry.item.kind === 'activity' ? entry.item.accumulateKey : undefined;
}

function occupiesSlot(entry: Entry): boolean {
  return entry.phase === 'visible' || entry.phase === 'exiting';
}

/** Whether `entry` can take a preview slot in `segment` now. */
function hasPreviewSlot(entry: Entry, segment: ActivitySegment): boolean {
  if (segment.slots < MAX_VISIBLE_ACTIVITY_PER_SEGMENT) return true;
  const key = getAccumulateKey(entry);
  return (
    key !== undefined &&
    segment.entries.every((member) => !occupiesSlot(member) || getAccumulateKey(member) === key)
  );
}

/** A queued activity that previews in a block with other members of its segment. */
function joinsAccumulatedBlock(entry: Entry, segment: ActivitySegment): boolean {
  const key = getAccumulateKey(entry);
  return (
    key !== undefined &&
    segment.entries.some(
      (member) => member !== entry && member.phase !== 'grouped' && getAccumulateKey(member) === key
    )
  );
}

/**
 * Accumulated activities hold their shared slot until every member has been previewed and has
 * finished, so the block collapses once rather than shrinking member by member.
 */
function slotPreviewDeadline(entry: Entry, segment: ActivitySegment | undefined, now: number) {
  const deadline = activityPreviewDeadline(entry, now);
  const key = getAccumulateKey(entry);
  if (key === undefined || !segment) return deadline;
  let blockDeadline = deadline;
  for (const member of segment.entries) {
    if (member === entry || member.phase === 'grouped' || getAccumulateKey(member) !== key)
      continue;
    if (member.item.kind === 'activity' && member.item.running) return Number.POSITIVE_INFINITY;
    if (!occupiesSlot(member)) return Number.POSITIVE_INFINITY;
    blockDeadline = Math.max(blockDeadline, activityPreviewDeadline(member, now));
  }
  return blockDeadline;
}

function sameSet(previous: ReadonlySet<string>, next: ReadonlySet<string>) {
  return previous.size === next.size && [...next].every((key) => previous.has(key));
}

function sameMap<T>(previous: ReadonlyMap<string, T>, next: ReadonlyMap<string, T>) {
  return (
    previous.size === next.size && [...next].every(([key, value]) => previous.get(key) === value)
  );
}

type PresentationValue =
  | string
  | number
  | boolean
  | ReadonlySet<string>
  | ReadonlyMap<string, string>
  | ReadonlyMap<string, number>;

// Deadlines are an imperative state machine. Its current values must advance
// together inside one update, while Solid publishes the resulting UI atomically.
function createPresentationState<T extends PresentationValue>(
  initial: T,
  options?: SignalOptions<T>
): readonly [Accessor<T>, (next: T | ((previous: T) => T)) => void, Accessor<T>] {
  let current = initial;
  // SAFETY: This private controller state contains only scalar values, Sets, or Maps, never computation functions.
  const [read, publish] = createSignal<T>(initial as Exclude<T, Function>, options);
  return [
    read,
    (next) => {
      current = isFunction(next) ? next(current) : next;
      publish(() => current);
    },
    () => current,
  ];
}

// Prefer readable chunks without waiting for a closing Markdown construct or splitting a code point.
function nextTextEnd(text: string, start: number, count: number) {
  let end = Math.min(text.length, start + count);
  if (end === text.length) return end;
  const boundary = text.slice(end, end + 24).search(/\s/u);
  if (boundary >= 0) end += boundary + 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end += 1;
  return Math.min(text.length, end);
}

/** One view owns deadlines; row remounts only read its current presentation. */
export class StreamingPresentation {
  private entries = new Map<string, Entry>();
  private ordered: Entry[] = [];
  private scheduled: Entry[] = [];
  private promotedActivities = new Set<string>();
  private inspectedActivities = new Set<string>();
  private scope: string | null = null;
  private turn: string | null = null;
  private initialized = false;
  private disposed = false;
  private immediate = false;
  private keepRunningVisible = false;
  private toolRotations = new Map<string, ToolRotation>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private lastTextReleaseAt = Number.NEGATIVE_INFINITY;
  private readonly membership = createPresentationState<number>(0);
  private readonly revision = createPresentationState<number>(0);
  private readonly pendingState = createPresentationState<boolean>(false);
  private readonly visibleState = createPresentationState<ReadonlySet<string>>(new Set(), {
    equals: sameSet,
  });
  private readonly retainedState = createPresentationState<ReadonlySet<string>>(new Set(), {
    equals: sameSet,
  });
  private readonly exitingState = createPresentationState<ReadonlySet<string>>(new Set(), {
    equals: sameSet,
  });
  private readonly hiddenState = createPresentationState<ReadonlySet<string>>(new Set(), {
    equals: sameSet,
  });
  private readonly textGeometryState = createPresentationState<ReadonlyMap<string, string>>(
    new Map(),
    {
      equals: sameMap,
    }
  );
  private readonly runningToolCountState = createPresentationState<ReadonlyMap<string, number>>(
    new Map(),
    { equals: sameMap }
  );

  readonly version = this.revision[0];
  readonly pending = this.pendingState[0];
  readonly visibleActivity = this.visibleState[0];
  readonly retainedActivity = this.retainedState[0];
  readonly exitingActivity = this.exitingState[0];
  readonly hiddenParts = this.hiddenState[0];
  readonly textGeometry = this.textGeometryState[0];
  /** Tools running together in a segment, keyed by the tool that currently holds its slot. */
  readonly runningToolCounts = this.runningToolCountState[0];

  constructor(
    private readonly callbacks: {
      awaitingTextAdmission?: (part: Part, scope: string | null) => boolean;
      beforeExit: (keys: ReadonlySet<string>) => void;
      beforeGroup: (keys: ReadonlySet<string>) => void;
      beforeTrayChange?: (following: ItemIdentity, waiting: boolean) => void;
      beforeReplaceActivity?: (key: string) => void;
      afterExit: (key: string, complete: () => void) => void;
      afterShow?: (painted: () => void) => void;
      beforeLastExit: () => void;
    }
  ) {}

  readonly textForPart = (part: Part): string | undefined => {
    this.membership[0]();
    const entry = this.entries.get(getPresentationPartKey(part));
    if (entry?.item.kind === 'text') return entry.text();
    // A newly committed part can reach a row before the controller applies its source.
    // Membership notifies this reader when pacing takes over; don't briefly expose
    // the canonical text and unmount it again when the first paced value is empty.
    if (
      !entry &&
      this.initialized &&
      part.type === 'text' &&
      this.callbacks.awaitingTextAdmission?.(part, this.scope)
    )
      return '';
    return undefined;
  };

  // The full text queued for display, which can lead the paced prefix by one or more releases.
  readonly targetTextForPart = (part: Part): string | undefined => {
    this.membership[0]();
    const entry = this.entries.get(getPresentationPartKey(part));
    return entry?.item.kind === 'text' ? entry.target : undefined;
  };

  readonly isPartPending = (part: Part): boolean => {
    this.membership[0]();
    const entry = this.entries.get(getPresentationPartKey(part));
    return entry?.pending() ?? false;
  };

  isGroupedActivity(key: string): boolean {
    // The group projection already tracks hidden and visible previews. Track membership
    // here to distinguish a settled slot from a part the queue hasn't received yet.
    this.membership[0]();
    const entry = this.entries.get(key);
    return entry?.item.kind === 'activity' && entry.phase === 'grouped';
  }

  update(input: {
    scope: string | null;
    turn: string | null;
    items: readonly PresentationItem[];
    historyItemCount?: number;
    live: boolean;
    immediate: boolean;
    keepRunningVisible?: boolean;
  }): void {
    if (this.disposed) return;
    untrack(() => {
      const reset = this.scope !== input.scope;
      const initial = !this.initialized || reset;
      const replaced = reset || this.turn !== input.turn;
      if (replaced) {
        if (!reset)
          this.callbacks.beforeGroup(
            new Set([...this.visibleState[2](), ...this.retainedState[2]()])
          );
        this.clearTimer();
        this.lastTextReleaseAt = Number.NEGATIVE_INFINITY;
        this.entries.clear();
        this.ordered = [];
        this.scheduled = [];
        this.promotedActivities.clear();
        this.inspectedActivities.clear();
        this.toolRotations.clear();
        this.generation += 1;
      }
      this.scope = input.scope;
      this.turn = input.turn;
      this.initialized = true;
      this.immediate = input.immediate;
      this.keepRunningVisible = input.keepRunningVisible ?? false;
      const now = Date.now();
      let nextOrder: Entry[] | undefined;
      let itemIndex = 0;
      let membershipChanged = replaced;
      let previousBurst: Burst | null = null;
      for (const item of input.items) {
        let entry = this.entries.get(item.key);
        if (entry && entry.item.kind !== item.kind) entry = undefined;
        if (!entry) {
          const settled = item.kind === 'activity' && !item.running && !!item.settled;
          const snapshot = initial || itemIndex < (input.historyItemCount ?? 0);
          const paced = !snapshot && input.live && !input.immediate && !settled;
          const activity = item.kind === 'activity' && (paced || (item.running && item.active));
          const text = item.kind === 'text' && !paced ? item.text : '';
          const [displayed, setDisplayed, currentText] = createPresentationState(text);
          const [pending, setPending] = createPresentationState<boolean>(false);
          const burst: Burst | null = activity
            ? (previousBurst ?? {
                // A tool already running when the chat opens belongs in its first painted frame.
                // Waiting here shows Thinking first, then scrolls the tool in over it.
                showAt: snapshot ? now : now + COLLECT_MS,
                visibleAt: null,
                duration: snapshot ? INITIAL_PREVIEW_MS : PREVIEW_MS,
                nextAdmissionAt: 0,
                pendingPaintKey: null,
                paintDeadline: 0,
              })
            : null;
          entry = {
            item,
            arrivedAt: now,
            admitted: !paced,
            text: displayed,
            currentText,
            setText: setDisplayed,
            pending,
            setPending,
            target: text,
            textChangedAt: Number.NEGATIVE_INFINITY,
            catchupAt: null,
            nextTextAt: now,
            showAt:
              burst?.visibleAt !== null && burst?.visibleAt !== undefined
                ? now + COLLECT_MS
                : (burst?.showAt ?? now),
            burst,
            queuedActivity: paced && item.kind === 'activity',
            visibleAt: null,
            previewUntil: null,
            phase: activity ? 'delayed' : 'grouped',
            exitDeadline: 0,
            exitGeneration: 0,
          };
        }
        entry.item = item;
        if (item.kind === 'activity' && !item.running && !input.live && entry.phase === 'delayed') {
          entry.phase = 'grouped';
        }
        if (item.kind === 'activity' && this.promotedActivities.delete(item.key)) {
          entry.phase = 'delayed';
          entry.admitted = true;
          entry.showAt = now;
          entry.queuedActivity = false;
          entry.burst = {
            showAt: now,
            visibleAt: now,
            duration: PREVIEW_MS,
            nextAdmissionAt: now + ACTIVITY_ADMISSION_MS,
            pendingPaintKey: null,
            paintDeadline: 0,
          };
        }
        if (item.kind === 'text') {
          if (item.text !== entry.target) entry.textChangedAt = now;
          if (!item.text.startsWith(entry.target)) {
            // Canonical corrections supersede any queued suffix, including shorter snapshots.
            entry.setText(item.text);
            entry.catchupAt = null;
            entry.admitted = true;
          }
          entry.target = item.text;
          if (!input.live) entry.setText(item.text);
        }
        if (item.kind === 'activity')
          previousBurst = entry.phase === 'grouped' ? null : entry.burst;
        else previousBurst = null;
        if (this.entries.get(item.key) !== entry) {
          this.entries.set(item.key, entry);
          membershipChanged = true;
        }
        if (!nextOrder && this.ordered[itemIndex] !== entry)
          nextOrder = this.ordered.slice(0, itemIndex);
        nextOrder?.push(entry);
        itemIndex += 1;
      }
      if (itemIndex !== this.ordered.length) nextOrder ??= this.ordered.slice(0, itemIndex);
      if (nextOrder) {
        this.ordered = nextOrder;
        if (this.entries.size !== nextOrder.length) {
          this.entries = new Map(nextOrder.map((entry) => [entry.item.key, entry]));
          membershipChanged = true;
        }
      }
      this.refreshScheduled();
      if (membershipChanged) this.membership[1]((value) => value + 1);
      this.advance(now, false);
    });
  }

  /** Permission removal hands an already painted tool to the next available tray slot. */
  showActivity(key: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.item.kind !== 'activity') {
      this.promotedActivities.add(key);
      return;
    }
    if (entry.phase !== 'visible') entry.phase = 'delayed';
    entry.admitted = true;
    entry.showAt = Date.now();
    entry.queuedActivity = false;
    entry.burst = {
      showAt: Date.now(),
      visibleAt: Date.now(),
      duration: PREVIEW_MS,
      nextAdmissionAt: Date.now() + ACTIVITY_ADMISSION_MS,
      pendingPaintKey: null,
      paintDeadline: 0,
    };
    this.refreshScheduled();
    this.advance(Date.now(), false);
  }

  flush(): void {
    if (this.disposed) return;
    this.immediate = true;
    this.keepRunningVisible = false;
    this.advance(Date.now(), true);
  }

  reset(): void {
    if (this.disposed) return;
    this.clearTimer();
    this.generation += 1;
    this.initialized = false;
    this.lastTextReleaseAt = Number.NEGATIVE_INFINITY;
    this.entries.clear();
    this.promotedActivities.clear();
    this.inspectedActivities.clear();
    this.toolRotations.clear();
    this.ordered = [];
    this.scheduled = [];
    this.membership[1]((value) => value + 1);
    this.advance(Date.now(), false);
  }

  canSmoothFollow(): boolean {
    return !this.immediate && Date.now() - this.lastTextReleaseAt < 500;
  }

  inspectActivity(key: string, expanded: boolean): void {
    if (expanded) this.inspectedActivities.add(key);
    else this.inspectedActivities.delete(key);
    const entry = this.entries.get(key);
    if (expanded && entry?.phase === 'exiting') {
      entry.phase = 'visible';
      entry.exitGeneration += 1;
    }
    this.advance(Date.now(), true);
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.clearTimer();
    this.entries.clear();
    this.promotedActivities.clear();
    this.inspectedActivities.clear();
    this.toolRotations.clear();
    this.ordered = [];
    this.scheduled = [];
  }

  private refreshScheduled() {
    // Grouped activities retain their disclosure identity, but own no deadlines or geometry.
    this.scheduled = this.ordered.filter(
      (entry) => entry.item.kind !== 'activity' || entry.phase !== 'grouped'
    );
  }

  private clearTimer() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private completeExit(entry: Entry, generation: number, exitGeneration: number) {
    if (
      this.disposed ||
      this.generation !== generation ||
      this.entries.get(entry.item.key) !== entry ||
      entry.phase !== 'exiting' ||
      entry.exitGeneration !== exitGeneration
    )
      return;
    untrack(() =>
      (() => {
        entry.phase = 'grouped';
        this.advance(Date.now(), true);
      })()
    );
  }

  private canRotateTool(entry: Entry): boolean {
    const { item } = entry;
    return (
      item.kind === 'activity' &&
      !item.animateExit &&
      item.accumulateKey === undefined &&
      item.active &&
      !item.expanded &&
      !this.inspectedActivities.has(item.key)
    );
  }

  private getActivitySegments(): Map<Entry, ActivitySegment> {
    const segments = new Map<Entry, ActivitySegment>();
    let boundaryKey = '';
    let segment: ActivitySegment | undefined;
    for (const entry of this.scheduled) {
      if (isContentBoundary(entry.item)) {
        boundaryKey = entry.item.key;
        segment = undefined;
      } else if (entry.item.kind === 'activity') {
        segment ??= { key: boundaryKey, entries: [], slots: 0 };
        segment.entries.push(entry);
        segments.set(entry, segment);
      }
    }
    return segments;
  }

  private getRunningToolCounts(segments: Iterable<ActivitySegment>): Map<string, number> {
    const counts = new Map<string, number>();
    for (const { entries } of segments) {
      let running = 0;
      let shownKey: string | undefined;
      for (const { item, phase } of entries) {
        if (item.kind !== 'activity' || item.animateExit || phase === 'grouped') continue;
        if (item.running) running += 1;
        if (phase === 'visible') shownKey = item.key;
      }
      if (shownKey !== undefined && running > 1) counts.set(shownKey, running);
    }
    return counts;
  }

  private advanceToolRotation(
    segment: ActivitySegment,
    now: number,
    afterShow: Array<() => void>
  ): number {
    if (this.immediate) {
      this.toolRotations.delete(segment.key);
      return Number.POSITIVE_INFINITY;
    }
    let rotation = this.toolRotations.get(segment.key);
    const current = segment.entries.find((entry) => entry.item.key === rotation?.currentKey);
    if (current?.phase === 'visible' && this.inspectedActivities.has(current.item.key))
      return Number.POSITIVE_INFINITY;
    const anchor = segment.entries.find((entry) => entry.item.key === rotation?.anchorKey);
    if (
      rotation &&
      (!anchor ||
        anchor.phase === 'grouped' ||
        !this.canRotateTool(anchor) ||
        anchor.item.kind !== 'activity' ||
        !anchor.item.running)
    ) {
      this.toolRotations.delete(segment.key);
      rotation = undefined;
    }
    if (rotation && current?.phase === 'visible' && now < rotation.until) return rotation.until;

    const visible = segment.entries.find(
      (entry) => entry.phase === 'visible' && this.canRotateTool(entry)
    );
    const primary = rotation ? anchor : visible;
    if (!primary || primary.item.kind !== 'activity' || !primary.item.running)
      return Number.POSITIVE_INFINITY;

    const candidates = segment.entries.filter(
      (entry) =>
        entry !== primary &&
        (entry.phase === 'delayed' || entry.phase === 'paused') &&
        this.canRotateTool(entry)
    );
    let next: Entry | undefined;
    if (rotation && rotation.currentKey !== rotation.anchorKey) next = primary;
    else {
      next = candidates.find((entry) => entry.phase === 'delayed');
      if (!next && candidates.length > 0) {
        const previousIndex = candidates.findIndex(
          (entry) => entry.item.key === rotation?.lastQueuedKey
        );
        next = candidates[(previousIndex + 1) % candidates.length];
      }
    }
    if (!next) {
      this.toolRotations.delete(segment.key);
      return Number.POSITIVE_INFINITY;
    }
    const rotateAt = rotation
      ? next.showAt
      : Math.max(
          (primary.item.startedAt ?? primary.arrivedAt) + LONG_TOOL_MS,
          (primary.visibleAt ?? now) + MIN_ACTIVITY_PREVIEW_MS,
          primary.previewUntil ?? 0,
          next.showAt
        );
    if (now < rotateAt) return rotateAt;

    // The replacement occupies the same tray slot in this update. Grouping the
    // paused tool would restart the collapse scroll hold on every rotation.
    if (visible && visible !== next) visible.phase = 'paused';
    next.phase = 'visible';
    next.admitted = true;
    next.visibleAt = now;
    next.previewUntil = now + TOOL_ROTATION_MS;
    const slice: ToolRotation = {
      anchorKey: primary.item.key,
      currentKey: next.item.key,
      lastQueuedKey: next === primary ? rotation!.lastQueuedKey : next.item.key,
      until: next.previewUntil,
    };
    this.toolRotations.set(segment.key, slice);
    if (this.callbacks.afterShow) {
      const generation = this.generation;
      afterShow.push(() =>
        this.callbacks.afterShow?.(() => {
          if (
            this.disposed ||
            this.generation !== generation ||
            this.toolRotations.get(segment.key) !== slice ||
            this.entries.get(next.item.key) !== next ||
            next.phase !== 'visible'
          )
            return;
          slice.until = Date.now() + TOOL_ROTATION_MS;
          next.previewUntil = slice.until;
          this.advance(Date.now(), false);
        })
      );
    }
    return slice.until;
  }

  private advance(now: number, releaseText: boolean) {
    if (this.disposed) return;
    this.clearTimer();
    untrack(() =>
      (() => {
        const visible = new Set<string>();
        const retained = new Set<string>();
        const exiting = new Set<string>();
        const hidden = new Set<string>();
        const textGeometry = new Map<string, string>();
        const afterExit: Array<() => void> = [];
        const afterShow: Array<() => void> = [];
        const beginningExits = new Set<string>();
        const directlyGrouped = new Set<string>();
        const lastContentIndex = this.scheduled.findLastIndex(({ item }) =>
          isContentBoundary(item)
        );
        const segments = this.getActivitySegments();
        // Settle the previous group before admitting content or another queued tool. Count exiting
        // cards too: their slot stays occupied until the animation actually removes them.
        for (const [index, entry] of this.scheduled.entries()) {
          const { item } = entry;
          if (item.kind !== 'activity') continue;
          if (item.running && entry.phase === 'exiting') {
            entry.phase = 'visible';
            entry.exitGeneration += 1;
          }
          if (
            entry.phase !== 'grouped' &&
            (item.expanded ||
              (!item.active && item.running) ||
              (this.immediate &&
                (!this.keepRunningVisible ||
                  (!item.running && !this.inspectedActivities.has(item.key)))) ||
              (entry.phase === 'paused' && !item.running) ||
              (!item.animateExit &&
                entry.phase === 'visible' &&
                !item.running &&
                !this.inspectedActivities.has(item.key) &&
                now >= slotPreviewDeadline(entry, segments.get(entry), now)) ||
              (index < lastContentIndex &&
                (!item.running || item.groupOnContent) &&
                !this.inspectedActivities.has(item.key)))
          ) {
            directlyGrouped.add(item.key);
            entry.phase = 'grouped';
          }
          if (entry.phase === 'exiting' && now >= entry.exitDeadline) entry.phase = 'grouped';
        }
        const segmentsWithLongerActivity = new Set<ActivitySegment>();
        for (const [{ item, phase }, segment] of segments) {
          if (
            phase !== 'grouped' &&
            item.kind === 'activity' &&
            (item.running ||
              (item.durationMs !== undefined && item.durationMs >= SHORT_ACTIVITY_MS))
          )
            segmentsWithLongerActivity.add(segment);
        }
        for (const [entry, segment] of segments) {
          const { item } = entry;
          if (item.kind !== 'activity') continue;
          if (
            segmentsWithLongerActivity.has(segment) &&
            entry.phase === 'delayed' &&
            !item.running &&
            !joinsAccumulatedBlock(entry, segment) &&
            item.durationMs !== undefined &&
            item.durationMs < SHORT_ACTIVITY_MS &&
            !this.inspectedActivities.has(item.key)
          ) {
            directlyGrouped.add(item.key);
            entry.phase = 'grouped';
          }
        }
        let nextAt = Number.POSITIVE_INFINITY;
        const liveSegments = [...new Set(segments.values())];
        for (const key of this.toolRotations.keys()) {
          if (!liveSegments.some((segment) => segment.key === key)) this.toolRotations.delete(key);
        }
        for (const segment of liveSegments) {
          nextAt = Math.min(nextAt, this.advanceToolRotation(segment, now, afterShow));
        }
        for (const [entry, segment] of segments) {
          if (entry.phase === 'visible' || entry.phase === 'exiting') segment.slots += 1;
        }
        let blocked = false;
        let blockingBurst: Burst | null = null;
        let pending = false;
        let trayChanged = false;
        let queuedSegment: ActivitySegment | undefined;
        for (const [index, entry] of this.scheduled.entries()) {
          const { item } = entry;
          // Two open text parts can receive alternating deltas. Catching up to the
          // current prefix is not the end of the first part. Let it go quiet before
          // painting its sibling, so later lines never open a gap inside visible prose.
          const preceding = this.scheduled[index - 1];
          const overlapping =
            item.kind === 'text' &&
            item.streamingMessageId !== undefined &&
            preceding?.item.kind === 'text' &&
            preceding.item.streamingMessageId === item.streamingMessageId;
          const quietAt = overlapping ? preceding.textChangedAt + OVERLAPPING_TEXT_QUIET_MS : 0;
          const deadline =
            (overlapping ? Math.max(entry.arrivedAt, entry.textChangedAt) : entry.arrivedAt) +
            MAX_WAIT_MS;
          const sharesBurst =
            item.kind === 'activity' && entry.burst !== null && entry.burst === blockingBurst;
          const wait =
            !entry.admitted &&
            !this.immediate &&
            now < deadline &&
            ((blocked && !sharesBurst) || now < quietAt);
          if (wait) nextAt = Math.min(nextAt, deadline, now < quietAt ? quietAt : Infinity);
          // An empty placeholder hasn't taken its place in the flow yet.
          if (!wait && (item.kind !== 'text' || item.text.trim())) entry.admitted = true;

          const segment = segments.get(entry);
          if (item.kind === 'activity' && segment) {
            const inspected = this.inspectedActivities.has(item.key);
            if (
              this.immediate &&
              this.keepRunningVisible &&
              item.running &&
              item.active &&
              entry.phase === 'delayed' &&
              hasPreviewSlot(entry, segment)
            ) {
              entry.phase = 'visible';
              segment.slots += 1;
              entry.visibleAt = now;
              if (entry.burst) entry.burst.visibleAt ??= now;
            }
            if (entry.phase === 'delayed' || entry.phase === 'paused') {
              const admissionAt = Math.max(
                entry.showAt,
                entry.queuedActivity
                  ? Math.max(
                      entry.burst?.nextAdmissionAt ?? 0,
                      entry.burst?.pendingPaintKey ? entry.burst.paintDeadline : 0
                    )
                  : 0
              );
              if (!wait && hasPreviewSlot(entry, segment) && entry.burst && now >= admissionAt) {
                const burst = entry.burst;
                const firstInBurst = burst.visibleAt === null;
                entry.phase = 'visible';
                segment.slots += 1;
                entry.previewUntil = null;
                entry.visibleAt = now;
                burst.visibleAt ??= now;
                // Hydrated tools can already exceed the threshold before their first admission.
                nextAt = Math.min(nextAt, this.advanceToolRotation(segment, now, afterShow));
                if (entry.queuedActivity) {
                  burst.nextAdmissionAt = now + ACTIVITY_ADMISSION_MS;
                  if (this.callbacks.afterShow) {
                    burst.pendingPaintKey = item.key;
                    burst.paintDeadline = now + ACTIVITY_PAINT_FALLBACK_MS;
                    const generation = this.generation;
                    afterShow.push(() =>
                      this.callbacks.afterShow?.(() => {
                        if (
                          this.disposed ||
                          this.generation !== generation ||
                          this.entries.get(item.key) !== entry ||
                          burst.pendingPaintKey !== item.key
                        )
                          return;
                        burst.pendingPaintKey = null;
                        entry.visibleAt = Date.now();
                        if (firstInBurst) burst.visibleAt = entry.visibleAt;
                        burst.nextAdmissionAt = entry.visibleAt + ACTIVITY_ADMISSION_MS;
                        this.advance(Date.now(), false);
                      })
                    );
                  }
                }
              } else {
                hidden.add(item.key);
                if (!wait && hasPreviewSlot(entry, segment))
                  nextAt = Math.min(nextAt, Math.max(now + 1, admissionAt));
              }
            }
            if (entry.phase === 'visible') {
              const visibleUntil = slotPreviewDeadline(entry, segment, now);
              if (item.running) visible.add(item.key);
              else if (inspected || now < visibleUntil) retained.add(item.key);
              else {
                beginningExits.add(item.key);
                entry.phase = 'exiting';
                entry.exitGeneration += 1;
                entry.exitDeadline = now + ACTIVITY_EXIT_MS + ACTIVITY_EXIT_GRACE_MS;
                const generation = this.generation;
                const exitGeneration = entry.exitGeneration;
                afterExit.push(() =>
                  this.callbacks.afterExit(item.key, () =>
                    this.completeExit(entry, generation, exitGeneration)
                  )
                );
              }
              if (!inspected && now < visibleUntil) nextAt = Math.min(nextAt, visibleUntil);
            }
            if (entry.phase === 'exiting') {
              if (now >= entry.exitDeadline) {
                entry.phase = 'grouped';
              } else {
                exiting.add(item.key);
                nextAt = Math.min(nextAt, entry.exitDeadline);
              }
            }
            const needsMoment =
              !inspected &&
              (entry.phase === 'delayed' ||
                entry.phase === 'exiting' ||
                (entry.phase === 'visible' && now < slotPreviewDeadline(entry, segment, now)));
            const blocksContent = needsMoment && index > lastContentIndex;
            if (blocksContent && !blocked) blockingBurst = entry.burst;
            blocked ||= blocksContent;
            pending ||= needsMoment && (!item.running || entry.phase === 'delayed');
            if (
              visible.has(item.key) !== this.visibleState[2]().has(item.key) ||
              retained.has(item.key) !== this.retainedState[2]().has(item.key)
            )
              trayChanged = true;
            if (item.running && hidden.has(item.key)) queuedSegment = segment;
            continue;
          }

          if (item.kind === 'instant') {
            if (wait) hidden.add(item.key);
            pending ||= wait;
            continue;
          }

          const displayed = entry.currentText();
          if (displayed.trim()) {
            if (trayChanged && !this.immediate)
              this.callbacks.beforeTrayChange?.(item, queuedSegment?.slots === 0);
            trayChanged = false;
            queuedSegment = undefined;
          }
          if (displayed !== entry.target && !wait) {
            // Start the catch-up window when text can first be released. Time spent waiting for
            // a paint or preview would otherwise compress the reveal into a few large jumps.
            if (releaseText) entry.catchupAt ??= now + TEXT_CATCHUP_MS;
            if (this.immediate || (entry.catchupAt !== null && now >= entry.catchupAt)) {
              entry.setText(entry.target);
            } else if (releaseText && now >= entry.nextTextAt) {
              const remainingTicks = Math.max(
                1,
                Math.ceil(((entry.catchupAt ?? now) - now) / TEXT_INTERVAL_MS)
              );
              const count = Math.max(
                24,
                Math.ceil((entry.target.length - displayed.length) / remainingTicks)
              );
              entry.setText(
                entry.target.slice(0, nextTextEnd(entry.target, displayed.length, count))
              );
              entry.nextTextAt = now + TEXT_INTERVAL_MS;
            }
          }
          const text = entry.currentText();
          if (text !== displayed) this.lastTextReleaseAt = now;
          const textPending = text !== entry.target;
          entry.setPending(textPending);
          if (textPending && !wait) nextAt = Math.min(nextAt, Math.max(now + 1, entry.nextTextAt));
          if (!textPending) entry.catchupAt = null;
          pending ||= textPending;
          if (textPending) blockingBurst = null;
          blocked ||= textPending;
          textGeometry.set(
            item.partId,
            !text.trim() ? '' : isWorkspaceDirectoryText(text) ? '[Working directory:' : 'x'
          );
        }
        const previousPreviews = new Set([...this.visibleState[2](), ...this.retainedState[2]()]);
        if (previousPreviews.size > 0) {
          for (const key of [...visible, ...retained]) {
            if (!previousPreviews.has(key)) this.callbacks.beforeReplaceActivity?.(key);
          }
        }
        if (directlyGrouped.size > 0) this.callbacks.beforeGroup(directlyGrouped);
        if (beginningExits.size > 0) this.callbacks.beforeExit(beginningExits);
        this.visibleState[1](visible);
        this.retainedState[1](retained);
        // Hand off the last disappearing row's reserve before publishing its removal.
        if (this.exitingState[2]().size > 0 && exiting.size === 0) this.callbacks.beforeLastExit();
        this.exitingState[1](exiting);
        this.hiddenState[1](hidden);
        this.textGeometryState[1](textGeometry);
        this.runningToolCountState[1](this.getRunningToolCounts(liveSegments));
        this.pendingState[1](pending);
        this.revision[1]((value) => value + 1);
        this.scheduled = this.scheduled.filter(
          (entry) => entry.item.kind !== 'activity' || entry.phase !== 'grouped'
        );
        for (const callback of afterExit) callback();
        for (const callback of afterShow) callback();
        if (Number.isFinite(nextAt)) {
          const generation = this.generation;
          this.timer = setTimeout(
            () => {
              this.timer = undefined;
              if (generation === this.generation) this.advance(Date.now(), true);
            },
            Math.max(1, nextAt - now)
          );
        }
      })()
    );
  }
}
