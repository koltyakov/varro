/* oxlint-disable anti-slop/no-unknown-parameters -- Server, process, and extension API values are validated before state transitions. */
import type { ChildProcess } from 'child_process';
import { type ServerErrorDetail, type ServerStatus } from '../shared/protocol';
import { StartupDeadlineError, withStartupDeadline } from '../shared/startup';
import type { StartupPhase } from '../shared/startup';
import type { OpenCodeProcess } from './open-code-process';
import { logger } from './logger';
import {
  RetryableStartupError,
  ServerHealthTimeoutError,
  ServerPortInUseError,
  ServerStartupExitError,
} from './server-crash';
import type { ServerLifecycleStateMachine } from './server-lifecycle';
import { waitForProcessExit } from './server-utils';
import { isSupportedOpenCodeVersion, createUpdateRequiredError } from './server-compatibility';
import { createServerOutput } from './server-output';
import type { ServerExit, ServerRecovery } from './server-recovery';

const EXIT_CONFIRMATION_MS = 500;

function describeManagedProcessCleanupFailure(context: string, err: unknown): string {
  return `${context}. Failed to stop the managed startup process: ${err instanceof Error ? err.message : String(err)}`;
}

interface LaunchHost {
  getStatus(): ServerStatus;
  getConnectionEpoch(): number;
  healthError(): string | undefined;
  getWorkspaceCwd(): string | undefined;
  setStatus(status: ServerStatus): void;
  getCancellationError(signal?: AbortSignal): Error;
  throwIfStartCancelled(generation: number, signal: AbortSignal): void;
  buildMissingCliError(): { message: string; detail: ServerErrorDetail };
  measureStartup<T>(phase: StartupPhase, operation: () => PromiseLike<T>): Promise<T>;
  launchManagedServer(
    generation: number,
    preserveRetryCount: boolean,
    signal: AbortSignal
  ): Promise<string>;
  readHealthInfo(signal?: AbortSignal): Promise<{ healthy: boolean; version?: string }>;
  admitManagedServer(signal?: AbortSignal): Promise<void>;
  beginRunningEventStream(): void;
  stopEventStream(): void;
}

/** Owns the launch attempt from spawn through admission or cleanup. */
export class ServerLaunch {
  private static readonly OWNERSHIP_CONFIRMATION_FAILED_MESSAGE =
    'Could not confirm ownership of the OpenCode server started by Varro';
  private pollHealthTimer: ReturnType<typeof setTimeout> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly lifecycle: ServerLifecycleStateMachine,
    private readonly processManager: OpenCodeProcess,
    private readonly recovery: ServerRecovery,
    private readonly host: LaunchHost
  ) {}

  launchPrepared(
    disposeGeneration: number,
    preserveRetryCount: boolean,
    signal: AbortSignal
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(this.host.getCancellationError(signal));
        return;
      }

      const attemptId = this.lifecycle.beginStartAttempt();
      let attemptFinished = false;
      let operationSettled = false;
      let awaitedBoundaries = 0;
      let attemptProcess: ChildProcess | null = null;
      let attemptProcessExited = false;
      let attemptCleanup: Promise<void> | null = null;
      let outcomeCleanup: Promise<void> | null = null;

      const output = createServerOutput(this.processManager, () => operationSettled);
      const { crashOutput, describeStartupFailure, isMissingCliStartupFailure } = output;
      const isInvalidAttempt = () =>
        signal.aborted || !this.lifecycle.isCurrentStartAttempt(attemptId, disposeGeneration);

      const cleanup = () => {
        signal.removeEventListener('abort', handleAbort);
      };

      const resolveOperation = (url: string) => {
        if (operationSettled) return;
        operationSettled = true;
        cleanup();
        resolve(url);
      };

      const rejectOperation = (err: Error) => {
        if (operationSettled) return;
        operationSettled = true;
        cleanup();
        reject(err);
      };

      const cleanupAttemptProcess = () => {
        if (attemptCleanup) return attemptCleanup;
        attemptCleanup = attemptProcess
          ? attemptProcessExited
            ? this.processManager.releaseExitedProcess(attemptProcess)
            : this.processManager.terminateLaunchAttempt(attemptProcess)
          : this.processManager.cleanupPreparedInjectedConfigFile();
        return attemptCleanup;
      };

      const beginAttemptCleanup = () => {
        attemptFinished = true;
        this.cancelPollHealth();
        outcomeCleanup ||= cleanupAttemptProcess();
        return outcomeCleanup;
      };

      const rejectCancelledAttempt = () => {
        if (operationSettled) return;
        this.cancelPollHealth();
        this.clearRestartTimer();
        const cancellation = this.host.getCancellationError(signal);
        void (outcomeCleanup || beginAttemptCleanup()).then(
          () => rejectOperation(cancellation),
          (err: unknown) => {
            logger.error(describeManagedProcessCleanupFailure(cancellation.message, err));
            rejectOperation(cancellation);
          }
        );
      };

      const handleAbort = () => {
        this.cancelPollHealth();
        this.clearRestartTimer();
        if (awaitedBoundaries === 0) {
          rejectCancelledAttempt();
        }
      };

      const awaitBoundary = async <T>(operation: Promise<T>): Promise<T> => {
        awaitedBoundaries += 1;
        try {
          const result = await operation;
          this.host.throwIfStartCancelled(disposeGeneration, signal);
          return result;
        } finally {
          awaitedBoundaries -= 1;
          if (signal.aborted && awaitedBoundaries === 0) {
            rejectCancelledAttempt();
          }
        }
      };

      signal.addEventListener('abort', handleAbort, { once: true });

      const failStartup = (rawMessage: string, err?: Error, rawDetail?: ServerErrorDetail) => {
        if (attemptFinished || operationSettled) return;
        if (isInvalidAttempt()) {
          rejectCancelledAttempt();
          return;
        }
        const missing =
          !rawDetail && isMissingCliStartupFailure(rawMessage)
            ? this.host.buildMissingCliError()
            : null;
        const message = missing ? missing.message : rawMessage;
        const detail = missing ? missing.detail : rawDetail;
        const status: Extract<ServerStatus, { state: 'error' }> = { state: 'error', message };
        if (detail) status.detail = detail;
        this.host.setStatus(status);
        const failure = err || new Error(message);
        void beginAttemptCleanup().then(
          () => {
            if (isInvalidAttempt()) rejectOperation(this.host.getCancellationError(signal));
            else rejectOperation(failure);
          },
          (cleanupErr: unknown) => {
            if (isInvalidAttempt()) {
              rejectOperation(this.host.getCancellationError(signal));
              return;
            }
            const cleanupMessage = describeManagedProcessCleanupFailure(message, cleanupErr);
            this.host.setStatus({ state: 'error', message: cleanupMessage });
            rejectOperation(new Error(cleanupMessage, { cause: cleanupErr }));
          }
        );
      };

      const finishStartup = (url: string) => {
        if (attemptFinished || operationSettled) return;
        if (isInvalidAttempt()) {
          rejectCancelledAttempt();
          return;
        }
        attemptFinished = true;
        this.cancelPollHealth();
        this.recovery.scheduleRetryBudgetReset(attemptId, disposeGeneration);
        resolveOperation(url);
      };

      const scheduleStartupRetry = (delay: number) => {
        if (attemptFinished || operationSettled) return;
        if (isInvalidAttempt()) {
          rejectCancelledAttempt();
          return;
        }
        void beginAttemptCleanup().then(
          () => {
            if (isInvalidAttempt()) {
              rejectCancelledAttempt();
              return;
            }
            this.restartTimer = setTimeout(() => {
              this.restartTimer = null;
              if (isInvalidAttempt()) {
                rejectCancelledAttempt();
                return;
              }
              cleanup();
              this.host
                .launchManagedServer(disposeGeneration, preserveRetryCount, signal)
                .then(resolveOperation)
                .catch((err: unknown) =>
                  rejectOperation(err instanceof Error ? err : new Error(String(err)))
                );
            }, delay);
          },
          (cleanupErr: unknown) => {
            if (isInvalidAttempt()) {
              rejectOperation(this.host.getCancellationError(signal));
              return;
            }
            const message = describeManagedProcessCleanupFailure(
              'Could not retry OpenCode server startup',
              cleanupErr
            );
            this.host.setStatus({ state: 'error', message });
            rejectOperation(new Error(message, { cause: cleanupErr }));
          }
        );
      };

      const recoverOrFailStartup = async (fallback: string) => {
        if (attemptFinished || operationSettled) return;
        if (isInvalidAttempt()) {
          rejectCancelledAttempt();
          return;
        }
        let healthNow: { healthy: boolean; version?: string };
        try {
          healthNow = await awaitBoundary(this.host.readHealthInfo());
        } catch (err) {
          if (isInvalidAttempt()) {
            rejectCancelledAttempt();
          } else {
            failStartup(fallback, err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }
        if (attemptFinished || operationSettled) return;
        if (isInvalidAttempt()) {
          rejectCancelledAttempt();
          return;
        }
        if (this.processManager.hasPortInUseDetected()) {
          const occupiedPort = this.processManager.port;
          if (this.processManager.tryAdvancePort()) {
            logger.warn(
              `Port ${occupiedPort} in use by another process; retrying on ${this.processManager.port}`
            );
            this.processManager.setPortInUseDetected(false);
            scheduleStartupRetry(100);
            return;
          }
          const conflict = this.processManager.isAutomaticPort
            ? 'Automatic OpenCode port collision retries were exhausted. Retry startup or select an available integer port.'
            : `Port ${occupiedPort} is already in use. Explicit ports never fall back. Clear varro.server.port to select a port automatically, or set an available integer between 1 and 65535.`;
          failStartup(conflict, new ServerPortInUseError(conflict));
          return;
        }
        if (healthNow.healthy && !isSupportedOpenCodeVersion(healthNow.version)) {
          const incompatible = createUpdateRequiredError({
            observed: healthNow.version
              ? `the running server is ${healthNow.version}`
              : 'the running server version could not be determined',
            reason: 'The server that started is not compatible.',
            installMethod: this.processManager.getInstallInfo().installMethod,
          });
          failStartup(incompatible.message, undefined, incompatible.detail);
          return;
        }
        if (healthNow.healthy) {
          let ownershipConfirmed: boolean;
          try {
            ownershipConfirmed = await awaitBoundary(
              attemptProcess
                ? this.processManager.confirmManagedServerConnection(attemptProcess, signal)
                : Promise.resolve(false)
            );
          } catch (err) {
            if (isInvalidAttempt()) rejectCancelledAttempt();
            else {
              failStartup(
                ServerLaunch.OWNERSHIP_CONFIRMATION_FAILED_MESSAGE,
                err instanceof Error ? err : new Error(String(err))
              );
            }
            return;
          }
          if (isInvalidAttempt()) {
            rejectCancelledAttempt();
            return;
          }
          if (!ownershipConfirmed) {
            failStartup(ServerLaunch.OWNERSHIP_CONFIRMATION_FAILED_MESSAGE);
            return;
          }
          await awaitBoundary(this.host.admitManagedServer(signal));
          if (isInvalidAttempt()) {
            rejectCancelledAttempt();
            return;
          }
          this.processManager.resetPortRetryState();
          this.host.beginRunningEventStream();
          finishStartup(this.processManager.url);
          return;
        }

        const retry = this.recovery.nextStartupRetry();
        if (retry) {
          const { attempt: retryAttempt, delay } = retry;
          logger.warn(`Retrying server startup in ${delay}ms (attempt ${retryAttempt})`);
          scheduleStartupRetry(delay);
          return;
        }

        const reason = describeStartupFailure(fallback);
        await this.processManager.recordLaunchFailure(this.recovery.retries, reason);
        failStartup(reason, new ServerStartupExitError(reason));
      };

      try {
        attemptProcess = this.processManager.launchServer({
          getWorkspaceCwd: () => this.host.getWorkspaceCwd(),

          onStdout: output.onStdout,
          onStderr: output.onStderr,
          onExit: (proc, code, exitSignal) => {
            const wasCurrentProcess = this.processManager.process === proc;
            const ownershipTransferred =
              this.processManager.hasTransferredManagedServerOwnership(proc);
            attemptProcessExited = true;
            const processCleanup = this.processManager.releaseExitedProcess(proc);
            attemptCleanup ||= processCleanup;
            logger.info(`Server process exited with code ${code}`);
            if (!wasCurrentProcess || (attemptProcess && attemptProcess !== proc)) return;
            crashOutput.markExit();
            if (!ownershipTransferred) this.host.stopEventStream();
            // A refused restart leaves this server running under a newer lifecycle generation.
            // Its later exit is still the stop of an admitted server, not a cancelled start.
            const admitted = operationSettled && this.host.getStatus().state === 'running';
            if (isInvalidAttempt() && (!admitted || this.lifecycle.phase === 'disposing')) {
              rejectCancelledAttempt();
              return;
            }
            if (this.host.getStatus().state === 'running') {
              if (ownershipTransferred) {
                void processCleanup.catch((err: unknown) => {
                  logger.warn(
                    `Failed to clean up transferred OpenCode process state: ${err instanceof Error ? err.message : String(err)}`
                  );
                });
                return;
              }
              const epoch = this.host.getConnectionEpoch();
              const exit: ServerExit = {
                code,
                signal: exitSignal,
                output: crashOutput,
                drained: this.processManager.drainExitedStderr(proc),
                retryCleanup: () => this.processManager.releaseExitedProcess(proc),
              };

              this.recovery.onProcessExit(epoch, exit, processCleanup);
              return;
            }

            this.cancelPollHealth();
            void processCleanup.then(
              () =>
                recoverOrFailStartup(
                  `OpenCode server exited during startup${exitSignal ? ` (${exitSignal})` : code !== null ? ` (code ${code})` : ''}`
                ),
              (err: unknown) =>
                failStartup(
                  describeManagedProcessCleanupFailure(
                    'OpenCode server exited during startup',
                    err
                  ),
                  err instanceof Error ? err : new Error(String(err))
                )
            );
          },
          onError: (proc, err) => {
            logger.error(`Server process error: ${err.message}`);
            if (
              (attemptProcess && attemptProcess !== proc) ||
              this.processManager.process !== proc
            ) {
              void this.processManager.terminateLaunchAttempt(proc).catch((cleanupErr: unknown) => {
                logger.error(
                  describeManagedProcessCleanupFailure('Stale OpenCode process error', cleanupErr)
                );
              });
              return;
            }
            if (isInvalidAttempt()) {
              rejectCancelledAttempt();
              return;
            }
            if (attemptFinished || operationSettled) {
              const processCleanup = this.processManager.terminateLaunchAttempt(proc);
              if (this.host.getStatus().state === 'running') {
                this.host.stopEventStream();
                this.recovery.handleRuntimeProcessExit(
                  { code: null, signal: null, output: crashOutput },
                  attemptId,
                  disposeGeneration,
                  processCleanup
                );
              } else {
                void processCleanup.catch((cleanupErr: unknown) => {
                  logger.error(
                    describeManagedProcessCleanupFailure(
                      'OpenCode process error after startup',
                      cleanupErr
                    )
                  );
                });
              }
              return;
            }
            if (err.message.includes('ENOENT')) {
              const missing = this.host.buildMissingCliError();
              failStartup(missing.message, undefined, missing.detail);
              return;
            }

            failStartup(`OpenCode server failed to spawn: ${err.message}`, err);
          },
        });
      } catch (err) {
        const failure = err instanceof Error ? err : new Error(String(err));
        failStartup(failure.message, failure);
        return;
      }

      this.pollHealth(
        attemptId,
        disposeGeneration,
        (url) => {
          finishStartup(url);
        },
        (err) => {
          failStartup(describeStartupFailure(err.message), err);
        },
        0,
        signal,
        async (probeSignal) => {
          const ready =
            attemptProcess &&
            (await awaitBoundary(
              this.host.measureStartup('credentials', () =>
                this.processManager.prepareManagedServerHealth(attemptProcess!, probeSignal)
              )
            ));
          if (!ready) return { healthy: false };
          return awaitBoundary(
            this.host.measureStartup('health', () => this.host.readHealthInfo(probeSignal))
          );
        },
        async () => {
          const confirmed = await awaitBoundary(
            this.host.measureStartup('ownership', () =>
              attemptProcess
                ? this.processManager.confirmManagedServerConnection(attemptProcess, signal)
                : Promise.resolve(false)
            )
          );
          // A server that stopped right after it answered cannot be confirmed. That is a crash
          // another attempt can outlast, not a process whose ownership is in doubt.
          if (
            !confirmed &&
            attemptProcess &&
            (await awaitBoundary(waitForProcessExit(attemptProcess, EXIT_CONFIRMATION_MS)))
          )
            throw new RetryableStartupError('OpenCode stopped right after it started');
          return confirmed;
        }
      );
    });
  }

  cancelPollHealth() {
    if (this.pollHealthTimer) {
      clearTimeout(this.pollHealthTimer);
      this.pollHealthTimer = null;
    }
  }

  pollHealth(
    startAttemptId: number,
    disposeGeneration: number,
    resolve: (url: string) => void,
    reject: (err: Error) => void,
    attempt = 0,
    signal?: AbortSignal,
    readHealth: (signal?: AbortSignal) => Promise<{ healthy: boolean; version?: string }> = (
      probeSignal
    ) => this.host.readHealthInfo(probeSignal),
    confirmOwnership: () => Promise<boolean> = () =>
      this.processManager.confirmManagedServerConnection(undefined, signal),
    deadline = performance.now() + this.recovery.startupHealthBudgetMs
  ) {
    const rejectIfCancelled = () => {
      if (
        !signal?.aborted &&
        this.lifecycle.isCurrentStartAttempt(startAttemptId, disposeGeneration)
      ) {
        return false;
      }
      reject(this.host.getCancellationError(signal));
      return true;
    };
    if (rejectIfCancelled()) return;
    if (performance.now() >= deadline) {
      this.cancelPollHealth();
      this.host.setStatus({ state: 'error', message: 'Server failed to start within timeout' });
      reject(
        new ServerHealthTimeoutError(
          `OpenCode did not answer within ${this.recovery.startupHealthBudgetMs / 1000} seconds of starting`
        )
      );
      return;
    }

    const pollOnce = async () => {
      this.pollHealthTimer = null;
      if (rejectIfCancelled()) return;
      if (performance.now() >= deadline) {
        reject(
          new ServerHealthTimeoutError(
            `OpenCode did not answer within ${this.recovery.startupHealthBudgetMs / 1000} seconds of starting`
          )
        );
        return;
      }
      let health: { healthy: boolean; version?: string };
      try {
        health = await withStartupDeadline(
          (probeSignal) => readHealth(probeSignal),
          Math.max(1, deadline - performance.now()),
          'Server health check',
          signal
        );
      } catch (err) {
        reject(
          err instanceof StartupDeadlineError
            ? new ServerHealthTimeoutError(
                `OpenCode did not answer within ${this.recovery.startupHealthBudgetMs / 1000} seconds of starting`
              )
            : err instanceof Error
              ? err
              : new Error(String(err))
        );
        return;
      }
      if (rejectIfCancelled()) return;
      if (health.healthy && !isSupportedOpenCodeVersion(health.version)) {
        this.cancelPollHealth();
        const { message, detail } = createUpdateRequiredError({
          observed: health.version
            ? `the running server is ${health.version}`
            : 'the running server version could not be determined',
          reason: 'The server that started is not compatible.',
          installMethod: this.processManager.getInstallInfo().installMethod,
        });
        this.host.setStatus({ state: 'error', message, detail });
        reject(new Error(message));
      } else if (health.healthy) {
        this.cancelPollHealth();
        let ownershipConfirmed: boolean;
        try {
          ownershipConfirmed = await confirmOwnership();
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (rejectIfCancelled()) return;
        if (!ownershipConfirmed) {
          reject(new Error(ServerLaunch.OWNERSHIP_CONFIRMATION_FAILED_MESSAGE));
          return;
        }
        await this.host.admitManagedServer(signal);
        if (rejectIfCancelled()) return;
        this.processManager.resetPortRetryState();
        this.host.beginRunningEventStream();
        resolve(this.processManager.url);
      } else if (/authentication|^Unsupported OpenCode/i.test(this.host.healthError() ?? '')) {
        reject(new Error(this.host.healthError()));
      } else {
        this.pollHealth(
          startAttemptId,
          disposeGeneration,
          resolve,
          reject,
          attempt + 1,
          signal,
          readHealth,
          confirmOwnership,
          deadline
        );
      }
    };
    this.pollHealthTimer = setTimeout(
      () => {
        // An unexpected throw must fail startup instead of leaving it pending.
        void pollOnce().catch((err: unknown) => {
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      },
      Math.min(200, Math.max(0, deadline - performance.now()))
    );
  }

  clearRestartTimer() {
    if (!this.restartTimer) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }
}
