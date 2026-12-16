/* oxlint-disable anti-slop/no-unknown-parameters -- REST payloads are untrusted and validated against endpoint contracts before use. */
import { logger } from '../logger';

const INTERNAL_HELPER_CLEANUP_STATE_LIMIT = 256;

export const INTERNAL_HELPER_CLEANUP_QUEUE_LIMIT = 256;

const INTERNAL_HELPER_CLEANUP_MAX_CONCURRENCY = 4;

const INTERNAL_HELPER_CLEANUP_RETRY_INITIAL_MS = 5_000;

const INTERNAL_HELPER_CLEANUP_RETRY_MAX_MS = 5 * 60_000;

const INTERNAL_HELPER_CLEANUP_SETTLED_TTL_MS = 30_000;

const INTERNAL_HELPER_CLEANUP_FAILURE_STATE_TTL_MS = 30 * 60_000;

type InternalHelperCleanupState = {
  failures: number;
  nextAttemptAt: number;
  expiresAt: number;
  settled: boolean;
};

type InternalHelperCleanupOutcome = 'settled' | 'deferred';

type InternalHelperCleanupJob = {
  sessionID: string;
  run(): Promise<InternalHelperCleanupOutcome>;
  retainSettled(): void;
};

export class InternalHelperCleanupCoordinator {
  private readonly activeRequests = new Set<string>();
  private readonly states = new Map<string, InternalHelperCleanupState>();
  private readonly pendingJobs = new Map<string, InternalHelperCleanupJob>();

  enqueue(
    sessionIDs: string[],
    run: (sessionID: string) => Promise<InternalHelperCleanupOutcome>,
    retainSettled: (sessionID: string) => void,
    now = Date.now()
  ) {
    this.pruneExpiredStates(now);
    for (const sessionID of sessionIDs) {
      const state = this.states.get(sessionID);
      if (state?.settled && state.nextAttemptAt > now) {
        retainSettled(sessionID);
        continue;
      }
      if (state && state.nextAttemptAt > now) {
        state.expiresAt = now + INTERNAL_HELPER_CLEANUP_FAILURE_STATE_TTL_MS;
        continue;
      }
      if (this.activeRequests.has(sessionID) || this.pendingJobs.has(sessionID)) continue;
      if (this.pendingJobs.size >= INTERNAL_HELPER_CLEANUP_QUEUE_LIMIT) break;
      this.pendingJobs.set(sessionID, {
        sessionID,
        run: () => run(sessionID),
        retainSettled: () => retainSettled(sessionID),
      });
    }
    this.drain();
  }

  private drain() {
    while (
      this.activeRequests.size < INTERNAL_HELPER_CLEANUP_MAX_CONCURRENCY &&
      this.pendingJobs.size > 0
    ) {
      const sessionID = this.pendingJobs.keys().next().value;
      if (!sessionID) break;
      const job = this.pendingJobs.get(sessionID);
      this.pendingJobs.delete(sessionID);
      if (!job) continue;

      const now = Date.now();
      this.pruneExpiredStates(now);
      const state = this.states.get(sessionID);
      if (state?.settled && state.nextAttemptAt > now) {
        job.retainSettled();
        continue;
      }
      if (state && state.nextAttemptAt > now) continue;
      if (!state && this.states.size >= INTERNAL_HELPER_CLEANUP_STATE_LIMIT) continue;

      const previousFailures = state?.failures ?? 0;
      this.remember(sessionID, {
        failures: previousFailures,
        nextAttemptAt: 0,
        expiresAt: now + INTERNAL_HELPER_CLEANUP_FAILURE_STATE_TTL_MS,
        settled: false,
      });
      this.activeRequests.add(sessionID);
      void job
        .run()
        .then((outcome) => {
          const completedAt = Date.now();
          if (outcome === 'settled') {
            this.remember(sessionID, {
              failures: 0,
              nextAttemptAt: completedAt + INTERNAL_HELPER_CLEANUP_SETTLED_TTL_MS,
              expiresAt: completedAt + INTERNAL_HELPER_CLEANUP_SETTLED_TTL_MS,
              settled: true,
            });
            return;
          }
          this.defer(sessionID, previousFailures, completedAt);
        })
        .catch((err: unknown) => {
          this.defer(sessionID, previousFailures, Date.now());
          logger.warn(
            `Unexpected stale internal helper cleanup failure for ${sessionID}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        })
        .finally(() => {
          this.activeRequests.delete(sessionID);
          this.drain();
        });
    }
  }

  private defer(sessionID: string, previousFailures: number, now: number) {
    const failures = Math.min(previousFailures + 1, 7);
    const delay = Math.min(
      INTERNAL_HELPER_CLEANUP_RETRY_INITIAL_MS * 2 ** (failures - 1),
      INTERNAL_HELPER_CLEANUP_RETRY_MAX_MS
    );
    this.remember(sessionID, {
      failures,
      nextAttemptAt: now + delay,
      expiresAt: now + INTERNAL_HELPER_CLEANUP_FAILURE_STATE_TTL_MS,
      settled: false,
    });
  }

  private pruneExpiredStates(now: number) {
    for (const [sessionID, state] of this.states) {
      if (state.expiresAt <= now && !this.activeRequests.has(sessionID)) {
        this.states.delete(sessionID);
      }
    }
  }

  private remember(sessionID: string, state: InternalHelperCleanupState) {
    this.states.delete(sessionID);
    this.states.set(sessionID, state);
  }
}
