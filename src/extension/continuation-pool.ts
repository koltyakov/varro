import type { Persistence } from '../shared/persistence';
import {
  isSafePersistedSessionId,
  type QuotaContinuation,
  type RetryReservation,
} from '../shared/protocol';
import { parseQuotaContinuation } from '../shared/quota-continuation';
import { asRecord, isNumber } from '../shared/type-utils';
import type { UnknownRecord } from '../shared/type-utils';
import { SharedMarksStore, type MarksFormat } from './shared-marks-store';

export const MAX_AUTOMATIC_RETRIES = 3;
const RETRY_DELAY_MS = 5_000;
/** A failure this long after the last attempt is a new problem, for example in an overnight run. */
const RETRY_BUDGET_RESET_MS = 30 * 60_000;
/** Timers can fire slightly early. */
const CLAIM_TOLERANCE_MS = 50;
const LEGACY_KEY = 'varro.quotaContinuations';
const MAX_SESSIONS = 1_000;

type Retry = {
  /** The failed message that this attempt continues. */
  messageId: string;
  attempt: number;
  at: number;
  /** The prompt that continued it. Set once, by the one host that may send it. */
  claimedAs?: string;
};
export type Stop = { at: number; hold: boolean };

export type ContinuationState = {
  scheduled: Map<string, QuotaContinuation>;
  retries: Map<string, Retry>;
  stopped: Map<string, Stop>;
};

const retryDelay = (attempt: number) => RETRY_DELAY_MS * 2 ** (attempt - 1);
const failedAt = (retry: Retry) => retry.at - retryDelay(retry.attempt);

/** Chats that a person stopped between two states, with the time of the Stop. */
export function heldSince(
  previous: ContinuationState['stopped'],
  current: ContinuationState['stopped']
): Map<string, number> {
  const held = new Map<string, number>();
  for (const [sessionId, stop] of current)
    if (stop.hold && previous.get(sessionId)?.at !== stop.at) held.set(sessionId, stop.at);
  return held;
}

function parseTime<T>(value: T): number | null {
  return isNumber(value) && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseEntries<T, Entry>(
  value: T,
  parse: (entry: UnknownRecord, sessionId: string) => Entry | null
): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  for (const [sessionId, raw] of Object.entries(asRecord(value) ?? {})) {
    const record = asRecord(raw);
    const entry = isSafePersistedSessionId(sessionId) && record ? parse(record, sessionId) : null;
    if (entry) entries.set(sessionId, entry);
  }
  return entries;
}

function parseScheduled<T>(value: T): QuotaContinuation | null {
  const entry = parseQuotaContinuation(value);
  return entry && entry.resetAt !== null ? entry : null;
}

/** Forgets the sessions that were added first. */
function put<Entry>(entries: Map<string, Entry>, sessionId: string, entry: Entry) {
  entries.delete(sessionId);
  entries.set(sessionId, entry);
  for (const id of entries.keys()) {
    if (entries.size <= MAX_SESSIONS) break;
    entries.delete(id);
  }
}

/** Also implemented by OpenJet. Keep both in step, or raise the store's version. */
const format: MarksFormat<ContinuationState> = {
  parse: (body) => ({
    scheduled: parseEntries(body.scheduled, (entry, sessionId) => {
      const scheduled = parseScheduled(entry);
      return scheduled?.sessionId === sessionId ? scheduled : null;
    }),
    retries: parseEntries(body.retries, ({ messageId, attempt, at, claimedAs }) => {
      const time = parseTime(at);
      const count = parseTime(attempt);
      if (!isSafePersistedSessionId(messageId) || time === null || !count) return null;
      return isSafePersistedSessionId(claimedAs)
        ? { messageId, attempt: count, at: time, claimedAs }
        : { messageId, attempt: count, at: time };
    }),
    stopped: parseEntries(body.stopped, ({ at, hold }) => {
      const time = parseTime(at);
      return time === null ? null : { at: time, hold: hold === true };
    }),
  }),
  serialize: ({ scheduled, retries, stopped }) => ({
    scheduled: Object.fromEntries(scheduled),
    retries: Object.fromEntries(retries),
    stopped: Object.fromEntries(stopped),
  }),
  importLegacy(state, legacy) {
    if (!Array.isArray(legacy)) return;
    for (const entry of legacy.map(parseScheduled)) {
      if (!entry || state.scheduled.has(entry.sessionId) || state.stopped.has(entry.sessionId))
        continue;
      put(state.scheduled, entry.sessionId, entry);
    }
  },
};

export interface ContinuationPoolOptions {
  persistence: Persistence;
  onChange(previous: ContinuationState, current: ContinuationState, external: boolean): void;
  directory?: string;
}

/**
 * Everything that may continue a chat without a person sending something, in one place for all
 * Varro hosts of this OS user: VS Code windows, Varro Remote and OpenJet.
 *
 * They all see the same failure on the shared server. Without this, each would retry on its own
 * budget, and a Stop in one would not reach the others.
 */
export class ContinuationPool {
  private readonly store: SharedMarksStore<ContinuationState>;
  /** Retries this host claimed, by the message ID it sends them with. */
  private readonly claimed = new Map<string, string>();
  /** Stops of this host that are not in the file yet. */
  private readonly stopping = new Map<string, Stop>();

  constructor(options: ContinuationPoolOptions) {
    this.store = new SharedMarksStore({
      fileName: 'continuations.json',
      legacyKey: LEGACY_KEY,
      persistence: options.persistence,
      format,
      onChange: options.onChange,
      directory: options.directory,
    });
  }

  refresh(): Promise<void> {
    return this.store.refresh();
  }

  /** Reads the Stops of other hosts right before something is sent. */
  sync(): boolean {
    return this.store.sync();
  }

  scheduled(): QuotaContinuation[] {
    return [...this.store.state.scheduled.values()];
  }

  /** Chats whose queued prompts wait for a person. */
  held(): Map<string, number> {
    return heldSince(new Map(), this.store.state.stopped);
  }

  schedule(entry: QuotaContinuation): Promise<boolean> {
    return this.store.update((draft) => {
      if (draft.scheduled.has(entry.sessionId)) return false;
      // Someone asked for this after the Stop.
      draft.stopped.delete(entry.sessionId);
      put(draft.scheduled, entry.sessionId, entry);
      return true;
    });
  }

  /**
   * Removes a scheduled Continue. Only the caller that gets `true` may send it: hosts prepare it at
   * the same time, and a crash or an ambiguous response must never replay a send.
   */
  take(sessionId: string, messageId: string, resetAt?: number | null): Promise<boolean> {
    return this.store.update((draft) => {
      const entry = draft.scheduled.get(sessionId);
      if (entry?.messageId !== messageId) return false;
      // Someone cancelled it and scheduled the same chat for another time.
      if (resetAt !== undefined && entry.resetAt !== resetAt) return false;
      return draft.scheduled.delete(sessionId);
    });
  }

  /**
   * Every host gets the same attempt and time for the same failure. `unsent` is the prompt this
   * host claimed but could not submit, which uses up that attempt and allows the next one.
   */
  reserveRetry(
    sessionId: string,
    messageId: string,
    { now = Date.now(), unsent }: { now?: number; unsent?: string } = {}
  ): Promise<RetryReservation> {
    return this.store.update((draft): RetryReservation => {
      if (draft.stopped.has(sessionId)) return { state: 'stopped' };
      const previous = draft.retries.get(sessionId);
      if (previous?.messageId === messageId && (!unsent || previous.claimedAs !== unsent)) {
        if (previous.claimedAs) return { state: 'claimed' };
        return { state: 'scheduled', messageId, attempt: previous.attempt, at: previous.at };
      }
      // An attempt that nobody sent was not used up.
      const recent = previous && now - previous.at < RETRY_BUDGET_RESET_MS;
      const used = recent ? previous.attempt - (previous.claimedAs ? 0 : 1) : 0;
      if (used >= MAX_AUTOMATIC_RETRIES) return { state: 'exhausted' };
      const at = now + retryDelay(used + 1);
      put(draft.retries, sessionId, { messageId, attempt: used + 1, at });
      return { state: 'scheduled', messageId, attempt: used + 1, at };
    });
  }

  async claimRetry(
    sessionId: string,
    messageId: string,
    continuationId: string,
    now = Date.now()
  ): Promise<boolean> {
    const claimed = await this.store.update((draft) => {
      const retry = draft.retries.get(sessionId);
      if (draft.stopped.has(sessionId) || retry?.messageId !== messageId || retry.claimedAs)
        return false;
      // Another host can have replaced the reservation with a later attempt.
      if (retry.at > now + CLAIM_TOLERANCE_MS) return false;
      retry.claimedAs = continuationId;
      return true;
    });
    if (claimed) put(this.claimed, continuationId, sessionId);
    return claimed;
  }

  /** When the reserved retry is due. */
  retryAt(sessionId: string, messageId: string): number | undefined {
    const retry = this.store.state.retries.get(sessionId);
    return retry?.messageId === messageId ? retry.at : undefined;
  }

  isClaimed(continuationId: string): boolean {
    return this.claimed.has(continuationId);
  }

  /** Whether Varro may send something by itself. Not if nobody can tell. */
  mayStart(sessionId: string): boolean {
    return this.sync() && !this.stopSince(sessionId, 0);
  }

  /** A claim says who sends a retry. A Stop or a prompt since then ends it. */
  mayContinue(sessionId: string, continuationId: string): boolean {
    return (
      this.mayStart(sessionId) &&
      this.store.state.retries.get(sessionId)?.claimedAs === continuationId
    );
  }

  stopSince(sessionId: string, since: number): Stop | undefined {
    this.sync();
    const stop = this.stopping.get(sessionId) ?? this.store.state.stopped.get(sessionId);
    return stop && stop.at >= since ? stop : undefined;
  }

  /** `hold` also keeps queued prompts waiting, in every host, until a person continues the chat. */
  async stop(sessionId: string, hold: boolean, at = Date.now()): Promise<void> {
    // The file can be busy. Prompts sent meanwhile are newer than this Stop and undo it.
    const stop = { at, hold };
    this.stopping.set(sessionId, stop);
    try {
      await this.store.update((draft) => {
        draft.scheduled.delete(sessionId);
        const previous = draft.stopped.get(sessionId);
        put(draft.stopped, sessionId, {
          at: Math.max(at, previous?.at ?? 0),
          hold: hold || previous?.hold === true,
        });
      });
    } finally {
      if (this.stopping.get(sessionId) === stop) this.stopping.delete(sessionId);
    }
  }

  /**
   * A person sent `messageId`. The prompt of an automatic retry keeps the budget as it is, and so
   * does an older message that the server reports again: it must not undo a later Stop.
   */
  prompted(sessionId: string, messageId?: string, sentAt = Date.now()): Promise<void> {
    if (messageId !== undefined && this.claimed.has(messageId)) return Promise.resolve();
    // Taking the lock for every prompt would slow each of them down.
    const { retries, stopped } = this.store.state;
    if (!retries.has(sessionId) && !stopped.has(sessionId) && !this.stopping.has(sessionId))
      return Promise.resolve();
    return this.store.update((draft) => {
      const retry = draft.retries.get(sessionId);
      if (messageId !== undefined && retry?.claimedAs === messageId) return;
      const stop = draft.stopped.get(sessionId);
      if (stop && sentAt >= stop.at) draft.stopped.delete(sessionId);
      if (retry && sentAt >= failedAt(retry)) draft.retries.delete(sessionId);
    });
  }

  /** The chat was deleted. */
  forget(sessionId: string): Promise<void> {
    const { retries, stopped, scheduled } = this.store.state;
    if (![retries, stopped, scheduled].some((entries) => entries.has(sessionId)))
      return Promise.resolve();
    return this.store.update((draft) => {
      for (const entries of [draft.retries, draft.stopped, draft.scheduled])
        entries.delete(sessionId);
    });
  }

  dispose(): Promise<void> {
    return this.store.dispose();
  }
}
