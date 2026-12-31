import type {
  RalphConfig,
  RalphIteration,
  RalphIterationStatus,
  RalphRun,
  RalphStopReason,
} from './ralph';
import { createOpenCodeMessageID } from './opencode-id';
import {
  RALPH_INCOMPLETE_RESUME_ITERATION_INCREMENT,
  RALPH_WORKSPACE_MISSING_NOTE,
  normalizeRalphWorkspaceDirectory,
} from './ralph';
import { getSessionPermissionRulesForMode } from './permission-rules';
import {
  buildIterationPrompt,
  buildRepairSubAgentPrompt,
  buildVerificationPrompt,
} from './ralph-prompts';
import { asRecord, isNumber, isString } from './type-utils';

/**
 * Host-agnostic Ralph orchestration loop. All environment access goes
 * through {@link RalphRunnerPorts} so the same loop runs on the extension
 * host in production, in the e2e harness, and against fakes in unit tests.
 * The store is the single source of truth for run state; the runner only
 * tracks which manager sessions have a live loop in this process.
 */

export type RalphRunnerStore = {
  getRun(managerSessionId: string): RalphRun | null;
  getAllRuns(): RalphRun[];
  startRun(config: RalphConfig): void;
  setStatus(
    managerSessionId: string,
    status: RalphRun['status'],
    stopReason?: RalphStopReason,
    note?: string
  ): void;
  addIterations(managerSessionId: string, count: number): void;
  upsertIteration(managerSessionId: string, iteration: RalphIteration): void;
};

export type RalphSessionSummary = { id: string; parentID?: string | null };

export type RalphSessionStatus =
  | { type: 'active' }
  | { type: 'admitted'; messageID?: string }
  | { type: 'completed'; messageID?: string; error?: string }
  | { type: 'idle' }
  | { type: 'missing' }
  | { type: 'error'; message: string }
  | { type: 'unknown'; message: string };

export type RalphMessageEntry = {
  info: {
    id?: string;
    parentID?: string;
    role?: string;
    error?: unknown;
    cost?: number;
    time?: { created?: number; completed?: number };
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: { read?: number; write?: number };
      total?: number;
    };
  };
  parts: Array<{
    type: string;
    id?: string;
    tool?: string;
    state?: unknown;
    text?: string;
    files?: string[];
  }>;
};

export type RalphSendBody = {
  messageID: string;
  parts: Array<{ type: 'text'; text: string }>;
  model?: { providerID: string; modelID: string };
  agent?: string;
  variant?: string;
};

export type RalphRunnerPorts = {
  store: RalphRunnerStore;
  createSession(
    args: {
      title: string;
      permission: ReturnType<typeof getSessionPermissionRulesForMode>;
      parentID: string;
    },
    signal: AbortSignal,
    workspaceDirectory: string
  ): Promise<string>;
  /** Resolves to the message ID if the prompt had to wait and was sent under a new one. */
  sendPrompt(
    sessionId: string,
    body: RalphSendBody,
    signal: AbortSignal,
    workspaceDirectory: string
  ): Promise<string | void>;
  abortSession(sessionId: string, signal: AbortSignal, workspaceDirectory: string): Promise<void>;
  listSessions(signal: AbortSignal, workspaceDirectory: string): Promise<RalphSessionSummary[]>;
  listMessages(
    sessionId: string,
    signal: AbortSignal,
    workspaceDirectory: string
  ): Promise<RalphMessageEntry[]>;
  getSessionStatus(
    sessionId: string,
    signal: AbortSignal,
    workspaceDirectory: string
  ): Promise<RalphSessionStatus>;
  /** Subscribe to session status signals; returns an unsubscribe function. */
  onSessionStatus(
    listener: (sessionID: string, status: RalphSessionStatus) => void,
    workspaceDirectory: string
  ): () => void;
  /** Maximum idle wait per prompt. Defaults to 30 minutes. */
  idleTimeoutMs?: number;
  /** Authoritative status polling interval. Defaults to one second. */
  idlePollIntervalMs?: number;
  /** Maximum time to await cancellation cleanup. Defaults to 250ms per phase. */
  cleanupTimeoutMs?: number;
  readWorkspaceFile(
    path: string,
    signal: AbortSignal,
    workspaceDirectory: string
  ): Promise<string | null>;
  /** Normalize a model variant name for a model id; null drops the variant. */
  normalizeVariant(modelID: string, variant: string): string | null;
  logError<ErrorValue>(context: string, err: ErrorValue): void;
};

export type RalphRunner = {
  isActive(managerSessionId: string): boolean;
  activeIds(): string[];
  start(config: RalphConfig): Promise<void>;
  stop(managerSessionId: string): void;
  pause(managerSessionId: string): void;
  resume(managerSessionId: string): Promise<void>;
  reattachAll(): void;
  shutdown(): Promise<void>;
};

const RALPH_HISTORY_READ_CONCURRENCY = 4;

type ActiveRunState = {
  managerSessionId: string;
  workspaceDirectory: string;
  abortController: AbortController;
  currentChildId: string | null;
  childAbortRequests: Map<string, Promise<void>>;
  cleanupTasks: Set<Promise<void>>;
  pendingPortOperations: Set<Promise<unknown>>;
  cleanupAbortController: AbortController;
  cancelIdleWait: (() => void) | null;
  shutdownRequested: boolean;
};

const MAX_ITERATION_REPAIR_ATTEMPTS = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_IDLE_POLL_INTERVAL_MS = 1_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 250;
function waitForCleanup(tasks: Set<Promise<unknown>>, timeoutMs: number): Promise<void> {
  if (tasks.size === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, timeoutMs);
    void Promise.allSettled(tasks).then(() => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

class RalphRunCancelledError extends Error {
  constructor(managerSessionId: string) {
    super(`Ralph run ${managerSessionId} was stopped`);
  }
}

function throwIfRunCancelled(state: ActiveRunState): void {
  if (state.abortController.signal.aborted) {
    throw new RalphRunCancelledError(state.managerSessionId);
  }
}

function isRunCancelled<ErrorValue>(state: ActiveRunState, err: ErrorValue): boolean {
  return state.abortController.signal.aborted || err instanceof RalphRunCancelledError;
}

export function createRalphRunner(ports: RalphRunnerPorts): RalphRunner {
  const activeRuns = new Map<string, ActiveRunState>();
  const runPromises = new Map<string, Promise<void>>();
  let shuttingDown = false;

  const runner: RalphRunner = {
    isActive(managerSessionId: string): boolean {
      return activeRuns.has(managerSessionId);
    },

    activeIds(): string[] {
      return [...activeRuns.keys()];
    },

    async start(config: RalphConfig): Promise<void> {
      if (shuttingDown) return;
      if (
        activeRuns.has(config.managerSessionId) ||
        runPromises.has(config.managerSessionId) ||
        ports.store.getRun(config.managerSessionId)
      ) {
        return;
      }
      const workspaceDirectory = normalizeRalphWorkspaceDirectory(config.workspaceDirectory);
      const normalizedConfig = { ...config, workspaceDirectory };
      ports.store.startRun(normalizedConfig);
      if (!ports.store.getRun(config.managerSessionId)) return;
      if (!workspaceDirectory) {
        ports.store.setStatus(
          config.managerSessionId,
          'failed',
          'iteration_error',
          RALPH_WORKSPACE_MISSING_NOTE
        );
        return;
      }
      await trackRunLoop(normalizedConfig);
    },

    stop(managerSessionId: string): void {
      const active = activeRuns.get(managerSessionId);
      ports.store.setStatus(managerSessionId, 'stopped', 'manual_stop');
      active?.abortController.abort();
      if (active?.currentChildId) {
        void abortChildSession(active, active.currentChildId);
      }
    },

    pause(managerSessionId: string): void {
      ports.store.setStatus(managerSessionId, 'paused');
    },

    async resume(managerSessionId: string): Promise<void> {
      if (shuttingDown) return;
      const run = ports.store.getRun(managerSessionId);
      if (!run) return;
      if (run.status !== 'paused' && run.status !== 'failed' && run.status !== 'incomplete') return;
      const workspaceDirectory = normalizeRalphWorkspaceDirectory(run.config.workspaceDirectory);
      if (!workspaceDirectory) {
        ports.store.setStatus(
          managerSessionId,
          'failed',
          'iteration_error',
          RALPH_WORKSPACE_MISSING_NOTE
        );
        return;
      }
      if (run.status === 'incomplete') {
        ports.store.addIterations(managerSessionId, RALPH_INCOMPLETE_RESUME_ITERATION_INCREMENT);
      }
      const resumedRun = ports.store.getRun(managerSessionId);
      if (!resumedRun) return;
      ports.store.setStatus(managerSessionId, 'running');
      await trackRunLoop({ ...resumedRun.config, workspaceDirectory });
    },

    reattachAll(): void {
      if (shuttingDown) return;
      for (const run of ports.store.getAllRuns()) {
        if (run.status === 'running' && !activeRuns.has(run.config.managerSessionId)) {
          const workspaceDirectory = normalizeRalphWorkspaceDirectory(
            run.config.workspaceDirectory
          );
          if (!workspaceDirectory) {
            ports.store.setStatus(
              run.config.managerSessionId,
              'paused',
              undefined,
              RALPH_WORKSPACE_MISSING_NOTE
            );
            continue;
          }
          void trackRunLoop({ ...run.config, workspaceDirectory }).catch((err) => {
            ports.logError('reattach failed', err);
          });
        }
      }
    },

    async shutdown(): Promise<void> {
      shuttingDown = true;
      for (const state of activeRuns.values()) {
        state.shutdownRequested = true;
        state.abortController.abort();
      }
      await Promise.allSettled(runPromises.values());
    },
  };

  function trackRunLoop(config: RalphConfig): Promise<void> {
    const existing = runPromises.get(config.managerSessionId);
    if (existing) return existing;
    const promise = runLoop(config);
    runPromises.set(config.managerSessionId, promise);
    const cleanup = () => {
      if (runPromises.get(config.managerSessionId) === promise) {
        runPromises.delete(config.managerSessionId);
      }
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  function awaitPort<T>(
    state: ActiveRunState,
    operation: (signal: AbortSignal) => Promise<T>,
    onLateValue?: (value: T) => void,
    onLateError?: <ErrorValue>(error: ErrorValue) => void
  ): Promise<T> {
    throwIfRunCancelled(state);
    let operationPromise: Promise<T>;
    try {
      operationPromise = Promise.resolve(operation(state.abortController.signal));
    } catch (err) {
      return Promise.reject(err);
    }
    state.pendingPortOperations.add(operationPromise);

    return new Promise<T>((resolve, reject) => {
      const signal = state.abortController.signal;
      let settled = false;
      const cancel = () => {
        if (settled) return;
        settled = true;
        reject(new RalphRunCancelledError(state.managerSessionId));
      };
      signal.addEventListener('abort', cancel, { once: true });
      operationPromise.then(
        (value) => {
          state.pendingPortOperations.delete(operationPromise);
          if (settled) {
            onLateValue?.(value);
            return;
          }
          settled = true;
          signal.removeEventListener('abort', cancel);
          resolve(value);
        },
        (err) => {
          state.pendingPortOperations.delete(operationPromise);
          if (settled) {
            onLateError?.(err);
            return;
          }
          settled = true;
          signal.removeEventListener('abort', cancel);
          reject(err);
        }
      );
      if (signal.aborted) cancel();
    });
  }

  async function runLoop(initialConfig: RalphConfig): Promise<void> {
    const managerSessionId = initialConfig.managerSessionId;
    const workspaceDirectory = normalizeRalphWorkspaceDirectory(initialConfig.workspaceDirectory);
    if (!workspaceDirectory) return;
    if (activeRuns.has(managerSessionId)) return;
    const state: ActiveRunState = {
      managerSessionId,
      workspaceDirectory,
      abortController: new AbortController(),
      currentChildId: null,
      childAbortRequests: new Map(),
      cleanupTasks: new Set(),
      pendingPortOperations: new Set(),
      cleanupAbortController: new AbortController(),
      cancelIdleWait: null,
      shutdownRequested: false,
    };
    activeRuns.set(managerSessionId, state);

    try {
      while (true) {
        const run = ports.store.getRun(managerSessionId);
        if (!run || run.status !== 'running') break;

        const unsettledIteration = findUnsettledIteration(run);
        if (unsettledIteration) {
          try {
            const settled = await settlePersistedIteration(state, run.config, unsettledIteration);
            throwIfRunCancelled(state);
            ports.store.upsertIteration(managerSessionId, settled);
            state.currentChildId = null;
          } catch (err) {
            if (isRunCancelled(state, err)) {
              if (state.currentChildId) abortChildSession(state, state.currentChildId);
              if (!state.shutdownRequested) {
                ports.store.upsertIteration(managerSessionId, {
                  ...unsettledIteration,
                  status: 'aborted',
                  endedAt: Date.now(),
                });
              }
              break;
            }
            if (state.currentChildId) abortChildSession(state, state.currentChildId);
            failIteration(managerSessionId, unsettledIteration, err);
            break;
          }
          continue;
        }

        const stopReason = await getStopReason(run, state);
        throwIfRunCancelled(state);
        const boundaryRun = ports.store.getRun(managerSessionId);
        if (!boundaryRun || boundaryRun.status !== 'running') break;
        if (boundaryRun.config.iterations !== run.config.iterations) continue;
        if (stopReason) {
          // If we ran out of iterations while there are still verification
          // gaps or unchecked plan items, mark the run as `incomplete` (not
          // `done` and not `failed`) so the UI can distinguish "ran out of
          // budget before convergence" from a hard error or a clean finish.
          const terminalStatus: 'done' | 'incomplete' =
            stopReason === 'iteration_limit_with_gap' ? 'incomplete' : 'done';
          ports.store.setStatus(managerSessionId, terminalStatus, stopReason);
          break;
        }

        // Model and iteration-budget updates are authoritative at boundaries;
        // keep one config snapshot only for the iteration now being launched.
        const config = boundaryRun.config;
        const nextIndex = nextIterationIndex(boundaryRun);

        const previousIteration = lastCompletedIteration(boundaryRun);
        let iteration = createPendingIteration(nextIndex);
        ports.store.upsertIteration(managerSessionId, iteration);

        try {
          const childId = await createChildSession(state, config, nextIndex);
          state.currentChildId = childId;
          if (state.abortController.signal.aborted) {
            abortChildSession(state, childId);
            throwIfRunCancelled(state);
          }
          iteration = {
            ...iteration,
            childSessionId: childId,
            status: 'running',
            phase: 'primary',
            startedAt: Date.now(),
          };
          ports.store.upsertIteration(managerSessionId, iteration);

          const prompt = await buildIterationPrompt({
            config,
            iterationIndex: nextIndex,
            previousIteration,
            readFile: async (path) => {
              return awaitPort(state, (signal) =>
                ports.readWorkspaceFile(path, signal, state.workspaceDirectory)
              );
            },
          });
          throwIfRunCancelled(state);
          const finalIteration = await runIterationUntilSettled({
            config,
            state,
            childId,
            iteration,
            initialPrompt: prompt,
          });
          throwIfRunCancelled(state);
          ports.store.upsertIteration(managerSessionId, finalIteration);
          state.currentChildId = null;

          if (finalIteration.status === 'aborted') {
            // Stop was triggered externally; loop will exit on next status check.
          }
        } catch (err) {
          if (isRunCancelled(state, err)) {
            if (state.currentChildId) {
              abortChildSession(state, state.currentChildId);
            }
            if (!state.shutdownRequested) {
              const latestIteration = getIteration(managerSessionId, nextIndex) ?? iteration;
              ports.store.upsertIteration(managerSessionId, {
                ...latestIteration,
                status: 'aborted',
                endedAt: Date.now(),
              });
            }
            break;
          }
          const latestIteration = getIteration(managerSessionId, nextIndex) ?? iteration;
          if (state.currentChildId) abortChildSession(state, state.currentChildId);
          failIteration(managerSessionId, latestIteration, err);
          break;
        }
      }
    } catch (err) {
      if (!isRunCancelled(state, err)) throw err;
      if (state.currentChildId) {
        abortChildSession(state, state.currentChildId);
      }
    } finally {
      await cleanupActive(managerSessionId, state);
    }
  }

  async function cleanupActive(managerSessionId: string, state: ActiveRunState): Promise<void> {
    if (activeRuns.get(managerSessionId) !== state) return;
    state.cancelIdleWait?.();
    state.cancelIdleWait = null;
    await waitForCleanup(state.pendingPortOperations, cleanupTimeoutMs);
    await waitForCleanup(state.cleanupTasks, cleanupTimeoutMs);
    state.currentChildId = null;
    state.cleanupAbortController.abort();
    activeRuns.delete(managerSessionId);
  }

  function abortChildSession(state: ActiveRunState, childId: string, force = false): void {
    const existing = state.childAbortRequests.get(childId);
    if (existing && !force) return;

    let failed = false;
    let request: Promise<void>;
    try {
      request = Promise.resolve(
        ports.abortSession(childId, state.cleanupAbortController.signal, state.workspaceDirectory)
      ).catch((err) => {
        failed = true;
        ports.logError(`session ${childId} abort failed`, err);
      });
    } catch (err) {
      failed = true;
      ports.logError(`session ${childId} abort failed`, err);
      request = Promise.resolve();
    }
    state.childAbortRequests.set(childId, request);
    state.cleanupTasks.add(request);
    void request.then(() => {
      state.cleanupTasks.delete(request);
      if (failed && state.childAbortRequests.get(childId) === request) {
        state.childAbortRequests.delete(childId);
      }
    });
  }

  function failIteration<ErrorValue>(
    managerSessionId: string,
    iteration: RalphIteration,
    err: ErrorValue
  ): void {
    ports.logError(`iteration ${iteration.index} failed`, err);
    const note = err instanceof Error ? err.message : String(err);
    const failedIteration: RalphIteration = {
      ...iteration,
      status: 'failed',
      endedAt: Date.now(),
    };
    if (note) failedIteration.note = note;
    ports.store.upsertIteration(managerSessionId, failedIteration);
    ports.store.setStatus(managerSessionId, 'failed', 'iteration_error');
  }

  function getIteration(managerSessionId: string, iterationIndex: number): RalphIteration | null {
    return (
      ports.store
        .getRun(managerSessionId)
        ?.iterations.find((iteration) => iteration.index === iterationIndex) ?? null
    );
  }

  async function getStopReason(
    run: RalphRun,
    state: ActiveRunState
  ): Promise<RalphStopReason | null> {
    const lastCompleted = lastCompletedIteration(run);
    const hasOutstandingVerificationFailure =
      !!lastCompleted &&
      (lastCompleted.status === 'failed' ||
        lastCompleted.status === 'unverified' ||
        hasFailedVerdict(lastCompleted.verification));
    const planContent = await readPlanContentSafe(run.config.planDocPath, state);
    throwIfRunCancelled(state);
    const planIncomplete =
      !!planContent && planHasOutstandingTasks(planContent) && !planHasDoneMarker(planContent);

    if (nextIterationIndex(run) > run.config.iterations) {
      // Iteration cap is the hard exit. Surface a clearer "with_gap" reason
      // when work is verifiably incomplete so the UI can flag the gap rather
      // than reporting a clean completion.
      if (hasOutstandingVerificationFailure || planIncomplete) {
        return 'iteration_limit_with_gap';
      }
      return 'iteration_limit';
    }
    // Block soft completion while the most recent completed iteration still has
    // outstanding verification failures. Plan-driven runs should only finish
    // early when the plan explicitly says it is complete.
    if (planContent && planHasDoneMarker(planContent)) {
      if (hasOutstandingVerificationFailure) return null;
      return 'done_marker';
    }
    return null;
  }

  async function readPlanContentSafe(
    planDocPath: string,
    state: ActiveRunState
  ): Promise<string | null> {
    let content: string | null = null;
    try {
      content = await awaitPort(state, (signal) =>
        ports.readWorkspaceFile(planDocPath, signal, state.workspaceDirectory)
      );
    } catch {
      throwIfRunCancelled(state);
      // Plan reads are best-effort for stop-condition checks.
    }
    throwIfRunCancelled(state);
    return content ?? null;
  }

  async function createChildSession(
    state: ActiveRunState,
    config: RalphConfig,
    iterationIndex: number
  ): Promise<string> {
    return awaitPort(
      state,
      (signal) =>
        ports.createSession(
          {
            title: `Ralph iter ${iterationIndex} · ${planDocLabel(config.planDocPath)}`,
            permission: getSessionPermissionRulesForMode(config.permissionMode, 'create'),
            parentID: config.managerSessionId,
          },
          signal,
          state.workspaceDirectory
        ),
      (childId) => abortChildSession(state, childId)
    );
  }

  async function sendPrompt(
    state: ActiveRunState,
    childId: string,
    prompt: string,
    config: RalphConfig,
    messageID: string
  ): Promise<string | void> {
    const body: RalphSendBody = {
      messageID,
      parts: [{ type: 'text', text: prompt }],
    };
    if (config.model) {
      body.model = { providerID: config.model.providerID, modelID: config.model.modelID };
      if (config.model.variant) {
        body.variant =
          ports.normalizeVariant(config.model.modelID, config.model.variant) || undefined;
      }
    }
    if (config.agent) body.agent = config.agent;
    return await awaitPort(
      state,
      (signal) => ports.sendPrompt(childId, body, signal, state.workspaceDirectory),
      () => abortChildSession(state, childId, true),
      () => abortChildSession(state, childId, true)
    );
  }

  async function sendPromptAndWaitForIdle(
    state: ActiveRunState,
    childId: string,
    prompt: string,
    config: RalphConfig
  ): Promise<void> {
    // Arm idle listeners before sending so a fast child can't emit `idle`
    // between the send resolving and the wait subscription being attached.
    const messageID = createOpenCodeMessageID();
    const pollingReady = createDeferred<void>();
    const awaited = { pollingReady: pollingReady.promise, promptMessageID: messageID };
    const idlePromise = waitForIdle(state, childId, awaited);
    try {
      const renewedID = await sendPrompt(state, childId, prompt, config, messageID);
      if (renewedID) awaited.promptMessageID = renewedID;
      pollingReady.resolve();
      throwIfRunCancelled(state);
      const idleResult = await idlePromise;
      throwIfRunCancelled(state);
      if (idleResult.type === 'timeout') {
        throwIfRunCancelled(state);
        throw new Error(
          `Ralph session ${childId} did not provide confirmed prompt completion within ${idleTimeoutMs}ms; the child was aborted because admission, activity, or idle event delivery may have been interrupted`
        );
      }
      if (idleResult.type === 'error') {
        throw idleResult.error;
      }
    } catch (err) {
      pollingReady.resolve();
      state.cancelIdleWait?.();
      abortChildSession(state, childId, !isRunCancelled(state, err));
      throw err;
    }
  }

  async function runIterationUntilSettled(args: {
    config: RalphConfig;
    state: ActiveRunState;
    childId: string;
    iteration: RalphIteration;
    initialPrompt: string;
  }): Promise<RalphIteration> {
    const { config, state, childId, initialPrompt } = args;
    let iteration = args.iteration;
    const iterationIndex = iteration.index;
    const startedAt = iteration.startedAt ?? Date.now();

    // 1) Run the iteration's primary work in the iteration child session.
    await sendPromptAndWaitForIdle(state, childId, initialPrompt, config);
    throwIfRunCancelled(state);

    // 2) Parent dynamically requires verification. The verification command
    //    set is NOT hardcoded in the child's initial prompt; the parent
    //    injects it as a follow-up message after the work settles.
    iteration = persistIterationPhase(config.managerSessionId, iteration, 'verification');
    await runVerificationOnSession(config, state, childId);
    throwIfRunCancelled(state);

    iteration = await summarizeIteration({
      state,
      childId,
      iterationIndex,
      startedAt,
      phase: 'verification',
    });
    throwIfRunCancelled(state);

    if (iteration.status !== 'failed') return iteration;

    // 3) Verification failed - spawn a separate repair sub-agent. The repair
    //    child session is filed under the same manager so its history
    //    doesn't pollute the iteration session.
    const repairSessionIds: string[] = [];
    for (let attempt = 1; attempt <= MAX_ITERATION_REPAIR_ATTEMPTS; attempt += 1) {
      let repairChildId: string;
      try {
        repairChildId = await createRepairChildSession(state, config, iterationIndex, attempt);
        state.currentChildId = repairChildId;
        if (state.abortController.signal.aborted) {
          abortChildSession(state, repairChildId);
          throwIfRunCancelled(state);
        }
      } catch (err) {
        throwIfRunCancelled(state);
        ports.logError(`iteration ${iterationIndex} repair-spawn failed`, err);
        break;
      }
      repairSessionIds.push(repairChildId);
      iteration = persistIterationPhase(config.managerSessionId, iteration, 'repair', {
        repairSessionIds: [...repairSessionIds],
      });

      const repairPrompt = buildRepairSubAgentPrompt({
        config,
        failedIteration: iteration,
        attempt,
        maxAttempts: MAX_ITERATION_REPAIR_ATTEMPTS,
      });
      await sendPromptAndWaitForIdle(state, repairChildId, repairPrompt, config);
      throwIfRunCancelled(state);

      iteration = persistIterationPhase(config.managerSessionId, iteration, 'verification');
      await runVerificationOnSession(config, state, repairChildId);
      throwIfRunCancelled(state);

      const repairSummary = await summarizeIteration({
        state,
        childId: repairChildId,
        iterationIndex,
        startedAt,
        phase: 'verification',
      });
      throwIfRunCancelled(state);

      iteration = mergeRepairResult(iteration, repairSummary, repairSessionIds);
      if (iteration.status !== 'failed') return iteration;
    }

    // Restore currentChildId pointer to the iteration session for any
    // subsequent stop/abort wiring.
    state.currentChildId = childId;
    return { ...iteration, repairSessionIds };
  }

  function persistIterationPhase(
    managerSessionId: string,
    iteration: RalphIteration,
    phase: NonNullable<RalphIteration['phase']>,
    updates: Partial<RalphIteration> = {}
  ): RalphIteration {
    const next: RalphIteration = {
      ...iteration,
      ...updates,
      phase,
      status: 'running',
      endedAt: null,
    };
    ports.store.upsertIteration(managerSessionId, next);
    return next;
  }

  async function runVerificationOnSession(
    config: RalphConfig,
    state: ActiveRunState,
    sessionId: string
  ): Promise<void> {
    const verificationPrompt = buildVerificationPrompt(config);
    await sendPromptAndWaitForIdle(state, sessionId, verificationPrompt, config);
    throwIfRunCancelled(state);
  }

  async function createRepairChildSession(
    state: ActiveRunState,
    config: RalphConfig,
    iterationIndex: number,
    attempt: number
  ): Promise<string> {
    return awaitPort(
      state,
      (signal) =>
        ports.createSession(
          {
            title: `Ralph iter ${iterationIndex} repair ${attempt} · ${planDocLabel(config.planDocPath)}`,
            permission: getSessionPermissionRulesForMode(config.permissionMode, 'create'),
            parentID: config.managerSessionId,
          },
          signal,
          state.workspaceDirectory
        ),
      (childId) => abortChildSession(state, childId)
    );
  }

  /**
   * Resolve every session that participated in this iteration so token usage
   * from any sub-agents (and their nested sub-sub-agents) spawned by the
   * Task tool gets folded into the iteration's totals. Falls back to just
   * the iteration's own child session when the session list cannot be
   * fetched.
   */
  async function collectIterationSessionIds(
    state: ActiveRunState,
    childId: string
  ): Promise<string[]> {
    let sessions: RalphSessionSummary[];
    try {
      sessions = await awaitPort(state, (signal) =>
        ports.listSessions(signal, state.workspaceDirectory)
      );
    } catch {
      throwIfRunCancelled(state);
      return [childId];
    }
    throwIfRunCancelled(state);
    const treeIds = collectSessionTreeIds(childId, sessions);
    return treeIds.length > 0 ? treeIds : [childId];
  }

  type IdleWaitResult =
    | { type: 'idle' }
    | { type: 'cancelled' }
    | { type: 'timeout' }
    | { type: 'error'; error: unknown };

  const idleTimeoutMs = ports.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const idlePollIntervalMs = ports.idlePollIntervalMs ?? DEFAULT_IDLE_POLL_INTERVAL_MS;
  const cleanupTimeoutMs = ports.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;

  function finishFromSessionStatus(
    childId: string,
    status: RalphSessionStatus,
    finish: (result: IdleWaitResult) => void
  ): void {
    if (status.type === 'missing') {
      finish({ type: 'error', error: sessionMissingError(childId) });
    }
    if (status.type === 'error' || status.type === 'unknown') {
      finish({ type: 'error', error: sessionTerminalError(childId, status.message) });
    }
  }

  function waitForIdle(
    state: ActiveRunState,
    childId: string,
    options: {
      pollingReady?: Promise<void>;
      promptMessageID?: string;
      initiallyActive?: boolean;
    } = {}
  ): Promise<IdleWaitResult> {
    return new Promise<IdleWaitResult>((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | null = null;
      let timeout: ReturnType<typeof setTimeout> | null = null;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let observedActive = options.initiallyActive === true;
      let observedAdmission = false;
      let observedIdle = false;
      let observedMatchingCompletion = false;
      let evidenceCheckInFlight = false;
      const signal = state.abortController.signal;
      const finish = (result: IdleWaitResult) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (pollTimer) clearTimeout(pollTimer);
        signal.removeEventListener('abort', cancel);
        unsubscribe?.();
        unsubscribe = null;
        if (state.cancelIdleWait === cancel) state.cancelIdleWait = null;
        resolve(result);
      };
      const cancel = () => finish({ type: 'cancelled' });
      const observeMatchingCompletion = (
        status: Extract<RalphSessionStatus, { type: 'completed' }>
      ) => {
        if (!options.promptMessageID || status.messageID !== options.promptMessageID) return;
        if (status.error) {
          finish({
            type: 'error',
            error: promptAssistantError(childId, status.error),
          });
          return;
        }
        observedMatchingCompletion = true;
        if (observedIdle) finish({ type: 'idle' });
      };
      const checkPromptEvidence = async () => {
        if (settled || evidenceCheckInFlight || !options.promptMessageID) return;
        evidenceCheckInFlight = true;
        try {
          const evidence = await getPromptCompletionEvidence(
            state,
            childId,
            options.promptMessageID
          );
          if (settled || evidence.type === 'none') return;
          if (evidence.type === 'error') {
            finish({ type: 'error', error: promptAssistantError(childId, evidence.message) });
            return;
          }
          observedMatchingCompletion = true;
          if (observedIdle) finish({ type: 'idle' });
        } finally {
          evidenceCheckInFlight = false;
        }
      };
      state.cancelIdleWait = cancel;
      signal.addEventListener('abort', cancel, { once: true });
      timeout = setTimeout(() => finish({ type: 'timeout' }), idleTimeoutMs);

      try {
        unsubscribe = ports.onSessionStatus((sessionID, status) => {
          if (sessionID !== childId) return;
          if (status.type === 'active') {
            observedActive = true;
            return;
          }
          if (status.type === 'admitted') {
            if (options.promptMessageID && status.messageID === options.promptMessageID) {
              observedAdmission = true;
            }
            return;
          }
          if (status.type === 'completed') {
            observeMatchingCompletion(status);
            return;
          }
          if (status.type === 'idle') {
            observedIdle = true;
            if (!options.promptMessageID && observedActive) finish({ type: 'idle' });
            else if (observedMatchingCompletion) finish({ type: 'idle' });
            else void checkPromptEvidence();
            return;
          }
          if (status.type === 'missing' && !observedActive && !observedAdmission) return;
          finishFromSessionStatus(childId, status, finish);
        }, state.workspaceDirectory);
        if (settled) {
          unsubscribe();
          unsubscribe = null;
        }
      } catch (error) {
        finish({ type: 'error', error });
      }

      void (options.pollingReady ?? Promise.resolve()).then(
        () => {
          if (!settled) {
            void poll();
          }
        },
        (error) => finish({ type: 'error', error })
      );

      if (signal.aborted) cancel();

      async function poll(): Promise<void> {
        if (settled) return;
        try {
          const status = await awaitPort(state, (portSignal) =>
            ports.getSessionStatus(childId, portSignal, state.workspaceDirectory)
          );
          if (settled) return;
          if (status.type === 'active') {
            observedActive = true;
          } else if (status.type === 'idle') {
            observedIdle = true;
            if (!options.promptMessageID && observedActive) {
              finish({ type: 'idle' });
              return;
            }
            if (observedMatchingCompletion) {
              finish({ type: 'idle' });
              return;
            }
            await checkPromptEvidence();
            if (settled) return;
          } else if (status.type === 'missing') {
            if (observedActive || observedAdmission) {
              finishFromSessionStatus(childId, status, finish);
              return;
            }
          } else if (status.type === 'admitted') {
            if (options.promptMessageID && status.messageID === options.promptMessageID) {
              observedAdmission = true;
            }
          } else if (status.type === 'completed') {
            observeMatchingCompletion(status);
            if (settled) return;
          } else {
            finishFromSessionStatus(childId, status, finish);
            return;
          }
        } catch (err) {
          if (isRunCancelled(state, err)) {
            cancel();
            return;
          }
          // SSE remains authoritative while transient polling failures recover.
          ports.logError(`session ${childId} status poll failed`, err);
        }
        if (!settled) pollTimer = setTimeout(() => void poll(), idlePollIntervalMs);
      }
    });
  }

  async function getPromptCompletionEvidence(
    state: ActiveRunState,
    childId: string,
    promptMessageID: string
  ): Promise<{ type: 'none' } | { type: 'completed' } | { type: 'error'; message: string }> {
    try {
      const messages = await awaitPort(state, (signal) =>
        ports.listMessages(childId, signal, state.workspaceDirectory)
      );
      const assistantIndex = findLatestMessageIndex(
        messages,
        (message) =>
          message.info.role === 'assistant' &&
          message.info.parentID === promptMessageID &&
          message.info.time?.completed !== undefined &&
          Number.isFinite(message.info.time.completed)
      );
      if (assistantIndex < 0) return { type: 'none' };
      const assistant = messages[assistantIndex];
      if (assistant?.info.error !== undefined) {
        return { type: 'error', message: getRalphMessageError(assistant.info.error) };
      }
      return { type: 'completed' };
    } catch (err) {
      throwIfRunCancelled(state);
      ports.logError(`session ${childId} prompt evidence read failed`, err);
      return { type: 'none' };
    }
  }

  async function settlePersistedIteration(
    state: ActiveRunState,
    config: RalphConfig,
    iteration: RalphIteration
  ): Promise<RalphIteration> {
    const childId = iteration.childSessionId;
    if (!childId) {
      return { ...iteration, status: 'aborted', endedAt: Date.now() };
    }

    const phase = iteration.phase ?? 'primary';
    const repairChildId = iteration.repairSessionIds?.at(-1);
    const isRepairSession = phase !== 'primary' && repairChildId !== undefined;
    const activeSessionId = isRepairSession ? repairChildId : childId;
    if (phase === 'repair' && !repairChildId) {
      throw new Error(
        `Ralph iteration ${iteration.index} was persisted in repair phase without a repair session; manual intervention is required`
      );
    }

    state.currentChildId = activeSessionId;
    const status = await awaitPort(state, (signal) =>
      ports.getSessionStatus(activeSessionId, signal, state.workspaceDirectory)
    );
    if (status.type === 'missing') throw sessionMissingError(activeSessionId);
    if (status.type === 'error' || status.type === 'unknown') {
      throw sessionTerminalError(activeSessionId, status.message);
    }
    if (status.type === 'active') {
      const idleResult = await waitForIdle(state, activeSessionId, { initiallyActive: true });
      throwIfRunCancelled(state);
      if (idleResult.type === 'timeout') {
        abortChildSession(state, activeSessionId);
        throw new Error(
          `Ralph session ${activeSessionId} did not become idle within ${idleTimeoutMs}ms while reattaching; check the child session before resuming the run`
        );
      }
      if (idleResult.type === 'error') throw idleResult.error;
    }

    let summary: RalphIteration | null = null;
    if (phase === 'verification') {
      summary = await summarizeIteration({
        state,
        childId: activeSessionId,
        iterationIndex: iteration.index,
        startedAt: iteration.startedAt ?? Date.now(),
        phase: 'verification',
        requireVerificationPromptArtifact: true,
      });
    } else {
      // A persisted primary/repair phase may have been written before its
      // prompt was admitted. Require actual assistant output before advancing
      // to verification rather than verifying an empty session.
      await summarizeIteration({
        state,
        childId: activeSessionId,
        iterationIndex: iteration.index,
        startedAt: iteration.startedAt ?? Date.now(),
        phase,
      });
    }

    if (!summary || Object.keys(summary.verification).length === 0) {
      persistIterationPhase(config.managerSessionId, iteration, 'verification');
      await runVerificationOnSession(config, state, activeSessionId);
      summary = await summarizeIteration({
        state,
        childId: activeSessionId,
        iterationIndex: iteration.index,
        startedAt: iteration.startedAt ?? Date.now(),
        phase: 'verification',
      });
    }

    return isRepairSession
      ? mergeRepairResult(iteration, summary, iteration.repairSessionIds ?? [])
      : summary;
  }

  async function summarizeIteration(args: {
    state: ActiveRunState;
    childId: string;
    iterationIndex: number;
    startedAt: number;
    phase?: RalphIteration['phase'];
    requireVerificationPromptArtifact?: boolean;
  }): Promise<RalphIteration> {
    const { state, childId, iterationIndex, startedAt, phase, requireVerificationPromptArtifact } =
      args;
    let lastAssistantText = '';
    const filesChangedSet = new Set<string>();
    const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    // Walk the iteration's session tree so tokens from any sub-agents
    // spawned by the Task tool (and their nested sub-sub-agents) are
    // accumulated into the iteration's totals - matching how the chat
    // popup shows in/out for a session, but rolled up across the entire
    // iteration's work.
    const sessionIds = await collectIterationSessionIds(state, childId);
    throwIfRunCancelled(state);
    const messagesPerSession = await mapWithConcurrency(
      sessionIds,
      RALPH_HISTORY_READ_CONCURRENCY,
      async (sid) => {
        try {
          return await awaitPort(state, (signal) =>
            ports.listMessages(sid, signal, state.workspaceDirectory)
          );
        } catch (err) {
          throwIfRunCancelled(state);
          throw new Error(`Failed to read Ralph session ${sid} messages`, { cause: err });
        }
      }
    );
    throwIfRunCancelled(state);
    let iterationMessages: RalphMessageEntry[] = [];
    for (let i = 0; i < sessionIds.length; i += 1) {
      const sid = sessionIds[i];
      const sessionMessages = messagesPerSession[i] ?? [];
      if (sid === childId) iterationMessages = sessionMessages;
      for (const m of sessionMessages) {
        for (const p of m.parts) {
          if (p.type === 'patch') {
            for (const f of p.files || []) filesChangedSet.add(f);
          }
        }
        if (m.info.role === 'assistant') {
          const t = m.info.tokens;
          if (t) {
            const input = t.input ?? 0;
            const output = t.output ?? 0;
            const reasoning = t.reasoning ?? 0;
            const cacheRead = t.cache?.read ?? 0;
            const cacheWrite = t.cache?.write ?? 0;
            tokens.input += input;
            tokens.output += output;
            tokens.reasoning += reasoning;
            tokens.cacheRead += cacheRead;
            tokens.cacheWrite += cacheWrite;
            tokens.total += t.total ?? input + output + reasoning + cacheRead + cacheWrite;
          }
          cost += m.info.cost ?? 0;
        }
      }
    }
    const lastAssistantIndex = findLatestMessageIndex(
      iterationMessages,
      (message) => message.info.role === 'assistant'
    );
    const verificationPromptIndex = findLatestMessageIndex(
      iterationMessages,
      isVerificationPromptMessage
    );
    const verificationReportIndex =
      verificationPromptIndex < 0
        ? -1
        : findLatestMessageIndex(
            iterationMessages,
            (message, index) =>
              message.info.role === 'assistant' &&
              messageOccursAfter(iterationMessages, index, verificationPromptIndex)
          );
    const verificationResponseMissing =
      requireVerificationPromptArtifact === true &&
      verificationPromptIndex >= 0 &&
      verificationReportIndex < 0;
    const selectedAssistantIndex = requireVerificationPromptArtifact
      ? verificationReportIndex >= 0
        ? verificationReportIndex
        : lastAssistantIndex
      : lastAssistantIndex;
    if (selectedAssistantIndex >= 0) {
      lastAssistantText = getMessageText(iterationMessages[selectedAssistantIndex]);
    }
    throwIfRunCancelled(state);
    if (!verificationResponseMissing && !lastAssistantText.trim()) {
      throw new Error(
        `Ralph session ${childId} produced no assistant report; inspect the child session before resuming`
      );
    }

    const verification =
      requireVerificationPromptArtifact &&
      (verificationPromptIndex < 0 || verificationReportIndex < 0)
        ? {}
        : parseVerificationVerdicts(lastAssistantText);
    const verificationEvidence = collectVerificationEvidence(
      childId,
      iterationMessages,
      verificationPromptIndex,
      verificationReportIndex,
      verification
    );
    const discrepancies: string[] = [];
    for (const [name, evidence] of Object.entries(verificationEvidence)) {
      // Preserve the model's claim in the evidence, but never let PASS conceal a failed command.
      if (evidence.exitCode !== 0 && verification[name] === 'pass') {
        verification[name] = 'fail';
        discrepancies.push(`${name}: model reported PASS, command exited ${evidence.exitCode}`);
      }
    }
    const status = inferIterationStatus(verification);
    const note = verificationResponseMissing
      ? `The verification prompt for Ralph session ${childId} has no assistant response; verification will be resumed`
      : Object.keys(verification).length === 0 &&
          !isInterruptionLikeAssistantText(lastAssistantText)
        ? `No completed verification report was found for Ralph session ${childId}. Last output: ${lastAssistantText.slice(0, 200)}`
        : (discrepancies.length > 0 ? discrepancies.join('; ') : lastAssistantText).slice(0, 280);

    const settledIteration: RalphIteration = {
      index: iterationIndex,
      childSessionId: childId,
      status,
      startedAt,
      endedAt: Date.now(),
      filesChanged: Array.from(filesChangedSet),
      verification,
      verificationEvidence,
      tokens: tokens.total > 0 ? tokens : undefined,
      cost: cost > 0 ? cost : undefined,
      note,
    };
    if (phase) settledIteration.phase = phase;
    return settledIteration;
  }

  return runner;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  callback: (value: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (nextIndex < values.length) {
        const index = nextIndex++;
        results[index] = await callback(values[index]!);
      }
    })
  );
  return results;
}

function collectSessionTreeIds(rootId: string, sessions: RalphSessionSummary[]): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const session of sessions) {
    if (!session.parentID) continue;
    const children = childrenByParent.get(session.parentID);
    if (children) children.push(session.id);
    else childrenByParent.set(session.parentID, [session.id]);
  }

  const visited = new Set<string>();
  const pending = [rootId];
  while (pending.length > 0) {
    const currentId = pending.pop();
    if (!currentId || visited.has(currentId)) continue;
    visited.add(currentId);
    for (const childId of childrenByParent.get(currentId) || []) {
      pending.push(childId);
    }
  }
  return [...visited];
}

function findLatestMessageIndex(
  messages: RalphMessageEntry[],
  predicate: (message: RalphMessageEntry, index: number) => boolean
): number {
  let latestIndex = -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || !predicate(message, index)) continue;
    if (latestIndex < 0 || messageOccursAfter(messages, index, latestIndex)) latestIndex = index;
  }
  return latestIndex;
}

function messageOccursAfter(
  messages: RalphMessageEntry[],
  candidateIndex: number,
  referenceIndex: number
): boolean {
  const candidateTime = getMessageTime(messages[candidateIndex]);
  const referenceTime = getMessageTime(messages[referenceIndex]);
  if (candidateTime !== null && referenceTime !== null && candidateTime !== referenceTime) {
    return candidateTime > referenceTime;
  }
  return candidateIndex > referenceIndex;
}

function getMessageTime(message: RalphMessageEntry | undefined): number | null {
  const time = message?.info.time?.created ?? message?.info.time?.completed;
  return isNumber(time) && Number.isFinite(time) ? time : null;
}

function getMessageText(message: RalphMessageEntry | undefined): string {
  return (
    message?.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n') ?? ''
  );
}

function isVerificationPromptMessage(message: RalphMessageEntry): boolean {
  return (
    message.info.role !== 'assistant' &&
    message.parts.some(
      (part) =>
        part.type === 'text' && part.text?.includes('Ralph manager is requesting verification')
    )
  );
}

function nextIterationIndex(run: RalphRun): number {
  const indexes = run.iterations
    .filter(
      (it) =>
        it.status === 'passed' ||
        it.status === 'failed' ||
        it.status === 'unverified' ||
        it.status === 'aborted'
    )
    .map((it) => it.index);
  const completed = indexes.length === 0 ? 0 : Math.max(...indexes);
  return completed + 1;
}

function findUnsettledIteration(run: RalphRun): RalphIteration | null {
  let unsettled: RalphIteration | null = null;
  for (const iteration of run.iterations) {
    if (iteration.status !== 'pending' && iteration.status !== 'running') continue;
    if (!unsettled || iteration.index > unsettled.index) unsettled = iteration;
  }
  return unsettled;
}

function sessionTerminalError(childId: string, message: string): Error {
  return new Error(`Ralph session ${childId} failed while waiting for idle: ${message}`);
}

function promptAssistantError(childId: string, message: string): Error {
  return new Error(`Ralph session ${childId} assistant failed for the current prompt: ${message}`);
}

function getRalphMessageError<T>(value: T): string {
  if (value instanceof Error) return value.message;
  const error = asRecord(value);
  const data = asRecord(error?.data);
  return (
    (isString(data?.message) && data.message) ||
    (isString(error?.message) && error.message) ||
    (isString(error?.name) && error.name) ||
    'The assistant completed with an unknown error'
  );
}

function sessionMissingError(childId: string): Error {
  return new Error(
    `Ralph session ${childId} is missing from the authoritative status snapshot; it may have been deleted, so manual intervention is required`
  );
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function hasFailedVerdict(verification: RalphIteration['verification']): boolean {
  return Object.values(verification).some((v) => v === 'fail');
}

export function planHasDoneMarker(content: string): boolean {
  return /^\uFEFF?DONE(?:\r?\n|$)/.test(content);
}

export function planHasOutstandingTasks(content: string): boolean {
  // Match unchecked boxes in common plan formats: task-list bullets,
  // numbered items, and markdown table cells. Whitespace means "open".
  if (/(^\s*(?:[-*+]|\d+[.)])\s+\[\s\])|(^\s*\|[^\n]*\[\s\])/m.test(content)) {
    return true;
  }

  // Plans may use plain bullets/numbered lists for remaining work. Treat list
  // items without an explicit checked box as outstanding so iteration-limit
  // exits do not claim clean completion while visible tasks remain.
  return /^\s*(?:[-*+]|\d+[.)])\s+(?!\[[xX]\])\S/m.test(content);
}

function lastCompletedIteration(run: RalphRun): RalphIteration | null {
  for (let i = run.iterations.length - 1; i >= 0; i -= 1) {
    const it = run.iterations[i];
    if (it && (it.status === 'passed' || it.status === 'failed' || it.status === 'unverified'))
      return it;
  }
  return null;
}

function createPendingIteration(index: number): RalphIteration {
  return {
    index,
    childSessionId: null,
    status: 'pending',
    phase: 'primary',
    startedAt: null,
    endedAt: null,
    filesChanged: [],
    verification: {},
  };
}

function planDocLabel(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/**
 * Merge a repair sub-agent's summary back into the failed iteration record.
 * The iteration keeps its original index/childSessionId/startedAt; the
 * verification verdicts and status come from the most recent repair attempt
 * (so a successful repair flips the iteration to `passed`). Files-changed
 * and token totals are unioned/summed across the iteration and its repairs.
 */
function mergeRepairResult(
  iteration: RalphIteration,
  repair: RalphIteration,
  repairSessionIds: string[]
): RalphIteration {
  const filesChanged = Array.from(new Set([...iteration.filesChanged, ...repair.filesChanged]));
  const tokens = sumTokens(iteration.tokens, repair.tokens);
  const cost =
    iteration.cost !== undefined || repair.cost !== undefined
      ? (iteration.cost ?? 0) + (repair.cost ?? 0)
      : undefined;
  return {
    ...iteration,
    status: repair.status,
    phase: repair.phase ?? iteration.phase,
    endedAt: repair.endedAt ?? iteration.endedAt,
    filesChanged,
    verification: repair.verification,
    verificationEvidence: repair.verificationEvidence,
    tokens,
    cost,
    note: repair.note ?? iteration.note,
    repairSessionIds: [...repairSessionIds],
  };
}

function sumTokens(
  a: RalphIteration['tokens'],
  b: RalphIteration['tokens']
): RalphIteration['tokens'] {
  if (!a && !b) return undefined;
  const left = a ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const right = b ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    reasoning: left.reasoning + right.reasoning,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    total: left.total + right.total,
  };
}

/**
 * Extract verdict lines from the model's report. Names are project-driven -
 * we accept any short token followed by `: PASS|FAIL|SKIPPED` (with optional
 * dash separator). Example matches: `lint: PASS`, `cargo build - FAIL`,
 * `mypy: SKIPPED`, `tc:pass`. We walk top-to-bottom and keep the LAST
 * occurrence per name so a model that re-reports a check after fixing it
 * shows the latest line as authoritative.
 */
export function parseVerificationVerdicts(text: string): RalphIteration['verification'] {
  const verdicts: RalphIteration['verification'] = {};
  if (!text) return verdicts;
  // Anchor at line starts so prose like "the lint passed earlier" doesn't
  // get parsed as a verdict. Allow a leading list marker (`- `, `* `, `1.`)
  // and bold/code wrappers (`**lint**`, `` `lint` ``).
  const lineRegex =
    /^[ \t]*(?:[-*+]\s+|\d+[.)]\s+)?[`*_]*([a-z][a-z0-9 _./+-]{0,30}?)[`*_]*\s*[:\--]\s*(pass|fail|skipped)\b/gim;
  for (const match of text.matchAll(lineRegex)) {
    const rawName = match[1];
    const verdict = match[2];
    if (!rawName || !verdict) continue;
    const name = normalizeVerificationName(rawName);
    if (!name) continue;
    const normalizedVerdict = verdict.toLowerCase();
    if (
      normalizedVerdict !== 'pass' &&
      normalizedVerdict !== 'fail' &&
      normalizedVerdict !== 'skipped'
    ) {
      continue;
    }
    verdicts[name] = normalizedVerdict;
  }
  return verdicts;
}

function normalizeVerificationName(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  // Reject obviously prose-y tokens. Verdict names should be short labels.
  if (trimmed.length > 32) return null;
  if (trimmed.split(' ').length > 3) return null;
  return trimmed;
}

function inferIterationStatus(verdicts: RalphIteration['verification']): RalphIterationStatus {
  const reported = Object.values(verdicts);
  if (reported.length === 0) return 'failed';
  if (reported.some((v) => v === 'fail')) return 'failed';
  if (!reported.some((v) => v === 'pass')) return 'unverified';
  return 'passed';
}

function collectVerificationEvidence(
  sessionId: string,
  messages: RalphMessageEntry[],
  promptIndex: number,
  reportIndex: number,
  verification: RalphIteration['verification']
): NonNullable<RalphIteration['verificationEvidence']> {
  const evidence: NonNullable<RalphIteration['verificationEvidence']> = {};
  if (promptIndex < 0 || reportIndex < 0) return evidence;
  const candidates = new Map<
    string,
    NonNullable<RalphIteration['verificationEvidence']>[string][]
  >();
  for (const [index, message] of messages.entries()) {
    if (
      message.info.role !== 'assistant' ||
      !message.info.id ||
      !messageOccursAfter(messages, index, promptIndex) ||
      (index !== reportIndex && messageOccursAfter(messages, index, reportIndex))
    )
      continue;
    for (const part of message.parts) {
      if (part.type !== 'tool' || part.tool !== 'bash' || !part.id) continue;
      const state = asRecord(part.state);
      const input = asRecord(state?.input);
      const metadata = asRecord(state?.metadata);
      const command = input?.command;
      const exitCode = metadata?.exit ?? metadata?.exitCode;
      if (
        state?.status !== 'completed' ||
        !isString(command) ||
        command.length > 512 ||
        !isNumber(exitCode) ||
        !Number.isSafeInteger(exitCode)
      )
        continue;
      // Only a standalone command is attributable. Shell chains, flags, aliases, and
      // repeated executions remain model-reported instead of guessing which check ran.
      const normalized = command.trim().replace(/ +/g, ' ');
      if (!/^[a-zA-Z0-9_:. /-]+$/.test(normalized)) continue;
      for (const [name, reportedVerdict] of Object.entries(verification)) {
        const commands = [
          name,
          `npm run ${name}`,
          `pnpm run ${name}`,
          `yarn ${name}`,
          `bun run ${name}`,
        ];
        if (name === 'test') commands.push('npm test', 'pnpm test', 'bun test');
        if (!commands.includes(normalized)) continue;
        const matches = candidates.get(name) ?? [];
        matches.push({
          sessionId,
          messageId: message.info.id,
          partId: part.id,
          command: normalized,
          exitCode,
          reportedVerdict,
        });
        candidates.set(name, matches);
      }
    }
  }
  for (const [name, matches] of candidates) {
    if (matches.length === 1) evidence[name] = matches[0]!;
  }
  return evidence;
}

function isInterruptionLikeAssistantText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.includes('usage limit') ||
    normalized.includes('messages exhausted') ||
    normalized.includes('rate limit') ||
    normalized.includes('too many requests') ||
    normalized.includes('the usage limit has been reached')
  );
}
