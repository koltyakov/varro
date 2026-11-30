import { createStore } from 'solid-js';
import { parseSessionGoal } from '../../../shared/session-goal';
import type { SessionGoal } from '../../../shared/session-goal';
import { client, serverEvents } from '../client';

export type SessionGoalStatus = SessionGoal['status'];

/** Goal reads are cheap storage lookups, but a long list should not flood the host bridge. */
const MAX_CONCURRENT_READS = 4;

/**
 * Goal status of listed sessions. OpenCode has no goal list API, so rows read
 * their own goal once when they become visible, and `session.goal.updated`
 * keeps every known session current afterwards.
 */
const [statuses, setStatuses] = createStore<Record<string, SessionGoalStatus>>({});
const requested = new Map<string, string | undefined>();
const eventVersions = new Map<string, number>();
let queue: string[] = [];
let inFlight = 0;
let generation = 0;
let unsubscribe: (() => void) | null = null;

function apply(sessionId: string, goal: SessionGoal | null) {
  setStatuses((draft) => {
    if (goal) draft[sessionId] = goal.status;
    else delete draft[sessionId];
  });
}

function subscribe() {
  if (unsubscribe) return;
  const offGoal = serverEvents.on('session.goal.updated', (event) => {
    const properties = event.properties;
    const sessionId = properties?.sessionID;
    if (!properties || !sessionId) return;
    const goal = parseSessionGoal(properties.goal);
    if (properties.goal !== null && !goal) return;
    eventVersions.set(sessionId, (eventVersions.get(sessionId) ?? 0) + 1);
    apply(sessionId, goal);
    for (const [key, settled] of settledReads) {
      if (key.startsWith(`${sessionId}\n`)) settled.goal = goal;
    }
  });
  // Events missed while disconnected are only recoverable by reading again.
  const offConnected = serverEvents.on('server.connected', () => {
    generation += 1;
    settledReads.clear();
    queue = [...requested.keys()];
    pump();
  });
  unsubscribe = () => {
    offGoal();
    offConnected();
  };
}

function pump() {
  while (inFlight < MAX_CONCURRENT_READS && queue.length > 0) {
    const sessionId = queue.shift()!;
    if (!requested.has(sessionId)) continue;
    const directory = requested.get(sessionId);
    const readGeneration = generation;
    const version = eventVersions.get(sessionId) ?? 0;
    inFlight += 1;
    client.session
      .goal(sessionId, { directory })
      .then(
        (goal) => {
          // A goal event delivered during the read is newer than the read's snapshot.
          if (readGeneration !== generation) return;
          if ((eventVersions.get(sessionId) ?? 0) !== version) return;
          apply(sessionId, goal);
        },
        () => {
          // Locations without the goal plugin have no goal RPC; show no goal.
        }
      )
      .finally(() => {
        inFlight -= 1;
        pump();
      });
  }
}

export const sessionGoalStore = {
  status(sessionId: string): SessionGoalStatus | undefined {
    return statuses[sessionId];
  },

  /** Reads a session's goal once; later changes arrive through server events. */
  request(sessionId: string, directory: string | undefined) {
    subscribe();
    if (requested.has(sessionId)) return;
    requested.set(sessionId, directory);
    queue.push(sessionId);
    pump();
  },
};

type SharedGoalRead = {
  promise: Promise<SessionGoal | null>;
  controller: AbortController;
  users: number;
};

const sharedReads = new Map<string, SharedGoalRead>();

/** How long a completed read may stand in for a row that mounts after it, kept current by events. */
const SETTLED_READ_TTL_MS = 10_000;

/**
 * Completed reads not yet consumed by a goal row. Opening a session can finish its read before
 * the composer mounts, such as during a startup restore; the row then shows this answer at once
 * instead of reading again after the session is already visible.
 */
const settledReads = new Map<string, { goal: SessionGoal | null; settledAt: number }>();

const goalReadKey = (sessionId: string, directory: string | undefined) =>
  `${sessionId}\n${directory ?? ''}`;

/** Returns and consumes a recent goal read for this session, or `undefined` without one. */
export function takeSettledSessionGoal(
  sessionId: string,
  directory: string | undefined
): SessionGoal | null | undefined {
  const key = goalReadKey(sessionId, directory);
  const settled = settledReads.get(key);
  settledReads.delete(key);
  if (!settled || Date.now() - settled.settledAt > SETTLED_READ_TTL_MS) return undefined;
  return settled.goal;
}

/**
 * Reads one session goal for every caller that asks while the read is in flight, so opening a
 * session can start the read before the goal row mounts and wait for the same answer. The read
 * is cancelled once every caller's signal aborts; `fresh` skips a read started before a reconnect.
 */
export function readSessionGoal(
  sessionId: string,
  directory: string | undefined,
  options: { signal: AbortSignal; fresh?: boolean }
): Promise<SessionGoal | null> {
  // Events keep settled answers current, so they must be observed before the read starts.
  subscribe();
  const key = goalReadKey(sessionId, directory);
  let entry = options.fresh ? undefined : sharedReads.get(key);
  if (!entry) {
    const controller = new AbortController();
    const read: SharedGoalRead = {
      promise: client.session.goal(sessionId, { directory, signal: controller.signal }),
      controller,
      users: 0,
    };
    entry = read;
    sharedReads.set(key, read);
    settledReads.delete(key);
    const readGeneration = generation;
    const version = eventVersions.get(sessionId) ?? 0;
    const forget = () => {
      if (sharedReads.get(key) === read) sharedReads.delete(key);
    };
    read.promise.then((goal) => {
      const current = sharedReads.get(key) === read;
      forget();
      // A goal event delivered during the read is newer than the read's snapshot.
      if (
        current &&
        readGeneration === generation &&
        (eventVersions.get(sessionId) ?? 0) === version
      ) {
        settledReads.set(key, { goal, settledAt: Date.now() });
      }
    }, forget);
  }
  const read = entry;
  read.users += 1;
  const release = () => {
    read.users -= 1;
    if (read.users > 0) return;
    read.controller.abort();
    if (sharedReads.get(key) === read) sharedReads.delete(key);
  };
  if (options.signal.aborted) release();
  else {
    options.signal.addEventListener('abort', release, { once: true });
    const detach = () => options.signal.removeEventListener('abort', release);
    read.promise.then(detach, detach);
  }
  return read.promise;
}

export function resetSessionGoalStoreForTests() {
  for (const read of sharedReads.values()) read.controller.abort();
  sharedReads.clear();
  settledReads.clear();
  unsubscribe?.();
  unsubscribe = null;
  requested.clear();
  eventVersions.clear();
  queue = [];
  inFlight = 0;
  generation += 1;
  setStatuses((draft) => {
    for (const key of Object.keys(draft)) delete draft[key];
  });
}
