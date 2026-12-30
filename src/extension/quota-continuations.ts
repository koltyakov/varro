import type { QuotaContinuation, QuotaContinuationUpdate } from '../shared/protocol';
import type { ContinuationPool } from './continuation-pool';

const MAX_TIMER_DELAY = 2_147_483_647;
const RETRY_MS = 30_000;
const MAX_PREPARATIONS = 3;

/** The pool replaces its entries on every change, so they are compared by what they continue. */
const keyOf = ({ sessionId, messageId }: { sessionId: string; messageId: string }) =>
  JSON.stringify([sessionId, messageId]);

/** Sends the scheduled Continues of the shared pool that belong to this host's workspaces. */
export class QuotaContinuations {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly checking = new Map<string, { sessionId: string; controller: AbortController }>();
  /** Being taken out of the pool by this host, so their removal is not a cancellation. */
  private readonly taking = new Set<string>();
  private readonly cancelled = new Set<string>();
  private readonly retryAt = new Map<string, number>();
  private readonly failedPreparations = new Map<string, number>();
  private disposed = false;

  constructor(
    private readonly pool: Pick<ContinuationPool, 'scheduled' | 'schedule' | 'take'>,
    private readonly deps: {
      connected(): boolean;
      /** Whether this host may continue the chat. Another host keeps those it may not. */
      owns(entry: QuotaContinuation): boolean;
      prepare(entry: QuotaContinuation, signal: AbortSignal): Promise<(() => Promise<void>) | null>;
      changed(entries: QuotaContinuation[]): void;
      report(message: string): void;
    }
  ) {
    this.wake();
  }

  list() {
    return this.pool.scheduled();
  }

  /** The pool changed here or in another host. */
  poolChanged() {
    const waiting = new Set(this.list().map(keyOf));
    for (const [key, { controller }] of this.checking) {
      if (!waiting.has(key) && !this.taking.has(key)) controller.abort();
    }
    for (const entries of [this.retryAt, this.failedPreparations])
      for (const key of entries.keys()) if (!waiting.has(key)) entries.delete(key);
    this.deps.changed(this.list());
    this.wake();
  }

  async update(update: QuotaContinuationUpdate): Promise<void> {
    const key = keyOf(update);
    if (update.resetAt === null) {
      // Even if saving the cancellation fails, do not send it in this host.
      this.cancelled.add(key);
      this.checking.get(key)?.controller.abort();
      await this.pool.take(update.sessionId, update.messageId);
      // Another host may schedule it again.
      this.cancelled.delete(key);
      return;
    }
    if (this.disposed || this.list().some((entry) => entry.sessionId === update.sessionId)) return;
    if (update.resetAt <= Date.now()) throw new Error('The quota reset time has already passed.');
    this.cancelled.delete(key);
    await this.pool.schedule(update);
    this.wake();
  }

  cancelSession(sessionId: string) {
    const entry = this.list().find((item) => item.sessionId === sessionId);
    if (entry)
      void this.update({ ...entry, resetAt: null }).catch((error) =>
        this.deps.report(String(error))
      );
  }

  /** Also ends a Continue that this host took out of the pool but has not sent yet. */
  stopSession(sessionId: string) {
    this.cancelSession(sessionId);
    for (const [key, { sessionId: id, controller }] of this.checking)
      if (id === sessionId) {
        this.taking.delete(key);
        controller.abort();
      }
  }

  readonly wake = () => {
    clearTimeout(this.timer);
    if (this.disposed || !this.deps.connected()) return;
    const entries = this.list();
    const listed = new Set(entries.map(keyOf));
    const waiting = entries.filter((entry) => this.isWaiting(entry, listed));
    if (!waiting.length) return;
    const dueAt = (entry: QuotaContinuation) =>
      Math.max(entry.resetAt, this.retryAt.get(keyOf(entry)) ?? 0);
    const at = Math.min(...waiting.map(dueAt));
    this.timer = setTimeout(
      () => {
        const stillListed = new Set(this.list().map(keyOf));
        for (const entry of waiting) {
          if (dueAt(entry) <= Date.now() && this.isWaiting(entry, stillListed))
            void this.run(entry);
        }
        this.wake();
      },
      Math.min(MAX_TIMER_DELAY, Math.max(0, at - Date.now()))
    );
  };

  private isWaiting(entry: QuotaContinuation, listed: ReadonlySet<string>) {
    const key = keyOf(entry);
    return (
      listed.has(key) &&
      !this.checking.has(key) &&
      !this.cancelled.has(key) &&
      this.deps.owns(entry)
    );
  }

  private async run(entry: QuotaContinuation) {
    const key = keyOf(entry);
    const controller = new AbortController();
    const { signal } = controller;
    this.checking.set(key, { sessionId: entry.sessionId, controller });
    try {
      let send: (() => Promise<void>) | null = null;
      try {
        send = await this.deps.prepare(entry, signal);
      } catch (error) {
        if (this.disposed || signal.aborted || !this.deps.connected()) return;
        const failures = (this.failedPreparations.get(key) ?? 0) + 1;
        if (failures < MAX_PREPARATIONS) {
          // Another host may be able to send it.
          this.failedPreparations.set(key, failures);
          this.retryAt.set(key, Date.now() + RETRY_MS);
          return;
        }
        this.deps.report(String(error));
      }
      // Reconcile after reconnect if only read-only preparation ran.
      if (this.disposed || signal.aborted || !this.deps.connected()) return;
      // Consume durably before admission. A crash or ambiguous response must never replay a send,
      // and other hosts prepared the same one.
      this.taking.add(key);
      const taken = await this.pool.take(entry.sessionId, entry.messageId, entry.resetAt);
      if (taken && !signal.aborted && this.deps.connected() && send) await send();
    } catch (error) {
      if (signal.aborted) return;
      this.deps.report(String(error));
      // Only an unconsumed entry can be retried. Never replay an ambiguous send.
      if (this.list().some((item) => keyOf(item) === key))
        this.retryAt.set(key, Date.now() + RETRY_MS);
    } finally {
      this.taking.delete(key);
      this.checking.delete(key);
      this.wake();
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    for (const { controller } of this.checking.values()) controller.abort();
  }
}
