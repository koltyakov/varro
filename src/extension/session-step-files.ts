/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- Database and API records are untrusted and normalized before use. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { SessionMessagesResponse } from '@opencode/client';
import { resolveOpenCodeDataDirectory } from './opencode-data-directory';
import { isAbsolutePath, normalizePath } from '../shared/path-display';
import type {
  SessionStepComparison,
  SessionStepCoverage,
  SessionStepFile,
  SessionStepFiles,
  SessionStepPlacement,
} from '../shared/protocol';
import { getToolKind } from '../shared/tool-normalization';
import { isMessageAtOrAfter } from '../shared/message-order';
import { asRecord } from '../shared/type-utils';
import {
  getRelativePathWithinWorkspace,
  normalizeWorkspaceIdentity,
} from '../shared/workspace-path';
import { logger } from './logger';
import type { OpenCodeApiVersion } from './opencode-connection';
import { OpenCodeResponseTooLargeError } from './opencode-response-error';
import {
  parsePlacement,
  readPlacementBeforeNextMove,
  type SessionPlacement,
} from './session-placement';
import type { StepSnapshot } from './step-files-summary';
import { isGeneratedDependencyPath } from './util/summary-projection';

const STEP_FILES_LIMIT = 500;
const STEP_FILES_TIMEOUT_MS = 2_000;
const STEP_FILES_MAX_SESSIONS = 10_000;
const GIT_TIMEOUT_MS = 5_000;
// With the local read and the API stop below, a refresh stays under the panel's 35 second timeout.
const GIT_TOTAL_TIMEOUT_MS = 8_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
// Windows limits a command line to about 32,000 characters.
const GIT_PATHS_MAX_CHARS = 16_000;
const STEP_FILES_PAGE_LIMIT = 100;
const STEP_FILES_SMALL_PAGE_LIMIT = 10;
const STEP_FILES_MAX_PAGES = 50;
const STEP_FILES_MAX_ENTRIES = 50_000;
const STEP_FILES_MAX_STEPS = 100_000;
const STEP_FILES_API_TIMEOUT_MS = 10_000;
/** When reads that already started are abandoned. */
export const STEP_FILES_API_STOP_MS = 15_000;
const STEP_FILES_MAX_BYTES = 16 * 1024 * 1024;
export const STEP_FILES_MAX_API_SESSIONS = 500;
/** Also counts Varro's helper sessions, which are listed as children but not used. */
export const STEP_FILES_MAX_API_CHILD_ROWS = 1_000;
export const STEP_FILES_SMALL_CHILD_PAGE = 10;
const FORK_MOVES_MAX_BYTES = 1024 * 1024;

/** What one refresh may still read from the API. Readers subtract from it as they go. */
export type StepFilesBudget = {
  /** Received response bytes. The transport enforces and charges them. */
  bytes: number;
  /** Recorded file entries, counting a file once for every step that changed it. */
  files: number;
  /** No read starts after this time. */
  deadline: number;
};

export function createStepFilesBudget(): StepFilesBudget {
  return {
    bytes: STEP_FILES_MAX_BYTES,
    files: STEP_FILES_MAX_ENTRIES,
    deadline: Date.now() + STEP_FILES_API_TIMEOUT_MS,
  };
}

/**
 * Sets a part aside for finding subagents while the root's history is read. Half of the time is
 * left for reading the subagents that were found.
 */
export function reserveDiscoveryBudget(budget: StepFilesBudget): StepFilesBudget {
  const bytes = Math.floor(budget.bytes / 4);
  budget.bytes -= bytes;
  return { ...budget, bytes, deadline: (Date.now() + budget.deadline) / 2 };
}

/** Divides what is left between concurrent readers, so together they cannot exceed it. */
export function splitStepFilesBudget(budget: StepFilesBudget, readers: number): StepFilesBudget[] {
  return Array.from({ length: readers }, () => ({
    bytes: Math.floor(Math.max(0, budget.bytes) / readers),
    files: Math.floor(Math.max(0, budget.files) / readers),
    deadline: budget.deadline,
  }));
}

export function isStepFilesBudgetSpent(budget: StepFilesBudget): boolean {
  return budget.bytes <= 0 || budget.files <= 0 || Date.now() >= budget.deadline;
}

/** Where a step ran. OpenCode captures `directory` into a store kept for each project checkout. */
type StepLocation = {
  projectID?: string;
  directory: string;
  checkout: string;
  /** The folder is a guess. Only readable trees in its own snapshot store confirm it. */
  uncertain?: boolean;
};

type SessionStep = {
  /** Absent for v1 history, and when the session's folder at that time is unknown. */
  location?: StepLocation;
  startedAt: number;
  completedAt?: number;
  /** Workspace trees before and after the step. */
  start?: string;
  end?: string;
  /** Absolute paths; absent when the step has no file list. */
  files?: string[];
  /** The `files` that were recorded relative to an uncertain location. */
  guessed?: ReadonlySet<string>;
};

type SubagentReport = { sessionID: string; at: number };

/** One session's visible history before the tree is combined. Rewound messages are not part of it. */
export type SessionStepRecord = {
  id: string;
  parentID?: string;
  createdAt?: number;
  /** Oldest first. */
  steps?: SessionStep[];
  /** Where the steps ran. Present only when the session can have moved. */
  placements?: SessionStepPlacement[];
  /**
   * Steps of a subagent that no visible message accounts for. A rewind can have restored their
   * files, so only a later snapshot shows whether a change is still there.
   */
  unaccounted?: SessionStep[];
  /** Subagents named by the visible messages. */
  spawned?: string[];
  /** When the visible messages received a subagent's report. */
  reports?: SubagentReport[];
  /** When each run of work ended; or, in history without those markers, when each prompt arrived. */
  runs?: { ended: number[] } | { prompted: number[] };
  /** Start of the present run. Absent while idle. */
  busySince?: number;
  /** Start of the first step behind a staged rewind. */
  hiddenFrom?: number;
  /** Absent when unread history could contain a shell call. */
  ranShell?: boolean;
  /** Older messages were not read. */
  unread?: boolean;
  /** Files are missing from `steps`. */
  truncated?: boolean;
};

/**
 * Combines the root and its subagents. Step records compare the whole workspace before and after
 * each step, so a chat that could only have used edit tools keeps the narrower tool-based list.
 * `dataDirectory` is null when the server's snapshot store is not on this host.
 */
export async function combineSessionStepFiles(
  rootID: string,
  records: readonly SessionStepRecord[],
  dataDirectory: string | null = resolveOpenCodeDataDirectory()
): Promise<SessionStepFiles> {
  const { visible, omitted } = selectVisibleRecords(rootID, records);
  const root = visible.find((record) => record.id === rootID);
  if (visible.every((record) => record.id === rootID) && !root?.ranShell) {
    // Unread history is not evidence of an edit-only chat.
    const result: SessionStepFiles =
      root && (root.ranShell === undefined || omitted)
        ? { applies: true, files: [], truncated: true }
        : { applies: false, files: [] };
    if (root?.placements) result.placements = root.placements;
    return result;
  }
  const rootSteps = root?.steps ?? [];
  const net = await readNetChanges(visible, dataDirectory);
  const result: SessionStepFiles = {
    applies: true,
    files: net.files.slice(0, STEP_FILES_LIMIT),
  };
  if (root?.placements) result.placements = root.placements;
  const ranges = getStepCoverage(rootSteps, net.readableStores);
  if (ranges.length > 0) {
    const temporary = tmpdir();
    const realTemporary = await realpath(temporary).catch(() => temporary);
    const scratch = [
      ...new Set([temporary, realTemporary, '/tmp', '/private/tmp'].map(normalizePath)),
    ];
    result.covered = {
      through: ranges.at(-1)!.through,
      directories: [...new Set([...ranges.map((range) => range.directory), ...scratch])],
      ranges,
      scratch,
    };
  }
  const compared = getComparedGaps(rootSteps, ranges, net.compared, net.readableStores);
  if (compared.length > 0) result.compared = compared.slice(0, STEP_FILES_LIMIT);
  if (
    omitted ||
    net.omitted ||
    net.files.length > STEP_FILES_LIMIT ||
    compared.length > STEP_FILES_LIMIT ||
    visible.some((record) => record.truncated || record.unread)
  ) {
    result.truncated = true;
  }
  return result;
}

/**
 * Leaves out subagents started by rewound messages. Committing a rewind deletes its messages but
 * keeps their subagents, so a subagent counts only while a visible message accounts for it: its
 * parent names it or was running a step when it was created. Later work of a subagent that stays
 * needs the same evidence, because the rewind can have restored its files.
 */
export function selectVisibleRecords(rootID: string, records: readonly SessionStepRecord[]) {
  const byID = new Map(records.map((record) => [record.id, record]));
  // Null for a record that is left out.
  const results = new Map<string, SessionStepRecord | null>();
  let omitted = false;
  const resolve = (record: SessionStepRecord): SessionStepRecord | null => {
    const known = results.get(record.id);
    if (known !== undefined) return known;
    // Guards against a cycle in malformed data.
    results.set(record.id, null);
    let result: SessionStepRecord | null = record;
    if (record.id !== rootID && record.parentID) {
      const parent = byID.get(record.parentID);
      const visibleParent = parent && resolve(parent);
      if (!parent || !visibleParent) {
        result = null;
      } else if (!record.id.startsWith('ses_aut_')) {
        // OpenCode's automations start their own subagents, outside any message.
        const origin = getSpawnOrigin(parent, record);
        if (origin === 'unknown') omitted = true;
        result = origin === 'visible' ? separateUnaccountedSteps(visibleParent, record) : null;
      }
    }
    results.set(record.id, result);
    return result;
  };
  const visible = records.flatMap((record) => resolve(record) ?? []);
  return { visible, omitted };
}

/**
 * OpenCode records a subagent's work in its parent in one of two ways. The parent's step waits for
 * it, or the parent receives a report after each run. A rewind removes both, when it is staged and
 * still after it is committed.
 */
function separateUnaccountedSteps(
  parent: SessionStepRecord,
  record: SessionStepRecord
): SessionStepRecord {
  const { steps } = record;
  if (!steps || !parent.steps) return record;
  const parentSteps = parent.steps;
  // Steps start one after another, so only the last one before a time can contain it.
  const findStep = (candidates: readonly SessionStep[], at: number) => {
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (candidates[middle]!.startedAt <= at) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  };
  // A report that woke a step without evidence of its own is no evidence either.
  const unaccountedStarts = (parent.unaccounted ?? []).map((step) => step.startedAt);
  const reports = (parent.reports ?? [])
    .filter(({ sessionID, at }) => {
      const next = parentSteps[findStep(parentSteps, at) + 1]?.startedAt ?? Infinity;
      return (
        sessionID === record.id && !unaccountedStarts.some((start) => start >= at && start < next)
      );
    })
    .map(({ at }) => at);
  const firstAfter = (times: readonly number[], at: number) => times.find((time) => time >= at);

  const isAccountedFor = ({ startedAt, completedAt = Infinity }: SessionStep) => {
    if (parent.hiddenFrom !== undefined) {
      if (startedAt >= parent.hiddenFrom) return false;
      // The rewind starts later and restores only what its own steps recorded.
      if (completedAt <= parent.hiddenFrom) return true;
    }
    // Evidence for older work can be in the messages that were not read.
    const oldest = parentSteps[0]?.startedAt;
    if (parent.unread && (oldest === undefined || startedAt < oldest)) return true;
    const containing = parentSteps[findStep(parentSteps, startedAt)];
    if (containing && completedAt <= (containing.completedAt ?? Infinity)) return true;
    const runs = record.runs;
    const ended = runs && 'ended' in runs ? firstAfter(runs.ended, completedAt) : undefined;
    const runEnd = ended ?? completedAt;
    const nextRun =
      (ended !== undefined
        ? steps[findStep(steps, ended) + 1]?.startedAt
        : runs && 'prompted' in runs
          ? firstAfter(runs.prompted, completedAt)
          : undefined) ?? Infinity;
    if (reports.some((at) => at >= runEnd && at <= nextRun)) return true;
    // A report follows when the run ends, or when the parent's present run reaches its next step.
    if (record.busySince !== undefined && startedAt >= record.busySince) return true;
    return parent.busySince !== undefined && runEnd >= parent.busySince;
  };
  const accounted = steps.filter(isAccountedFor);
  if (accounted.length === steps.length) return record;
  const kept = new Set(accounted);
  return {
    ...record,
    steps: accounted,
    unaccounted: steps.filter((step) => !kept.has(step)),
  };
}

function getSpawnOrigin(
  parent: SessionStepRecord,
  { id, createdAt }: SessionStepRecord
): 'visible' | 'rewound' | 'unknown' {
  if (!parent.steps || createdAt === undefined || parent.spawned?.includes(id)) return 'visible';
  const duringStep = parent.steps.some(
    (step) => step.startedAt <= createdAt && createdAt <= (step.completedAt ?? Infinity)
  );
  if (duringStep) return 'visible';
  if (parent.hiddenFrom !== undefined && createdAt >= parent.hiddenFrom) return 'rewound';
  // Only messages before the staged rewind can account for it, and none of them was read.
  const beforeRewind = parent.hiddenFrom !== undefined && parent.steps.length === 0;
  return parent.unread && !beforeRewind ? 'visible' : 'unknown';
}

/** A step whose every change is in its file list, inside its location's folder. */
function isCompleteStep(step: SessionStep, readableStores: ReadonlySet<string>): boolean {
  const store = getStoreKey(step.location);
  return (
    !!step.start &&
    !!step.end &&
    step.completedAt !== undefined &&
    // V1 history migrated to v2 has no list for a step without changes.
    (!!step.files || step.start === step.end) &&
    !!store &&
    readableStores.has(store)
  );
}

/** Joins consecutive complete steps. Edits made in any other step are not known to be recorded. */
function getStepCoverage(
  steps: readonly SessionStep[],
  readableStores: ReadonlySet<string>
): SessionStepCoverage[] {
  const ranges: SessionStepCoverage[] = [];
  let open = false;
  for (const step of steps) {
    if (!step.location || !isCompleteStep(step, readableStores)) {
      open = false;
      continue;
    }
    const { directory } = step.location;
    const through = step.completedAt!;
    const range = ranges.at(-1);
    if (open && range?.directory === directory) {
      range.through = Math.max(range.through, through);
    } else {
      ranges.push({ from: step.startedAt, through, directory });
    }
    open = true;
  }
  return ranges;
}

type ComparedFile = SessionStepComparison & {
  store: string;
  /** Both snapshots are the same tree, which proves that nothing changed without reading it. */
  equal: boolean;
};

/**
 * A comparison includes every edit between its two snapshots, also those of steps outside the
 * covered ranges. Returns the files for which that matters.
 */
function getComparedGaps(
  steps: readonly SessionStep[],
  ranges: readonly SessionStepCoverage[],
  compared: readonly ComparedFile[],
  readableStores: ReadonlySet<string>
): SessionStepComparison[] {
  const gaps: Array<{ from: number; through: number }> = [];
  let open = false;
  for (const step of steps) {
    if (isCompleteStep(step, readableStores)) {
      open = false;
      continue;
    }
    const through = step.completedAt ?? Infinity;
    if (open) gaps.at(-1)!.through = Math.max(gaps.at(-1)!.through, through);
    else gaps.push({ from: step.startedAt, through });
    open = true;
  }
  const countGaps = createOverlapCounter(gaps);
  const countRanges = createOverlapCounter(ranges);
  const byDirectory = new Map<string, SessionStepCoverage[]>();
  for (const range of ranges) {
    const directory = getPathIdentity(range.directory);
    const own = byDirectory.get(directory);
    if (own) own.push(range);
    else byDirectory.set(directory, [range]);
  }
  const countByDirectory = new Map(
    [...byDirectory].map(([directory, own]) => [directory, createOverlapCounter(own)] as const)
  );
  return compared.flatMap(({ store, equal, path, from, through }) => {
    if (!equal && !readableStores.has(store)) return [];
    let uncovered = countGaps(from, through) + countRanges(from, through);
    if (uncovered > 0) {
      for (const count of getParentEntries(countByDirectory, path)) {
        uncovered -= count(from, through);
      }
    }
    return uncovered > 0 ? [{ path, from, through }] : [];
  });
}

/**
 * Returns a function that counts the ranges touching `from` to `through` without visiting them:
 * those that start by its end, except those that end before its start.
 */
function createOverlapCounter(ranges: ReadonlyArray<{ from: number; through: number }>) {
  const starts = Float64Array.from(ranges, (range) => range.from).toSorted();
  // A clock that went back during a step must not make a range end before it starts.
  const ends = Float64Array.from(ranges, (range) => Math.max(range.from, range.through)).toSorted();
  const countBelow = (sorted: Float64Array, isBelow: (value: number) => boolean) => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (isBelow(sorted[middle]!)) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return (from: number, through: number) =>
    countBelow(starts, (start) => start <= through) - countBelow(ends, (end) => end < from);
}

function getStoreKey(location: StepLocation | undefined) {
  return location?.projectID && `${location.projectID}\0${getPathIdentity(location.checkout)}`;
}

function getPathIdentity(path: string) {
  return normalizeWorkspaceIdentity(path) ?? path;
}

/** Earliest and latest snapshots of one folder. Parts of a tree outside that folder can be stale. */
type SnapshotScope = {
  directory: string;
  first?: { tree: string; at: number };
  last?: { tree: string; at: number };
};

type SnapshotStore = {
  location: StepLocation;
  scopes: Map<string, SnapshotScope>;
  /** Files to compare, by their pair of trees. */
  comparisons: Map<string, { start: string; end: string; files: Map<string, RecordedFile> }>;
};

type RecordedFile = {
  path: string;
  /** Stores that recorded the file; undefined for a step without one. */
  stores: Set<string | undefined>;
  scopes: Set<SnapshotScope>;
  from: number;
  to: number;
  uncertain: boolean;
};

/**
 * Compares every recorded file in the first and last snapshots that captured it, so a file that was
 * created and deleted, or restored, has no change. Sessions in different folders capture different
 * parts of a checkout, so each file has its own pair of snapshots.
 */
async function readNetChanges(
  records: readonly SessionStepRecord[],
  dataDirectory: string | null
): Promise<{
  files: SessionStepFile[];
  /** Files that were compared, also those without a net change. */
  compared: ComparedFile[];
  readableStores: Set<string>;
  /** A changed file could not be identified. */
  omitted: boolean;
}> {
  const stores = new Map<string, SnapshotStore>();
  const recorded = new Map<string, RecordedFile>();
  // Most files are recorded by many steps, and parsing a path is the expensive part.
  const identities = new Map<string, string>();
  const recordFile = (
    path: string,
    step: SessionStep,
    store: string | undefined,
    scope: SnapshotScope | undefined,
    unaccounted: boolean
  ) => {
    const identity = identities.get(path) ?? getPathIdentity(path);
    identities.set(path, identity);
    let file = recorded.get(identity);
    if (!file) {
      file = {
        path,
        stores: new Set(),
        scopes: new Set(),
        from: Infinity,
        to: -Infinity,
        uncertain: true,
      };
      recorded.set(identity, file);
    }
    file.stores.add(store);
    if (scope) file.scopes.add(scope);
    file.from = Math.min(file.from, step.startedAt);
    file.to = Math.max(file.to, step.completedAt ?? Infinity);
    file.uncertain &&= unaccounted || step.guessed?.has(path) === true;
  };
  for (const record of records) {
    const unaccounted = new Set(record.unaccounted);
    for (const step of [...(record.steps ?? []), ...unaccounted]) {
      const { location } = step;
      const key = getStoreKey(location);
      let scope: SnapshotScope | undefined;
      if (location && key) {
        let store = stores.get(key);
        if (!store) {
          store = { location, scopes: new Map(), comparisons: new Map() };
          stores.set(key, store);
        }
        const directory = getPathIdentity(location.directory);
        scope = store.scopes.get(directory);
        if (!scope) {
          scope = { directory: location.directory };
          store.scopes.set(directory, scope);
        }
        if (step.start && (!scope.first || step.startedAt < scope.first.at)) {
          scope.first = { tree: step.start, at: step.startedAt };
        }
        // A retried step keeps the end of its earlier attempt until it completes again.
        // The last tree of an unaccounted step can be older than a rewind that restored its files.
        if (
          step.end &&
          step.completedAt !== undefined &&
          !unaccounted.has(step) &&
          (!scope.last || step.completedAt >= scope.last.at)
        ) {
          scope.last = { tree: step.end, at: step.completedAt };
        }
      }
      for (const path of step.files ?? [])
        recordFile(path, step, key, scope, unaccounted.has(step));
    }
  }

  const pathOnly: RecordedFile[] = [];
  const compared: ComparedFile[] = [];
  for (const file of recorded.values()) {
    const [key] = file.stores;
    const store = file.stores.size === 1 && key ? stores.get(key) : undefined;
    const relative = store && getPathInside(file.path, store.location.checkout);
    const covering = relative ? getParentEntries(store.scopes, file.path) : [];
    // Another session's capture can put a file outside this step's folder in its trees.
    const scopes = covering.length ? covering : file.scopes;
    let first: SnapshotScope['first'];
    let last: SnapshotScope['last'];
    for (const scope of scopes) {
      if (scope.first && (!first || scope.first.at < first.at)) first = scope.first;
      if (scope.last && (!last || scope.last.at > last.at)) last = scope.last;
    }
    if (!store || !relative || !first || !last || file.from < first.at || file.to > last.at) {
      pathOnly.push(file);
      continue;
    }
    const equal = first.tree === last.tree;
    compared.push({ path: file.path, from: first.at, through: last.at, store: key!, equal });
    if (equal) continue;
    const pair = `${first.tree}\0${last.tree}`;
    let comparison = store.comparisons.get(pair);
    if (!comparison) {
      comparison = { start: first.tree, end: last.tree, files: new Map() };
      store.comparisons.set(pair, comparison);
    }
    comparison.files.set(relative, file);
  }

  const changes: SessionStepFile[] = [];
  const readableStores = new Set<string>();
  const deadline = Date.now() + GIT_TOTAL_TIMEOUT_MS;
  for (const [key, store] of stores) {
    if (dataDirectory) {
      try {
        changes.push(...(await compareSnapshots(store, dataDirectory, deadline)));
        readableStores.add(key);
        continue;
      } catch (error) {
        logger.warn(
          `Step snapshots unavailable; listing recorded paths only: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    for (const { files } of store.comparisons.values()) pathOnly.push(...files.values());
  }
  const identified = pathOnly.filter((file) => !file.uncertain);
  return {
    files: [...changes, ...identified.map(({ path }) => ({ path }))],
    compared,
    readableStores,
    omitted: identified.length < pathOnly.length,
  };
}

/**
 * Returns the entries of the folders that contain `path`. It looks up each parent folder, so the
 * number of other folders does not matter.
 */
function getParentEntries<T>(byFolder: ReadonlyMap<string, T>, path: string): T[] {
  const entries: T[] = [];
  let parent = getPathIdentity(path);
  while (true) {
    const separator = parent.lastIndexOf('/');
    if (separator === -1) return entries;
    parent = parent.slice(0, separator);
    // Only a POSIX or drive root keeps its final slash.
    const entry = byFolder.get(parent) ?? byFolder.get(`${parent}/`);
    if (entry !== undefined) entries.push(entry);
  }
}

/** Returns a usable relative path, or null for the folder itself and anything outside it. */
function getPathInside(path: string, directory: string): string | null {
  const relative = getRelativePathWithinWorkspace(path, directory);
  return relative && relative !== '.' && !relative.split('/').includes('..') ? relative : null;
}

type SnapshotComparisons = ReadonlyMap<
  string,
  { start: string; end: string; files: ReadonlyMap<string, { path: string }> }
>;

/** Validates references that can come from a server before they become a path and Git arguments. */
async function getSnapshotGitDirectory(
  location: Pick<StepLocation, 'projectID' | 'checkout'>,
  trees: readonly string[],
  dataDirectory: string,
  deadline: number
): Promise<string> {
  if (
    !/^[\w-]+$/.test(location.projectID ?? '') ||
    !trees.every((tree) => /^[0-9a-f]{40,64}$/.test(tree))
  ) {
    throw new Error('Invalid snapshot reference');
  }
  // OpenCode names each snapshot repository after the checkout's real path.
  const checkout = createHash('sha1')
    .update(await resolveBefore(realpath(location.checkout), deadline))
    .digest('hex');
  return join(dataDirectory, 'snapshot', location.projectID!, checkout);
}

async function compareSnapshots(
  { location, comparisons }: { location: StepLocation; comparisons: SnapshotComparisons },
  dataDirectory: string,
  deadline: number
): Promise<SessionStepFile[]> {
  if (comparisons.size === 0) return [];
  const gitDirectory = await getSnapshotGitDirectory(
    location,
    [...comparisons.values()].flatMap(({ start, end }) => [start, end]),
    dataDirectory,
    deadline
  );
  const changes: SessionStepFile[] = [];
  for (const { start, end, files } of comparisons.values()) {
    const chunks: string[][] = [];
    let length = Infinity;
    for (const path of files.keys()) {
      if (length + path.length > GIT_PATHS_MAX_CHARS) {
        chunks.push([]);
        length = 0;
      }
      chunks.at(-1)!.push(path);
      length += path.length + 3;
    }
    for (const paths of chunks) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Comparing snapshots took too long');
      const output = await runGit(
        [
          `--git-dir=${gitDirectory}`,
          '--literal-pathspecs',
          'diff-tree',
          '-r',
          '-z',
          '--no-renames',
          '--no-ext-diff',
          '--no-textconv',
          '--raw',
          '--numstat',
          start,
          end,
          '--',
          ...paths,
        ],
        Math.min(GIT_TIMEOUT_MS, remaining)
      );
      // A path that is a folder in one tree also matches its unrecorded contents.
      const requested = new Set(paths);
      for (const [path, change] of parseTreeDiff(output)) {
        if (requested.has(path)) changes.push({ path: files.get(path)!.path, ...change });
      }
    }
  }
  return changes;
}

const MAX_STEP_PATCH_BYTES = 256 * 1024;
const MAX_STEP_PATCHES_BYTES = 1024 * 1024;
const MAX_STEP_DIFF_READS = 4;
let stepDiffReads = 0;
const stepDiffQueue: Array<() => void> = [];

/** One file of a step, as `metadata.files` of an edit tool describes it. */
export type StepFileDiff = {
  path: string;
  status?: SessionStepFile['status'];
  additions?: number;
  deletions?: number;
  patch?: string;
};

/**
 * Compares one step's snapshots for the given absolute paths. Paths stay listed without counts or
 * patches when the snapshots cannot be read, such as on a remote server.
 */
export async function readStepFileDiffs(
  snapshot: { projectID?: string; checkout: string; start: string; end: string },
  paths: readonly string[],
  dataDirectory: string | null = resolveOpenCodeDataDirectory()
): Promise<StepFileDiff[]> {
  const files = new Map<string, { path: string }>();
  for (const path of paths) {
    const relative = getPathInside(path, snapshot.checkout);
    if (relative) files.set(relative, { path });
  }
  if (!dataDirectory || files.size === 0) return paths.map((path) => ({ path }));
  await startStepDiffRead();
  try {
    const deadline = Date.now() + GIT_TIMEOUT_MS;
    const location = {
      projectID: snapshot.projectID,
      directory: snapshot.checkout,
      checkout: snapshot.checkout,
    };
    const { start, end } = snapshot;
    const changes = await compareSnapshots(
      { location, comparisons: new Map([['', { start, end, files }]]) },
      dataDirectory,
      deadline
    );
    const patches = await readStepPatches(
      await getSnapshotGitDirectory(location, [start, end], dataDirectory, deadline),
      start,
      end,
      [...files.keys()],
      changes.length,
      deadline
    );
    const byPath = new Map(changes.map((change, index) => [change.path, { change, index }]));
    return paths.map((path) => {
      const found = byPath.get(path);
      // A listed file without a difference was restored before the step ended.
      if (!found) return { path };
      return { ...found.change, path, patch: patches?.[found.index] };
    });
  } catch (error) {
    logger.warn(
      `Step snapshots unavailable; listing recorded paths only: ${error instanceof Error ? error.message : String(error)}`
    );
    return paths.map((path) => ({ path }));
  } finally {
    finishStepDiffRead();
  }
}

/**
 * Returns the net change of the given absolute paths between two snapshots, without the files that
 * are the same in both. Returns null when the snapshots cannot be read, such as on a remote server.
 */
export async function readSnapshotChanges(
  { projectID, checkout, start, end }: StepSnapshot,
  paths: readonly string[],
  dataDirectory: string | null = resolveOpenCodeDataDirectory()
): Promise<SessionStepFile[] | null> {
  if (!dataDirectory) return null;
  const files = new Map<string, { path: string }>();
  // Snapshots contain only the checkout.
  const outside: SessionStepFile[] = [];
  for (const path of paths) {
    const relative = getPathInside(path, checkout);
    if (relative) files.set(relative, { path });
    else outside.push({ path });
  }
  if (files.size === 0 || start === end) return outside;
  await startStepDiffRead();
  try {
    const changes = await compareSnapshots(
      {
        location: { projectID, directory: checkout, checkout },
        comparisons: new Map([['', { start, end, files }]]),
      },
      dataDirectory,
      Date.now() + GIT_TIMEOUT_MS
    );
    return [...changes, ...outside];
  } catch (error) {
    logger.warn(
      `Step snapshots unavailable; counting recorded paths only: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  } finally {
    finishStepDiffRead();
  }
}

/** Opening many recorded steps or listing many chats must not start a Git process for each at once. */
async function startStepDiffRead() {
  if (stepDiffReads >= MAX_STEP_DIFF_READS)
    await new Promise<void>((resolve) => stepDiffQueue.push(resolve));
  stepDiffReads += 1;
}

function finishStepDiffRead() {
  stepDiffReads -= 1;
  stepDiffQueue.shift()?.();
}

/** Returns one patch per changed file in tree order, or undefined when they cannot be paired. */
async function readStepPatches(
  gitDirectory: string,
  start: string,
  end: string,
  paths: readonly string[],
  count: number,
  deadline: number
): Promise<Array<string | undefined> | undefined> {
  if (count === 0 || paths.join('').length > GIT_PATHS_MAX_CHARS) return undefined;
  let output: string;
  try {
    output = await runGit(
      [
        `--git-dir=${gitDirectory}`,
        '--literal-pathspecs',
        'diff-tree',
        '-r',
        '-p',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        start,
        end,
        '--',
        ...paths,
      ],
      Math.max(1, Math.min(GIT_TIMEOUT_MS, deadline - Date.now()))
    );
  } catch (error) {
    // Counts are still useful when the patches are too large to read.
    logger.warn(
      `Step patches unavailable: ${error instanceof Error ? error.message : String(error)}`
    );
    return undefined;
  }
  // Content lines start with a space, `+`, `-`, or `\`, so only file headers start this way.
  const sections = output.split(/^(?=diff --git )/m).filter(Boolean);
  if (sections.length !== count) return undefined;
  let remaining = MAX_STEP_PATCHES_BYTES;
  return sections.map((section) => {
    const bytes = Buffer.byteLength(section);
    if (bytes > MAX_STEP_PATCH_BYTES || bytes > remaining || !/^@@ /m.test(section))
      return undefined;
    remaining -= bytes;
    return section;
  });
}

/** An unavailable network folder can otherwise block for longer than the whole refresh. */
async function resolveBefore<T>(promise: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Finding the checkout took too long')),
          Math.max(0, deadline - Date.now())
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Parses `--raw --numstat -z`: every status record, then every line-count record. */
function parseTreeDiff(output: string) {
  const changes = new Map<string, Omit<SessionStepFile, 'path'>>();
  const tokens = output.split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith(':')) {
      const file = tokens[(index += 1)]!;
      const status = token.at(-1);
      changes.set(file, {
        status: status === 'A' ? 'added' : status === 'D' ? 'removed' : 'edited',
      });
      continue;
    }
    // Binary files report `-` instead of counts.
    const counts = /^(\d+)\t(\d+)\t([^]+)$/.exec(token);
    const change = counts && changes.get(counts[3]!);
    if (!change) continue;
    change.additions = Number(counts[1]);
    change.deletions = Number(counts[2]);
  }
  return changes;
}

function runGit(args: string[], timeout: number): Promise<string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
  );
  env.GIT_OPTIONAL_LOCKS = '0';
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        encoding: 'utf8',
        env,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        timeout,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        // The default message repeats every path argument.
        if (error) reject(new Error(stderr.trim() || `git diff-tree failed (${error.code})`));
        else resolve(stdout);
      }
    );
  });
}

/**
 * V2 records paths relative to the checkout root, which is above the session directory when the
 * session runs in a subfolder. `subpath` is the session directory relative to that root.
 */
export function resolveCheckout(directory: string, subpath?: string | null): string {
  const base = normalizePath(directory);
  const suffix = subpath ? `/${normalizePath(subpath)}` : '';
  // Windows paths name the same folder in any letter case. Keep the spelling of the session's own.
  const fold = (path: string) => (/^(?:[A-Za-z]:\/|\/\/)/.test(base) ? path.toLowerCase() : path);
  if (!suffix || fold(base.slice(-suffix.length)) !== fold(suffix)) return base;
  // Normalizing again keeps the slash of a Windows drive root.
  return normalizePath(base.slice(0, -suffix.length)) || '/';
}

/** Resolves recorded paths, and omits a relative one when its checkout is unknown. */
function resolveStepFiles(
  files: readonly unknown[],
  checkout: string | undefined,
  known: Map<string, string | null>
): string[] {
  const resolved: string[] = [];
  for (const file of files) {
    if (typeof file !== 'string' || !file) continue;
    const key = `${checkout ?? ''}\0${file}`;
    const previous = known.get(key);
    if (previous !== undefined) {
      if (previous !== null) resolved.push(previous);
      continue;
    }
    // V1 stores absolute paths, also after its history was migrated to v2.
    const absolute = isAbsolutePath(file);
    if (!absolute && !checkout) continue;
    const path = absolute ? normalizePath(file) : `${checkout!.replace(/\/$/, '')}/${file}`;
    const relative = checkout ? getPathInside(path, checkout) : null;
    const generated = isGeneratedDependencyPath(relative ?? path);
    known.set(key, generated ? null : path);
    if (!generated) resolved.push(path);
  }
  return resolved;
}

/** What a reader must know about a session to interpret its history. */
export type StepSession = {
  id: string;
  parentID?: string;
  createdAt?: number;
  /** First message behind a staged rewind. OpenCode keeps those messages until it is committed. */
  revertID?: string;
  /** The session this one was forked from. */
  forkID?: string;
  /** Start of the present run. Absent while idle. */
  busySince?: number;
};

/** OpenCode keeps the end of the previous run while the next one is busy. */
export function getBusySince(busy: unknown, idle: unknown): number | undefined {
  return typeof busy === 'number' && !(typeof idle === 'number' && idle >= busy) ? busy : undefined;
}

type StepEvent =
  | ({ type: 'step'; files?: unknown[] } & Omit<SessionStep, 'location' | 'files' | 'guessed'>)
  | { type: 'move'; at: number; to?: SessionPlacement; from?: SessionPlacement };

type HistoryEntry = {
  hidden?: boolean;
  event?: StepEvent;
  ranShell?: boolean;
  /** Subagents named by the message. */
  spawned?: string[];
  report?: SubagentReport;
  /** The message ended a run of work, or asked for more. */
  ended?: number;
  prompted?: number;
};

function parseRunEvent(type: unknown, value: unknown): Pick<HistoryEntry, 'ended' | 'prompted'> {
  const at = asRecord(asRecord(value)?.time)?.created;
  if (typeof at !== 'number') return {};
  if (type === 'idle') return { ended: at };
  return type === 'user' ? { prompted: at } : {};
}

function parseStepEvent(type: unknown, value: unknown): StepEvent | undefined {
  const data = asRecord(value);
  const time = asRecord(data?.time);
  if (type === 'location-switched') {
    return {
      type: 'move',
      at: typeof time?.created === 'number' ? time.created : 0,
      to: parsePlacement(data),
      from: parsePlacement(data?.previous),
    };
  }
  if (type !== 'assistant' || typeof time?.created !== 'number') return undefined;
  const snapshot = asRecord(data?.snapshot);
  const event: StepEvent = { type: 'step', startedAt: time.created };
  if (typeof time.completed === 'number') event.completedAt = time.completed;
  if (typeof snapshot?.start === 'string') event.start = snapshot.start;
  if (typeof snapshot?.end === 'string') event.end = snapshot.end;
  if (Array.isArray(snapshot?.files)) event.files = snapshot.files;
  return event;
}

/** The folder of copied history in a fork. The fork itself starts in its source's later folder. */
type ForkOrigin = { createdAt: number; placement?: SessionPlacement; uncertain?: boolean };

/**
 * Gives every step the location its session had when it ran. Recorded paths and trees belong to
 * that checkout even after the session moved. `entries` are newest first.
 */
function locateSteps(
  session: SessionPlacement | undefined,
  entries: readonly HistoryEntry[],
  origin?: ForkOrigin
): Pick<SessionStepRecord, 'steps' | 'placements' | 'truncated'> {
  const moves = entries.flatMap(({ event }) => (event?.type === 'move' ? [event] : []));
  const placements = [
    session,
    origin?.placement,
    ...moves.flatMap((move) => [move.to, move.from]),
  ].filter((placement) => placement !== undefined);
  const locations = new Map<SessionPlacement, StepLocation>();
  const locate = (placement: SessionPlacement | undefined) => {
    if (!placement?.directory) return undefined;
    let location = locations.get(placement);
    if (!location) {
      const directory = normalizePath(placement.directory);
      // Another record of the same folder can name a project or subpath that this one lacks.
      const same = placements.filter(
        (other) => getPathIdentity(other.directory) === getPathIdentity(directory)
      );
      const subpath = placement.subpath ?? same.find((other) => other.subpath)?.subpath;
      const projectID = placement.projectID ?? same.find((other) => other.projectID)?.projectID;
      location = { directory, checkout: resolveCheckout(directory, subpath) };
      if (projectID) location.projectID = projectID;
      locations.set(placement, location);
    }
    return location;
  };
  // A move can be read after the session itself was. A fork's copied moves are its source's: the
  // fork itself starts in the folder that its source had when it was created.
  const isCopied = (at: number) => origin !== undefined && at < origin.createdAt;
  let current = (moves[0] && !isCopied(moves[0].at) ? moves[0].to : undefined) ?? session;
  let move = 0;
  let copied = false;
  let truncated = false;
  const known = new Map<string, string | null>();
  const steps: SessionStep[] = [];
  for (const { event, hidden } of entries) {
    if (!event) continue;
    if (origin && !copied) {
      copied = isCopied(event.type === 'move' ? event.at : event.startedAt);
      // The source's last copied move ended in the folder of every later copied step.
      if (copied) current = moves[move]?.to ?? origin.placement ?? current;
    }
    if (event.type === 'move') {
      move += 1;
      const older = moves[move];
      current =
        event.from ?? (older && isCopied(older.at) === isCopied(event.at) ? older.to : undefined);
      continue;
    }
    if (hidden) continue;
    const { type: _type, files, ...recording } = event;
    const step: SessionStep = recording;
    const hasRelative = !!files?.some((file) => typeof file === 'string' && !isAbsolutePath(file));
    const location = locate(current);
    if (location) {
      const uncertain = copied && move === moves.length && origin?.uncertain;
      step.location = uncertain ? { ...location, uncertain } : location;
      if (uncertain && hasRelative) {
        const guessed = files?.filter((file) => typeof file === 'string' && !isAbsolutePath(file));
        step.guessed = new Set(resolveStepFiles(guessed ?? [], location.checkout, known));
      }
    } else if (hasRelative) {
      truncated = true;
    }
    if (files) step.files = resolveStepFiles(files, location?.checkout, known);
    steps.push(step);
  }
  const located: Pick<SessionStepRecord, 'steps' | 'placements' | 'truncated'> = {
    steps: steps.toReversed(),
  };
  if (moves.length > 0 || origin?.placement || origin?.uncertain) {
    located.placements = getStepPlacements(located.steps!);
  }
  if (truncated) located.truncated = true;
  return located;
}

/** Unlike covered ranges, these do not depend on snapshots. */
function getStepPlacements(steps: readonly SessionStep[]): SessionStepPlacement[] {
  const placements: SessionStepPlacement[] = [];
  for (const { location, startedAt, completedAt = startedAt } of steps) {
    const directory = location?.uncertain ? undefined : location?.directory;
    const last = placements.at(-1);
    if (last && last.directory === directory) {
      last.through = Math.max(last.through, completedAt);
      continue;
    }
    const placement: SessionStepPlacement = { from: startedAt, through: completedAt };
    if (directory) placement.directory = directory;
    placements.push(placement);
  }
  return placements;
}

function createStepRecord(
  session: StepSession,
  placement: SessionPlacement | undefined,
  entries: readonly HistoryEntry[],
  complete: boolean,
  origin?: ForkOrigin
): SessionStepRecord {
  const visible = entries.filter((entry) => !entry.hidden);
  const record: SessionStepRecord = { id: session.id, ...locateSteps(placement, entries, origin) };
  if (session.parentID) record.parentID = session.parentID;
  if (session.createdAt !== undefined) record.createdAt = session.createdAt;
  const spawned = [...new Set(visible.flatMap((entry) => entry.spawned ?? []))];
  if (spawned.length > 0) record.spawned = spawned;
  const reports = visible.flatMap((entry) => entry.report ?? []);
  if (reports.length > 0) record.reports = reports;
  if (session.parentID) {
    const ended = visible.flatMap((entry) => entry.ended ?? []);
    const prompted = visible.flatMap((entry) => entry.prompted ?? []);
    // The earliest time decides which run a step belongs to.
    if (ended.length > 0) record.runs = { ended: ended.toSorted((a, b) => a - b) };
    else if (prompted.length > 0) record.runs = { prompted: prompted.toSorted((a, b) => a - b) };
  }
  if (session.busySince !== undefined) record.busySince = session.busySince;
  const hiddenStarts = entries.flatMap(({ event, hidden }) =>
    hidden && event?.type === 'step' ? [event.startedAt] : []
  );
  if (hiddenStarts.length > 0) {
    record.hiddenFrom = hiddenStarts.reduce((first, at) => Math.min(first, at));
  }
  const ranShell = visible.some((entry) => entry.ranShell);
  if (ranShell || complete) record.ranShell = ranShell;
  if (!complete) record.unread = true;
  return record;
}

/** Reads tool names and the subagent of one call. Code Mode records the tools that it ran inside. */
function readToolCall(name: unknown, state: unknown): Pick<HistoryEntry, 'ranShell' | 'spawned'> {
  const metadata = asRecord(asRecord(state)?.metadata);
  const calls = Array.isArray(metadata?.toolCalls) ? metadata.toolCalls : [];
  const child = metadata?.sessionID ?? metadata?.sessionId;
  return {
    ranShell: [name, ...calls.map((call) => asRecord(call)?.tool)].some(
      (tool) => typeof tool === 'string' && getToolKind(tool) === 'terminal'
    ),
    spawned: typeof child === 'string' ? [child] : [],
  };
}

/** A subagent's report names it first, also when a command started it without a tool call. */
function parseReport(text: string, at: number): SubagentReport | undefined {
  const sessionID = /^<background-result [^>]*?\b(ses_\w+)/.exec(text)?.[1];
  return sessionID ? { sessionID, at } : undefined;
}

type HistoryPage<T> = { messages: readonly T[]; next?: string };

/**
 * Reads pages newest first until the history or the budget ends. A step whose file list no longer
 * fits stays in the history without one, and the read ends after its page.
 */
async function readHistory<T>(
  readPage: (
    cursor: string | undefined,
    limit: number,
    maxBytes: number
  ) => Promise<HistoryPage<T>>,
  budget: StepFilesBudget,
  visit: (message: T) => StepEvent | 'omitted' | undefined
): Promise<{ complete: boolean; omitted: boolean }> {
  let omitted = false;
  const seen = new Set<string>();
  let cursor: string | undefined;
  let limit = STEP_FILES_PAGE_LIMIT;
  for (let count = 0; count < STEP_FILES_MAX_PAGES; count += 1) {
    if (omitted || isStepFilesBudgetSpent(budget)) break;
    let page: HistoryPage<T>;
    // Keep enough for a smaller page when this one is too large.
    const maxBytes = limit === STEP_FILES_PAGE_LIMIT ? Math.ceil(budget.bytes / 2) : budget.bytes;
    try {
      page = await readPage(cursor, limit, maxBytes);
    } catch (error) {
      if (!(error instanceof OpenCodeResponseTooLargeError)) throw error;
      if (limit === STEP_FILES_SMALL_PAGE_LIMIT) break;
      limit = STEP_FILES_SMALL_PAGE_LIMIT;
      continue;
    }
    for (const message of page.messages) {
      const event = visit(message);
      if (event === 'omitted') {
        omitted = true;
        continue;
      }
      if (event?.type !== 'step' || !event.files) continue;
      if (event.files.length > budget.files) {
        // Without its list the step does not count as completely recorded.
        delete event.files;
        omitted = true;
      } else {
        budget.files -= event.files.length;
      }
    }
    cursor = page.messages.length ? page.next : undefined;
    if (!cursor) return { complete: true, omitted };
    if (seen.has(cursor)) throw new Error('OpenCode repeated a message pagination cursor');
    seen.add(cursor);
  }
  return { complete: false, omitted };
}

/**
 * Returns a function that forgets the files and trees of steps behind a staged rewind while they
 * are read newest first, so they do not use up the limits for visible steps.
 */
function createRewindFilter(revertID: string | undefined) {
  let passed = !revertID;
  return (id: string, event: StepEvent | undefined): StepEvent | undefined => {
    const rewound = !passed && isMessageAtOrAfter(id, revertID!);
    passed ||= id === revertID;
    if (!rewound || event?.type !== 'step') return event;
    const { type, startedAt, completedAt } = event;
    return { type, startedAt, completedAt };
  };
}

/** Marks the messages behind a staged rewind. `entries` are newest first. */
function hideRewound(entries: ReadonlyArray<HistoryEntry & { id: string }>, revertID?: string) {
  if (!revertID) return;
  const boundary = entries.findIndex((entry) => entry.id === revertID);
  for (const [index, entry] of entries.entries()) {
    // Message IDs sort by creation, so they decide when the boundary itself was not read.
    entry.hidden = boundary === -1 ? isMessageAtOrAfter(entry.id, revertID) : index <= boundary;
  }
}

/**
 * Reads native v2 history newest first. A spent budget or an unread older page leaves the record
 * incomplete. `readPage` must reject a response above `maxBytes`. `readForkMoves` reads messages of
 * a fork's source.
 */
export async function readV2SessionStepRecord(
  session: StepSession & SessionPlacement,
  readPage: (
    cursor: string | undefined,
    limit: number,
    maxBytes: number
  ) => Promise<SessionMessagesResponse>,
  budget = createStepFilesBudget(),
  readForkMoves?: (
    sourceID: string,
    query: string,
    maxBytes: number
  ) => Promise<SessionMessagesResponse>
): Promise<SessionStepRecord> {
  const entries: Array<HistoryEntry & { id: string; at: number }> = [];
  const filterRewound = createRewindFilter(session.revertID);
  const { complete, omitted } = await readHistory(
    async (cursor, limit, maxBytes) => {
      const page = await readPage(cursor, limit, maxBytes);
      if (!Array.isArray(page?.data)) throw new Error('Invalid OpenCode v2 message page');
      return { messages: page.data, next: page.cursor?.next ?? undefined };
    },
    budget,
    (message) => {
      const event = filterRewound(message.id, parseStepEvent(message.type, message));
      const calls =
        message.type === 'assistant'
          ? message.content.flatMap((content) =>
              content.type === 'tool' ? [readToolCall(content.name, content.state)] : []
            )
          : [];
      const spawned = calls.flatMap((call) => call.spawned ?? []);
      const report =
        message.type === 'synthetic' ? parseReport(message.text, message.time.created) : undefined;
      if (report) spawned.push(report.sessionID);
      entries.push({
        id: message.id,
        at: message.time.created,
        event,
        ranShell: message.type === 'shell' || calls.some((call) => call.ranShell),
        spawned,
        report,
        ...parseRunEvent(message.type, message),
      });
      return event;
    }
  );
  hideRewound(entries, session.revertID);
  const origin = await readForkOrigin(session, entries, budget, readForkMoves);
  const record = createStepRecord(session, session, entries, complete, origin);
  if (omitted) record.truncated = true;
  return record;
}

/**
 * A fork copies messages from before its boundary but starts in its source's current folder. When
 * the source moved after the boundary, only the source still records where the copied steps ran.
 */
async function readForkOrigin(
  session: StepSession,
  entries: ReadonlyArray<HistoryEntry & { at: number }>,
  budget: StepFilesBudget,
  readMoves: Parameters<typeof readV2SessionStepRecord>[3]
): Promise<ForkOrigin | undefined> {
  const { forkID, createdAt } = session;
  if (!forkID || createdAt === undefined) return undefined;
  const origin: ForkOrigin = { createdAt };
  const copied = entries.filter((entry) => entry.at < createdAt);
  const lastStepAt = copied.reduce(
    (last, { event }) => (event?.type === 'step' ? Math.max(last, event.startedAt) : last),
    -Infinity
  );
  // A copied move already says where the steps after it ran.
  if (lastStepAt === -Infinity || copied.some((entry) => entry.event?.type === 'move')) {
    return origin;
  }
  if (!readMoves || isStepFilesBudgetSpent(budget)) return { ...origin, uncertain: true };
  try {
    const placement = await readPlacementBeforeNextMove(
      (query) => readMoves(forkID, query, Math.min(budget.bytes, FORK_MOVES_MAX_BYTES)),
      lastStepAt
    );
    if (placement === undefined) return { ...origin, uncertain: true };
    return placement ? { ...origin, placement } : origin;
  } catch (error) {
    // The source can be deleted.
    logger.warn(
      `Could not read the folder history of a fork's source: ${error instanceof Error ? error.message : String(error)}`
    );
    return { ...origin, uncertain: true };
  }
}

/** V1 stores each step's changed files as `patch` parts with absolute paths. Pages are oldest first. */
export async function readV1SessionStepRecord(
  session: StepSession,
  readPage: (
    cursor: string | undefined,
    limit: number,
    maxBytes: number
  ) => Promise<{ data: unknown; nextCursor?: string }>,
  budget = createStepFilesBudget()
): Promise<SessionStepRecord> {
  const entries: Array<HistoryEntry & { id: string }> = [];
  const filterRewound = createRewindFilter(session.revertID);
  const { complete, omitted } = await readHistory<unknown>(
    async (cursor, limit, maxBytes) => {
      const page = await readPage(cursor, limit, maxBytes);
      if (!Array.isArray(page?.data)) throw new Error('Invalid OpenCode message history');
      return { messages: page.data.toReversed(), next: page.nextCursor };
    },
    budget,
    (message) => {
      const info = asRecord(asRecord(message)?.info);
      const parts = asRecord(message)?.parts;
      const id = typeof info?.id === 'string' ? info.id : '';
      const event = filterRewound(
        id,
        parseStepEvent(info?.role, { time: info?.time, snapshot: { files: [] } })
      );
      let omittedFiles = false;
      const calls: Array<ReturnType<typeof readToolCall>> = [];
      for (const value of Array.isArray(parts) ? parts : []) {
        const part = asRecord(value);
        if (
          part?.type === 'patch' &&
          event?.type === 'step' &&
          event.files &&
          Array.isArray(part.files)
        ) {
          if (part.files.length > budget.files - event.files.length) {
            delete event.files;
            omittedFiles = true;
          } else {
            for (const file of part.files) event.files.push(file);
          }
        }
        if (part?.type === 'tool') calls.push(readToolCall(part.tool, part.state));
      }
      entries.push({
        id,
        event,
        ranShell: calls.some((call) => call.ranShell),
        spawned: calls.flatMap((call) => call.spawned ?? []),
      });
      return omittedFiles ? 'omitted' : event;
    }
  );
  hideRewound(entries, session.revertID);
  const record = createStepRecord(session, undefined, entries, complete);
  if (omitted) record.truncated = true;
  return record;
}

/** Returns null when the local database cannot answer, so the caller reads the API instead. */
export async function readLocalSessionStepRecords(
  sessionID: string,
  databasePath = process.env.OPENCODE_DB ?? join(resolveOpenCodeDataDirectory(), 'opencode.db'),
  apiVersion: OpenCodeApiVersion = 1
): Promise<SessionStepRecord[] | null> {
  if (!existsSync(databasePath)) return null;
  return new Promise((resolve) => {
    const worker = new Worker(STEP_FILES_WORKER, {
      eval: true,
      workerData: {
        databasePath,
        sessionID,
        apiVersion,
        maxSessions: STEP_FILES_MAX_SESSIONS,
        maxSteps: STEP_FILES_MAX_STEPS,
        maxFiles: STEP_FILES_MAX_ENTRIES,
      },
    });
    let settled = false;
    const finish = (records: SessionStepRecord[] | null, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (reason) {
        logger.warn(`Local step files unavailable for ${sessionID}; using API: ${reason}`);
      }
      void worker
        .terminate()
        .catch(() => 0)
        .then(() => resolve(records));
    };
    const timeout = setTimeout(
      () => finish(null, 'Database worker timed out'),
      STEP_FILES_TIMEOUT_MS
    );
    worker.once('message', (value: unknown) => {
      const result = asRecord(value);
      if (!Array.isArray(result?.sessions)) {
        finish(null, String(result?.fallbackReason ?? 'Worker returned an invalid result'));
        return;
      }
      finish(result.sessions.flatMap(normalizeLocalRecord));
    });
    worker.once('error', (error) =>
      finish(null, error instanceof Error ? error.message : String(error))
    );
    worker.once('exit', (code) => finish(null, `Worker exited without a result (code ${code})`));
  });
}

function normalizeLocalRecord(value: unknown): SessionStepRecord[] {
  const row = asRecord(value);
  if (typeof row?.id !== 'string') return [];
  const session: StepSession = { id: row.id };
  if (typeof row.parentID === 'string') session.parentID = row.parentID;
  if (typeof row.createdAt === 'number') session.createdAt = row.createdAt;
  session.busySince = getBusySince(row.busy, row.idle);
  let placement: SessionPlacement | undefined;
  if (typeof row.directory === 'string') {
    placement = { directory: row.directory };
    if (typeof row.projectID === 'string') placement.projectID = row.projectID;
    if (typeof row.path === 'string') placement.subpath = row.path;
  }
  const entries: HistoryEntry[] = (Array.isArray(row.events) ? row.events : []).map((item) => {
    const event = asRecord(item);
    return {
      hidden: event?.hidden === true,
      event: parseStepEvent(event?.type, event?.data),
      ...parseRunEvent(event?.type, event?.data),
    };
  });
  // The worker reads these only from visible messages.
  const tools = Array.isArray(row.tools) ? row.tools : [];
  const reports = (Array.isArray(row.reports) ? row.reports : []).flatMap((item) => {
    const [, at, text] = (typeof item === 'string' && /^(\d+) ([^]*)$/.exec(item)) || [];
    return (text !== undefined && parseReport(text, Number(at))) || [];
  });
  entries.push(...reports.map((report) => ({ report })));
  entries.push({
    ranShell:
      row.ranShell === true ||
      tools.some((tool) => typeof tool === 'string' && getToolKind(tool) === 'terminal'),
    spawned: [
      ...(Array.isArray(row.spawned) ? row.spawned.filter((id) => typeof id === 'string') : []),
      ...reports.map((report) => report.sessionID),
    ],
  });
  const record = createStepRecord(session, placement, entries, row.unread !== true);
  if (row.truncated === true) record.truncated = true;
  return [record];
}

// Only paths, trees and tool names leave SQLite, so a long history never materializes message bodies.
const STEP_FILES_WORKER = String.raw`
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const { sessionID, maxSessions, maxSteps, maxFiles } = workerData;

const read = (database) => {
  const v2 = workerData.apiVersion === 2;
  const columns = (table) =>
    new Set(database.prepare('PRAGMA table_info(' + table + ')').all().map((row) => row.name));
  const has = (table, names) => {
    const found = columns(table);
    return names.every((name) => found.has(name));
  };
  const sessionTable = v2 ? 'session_v2' : 'session';
  if (!has(sessionTable, ['id', 'parent_id', 'time_created', 'revert']) || (v2
    ? !has('session_v2', ['project_id', 'directory', 'path', 'fork_session_id']) ||
      !has('session_message', ['id', 'session_id', 'type', 'seq', 'data'])
    : !has('message', ['id', 'session_id', 'time_created', 'data']) ||
      !has('part', ['message_id', 'session_id', 'data']))) {
    return { fallbackReason: 'Unsupported OpenCode database schema' };
  }
  const hasRuns = has(sessionTable, ['time_busy', 'time_idle']);
  const sessions = database.prepare(
    'WITH RECURSIVE tree(id) AS (SELECT id FROM ' + sessionTable + ' WHERE id = ?' +
    ' UNION SELECT s.id FROM ' + sessionTable + ' s JOIN tree ON s.parent_id = tree.id)' +
    ' SELECT s.id,s.parent_id,s.time_created,s.revert' +
    (v2 ? ',s.project_id,s.directory,s.path,s.fork_session_id' : '') +
    (hasRuns ? ',s.time_busy,s.time_idle' : '') +
    ' FROM ' + sessionTable + ' s JOIN tree ON s.id = tree.id LIMIT ?'
  ).all(sessionID, maxSessions + 1);
  if (!sessions.length) return { fallbackReason: 'Session not found in the local database' };
  if (sessions.length > maxSessions) return { fallbackReason: 'Session tree exceeds the limit' };
  // A fork can need the folder history of its source, which the API reader resolves.
  if (sessions.some((session) => session.fork_session_id)) {
    return { fallbackReason: 'Forked history requires the API' };
  }

  // OpenCode keeps messages behind a staged rewind until it is committed. V2 orders them by seq,
  // V1 by ID. IDs also decide when the boundary message itself is gone.
  const boundaries = new Map(sessions.map((session) => {
    const id = session.revert && JSON.parse(session.revert)?.messageID;
    if (!id) return [session.id, null];
    if (!v2) return [session.id, id];
    const row = database.prepare(
      'SELECT seq FROM session_message WHERE session_id = ? AND id = ?' +
      ' UNION ALL SELECT min(seq) FROM session_message WHERE session_id = ? AND id >= ?'
    ).get(session.id, id, session.id, id);
    return [session.id, row ? row.seq : null];
  }));
  const isHidden = (id, position) => boundaries.get(id) !== null && position >= boundaries.get(id);

  // A session can move, so its steps keep their order.
  // Rows are read one at a time without their file lists. A list is read separately once its count
  // is known to fit, so neither a long history nor huge steps are held in memory beyond the limits.
  const count = (data, path) =>
    " CASE json_type(" + data + ", '" + path + "') WHEN 'array' THEN json_array_length(" + data + ", '" + path + "') END AS count";
  const events = database.prepare(v2
    ? "SELECT seq AS position, type," +
      " CASE WHEN type = 'location-switched' THEN data ELSE json_object('time', json_extract(data, '$.time')) END AS data," +
      " json_extract(data, '$.snapshot.start') AS start, json_extract(data, '$.snapshot.end') AS end," +
      count('data', '$.snapshot.files') + ", rowid AS source" +
      " FROM session_message WHERE session_id = ? AND type IN ('assistant', 'location-switched', 'idle', 'user') ORDER BY seq DESC"
    : "SELECT m.id AS position, 'assistant' AS type, json_object('time', json_extract(m.data, '$.time')) AS data," +
      " p.count AS count, p.source AS source FROM message m LEFT JOIN (" +
      "SELECT message_id, rowid AS source," + count('data', '$.files') +
      " FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'patch'" +
      ") p ON p.message_id = m.id WHERE m.session_id = ? AND json_extract(m.data, '$.role') = 'assistant'" +
      " ORDER BY m.time_created DESC, m.id DESC");
  const fileList = database.prepare(v2
    ? "SELECT json_extract(data, '$.snapshot.files') AS files FROM session_message WHERE rowid = ?"
    : "SELECT json_extract(data, '$.files') AS files FROM part WHERE rowid = ?");
  let remaining = maxFiles;
  let remainingSteps = maxSteps;
  const readEvents = (id) => {
    let truncated = false;
    let unread = false;
    const read = [];
    for (const row of events.iterate(...(v2 ? [id] : [id, id]))) {
      const hidden = isHidden(id, row.position);
      const data = JSON.parse(row.data);
      const previous = read.at(-1);
      if (!v2 && previous && previous.position === row.position) {
        // One v1 message can have several patches.
        if (hidden) continue;
      } else {
        if (remainingSteps <= 0) {
          unread = true;
          break;
        }
        remainingSteps -= 1;
        read.push({ position: row.position, type: row.type, hidden, data });
        if (row.type !== 'assistant') continue;
        data.snapshot = hidden ? {} : { start: row.start, end: row.end };
      }
      if (hidden || row.count === null) continue;
      const snapshot = read.at(-1).data.snapshot;
      if (row.count > remaining) {
        // Without its list the step no longer counts as completely recorded.
        truncated = true;
        continue;
      }
      remaining -= row.count;
      const files = row.count > 0 ? JSON.parse(fileList.get(row.source).files) : [];
      snapshot.files = [...(snapshot.files || []), ...files];
    }
    return { events: read, truncated, unread };
  };

  // Code Mode runs tools inside one execute call and records their names in its metadata. Other
  // calls can hold large outputs, so do not parse them for fields that they never have.
  const call = (name, data) => {
    const tool = "json_extract(" + data + ", '$." + name + "')";
    return "SELECT DISTINCT " + tool + " AS tool," +
      " CASE WHEN " + tool + " IN ('subagent', 'task') THEN coalesce(" +
      "json_extract(" + data + ", '$.state.metadata.sessionID')," +
      " json_extract(" + data + ", '$.state.metadata.sessionId')) END AS child," +
      " CASE WHEN call.type = 'object' THEN json_extract(call.value, '$.tool') END AS nested";
  };
  const nested = (name, data) =>
    " LEFT JOIN json_each(CASE WHEN json_extract(" + data + ", '$." + name + "') = 'execute' THEN " + data +
    " END, '$.state.metadata.toolCalls') call";
  const readCalls = (id) => {
    const boundary = boundaries.get(id);
    const visible = (column) => boundary === null ? "" : " AND " + column + " < ?";
    const tools = [];
    if (!v2) {
      tools.push(call('tool', 'p.data') + " FROM part p" + nested('tool', 'p.data') +
        " WHERE p.session_id = ? AND json_extract(p.data, '$.type') = 'tool'" + visible('p.message_id'));
    } else {
      // Older v2 rows keep tool calls inline instead of in session_part.
      tools.push(call('name', 'content.value') +
        " FROM session_message m JOIN json_each(m.data, '$.content') content" + nested('name', 'content.value') +
        " WHERE m.session_id = ? AND m.type = 'assistant' AND json_extract(content.value, '$.type') = 'tool'" +
        visible('m.seq'));
      if (hasParts) {
        tools.push(call('name', 'p.data') + " FROM session_part p" +
          (boundary === null ? "" : " JOIN session_message m ON m.id = p.message_id") + nested('name', 'p.data') +
          " WHERE p.session_id = ? AND p.type = 'tool'" + visible('m.seq'));
      }
    }
    const bound = boundary === null ? [id] : [id, boundary];
    const rows = tools.flatMap((sql) => database.prepare(sql).all(...bound));
    const messages = (select, type, limit) => database.prepare(
      "SELECT " + select + " AS value FROM session_message m WHERE m.session_id = ? AND m.type = '" + type + "'" +
      visible('m.seq') + " ORDER BY m.seq DESC LIMIT " + limit
    ).all(...bound).map((row) => row.value);
    return {
      tools: rows.flatMap((row) => [row.tool, row.nested]),
      spawned: rows.map((row) => row.child),
      // A subagent's report names it, also when a command started it without a tool call.
      reports: v2 ? messages("json_extract(m.data, '$.time.created') || ' ' || substr(json_extract(m.data, '$.text'), 1, 500)", 'synthetic', 10000) : [],
      ranShell: v2 && messages('1', 'shell', 1).length > 0,
    };
  };
  const hasParts = v2 && has('session_part', ['message_id', 'session_id', 'type', 'data']);

  // Subagents share what the root leaves of the file limit.
  sessions.sort((a, b) => Number(b.id === sessionID) - Number(a.id === sessionID));
  const parents = new Set([sessionID, ...sessions.map((session) => session.parent_id)]);
  return {
    sessions: sessions.map((session) => ({
      id: session.id,
      parentID: session.id === sessionID ? undefined : session.parent_id,
      createdAt: session.time_created,
      busy: session.time_busy,
      idle: session.time_idle,
      directory: session.directory,
      path: session.path,
      projectID: session.project_id,
      ...readEvents(session.id),
      ...(parents.has(session.id) ? readCalls(session.id) : undefined),
    })),
  };
};

try {
  const database = new DatabaseSync(workerData.databasePath, { readOnly: true });
  try {
    database.exec('BEGIN');
    parentPort.postMessage(read(database));
  } finally {
    database.close();
  }
} catch (error) {
  parentPort.postMessage({ fallbackReason: error instanceof Error ? error.message : String(error) });
}
`;
