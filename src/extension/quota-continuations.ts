import type { Persistence } from '../shared/persistence';
import type { QuotaContinuation, QuotaContinuationUpdate } from '../shared/protocol';
import { parseQuotaContinuation } from '../shared/quota-continuation';

const KEY = 'varro.quotaContinuations';
const MAX_TIMER_DELAY = 2_147_483_647;
const STORAGE_RETRY_MS = 30_000;

export class QuotaContinuations {
  private entries: QuotaContinuation[];
  private timer?: ReturnType<typeof setTimeout>;
  private readonly checking = new Map<QuotaContinuation, AbortController>();
  private readonly cancelled = new WeakSet<QuotaContinuation>();
  private readonly retryAt = new WeakMap<QuotaContinuation, number>();
  private writes = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly persistence: Persistence,
    private readonly deps: {
      connected(): boolean;
      prepare(entry: QuotaContinuation, signal: AbortSignal): Promise<(() => Promise<void>) | null>;
      changed(entries: QuotaContinuation[]): void;
      report(message: string): void;
    }
  ) {
    const stored = persistence.get<unknown>(KEY);
    this.entries = Array.isArray(stored)
      ? stored
          .map(parseQuotaContinuation)
          .filter((entry) => entry !== null && entry.resetAt !== null)
      : [];
    this.wake();
  }

  list() {
    return this.entries.slice();
  }

  update(update: QuotaContinuationUpdate): Promise<void> {
    // Cancel even if a due attempt is awaiting its final storage write.
    if (update.resetAt === null) {
      for (const [entry, controller] of this.checking) {
        if (entry.sessionId === update.sessionId && entry.messageId === update.messageId)
          controller.abort();
      }
    }
    return this.write(async () => {
      const current = this.entries.find((entry) => entry.sessionId === update.sessionId);
      if (update.resetAt === null) {
        if (current?.messageId !== update.messageId) return;
        // Even if saving the cancellation fails, do not send it in this host.
        this.cancelled.add(current);
      } else {
        if (current || this.disposed) return;
        if (update.resetAt <= Date.now())
          throw new Error('The quota reset time has already passed.');
      }
      const next = this.entries.filter((entry) => entry !== current);
      if (update.resetAt !== null) next.push(update);
      await this.save(next);
      this.wake();
    });
  }

  cancelSession(sessionId: string) {
    const entry = this.entries.find((item) => item.sessionId === sessionId);
    if (entry)
      void this.update({ ...entry, resetAt: null }).catch((error) =>
        this.deps.report(String(error))
      );
  }

  readonly wake = () => {
    clearTimeout(this.timer);
    if (this.disposed || !this.deps.connected()) return;
    const waiting = this.entries.filter(
      (entry) => !this.checking.has(entry) && !this.cancelled.has(entry)
    );
    if (!waiting.length) return;
    const dueAt = (entry: QuotaContinuation) =>
      Math.max(entry.resetAt, this.retryAt.get(entry) ?? 0);
    const at = Math.min(...waiting.map(dueAt));
    this.timer = setTimeout(
      () => {
        for (const entry of waiting) {
          if (
            dueAt(entry) <= Date.now() &&
            this.entries.includes(entry) &&
            !this.cancelled.has(entry)
          )
            void this.run(entry);
        }
        this.wake();
      },
      Math.min(MAX_TIMER_DELAY, Math.max(0, at - Date.now()))
    );
  };

  private async run(entry: QuotaContinuation) {
    const controller = new AbortController();
    this.checking.set(entry, controller);
    try {
      let send: (() => Promise<void>) | null = null;
      try {
        send = await this.deps.prepare(entry, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted && this.deps.connected()) this.deps.report(String(error));
      }
      // Reconcile after reconnect if only read-only preparation ran.
      if (this.disposed || controller.signal.aborted || !this.deps.connected()) return;
      const claimed = await this.write(async () => {
        if (!this.entries.includes(entry) || controller.signal.aborted) return false;
        // Consume durably before admission. A crash or ambiguous response must never replay a send.
        await this.save(this.entries.filter((item) => item !== entry));
        return true;
      });
      if (claimed && !controller.signal.aborted && this.deps.connected() && send) {
        this.checking.delete(entry);
        await send();
      }
    } catch (error) {
      this.deps.report(String(error));
      // Only an unconsumed entry can be retried. Never replay an ambiguous send.
      if (this.entries.includes(entry)) this.retryAt.set(entry, Date.now() + STORAGE_RETRY_MS);
    } finally {
      this.checking.delete(entry);
      this.wake();
    }
  }

  private async save(next: QuotaContinuation[]) {
    await this.persistence.set(KEY, next);
    this.entries = next;
    this.deps.changed(this.list());
  }

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation);
    this.writes = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    for (const controller of this.checking.values()) controller.abort();
    return this.writes;
  }
}
