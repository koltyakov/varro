/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- This module is the webview I/O decoder and must inspect untrusted message representations. */
import { Buffer } from 'buffer';
import type {
  RalphConfig,
  RalphIteration,
  RalphIterationTokens,
  RalphRun,
  RalphSelectedModel,
} from '../../shared/ralph';
import { MAX_RALPH_ITERATIONS, normalizeRalphWorkspaceDirectory } from '../../shared/ralph';
import { asRecord } from '../../shared/type-utils';
import {
  isSafeRecordKey,
  MAX_PATH_LENGTH,
  MAX_RALPH_ID_LENGTH,
  getBoundedString,
  getSafeInteger,
  getBoundedInteger,
  getBoundedNumber,
  getNullableSafeInteger,
  getPermissionMode,
} from './validation-utils';
import type { StructuralBudget } from './api-body';
import { getArrayDataValues, getObjectDataEntries } from './api-body';

const MAX_RALPH_PROMPT_LENGTH = 100_000;
const MAX_RALPH_LEGACY_RUNS = 100;
const MAX_RALPH_LEGACY_ITERATIONS = 5_000;
const MAX_RALPH_ITERATIONS_PER_RUN = MAX_RALPH_ITERATIONS;
const MAX_RALPH_FILES_CHANGED = 500;
const MAX_RALPH_VERIFICATIONS = 100;
const MAX_RALPH_REPAIR_SESSIONS = 100;
const MAX_RALPH_NOTE_LENGTH = 10_000;
const MAX_RALPH_TOTAL_NODES = 100_000;
const MAX_RALPH_TOTAL_STRING_BYTES = 8 * 1024 * 1024;
const MAX_RALPH_TOTAL_PATH_ENTRIES = 20_000;
const MAX_RALPH_DEPTH = 20;

interface RalphContentBudget {
  pathEntries: number;
}

export function parseRalphConfig(
  value: unknown,
  maxIterations: number,
  allowMissingWorkspace: boolean
): RalphConfig | null {
  const record = asRecord(value);
  const managerSessionId = getSafeRalphId(record?.managerSessionId);
  const rawWorkspaceDirectory = record?.workspaceDirectory ?? record?.workspacePath;
  const workspaceDirectory = normalizeRalphWorkspaceDirectory(rawWorkspaceDirectory);
  const planDocPath = getBoundedString(record?.planDocPath, MAX_PATH_LENGTH);
  const iterations = getBoundedInteger(record?.iterations, 1, maxIterations);
  const promptTemplate = getBoundedString(record?.promptTemplate, MAX_RALPH_PROMPT_LENGTH);
  const permissionMode = getPermissionMode(record?.permissionMode);
  const createdAt = getSafeInteger(record?.createdAt);
  if (
    !record ||
    !managerSessionId ||
    (!workspaceDirectory && !allowMissingWorkspace) ||
    (rawWorkspaceDirectory !== undefined &&
      rawWorkspaceDirectory !== null &&
      !workspaceDirectory) ||
    !planDocPath ||
    iterations === null ||
    !promptTemplate ||
    !permissionMode ||
    createdAt === null
  ) {
    return null;
  }

  let model: RalphSelectedModel | null;
  if (record.model === null) {
    model = null;
  } else {
    model = parseRalphSelectedModel(record.model);
    if (!model) return null;
  }

  let agent: string | null;
  if (record.agent === null) {
    agent = null;
  } else {
    agent = getBoundedString(record.agent, MAX_RALPH_ID_LENGTH);
    if (!agent) return null;
  }

  return {
    managerSessionId,
    workspaceDirectory,
    planDocPath,
    iterations,
    promptTemplate,
    permissionMode,
    model,
    agent,
    createdAt,
  };
}

export function parseRalphSelectedModel(value: unknown): RalphSelectedModel | null {
  const record = asRecord(value);
  const providerID = getBoundedString(record?.providerID, MAX_RALPH_ID_LENGTH);
  const modelID = getBoundedString(record?.modelID, MAX_RALPH_ID_LENGTH);
  if (!providerID || !modelID) return null;

  if (record?.variant === undefined) return { providerID, modelID };
  const variant = getBoundedString(record.variant, MAX_RALPH_ID_LENGTH);
  return variant ? { providerID, modelID, variant } : null;
}

export function parseRalphRuns(
  value: unknown,
  contentBudget: RalphContentBudget
): Record<string, RalphRun> | null {
  const record = asRecord(value);
  if (!record) return null;
  const entries = Object.entries(record);
  if (entries.length > MAX_RALPH_LEGACY_RUNS) return null;

  let totalIterations = 0;
  const runs: Record<string, RalphRun> = {};
  for (const [managerSessionId, rawRun] of entries) {
    if (!isSafeRecordKey(managerSessionId)) return null;
    const rawIterations = asRecord(rawRun)?.iterations;
    if (!Array.isArray(rawIterations)) return null;
    totalIterations += rawIterations.length;
    if (totalIterations > MAX_RALPH_LEGACY_ITERATIONS) return null;

    const run = parseRalphRun(rawRun, contentBudget);
    if (!run || run.config.managerSessionId !== managerSessionId) return null;
    runs[managerSessionId] = run;
  }
  return runs;
}

function parseRalphRun(value: unknown, contentBudget: RalphContentBudget): RalphRun | null {
  const record = asRecord(value);
  const config = parseRalphConfig(record?.config, MAX_RALPH_ITERATIONS, true);
  const status = getRalphStatus(record?.status);
  const currentIteration = getBoundedInteger(
    record?.currentIteration,
    0,
    config?.iterations ?? MAX_RALPH_ITERATIONS
  );
  const updatedAt = getSafeInteger(record?.updatedAt);
  if (
    !record ||
    !config ||
    !status ||
    currentIteration === null ||
    updatedAt === null ||
    !Array.isArray(record.iterations) ||
    record.iterations.length > MAX_RALPH_ITERATIONS_PER_RUN
  ) {
    return null;
  }

  const iterations: RalphIteration[] = [];
  const indexes = new Set<number>();
  for (const rawIteration of record.iterations) {
    const iteration = parseRalphIteration(rawIteration, config.iterations, contentBudget);
    if (!iteration || indexes.has(iteration.index)) return null;
    indexes.add(iteration.index);
    iterations.push(iteration);
  }

  const run: RalphRun = { config, status, currentIteration, iterations, updatedAt };
  if (record.note !== undefined) {
    const note = getBoundedString(record.note, MAX_RALPH_NOTE_LENGTH);
    if (!note) return null;
    run.note = note;
  }
  if (record.stopReason === undefined) return run;
  const stopReason = getRalphStopReason(record.stopReason);
  if (!stopReason) return null;
  run.stopReason = stopReason;
  return run;
}

function parseRalphIteration(
  value: unknown,
  maxIndex: number,
  contentBudget: RalphContentBudget
): RalphIteration | null {
  const record = asRecord(value);
  const index = getBoundedInteger(record?.index, 1, maxIndex);
  const status = getRalphIterationStatus(record?.status);
  const childSessionId = getNullableSafeRalphId(record?.childSessionId);
  const startedAt = getNullableSafeInteger(record?.startedAt);
  const endedAt = getNullableSafeInteger(record?.endedAt);
  if (
    !record ||
    index === null ||
    !status ||
    childSessionId === undefined ||
    startedAt === undefined ||
    endedAt === undefined ||
    !Array.isArray(record.filesChanged) ||
    record.filesChanged.length > MAX_RALPH_FILES_CHANGED
  ) {
    return null;
  }

  const filesChanged = record.filesChanged.map((path) => getBoundedString(path, MAX_PATH_LENGTH));
  if (!filesChanged.every((path): path is string => Boolean(path))) return null;
  contentBudget.pathEntries += filesChanged.length;
  if (contentBudget.pathEntries > MAX_RALPH_TOTAL_PATH_ENTRIES) return null;

  const verification = parseRalphVerification(record.verification);
  if (!verification) return null;
  const phase = getRalphIterationPhase(record.phase);
  if (record.phase !== undefined && !phase) return null;

  const iteration: RalphIteration = {
    index,
    childSessionId,
    status,
    startedAt,
    endedAt,
    filesChanged,
    verification,
  };
  if (phase) iteration.phase = phase;

  if (record.tokens !== undefined) {
    const tokens = parseRalphIterationTokens(record.tokens);
    if (!tokens) return null;
    iteration.tokens = tokens;
  }
  if (record.cost !== undefined) {
    const cost = getBoundedNumber(record.cost, 0, Number.MAX_SAFE_INTEGER);
    if (cost === null) return null;
    iteration.cost = cost;
  }
  if (record.note !== undefined) {
    const note = getBoundedString(record.note, MAX_RALPH_NOTE_LENGTH);
    if (!note) return null;
    iteration.note = note;
  }
  if (record.repairSessionIds !== undefined) {
    if (
      !Array.isArray(record.repairSessionIds) ||
      record.repairSessionIds.length > MAX_RALPH_REPAIR_SESSIONS
    ) {
      return null;
    }
    const repairSessionIds = record.repairSessionIds.map(getSafeRalphId);
    if (!repairSessionIds.every((id): id is string => Boolean(id))) return null;
    iteration.repairSessionIds = repairSessionIds;
  }

  return iteration;
}

function getRalphIterationPhase(value: unknown): RalphIteration['phase'] | null {
  return value === 'primary' || value === 'verification' || value === 'repair' ? value : null;
}

function parseRalphVerification(value: unknown): RalphIteration['verification'] | null {
  const record = asRecord(value);
  if (!record) return null;
  const entries = Object.entries(record);
  if (entries.length > MAX_RALPH_VERIFICATIONS) return null;

  const verification: RalphIteration['verification'] = {};
  for (const [name, rawVerdict] of entries) {
    if (!isSafeRecordKey(name, 100)) return null;
    const verdict = getRalphVerificationVerdict(rawVerdict);
    if (!verdict) return null;
    verification[name] = verdict;
  }
  return verification;
}

function parseRalphIterationTokens(value: unknown): RalphIterationTokens | null {
  const record = asRecord(value);
  if (!record) return null;
  const input = getSafeInteger(record.input);
  const output = getSafeInteger(record.output);
  const reasoning = getSafeInteger(record.reasoning);
  const cacheRead = getSafeInteger(record.cacheRead);
  const cacheWrite = getSafeInteger(record.cacheWrite);
  const total = getSafeInteger(record.total);
  return input !== null &&
    output !== null &&
    reasoning !== null &&
    cacheRead !== null &&
    cacheWrite !== null &&
    total !== null
    ? { input, output, reasoning, cacheRead, cacheWrite, total }
    : null;
}

function getRalphStatus(value: unknown): RalphRun['status'] | null {
  return value === 'running' ||
    value === 'paused' ||
    value === 'stopped' ||
    value === 'done' ||
    value === 'incomplete' ||
    value === 'failed'
    ? value
    : null;
}

function getRalphStopReason(value: unknown): RalphRun['stopReason'] | null {
  return value === 'iteration_limit' ||
    value === 'iteration_limit_with_gap' ||
    value === 'consecutive_passes' ||
    value === 'done_marker' ||
    value === 'manual_stop' ||
    value === 'iteration_error'
    ? value
    : null;
}

function getRalphIterationStatus(value: unknown): RalphIteration['status'] | null {
  return value === 'pending' ||
    value === 'running' ||
    value === 'passed' ||
    value === 'failed' ||
    value === 'aborted'
    ? value
    : null;
}

function getRalphVerificationVerdict(
  value: unknown
): RalphIteration['verification'][string] | null {
  return value === 'pass' || value === 'fail' || value === 'skipped' ? value : null;
}

export function getSafeRalphId(value: unknown): string | null {
  const id = getBoundedString(value, MAX_RALPH_ID_LENGTH);
  return id && isSafeRecordKey(id) ? id : null;
}

function getNullableSafeRalphId(value: unknown): string | null | undefined {
  if (value === null) return null;
  return getSafeRalphId(value) ?? undefined;
}

export function isWithinRalphStructuralBudget(value: unknown): boolean {
  try {
    return visitRalphValue(value, { nodes: 0, stringBytes: 0 }, 0, new WeakSet<object>());
  } catch {
    return false;
  }
}

function visitRalphValue(
  value: unknown,
  budget: StructuralBudget,
  depth: number,
  ancestors: WeakSet<object>
): boolean {
  budget.nodes += 1;
  if (budget.nodes > MAX_RALPH_TOTAL_NODES || depth > MAX_RALPH_DEPTH) return false;
  if (typeof value === 'string') {
    budget.stringBytes += Buffer.byteLength(value, 'utf8');
    return budget.stringBytes <= MAX_RALPH_TOTAL_STRING_BYTES;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return true;
  if (typeof value !== 'object') return false;
  if (ancestors.has(value)) return false;

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items = getArrayDataValues(value);
      if (!items || items.length > MAX_RALPH_TOTAL_NODES) return false;
      for (const item of items) {
        if (!visitRalphValue(item, budget, depth + 1, ancestors)) return false;
      }
      return true;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const entries = getObjectDataEntries(value);
    if (!entries) return false;
    budget.nodes += entries.length;
    if (budget.nodes > MAX_RALPH_TOTAL_NODES) return false;
    for (const [key, entry] of entries) {
      if (!isSafeRecordKey(key, MAX_RALPH_TOTAL_STRING_BYTES)) return false;
      budget.stringBytes += Buffer.byteLength(key, 'utf8');
      if (budget.stringBytes > MAX_RALPH_TOTAL_STRING_BYTES) return false;
      if (!visitRalphValue(entry, budget, depth + 1, ancestors)) return false;
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}
