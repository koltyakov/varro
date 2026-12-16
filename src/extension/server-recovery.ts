/* oxlint-disable anti-slop/no-unknown-parameters -- Server, process, and extension API values are validated before state transitions. */

import { type ServerErrorDetail, type ServerStatus } from '../shared/protocol';
import { STARTUP_HEALTH_TIMEOUT_MS, StartupDeadlineError } from '../shared/startup';
import { type OpenCodeProcess, type LaunchFailureRecord } from './open-code-process';
import type { OpenCodeTransport } from './open-code-transport';
import { logger } from './logger';
import type { ServerCrashOutput } from './server-crash';
import {
  describeServerCrash,
  LaunchNotAllowedError,
  OpenCodeDownError,
  RestartInProgressError,
  RetryableStartupError,
  ServerHealthTimeoutError,
  ServerPortInUseError,
  ServerStartupExitError,
  ServerUnresponsiveError,
  START_CANCELLED_MESSAGE,
} from './server-crash';
import type { ServerLifecycleStateMachine } from './server-lifecycle';
import {
  ManagedServerConnectionChangedError,
  ProcessInspectionTimeoutError,
  ServerNotListeningError,
} from './process-inspection-error';

type ServerErrorStatus = Extract<ServerStatus, { state: 'error' }>;

/** Time without a server, from the first failure until one runs again or the user restarts it. */
type Outage = {
  /** Present when a running server stopped, and absent when a first start keeps failing. */
  describeCrash?: () => string;
  startedAt: number;
  disposeGeneration: number;
  /** Failed attempts in the current phase: while loading, or while healing behind an error. */
  attempts: number;
  /** Delays already used before attempts, which grow. */
  waits: number;
  healthTimeouts: number;
  /** Set once the chat view explains the failure instead of showing progress. */
  failure?: ServerErrorStatus;
  /** Whether healing may launch OpenCode, rather than only attach to a running server. */
  canRelaunch: boolean;
  /** An old process may still run. Nothing is launched beside it until it is known to be gone. */
  uncertainStop?: UncertainStop;
  nextLaunchAt: number;
  /** Registration that recovery last tried, so that unchanged evidence is retried slowly. */
  evidence?: string;
  evidenceAt: number;
};

/** The start currently reporting through `setStatus`. Its errors wait for a recovery decision. */
type StartAttempt = {
  /** Background healing behind a visible explanation, which must not flicker. */
  quiet?: boolean;
  attachOnly?: boolean;
  /** The user asked for this restart, so automatic limits do not apply. */
  explicit?: boolean;
  error?: ServerErrorStatus;
};

/** One recovery decision shared by every caller that needs a server. */
type Supervision = {
  promise: Promise<string>;
  abort: AbortController;
  /** An explicit restart that took over, and now also answers the waiting callers. */
  successor?: Promise<string>;
};

type UncertainStop = {
  reason: string;
  isStopped(): Promise<boolean>;
  checkedAt: number;
};

type RecoveryStart = {
  /** Cleanup of the stopped process and its requests. */
  ready: Promise<unknown>;
  /** Repeats a cleanup that failed, for example because process inspection was overloaded. */
  retryCleanup?: () => Promise<void>;
  delayOffsetMs: number;
  /** Present when no restart is left. Settles once the reason for the stop is known. */
  exhausted?: Promise<void>;
};

export type ServerExit = {
  retryCleanup?: () => Promise<void>;
  code: number | null;
  signal: NodeJS.Signals | null;
  output?: ServerCrashOutput;
  drained?: Promise<void>;
};

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** OpenCode, rather than Varro's connection or configuration, is what failed. */
function isOpenCodeFailure(detail: ServerErrorDetail): boolean {
  return (
    detail.kind === 'server-crashed' ||
    detail.kind === 'server-not-starting' ||
    detail.kind === 'server-unresponsive'
  );
}

/** Failures that can pass on their own. Credentials, versions, and settings need the user. */
function isTransientStartError(error: Error): boolean {
  return (
    error instanceof RetryableStartupError ||
    error instanceof StartupDeadlineError ||
    error instanceof ProcessInspectionTimeoutError ||
    // The server stopped, or was replaced, between two steps of connecting to it.
    error instanceof ServerNotListeningError ||
    error instanceof ManagedServerConnectionChangedError
  );
}

interface RecoveryHost {
  getStatus(): ServerStatus;
  getConnectionEpoch(): number;
  terminalUpgradePending(): boolean;
  terminalUpgradePreparing(): boolean;
  setStatus(status: ServerStatus): void;
  startOperation(preserveRetryCount: boolean): Promise<string>;
  performRestart(options: { force?: boolean }): Promise<string>;
}

/** Shares one recovery decision between automatic starts, crashes and explicit restarts. */
export class ServerRecovery {
  private static readonly MAX_RETRIES = 3;
  private static readonly MAX_RESTART_DELAY_MS = 30_000;
  private static readonly CRASH_STABILITY_WINDOW_MS = 30_000;
  /** After this, the chat view explains the failure and healing continues in the background. */
  private static readonly MAX_LOADING_MS = 2 * 60_000;
  /** How long a failed idle check may precede the notice that the server stopped. */
  private static readonly STOP_NOTICE_MS = 5000;
  /** Reads registration files only, so a stopped window can follow another window's restart. */
  private static readonly HEAL_CHECK_INTERVAL_MS = 3000;
  private static readonly UNCHANGED_EVIDENCE_RETRY_MS = 10_000;
  private static readonly RELAUNCH_DELAYS_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000];
  private retryResetTimer: ReturnType<typeof setTimeout> | null = null;
  private healTimer: ReturnType<typeof setTimeout> | null = null;
  private outage: Outage | null = null;
  private attempt: StartAttempt | null = null;
  private attemptOperation: Promise<unknown> | null = null;
  private explicitRestartOperation: Promise<string> | null = null;
  private exitDuringRestart: (() => void) | null = null;
  private supervision: Supervision | null = null;
  private retryCount = 0;
  /** Failures before a connection that proved stable say nothing about the next stop. */
  private ignoreFailuresBefore = 0;

  constructor(
    private readonly lifecycle: ServerLifecycleStateMachine,
    private readonly processManager: OpenCodeProcess,
    private readonly transport: OpenCodeTransport,
    private readonly host: RecoveryHost
  ) {}

  private get status() {
    return this.host.getStatus();
  }

  get quiet() {
    return this.attempt?.quiet;
  }

  get attachOnly() {
    return this.attempt?.attachOnly;
  }

  get pending() {
    return this.supervision?.promise;
  }

  /** Defer an attempt's error until supervision decides whether to retry. */
  deferStatus(s: ServerStatus): boolean {
    if (s.state === 'running' || !this.attempt) return false;
    if (s.state === 'error') {
      this.attempt.error = this.attempt.error?.detail ? this.attempt.error : s;
      return true;
    }
    return !!this.attempt.quiet;
  }

  connected() {
    this.attempt = null;
    this.clearOutage();
  }

  cancel() {
    this.clearRetryResetTimer();
    this.attempt = null;
    this.clearOutage();
    this.supervision?.abort.abort();
  }

  resetRetries() {
    this.clearRetryResetTimer();
    this.retryCount = 0;
  }

  get retries() {
    return this.retryCount;
  }

  nextStartupRetry() {
    if (this.retryCount >= ServerRecovery.MAX_RETRIES || this.launchRefusal()) return null;
    const attempt = ++this.retryCount;
    return { attempt, delay: this.getRestartDelay(attempt) };
  }

  requireVerifiedStop(stop: UncertainStop) {
    if (this.outage) this.outage.uncertainStop = stop;
  }

  start(): Promise<string> {
    if (this.supervision) return this.supervision.promise;
    const restartPromise = this.lifecycle.getRestartPromise<string>();
    if (restartPromise) return restartPromise;
    // Showing the view and webview requests start the server implicitly. They must not
    // bypass the opt-out or grant a crash loop another set of launches.
    const failed = this.outage?.failure;
    if (
      failed &&
      (this.outage!.canRelaunch ||
        this.outage!.uncertainStop ||
        (failed.detail && isOpenCodeFailure(failed.detail)))
    )
      return Promise.reject(new OpenCodeDownError(failed.message));
    if (this.status.state !== 'running') {
      const previous = this.outage;
      this.clearOutage();
      // Another attempt is welcome, but what restricts launching has not changed.
      const outage = this.createOutage(previous?.describeCrash);
      if (previous?.uncertainStop) outage.uncertainStop = previous.uncertainStop;
      return this.supervise(outage);
    }

    return this.host.startOperation(false);
  }

  restart(options: { force?: boolean }): Promise<string> {
    if (this.explicitRestartOperation) return this.explicitRestartOperation;
    const existingRestart = this.lifecycle.getRestartPromise<string>();
    if (existingRestart) return this.supervision?.promise ?? existingRestart;
    // Restart is how the user says "I just installed it, look again", so the
    // memoized lookup must not survive: its key only covers the environment,
    // which does not change when a CLI appears in a directory already on PATH.
    this.processManager.clearResolvedCommandCache();

    // The user's decision replaces automatic recovery, including its opt-out and budget.
    // Callers already waiting for that recovery receive the result of this restart.
    const superseded = this.supervision;
    const interrupted = this.outage;
    this.supervision = null;
    this.clearOutage();
    const supervision: Supervision = { abort: new AbortController(), promise: Promise.resolve('') };
    supervision.promise = this.runSupervisedRestart(options, supervision, interrupted);
    this.supervision = supervision;
    if (superseded) {
      superseded.successor = supervision.promise;
      superseded.abort.abort();
    }
    this.explicitRestartOperation = supervision.promise;
    const finish = () => {
      if (this.supervision === supervision) this.supervision = null;
      if (this.explicitRestartOperation === supervision.promise)
        this.explicitRestartOperation = null;
    };
    void supervision.promise.then(finish, finish);
    return supervision.promise;
  }

  private async runSupervisedRestart(
    options: { force?: boolean },
    supervision: Supervision,
    interrupted: Outage | null
  ): Promise<string> {
    const epoch = this.host.getConnectionEpoch();
    // A start in flight belongs to the recovery that this restart replaces.
    this.lifecycle.cancelStart(START_CANCELLED_MESSAGE);
    const { url, error, status } = await this.runStartAttempt(
      () => this.host.performRestart(options),
      {
        explicit: true,
      }
    );
    if (url !== undefined) {
      // The replacement can stop while the restart finishes. Callers then need its recovery.
      const recovery = this.supervision;
      return recovery && recovery !== supervision ? recovery.promise : url;
    }
    const { signal } = supervision.abort;
    if (signal.aborted) return this.settleSupersededSupervision(supervision);
    if (this.supervision && this.supervision !== supervision) {
      // The server stopped while this restart was refused, and its recovery already runs.
      if (isTransientStartError(error)) return this.supervision.promise;
      throw error;
    }
    if (this.status.state === 'running') {
      if (error instanceof RestartInProgressError)
        return this.followConcurrentRestart(error, epoch, signal);
      // The idle check can notice a stopped server before the event stream does.
      if (isTransientStartError(error))
        return this.followConcurrentRestart(error, epoch, signal, supervision);
      throw error;
    }
    if (this.lifecycle.phase === 'disposing') throw error;
    const outage = this.createOutage();
    // A refused restart leaves an earlier stop unresolved, so its opt-out still applies.
    if (error instanceof RestartInProgressError && interrupted?.describeCrash)
      outage.describeCrash = interrupted.describeCrash;
    if (!isTransientStartError(error)) throw await this.failOutage(outage, error, status);
    logger.warn(`OpenCode restart failed and will be repeated: ${error.message}`);
    outage.attempts = 1;
    return this.runSupervision(outage, supervision, {
      ready: Promise.resolve(),
      delayOffsetMs: 0,
    });
  }

  /**
   * Another window is already doing what the user asked for, so report its result.
   * With `unconfirmed`, that is only suspected, and the stop must show within a short time.
   */
  private async followConcurrentRestart(
    error: Error,
    epoch: number,
    signal: AbortSignal,
    unconfirmed?: Supervision
  ): Promise<string> {
    const startedAt = Date.now();
    const deadline = startedAt + ServerRecovery.MAX_LOADING_MS;
    while (!signal.aborted && Date.now() < deadline) {
      if (unconfirmed) {
        if (this.supervision && this.supervision !== unconfirmed) return this.supervision.promise;
        if (
          this.status.state === 'running' &&
          this.host.getConnectionEpoch() === epoch &&
          Date.now() - startedAt >= ServerRecovery.STOP_NOTICE_MS
        )
          break;
      }
      await this.waitForRestartTimer(250, signal);
      if (this.status.state === 'running' && this.host.getConnectionEpoch() !== epoch)
        return this.status.url;
      if (this.status.state === 'error') break;
    }
    throw error;
  }

  onProcessExit(epoch: number, exit: ServerExit, processCleanup: Promise<void>) {
    const recover = () => {
      // A newer connection means that this was the server being replaced.
      if (epoch !== this.host.getConnectionEpoch() || this.status.state !== 'running') return;
      this.handleRuntimeProcessExit(
        exit,
        this.lifecycle.startAttemptId,
        this.lifecycle.disposeGeneration,
        processCleanup
      );
    };
    // A restart in progress replaces the server, unless its checks refuse to.
    if (this.lifecycle.phase === 'restarting') this.exitDuringRestart = recover;
    else recover();
  }

  restartFinished() {
    // The replacement can stop while the restart is still releasing its ownership.
    const recoverExit = this.exitDuringRestart;
    this.exitDuringRestart = null;
    recoverExit?.();
  }

  /** Maintenance restarts also stop the server, so their failure is an outage like any other. */
  recoverFailedRestart(err: unknown) {
    const recoverExit = this.exitDuringRestart;
    this.exitDuringRestart = null;
    if (this.lifecycle.phase === 'disposing') return;
    if (this.status.state === 'running') {
      recoverExit?.();
      return;
    }
    // An explicit restart supervises its own failure.
    if (this.supervision || this.outage) return;
    const error = err instanceof Error ? err : new Error(String(err));
    const outage = this.createOutage();
    if (isTransientStartError(error)) {
      this.host.setStatus({ state: 'starting' });
      this.supervise(outage, { ready: Promise.resolve(), delayOffsetMs: 0 }).catch(() => {
        // Supervision reports its own status.
      });
      return;
    }
    void this.failOutage(outage, error, this.status.state === 'error' ? this.status : undefined);
  }

  handleRuntimeProcessExit(
    exit: ServerExit,
    startAttemptId: number,
    disposeGeneration: number,
    processCleanup: Promise<void>,
    delayOffsetMs = 0
  ) {
    const ready = Promise.all([processCleanup, this.transport.waitForRequestsToSettle()]);
    // Every path below observes cleanup, including the ones that do not launch again.
    ready.catch(() => {});
    this.transport.clearPendingAttentionRequests();
    this.transport.abortRequests();
    this.clearRetryResetTimer();
    this.clearOutage();
    this.attempt = null;
    // The chat stays visible while a connection is re-established, as it does for a restart.
    this.host.setStatus({ state: 'starting' });
    const outage = this.createOutage(() =>
      describeServerCrash(exit.code, exit.signal, exit.output?.lastError())
    );
    outage.disposeGeneration = disposeGeneration;
    const stoppedAt = Date.now();
    const observed = (exit.drained ?? Promise.resolve()).then(async () => {
      if (!exit.output) return;
      const reason = outage.describeCrash!();
      logger.warn(reason);
      // Only the window that launched OpenCode learns why it stopped.
      await this.processManager.recordLaunchFailure(this.retryCount, reason, stoppedAt);
    });
    if (!this.lifecycle.isCurrentStartAttempt(startAttemptId, disposeGeneration)) return;
    this.supervise(outage, {
      ready,
      retryCleanup: exit.retryCleanup,
      delayOffsetMs,
      exhausted:
        exit.output && this.retryCount >= ServerRecovery.MAX_RETRIES ? observed : undefined,
    }).catch(() => {
      // Supervision reports its own status. Callers that need the result join it.
    });
  }

  /** A rejected connection is not a stopped process, so only follow a verified replacement. */
  healLostConnection(managedConnection: boolean) {
    if (this.status.state !== 'error' || !managedConnection) return;
    const outage = this.createOutage();
    outage.failure = this.status;
    outage.canRelaunch = false;
    this.scheduleHealing(outage);
  }

  private createOutage(describeCrash?: () => string): Outage {
    const outage: Outage = {
      startedAt: Date.now(),
      disposeGeneration: this.lifecycle.disposeGeneration,
      attempts: 0,
      waits: 0,
      healthTimeouts: 0,
      canRelaunch: true,
      nextLaunchAt: 0,
      evidenceAt: 0,
    };
    if (describeCrash) outage.describeCrash = describeCrash;
    this.outage = outage;
    return outage;
  }

  private supervise(outage: Outage, recovery?: RecoveryStart): Promise<string> {
    const abort = new AbortController();
    const supervision: Supervision = { abort, promise: Promise.resolve('') };
    // The first attempt of an ordinary start begins synchronously, like any direct start.
    supervision.promise = this.runSupervision(outage, supervision, recovery);
    this.supervision = supervision;
    const finish = () => {
      if (this.supervision === supervision) this.supervision = null;
    };
    void supervision.promise.then(finish, finish);
    return supervision.promise;
  }

  private async runSupervision(
    outage: Outage,
    supervision: Supervision,
    recovery?: RecoveryStart
  ): Promise<string> {
    const { signal } = supervision.abort;
    let waitBeforeAttempt = recovery !== undefined;
    for (;;) {
      if (waitBeforeAttempt) {
        const decision = await this.prepareRecoveryAttempt(outage, supervision, recovery);
        if (decision) return decision;
      }
      const { url, error, status } = await this.runStartAttempt(
        () => this.host.startOperation(waitBeforeAttempt),
        {}
      );
      if (url !== undefined) {
        // Reattaching to a registered replacement does not pass through a launch,
        // so restore the restart budget once the connection is stable.
        this.scheduleRetryBudgetReset(
          this.lifecycle.startAttemptId,
          this.lifecycle.disposeGeneration
        );
        return url;
      }
      if (signal.aborted) return this.settleSupersededSupervision(supervision);
      if (!this.isCurrentOutage(outage)) throw error;
      if (error instanceof ServerHealthTimeoutError) outage.healthTimeouts += 1;
      if (
        isTransientStartError(error) &&
        outage.attempts < ServerRecovery.MAX_RETRIES &&
        Date.now() - outage.startedAt < ServerRecovery.MAX_LOADING_MS
      ) {
        outage.attempts += 1;
        logger.warn(`OpenCode start attempt failed and will be repeated: ${error.message}`);
        waitBeforeAttempt = true;
        continue;
      }
      throw await this.failOutage(outage, error, status);
    }
  }

  /** Waits out the delay before an automatic attempt. Returns a result only when superseded. */
  private async prepareRecoveryAttempt(
    outage: Outage,
    supervision: Supervision,
    recovery?: RecoveryStart
  ): Promise<string | undefined> {
    const { signal } = supervision.abort;
    const firstAttempt = outage.attempts === 0;
    if (recovery && firstAttempt) {
      try {
        // Cleanup stays observed by its owner. Callers must not wait for it after a takeover.
        await Promise.race([recovery.ready, waitForAbort(signal)]);
      } catch (err) {
        if (signal.aborted) return this.settleSupersededSupervision(supervision);
        // Never launch beside a process whose cleanup is uncertain. Attaching stays allowed,
        // and the cleanup is repeated before a launch.
        outage.uncertainStop = {
          reason: `Failed to clean up the stopped OpenCode server: ${err instanceof Error ? err.message : String(err)}`,
          isStopped: async () => {
            if (!recovery.retryCleanup) return false;
            await recovery.retryCleanup();
            return true;
          },
          checkedAt: Date.now(),
        };
      }
      if (recovery.exhausted && !signal.aborted) {
        // This explanation needs the final output, which can arrive just after the exit.
        await recovery.exhausted;
        if (signal.aborted) return this.settleSupersededSupervision(supervision);
        throw await this.failOutage(outage, this.restartBudgetError(outage.describeCrash!()));
      }
    }
    // Background relaunches keep counting past the budget, which must not lengthen this wait.
    const restarts = Math.min(this.retryCount, ServerRecovery.MAX_RETRIES);
    const attempt = Math.max(restarts, outage.waits) + 1;
    outage.waits += 1;
    const delayMs =
      this.getRestartDelay(attempt) + (firstAttempt ? (recovery?.delayOffsetMs ?? 0) : 0);
    logger.info(`Reconnecting to OpenCode in ${delayMs}ms (attempt ${attempt})`);
    await this.waitForRestartTimer(delayMs, signal);
    // A terminal update must be able to replace the executable first.
    while (
      !signal.aborted &&
      (this.host.terminalUpgradePending() || this.host.terminalUpgradePreparing())
    )
      await this.waitForRestartTimer(1000, signal);
    if (signal.aborted) return this.settleSupersededSupervision(supervision);
    // A restart that was already in progress can end the outage during this wait.
    if (this.status.state === 'running') return this.status.url;
    if (!this.isCurrentOutage(outage)) throw new Error(START_CANCELLED_MESSAGE);
    return undefined;
  }

  private waitForRestartTimer(delayMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  private settleSupersededSupervision(supervision: Supervision): Promise<string> {
    return supervision.successor ?? Promise.reject(new Error(START_CANCELLED_MESSAGE));
  }

  private isCurrentOutage(outage: Outage): boolean {
    return (
      this.outage === outage &&
      this.lifecycle.disposeGeneration === outage.disposeGeneration &&
      this.lifecycle.phase !== 'disposing'
    );
  }

  /**
   * Runs one start under its own policy. Lifecycle starts join an operation already in flight,
   * so a new policy must wait for the old operation instead of replacing the rules under it.
   */
  private async runStartAttempt(
    operation: () => Promise<string>,
    options: StartAttempt
  ): Promise<
    | { url: string; error?: undefined; status?: undefined }
    | { url?: undefined; error: Error; status: ServerErrorStatus | undefined }
  > {
    while (this.attemptOperation) await this.attemptOperation;
    if (this.status.state === 'running' && !options.explicit) return { url: this.status.url };
    const attempt: StartAttempt = { ...options };
    this.attempt = attempt;
    const run = (async () => {
      try {
        return { url: await operation() };
      } catch (err) {
        return {
          error: err instanceof Error ? err : new Error(String(err)),
          status: attempt.error,
        };
      } finally {
        if (this.attempt === attempt) this.attempt = null;
      }
    })();
    this.attemptOperation = run;
    try {
      return await run;
    } finally {
      if (this.attemptOperation === run) this.attemptOperation = null;
    }
  }

  get hasReportedError(): boolean {
    return this.attempt ? this.attempt.error !== undefined : this.status.state === 'error';
  }

  get startupHealthBudgetMs(): number {
    // A disk or scanner that needed longer once will need longer again.
    return STARTUP_HEALTH_TIMEOUT_MS * 2 ** Math.min(2, this.outage?.healthTimeouts ?? 0);
  }

  get autoStartDisabledMessage(): string {
    return `No server at ${this.processManager.url}. Start one with "opencode serve --port ${this.processManager.port}" or enable varro.server.autoStart.`;
  }

  /** Why the current start may only attach. Settings are read live, immediately before use. */
  launchRefusal(): Error | null {
    if (this.attempt?.attachOnly) return new LaunchNotAllowedError();
    // The updater needs the executable, also when it opened after this start began.
    if (this.host.terminalUpgradePending() || this.host.terminalUpgradePreparing())
      return new RetryableStartupError('OpenCode is being updated in a terminal');
    if (this.outage?.uncertainStop)
      return new LaunchNotAllowedError(
        `${this.outage.uncertainStop.reason}. Varro did not start another OpenCode beside it.`
      );
    if (!this.processManager.isAutoStartEnabled) return new Error(this.autoStartDisabledMessage);
    const describe = this.outage?.describeCrash;
    if (describe && !this.processManager.isAutoRestartEnabled)
      return new OpenCodeDownError(`${describe()} Automatic restart is turned off.`);
    return null;
  }

  /** Finds out whether a process that could not be verified before is gone by now. */
  async resolveUncertainStop(): Promise<void> {
    const { outage } = this;
    const uncertain = outage?.uncertainStop;
    if (!outage || !uncertain) return;
    uncertain.checkedAt = Date.now();
    try {
      if ((await uncertain.isStopped()) && outage.uncertainStop === uncertain)
        outage.uncertainStop = undefined;
    } catch (err) {
      logger.warn(
        `The previous OpenCode process is still unverified: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Counts an automatic restart when this window commits to it. Following another window is
   * free, and windows share the count, so several of them do not each run a full set.
   */
  async admitLaunch(isAutomaticRestart: boolean): Promise<void> {
    if (this.attempt?.explicit) {
      await this.processManager.clearLaunchFailure();
      return;
    }
    const shared = await this.readSharedFailure();
    if (!isAutomaticRestart) {
      const recent = shared && Date.now() - shared.at < ServerRecovery.RELAUNCH_DELAYS_MS[0]!;
      if (recent && shared.count >= ServerRecovery.MAX_RETRIES)
        throw this.restartBudgetError(shared.reason);
      return;
    }
    this.retryCount = Math.max(this.retryCount, shared?.count ?? 0);
    if (this.attempt?.quiet) {
      // Another window can have tried while this one waited for the claim.
      if (shared && Date.now() - shared.at < ServerRecovery.RELAUNCH_DELAYS_MS[0]!)
        throw new LaunchNotAllowedError();
      // A server that answers and stops again ends the outage, but not the growing intervals.
      this.retryCount += 1;
      return;
    }
    if (this.retryCount >= ServerRecovery.MAX_RETRIES)
      throw this.restartBudgetError(
        shared?.reason ?? this.outage?.describeCrash?.() ?? 'OpenCode keeps stopping.'
      );
    this.retryCount += 1;
  }

  private async readSharedFailure(): Promise<LaunchFailureRecord | null> {
    const record = await this.processManager.readLaunchFailure();
    return record && record.at > this.ignoreFailuresBefore ? record : null;
  }

  private restartBudgetError(reason: string): OpenCodeDownError {
    return new OpenCodeDownError(
      `${/[.!?]$/.test(reason) ? reason : `${reason}.`} Varro restarted it ${ServerRecovery.MAX_RETRIES} times.`
    );
  }

  /** Shows the final explanation and keeps healing behind it. Returns the error for callers. */
  private async failOutage(
    outage: Outage,
    error: Error,
    status?: ServerErrorStatus
  ): Promise<Error> {
    const failure = await this.describeOutageFailure(outage, error, status);
    if (!this.isCurrentOutage(outage)) return error;
    outage.failure = failure;
    outage.attempts = 0;
    outage.nextLaunchAt = Date.now() + this.getRelaunchDelay(outage);
    this.host.setStatus(failure);
    this.scheduleHealing(outage);
    return failure.detail && isOpenCodeFailure(failure.detail)
      ? new OpenCodeDownError(failure.message, { cause: error })
      : error;
  }

  private async describeOutageFailure(
    outage: Outage,
    error: Error,
    status?: ServerErrorStatus
  ): Promise<ServerErrorStatus> {
    const openCodeFailed =
      error instanceof OpenCodeDownError ||
      error instanceof ServerStartupExitError ||
      error instanceof ServerHealthTimeoutError ||
      error instanceof ServerUnresponsiveError;
    if (
      !outage.uncertainStop &&
      !openCodeFailed &&
      !isTransientStartError(error) &&
      !(error instanceof ServerPortInUseError)
    )
      outage.canRelaunch = false;
    if (status?.detail) return status;
    if (!openCodeFailed) {
      return { state: 'error', message: status?.message ?? error.message };
    }
    let message = outage.describeCrash ? error.message : (status?.message ?? error.message);
    const crash = outage.describeCrash?.();
    const shared = crash ? await this.readSharedFailure() : null;
    // Other windows only saw the server disappear. Use the reason its launcher recorded.
    if (crash && shared && message.startsWith(crash) && shared.reason !== crash)
      message = `${shared.reason} ${message.slice(crash.length).trim()}`.trim();
    return {
      state: 'error',
      message,
      detail: {
        kind:
          error instanceof ServerUnresponsiveError
            ? 'server-unresponsive'
            : message.includes('stopped unexpectedly')
              ? 'server-crashed'
              : 'server-not-starting',
        retrying:
          outage.canRelaunch &&
          this.processManager.isAutoStartEnabled &&
          this.processManager.isAutoRestartEnabled,
      },
    };
  }

  /** Relaunches past the restart budget are shared, so every window waits equally long. */
  private getRelaunchDelay(outage: Outage, sharedCount = 0): number {
    const relaunches = Math.max(this.retryCount, sharedCount) - ServerRecovery.MAX_RETRIES;
    const delays = ServerRecovery.RELAUNCH_DELAYS_MS;
    return delays[Math.min(Math.max(outage.attempts, relaunches), delays.length - 1)]!;
  }

  private scheduleHealing(outage: Outage) {
    this.clearHealTimer();
    this.healTimer = setTimeout(() => {
      this.healTimer = null;
      void this.heal(outage).catch((err: unknown) => {
        logger.warn(
          `OpenCode recovery check failed: ${err instanceof Error ? err.message : String(err)}`
        );
        if (this.isCurrentOutage(outage)) this.scheduleHealing(outage);
      });
    }, ServerRecovery.HEAL_CHECK_INTERVAL_MS);
    this.healTimer.unref?.();
  }

  /**
   * Attaches to a server that another window, or a late start, made available. OpenCode itself
   * is also relaunched at growing intervals, because a full disk or an interrupted update can
   * be repaired while Varro is open.
   */
  private async heal(outage: Outage): Promise<void> {
    const isIdle = () =>
      this.isCurrentOutage(outage) && outage.failure !== undefined && !this.supervision;
    if (!isIdle()) return;
    const evidence = (await this.processManager.readReplacementEvidence()) ?? undefined;
    const shared = await this.readSharedFailure();
    if (!isIdle()) return;
    const now = Date.now();
    if (
      outage.uncertainStop &&
      now - outage.uncertainStop.checkedAt >= ServerRecovery.UNCHANGED_EVIDENCE_RETRY_MS
    ) {
      await this.resolveUncertainStop();
      if (!isIdle()) return;
      if (!outage.uncertainStop) outage.nextLaunchAt = now;
    }
    const attach =
      evidence !== undefined &&
      (evidence !== outage.evidence ||
        now - outage.evidenceAt >= ServerRecovery.UNCHANGED_EVIDENCE_RETRY_MS);
    const relaunchDelay = this.getRelaunchDelay(outage, shared?.count);
    const relaunch =
      outage.canRelaunch &&
      !outage.uncertainStop &&
      this.processManager.isAutoRestartEnabled &&
      this.processManager.isAutoStartEnabled &&
      !this.host.terminalUpgradePending() &&
      now >= outage.nextLaunchAt &&
      // Another window tried recently. Its failure says as much as one of our own.
      (!shared || now - shared.at >= relaunchDelay);
    if (!attach && !relaunch) return this.scheduleHealing(outage);
    if (attach) {
      outage.evidence = evidence;
      outage.evidenceAt = now;
    }
    const { url, error, status } = await this.runStartAttempt(
      () => this.host.startOperation(true),
      {
        quiet: true,
        attachOnly: !relaunch,
      }
    );
    if (url !== undefined) {
      logger.info('OpenCode is available again');
      this.scheduleRetryBudgetReset(
        this.lifecycle.startAttemptId,
        this.lifecycle.disposeGeneration
      );
      return;
    }
    if (!isIdle()) return;
    if (relaunch) {
      outage.attempts += 1;
      outage.nextLaunchAt = Date.now() + this.getRelaunchDelay(outage);
      logger.warn(`OpenCode is still unavailable: ${error.message}`);
      if (
        error instanceof ServerStartupExitError ||
        error instanceof ServerPortInUseError ||
        status?.detail
      ) {
        const failure = await this.describeOutageFailure(outage, error, status);
        if (!isIdle()) return;
        outage.failure = failure;
        this.host.setStatus(failure);
      }
    }
    this.scheduleHealing(outage);
  }

  private clearHealTimer() {
    if (!this.healTimer) return;
    clearTimeout(this.healTimer);
    this.healTimer = null;
  }

  private clearOutage() {
    this.outage = null;
    this.clearHealTimer();
  }

  clearRetryResetTimer() {
    if (!this.retryResetTimer) return;
    clearTimeout(this.retryResetTimer);
    this.retryResetTimer = null;
  }

  scheduleRetryBudgetReset(startAttemptId: number, disposeGeneration: number) {
    this.clearRetryResetTimer();
    const connectedAt = Date.now();
    this.retryResetTimer = setTimeout(() => {
      this.retryResetTimer = null;
      if (this.status.state !== 'running') return;
      if (!this.lifecycle.isCurrentStartAttempt(startAttemptId, disposeGeneration)) return;
      this.retryCount = 0;
      this.ignoreFailuresBefore = connectedAt;
    }, ServerRecovery.CRASH_STABILITY_WINDOW_MS);
  }

  private getRestartDelay(attempt: number) {
    return Math.min(1000 * 2 ** Math.max(0, attempt - 1), ServerRecovery.MAX_RESTART_DELAY_MS);
  }
}
