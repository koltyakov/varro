import { STOPPED_BEFORE_ADMISSION } from '../shared/opencode-endpoints';
import { raceAgainstAbort } from './workspace-session-status-coordinator';
import type { OpenCodeTransport } from './open-code-transport';

type Request = () => ReturnType<OpenCodeTransport['request']>;

class Stop {
  reservations = 0;
  result?: Promise<unknown>;
  whole = false;
  release!: () => void;
  readonly done = new Promise<void>((resolve) => {
    this.release = resolve;
  });
}

/** Order only admission and interrupt. History refreshes and synchronous /wait
 * requests must never hold an interrupt behind completion of the turn. */
export class PromptAdmissions {
  private sequence = 0;
  private readonly stopped = new Map<string, number>();
  private readonly stopping = new Map<string, Stop>();
  private readonly posting = new Map<string, Set<Promise<unknown>>>();

  capture() {
    return this.sequence;
  }

  async admit(id: string, started: number, post?: Request) {
    while (this.stopping.has(id)) await this.stopping.get(id)!.done;
    if (started < (this.stopped.get(id) ?? 0)) throw new Error(STOPPED_BEFORE_ADMISSION);
    if (!post) return;
    const requests = this.posting.get(id) ?? new Set<Promise<unknown>>();
    const pending = post();
    requests.add(pending);
    this.posting.set(id, requests);
    try {
      return await pending;
    } finally {
      requests.delete(pending);
      if (!requests.size) this.posting.delete(id);
    }
  }

  // Reserve synchronously at receipt, but only invalidate sends after the
  // requesting view has passed the usual workspace authorization checks.
  reserveStop(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const cutoff = ++this.sequence;
    const stop = this.stopping.get(id) ?? new Stop();
    this.stopping.set(id, stop);
    stop.reservations++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', release);
      if (--stop.reservations) return;
      this.stopping.delete(id);
      stop.release();
    };
    // Cancellation during workspace checks must not leave a stale reservation
    // in front of the next send. Once dispatched, wait for the wire to settle.
    signal?.addEventListener('abort', release, { once: true });
    return {
      release,
      /** `whole` stops more than the current turn, so it cannot join an interrupt that does not. */
      run: async (interrupt: Request, whole = false) => {
        try {
          signal?.removeEventListener('abort', release);
          signal?.throwIfAborted();
          this.stopped.set(id, Math.max(cutoff, this.stopped.get(id) ?? 0));
          const previous = stop.result;
          if (previous && (stop.whole || !whole)) return await previous;
          stop.whole = whole;
          stop.result = (async () => {
            await previous?.catch(() => {});
            const pending = this.posting.get(id);
            if (pending) await raceAgainstAbort(Promise.allSettled(pending), signal);
            signal?.throwIfAborted();
            return interrupt();
          })();
          return await stop.result;
        } finally {
          release();
        }
      },
    };
  }
}
