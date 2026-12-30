/* oxlint-disable anti-slop/no-runtime-typeof -- This script validates plans, status files, and remote output at their I/O boundaries. */
import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import { spawn as crossSpawn } from 'cross-spawn';

import { ProcessTree, SAMPLE_MS, SurvivorError, processMarker } from './process-tree.mjs';

const MINUTE = 60_000;
const DEFAULT_BUDGET_MINUTES = 90;
const DEFAULT_TIMEOUT_MINUTES = 15;
const DEFAULT_QUIET_MINUTES = 3;
const DEFAULT_CLEANUP_MINUTES = 15;
const DEFAULT_LINGER_SECONDS = 15;
const DEFAULT_WATCH_MINUTES = 4;
// Agent shells move a foreground command to the background after 10 minutes, which hides it again.
const MAX_WATCH_MINUTES = 9;
const STALE_HEARTBEAT_MS = 90_000;
const SOURCE_TIMEOUT_MS = 20_000;
// Far above any tick delay, so a gap this long means that the machine was asleep.
const SUSPEND_GAP_MS = 30_000;
const UNREACHABLE_POLLS = 3;
const TAIL_BYTES = 8 * 1_024;
const MAX_READ_BYTES = 16 * 1_024 * 1_024;

const FINISHED_RUN = new Set(['finished', 'stopped']);
const ATTENTION_STEP = new Set(['failed', 'timeout', 'lingered']);

const USAGE = `Usage:
  ai-run.mjs run --plan <plan.json> --out <new-directory> [--only <id,id>]
  ai-run.mjs watch (--out <directory> | --sources <sources.json>) [--minutes <1-${String(MAX_WATCH_MINUTES)}>]
  ai-run.mjs status (--out <directory> | --sources <sources.json>) [--json]
  ai-run.mjs skip --out <directory> --step <running-step-id>
  ai-run.mjs stop --out <directory>`;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function positive(value, fallback, label) {
  const number = value ?? fallback;
  if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return number;
}

export function parsePlan(value, only = null) {
  if (!value || !Array.isArray(value.steps) || value.steps.length === 0) {
    throw new Error('The plan needs a non-empty "steps" array');
  }
  const seen = new Set();
  const ids = new Set();
  const steps = value.steps.map((step) => {
    const label = `Step ${JSON.stringify(step?.id)}`;
    if (typeof step?.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(step.id)) {
      throw new Error(`${label} needs an id made of letters, digits, ".", "_", or "-"`);
    }
    // Step IDs name log files, which are case-insensitive on macOS and Windows.
    const key = step.id.toLowerCase();
    if (seen.has(key)) throw new Error(`${label} is duplicated`);
    if (
      !Array.isArray(step.command) ||
      step.command.length === 0 ||
      step.command.some((part) => typeof part !== 'string')
    ) {
      throw new Error(`${label} needs "command" as an array of strings`);
    }
    const needs = step.needs ?? [];
    if (!Array.isArray(needs) || needs.some((id) => !ids.has(id))) {
      throw new Error(`${label} can only need steps listed before it`);
    }
    seen.add(key);
    ids.add(step.id);
    return {
      id: step.id,
      command: step.command,
      cwd: step.cwd ?? null,
      env: step.env ?? {},
      needs,
      always: step.always === true,
      timeoutMs:
        positive(
          step.timeoutMinutes ?? value.timeoutMinutes,
          DEFAULT_TIMEOUT_MINUTES,
          `${label} timeoutMinutes`
        ) * MINUTE,
      quietMs:
        positive(
          step.quietMinutes ?? value.quietMinutes,
          DEFAULT_QUIET_MINUTES,
          `${label} quietMinutes`
        ) * MINUTE,
      lingerMs:
        positive(step.lingerSeconds, DEFAULT_LINGER_SECONDS, `${label} lingerSeconds`) * 1_000,
      doneMarker: step.doneMarker ? new RegExp(step.doneMarker, 'm') : null,
    };
  });
  for (const id of only ?? []) {
    if (!steps.some((step) => step.id === id)) throw new Error(`Unknown step in --only: ${id}`);
  }
  return {
    budgetMs: positive(value.budgetMinutes, DEFAULT_BUDGET_MINUTES, 'budgetMinutes') * MINUTE,
    cleanupMs: positive(value.cleanupMinutes, DEFAULT_CLEANUP_MINUTES, 'cleanupMinutes') * MINUTE,
    // A partial rerun relies on the earlier run only for prerequisites that it leaves out.
    steps: only
      ? steps
          .filter((step) => step.always || only.includes(step.id))
          .map((step) => ({ ...step, needs: step.needs.filter((id) => only.includes(id)) }))
      : steps,
  };
}

/** Reads the end of a log, reaching back far enough to include everything after `unread`. */
async function readTail(filePath, unread) {
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    const length = Math.min(size, Math.max(TAIL_BYTES, size - unread + TAIL_BYTES), MAX_READ_BYTES);
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
    return { size, text: stripVTControlCharacters(buffer.toString('utf8')) };
  } finally {
    await file.close();
  }
}

const lastLine = (text) =>
  text
    .split(/[\r\n]+/)
    .findLast((line) => line.trim())
    ?.trim()
    .slice(0, 160) ?? '';

const exists = (filePath) =>
  stat(filePath).then(
    () => true,
    () => false
  );

async function writeStatus(out, status) {
  const target = path.join(out, 'status.json');
  const temporary = `${target}.${String(process.pid)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(status, null, 2)}\n`);
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, target);
      return;
    } catch (error) {
      // Windows refuses to replace a file while another process has it open.
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await delay(50);
    }
  }
}

function countSteps(steps) {
  const counts = {};
  for (const step of steps) counts[step.state] = (counts[step.state] ?? 0) + 1;
  return counts;
}

export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m${String(seconds % 60).padStart(2, '0')}s`;
  return `${String(Math.floor(minutes / 60))}h${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * Runs every step in order. A failed, stuck, or lingering step never blocks an independent one.
 * `signal` stops ordinary work but still runs cleanup steps; `abort` ends those too.
 */
export async function runPlan({
  plan,
  out,
  tickMs = 1_000,
  progressMs = MINUTE,
  suspendGapMs = SUSPEND_GAP_MS,
  killTree = (tree) => tree.stop(),
  print = (line) => process.stdout.write(`${line}\n`),
  signal,
  abort,
}) {
  await mkdir(path.dirname(out), { recursive: true });
  try {
    await mkdir(out);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`${out} already exists; give each attempt its own --out directory`, {
      cause: error,
    });
  }
  await mkdir(path.join(out, 'logs'));
  const startedAt = Date.now();
  const steps = plan.steps.map((step) => ({
    id: step.id,
    state: 'pending',
    log: path.join(out, 'logs', `${step.id}.log`),
    timeoutMs: step.timeoutMs,
  }));
  const status = {
    version: 1,
    host: os.hostname(),
    pid: process.pid,
    state: 'running',
    startedAt,
    updatedAt: startedAt,
    budgetMs: plan.budgetMs,
    steps,
  };
  let stopReason = null;
  let printedAt = startedAt;

  const save = async () => {
    status.updatedAt = Date.now();
    await writeStatus(out, status);
  };
  const report = (line) => {
    printedAt = Date.now();
    print(`${new Date(printedAt).toISOString()} ${line}`);
  };
  // Separate files, so that a later skip can never replace a pending stop.
  const checkRequests = async (stepId) => {
    if (signal?.aborted) stopReason ??= 'runner interrupted';
    if (!stopReason && (await exists(path.join(out, 'stop.request')))) {
      stopReason = 'stop requested';
    }
    return stepId ? exists(path.join(out, `skip-${stepId}.request`)) : false;
  };
  // Time asleep counts toward neither a step nor the run: the work was suspended too.
  let asleepMs = 0;
  let tickedAt = startedAt;
  const activeNow = () => {
    const now = Date.now();
    const gap = now - tickedAt;
    tickedAt = now;
    if (gap >= suspendGapMs) {
      asleepMs += gap;
      status.asleepMs = asleepMs;
      report(`RESUMED after the machine slept for ${formatDuration(gap)}`);
    }
    return now - asleepMs;
  };
  let cleanupLeftMs = plan.cleanupMs;

  const runStep = async (step, record) => {
    record.state = 'running';
    record.startedAt = Date.now();
    const activeStart = activeNow();
    const allowance = step.always ? cleanupLeftMs : startedAt + plan.budgetMs - activeStart;
    const limitMs = Math.min(step.timeoutMs, allowance);
    record.limitMs = limitMs;
    await save();
    report(`START ${step.id} (limit ${formatDuration(limitMs)})`);
    let exit = null;
    let child;
    const marker = processMarker();
    const fd = openSync(record.log, 'wx');
    try {
      const [command, ...args] = step.command;
      child = crossSpawn(command === 'node' ? process.execPath : command, args, {
        cwd: step.cwd ?? process.cwd(),
        env: { ...process.env, ...step.env, [marker]: '1' },
        detached: process.platform !== 'win32',
        // A file cannot fill up or stay open like a pipe inherited by a surviving grandchild.
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      });
      child.once('error', (error) => {
        exit ??= { code: null, error: error.message };
      });
      child.once('exit', (code, exitSignal) => {
        exit ??= { code, signal: exitSignal };
      });
    } finally {
      closeSync(fd);
    }
    const tree = child.pid && new ProcessTree(child.pid, { marker, startedAt: record.startedAt });
    let nextSample = 0;
    const finish = async (state, reason) => {
      if (tree) {
        try {
          await killTree(tree);
        } catch (error) {
          record.cleanupError = error.message;
          record.survivors = error instanceof SurvivorError;
          // Even a detached server can interfere with the next scenario.
          stopReason ??= `${step.id} could not be stopped`;
        }
        child.unref();
      }
      record.state = state;
      if (reason) record.reason = reason;
    };
    let markerAt = null;
    let logSize = 0;
    let outputAt = activeStart;
    try {
      for (;;) {
        if (tree && !exit && Date.now() >= nextSample) {
          await tree.sample();
          nextSample = Date.now() + SAMPLE_MS;
        }
        const tail = await readTail(record.log, logSize);
        const now = activeNow();
        if (tail.size !== logSize) {
          logSize = tail.size;
          outputAt = now;
        }
        record.lastLine = lastLine(tail.text);
        record.elapsedMs = now - activeStart;
        record.silentMs = now - outputAt;
        record.quiet = record.silentMs > step.quietMs;
        if (step.doneMarker?.test(tail.text)) markerAt ??= now;
        if (exit) {
          record.exitCode = exit.code;
          if (exit.code === 0) await finish('passed');
          else await finish('failed', exit.error ?? `exit ${String(exit.code ?? exit.signal)}`);
          break;
        }
        const skipRequested = await checkRequests(step.id);
        if (abort?.aborted || (stopReason && !step.always)) {
          await finish('skipped', stopReason);
          break;
        }
        if (skipRequested) {
          await finish('skipped', 'skip requested');
          break;
        }
        if (markerAt && now - markerAt >= step.lingerMs) {
          await finish('lingered', 'printed its result but did not exit');
          break;
        }
        if (record.elapsedMs >= limitMs) {
          await finish(
            'timeout',
            limitMs < step.timeoutMs
              ? `${step.always ? 'cleanup allowance' : 'run budget'} exhausted`
              : `exceeded ${formatDuration(limitMs)}, last output ${formatDuration(record.silentMs)} earlier`
          );
          break;
        }
        await save();
        if (Date.now() - printedAt >= progressMs) report(describeStatus(status));
        await delay(tickMs);
      }
    } catch (error) {
      // The next step may use the same editor, so a runner error must not leave this one running.
      await finish('failed', `runner error: ${error.message}`);
    }
    record.quiet = false;
    record.durationMs = activeNow() - activeStart;
    if (step.always) cleanupLeftMs -= record.durationMs;
    report(
      `${record.state.toUpperCase()} ${step.id} in ${formatDuration(record.durationMs)}${record.reason ? `: ${record.reason}` : ''}${record.cleanupError ? ` | CLEANUP FAILED: ${record.cleanupError}` : ''}${record.lastLine ? ` | ${record.lastLine}` : ''}`
    );
    await save();
  };

  await save();
  for (const [index, step] of plan.steps.entries()) {
    const record = steps[index];
    await checkRequests();
    const unmet = step.needs.filter(
      (id) => steps.find((item) => item.id === id)?.state !== 'passed'
    );
    let skip = null;
    if (abort?.aborted) skip = stopReason;
    else if (step.always) {
      if (cleanupLeftMs <= 0) skip = 'cleanup allowance exhausted';
    } else {
      if (stopReason) skip = stopReason;
      else if (activeNow() - startedAt >= plan.budgetMs) skip = 'run budget exhausted';
      else if (unmet.length > 0) skip = `needs ${unmet.join(', ')}`;
    }
    if (skip) {
      record.state = 'skipped';
      record.reason = skip;
      report(`SKIPPED ${step.id}: ${skip}`);
      continue;
    }
    try {
      await runStep(step, record);
    } catch (error) {
      record.state = 'failed';
      record.reason = `runner error: ${error.message}`;
      report(`FAILED ${step.id}: ${record.reason}`);
    }
  }
  status.state = stopReason ? 'stopped' : 'finished';
  await save();
  report(describeStatus(status));
  return status;
}

export async function readRunStatus(out) {
  const status = JSON.parse(await readFile(path.join(out, 'status.json'), 'utf8'));
  // Computed where the run lives, so a worker's clock never has to match the controller's.
  const now = Date.now();
  let alive = true;
  try {
    process.kill(status.pid, 0);
  } catch (error) {
    alive = error.code === 'EPERM';
  }
  return { ...status, now, alive };
}

function describeStatus(status, now = Date.now()) {
  const { steps } = status;
  const counts = countSteps(steps);
  const done = steps.filter((step) => !['pending', 'running'].includes(step.state)).length;
  const summary = Object.entries(counts)
    .filter(([state]) => !['pending', 'running'].includes(state))
    .map(([state, count]) => `${String(count)} ${state}`)
    .join(', ');
  const parts = [
    `${status.state.toUpperCase()} ${String(done)}/${String(steps.length)}`,
    summary || 'none finished yet',
  ];
  const current = steps.find((step) => step.state === 'running');
  if (current && status.state === 'running') {
    const sinceUpdate = now - status.updatedAt;
    parts.push(
      `${current.id} ${formatDuration((current.elapsedMs ?? 0) + sinceUpdate)} of max ${formatDuration(current.limitMs)}`,
      `${current.quiet ? 'QUIET, ' : ''}output ${formatDuration((current.silentMs ?? 0) + sinceUpdate)} ago`
    );
  }
  if (status.state === 'running') {
    parts.push(
      `budget left ${formatDuration(status.startedAt + (status.asleepMs ?? 0) + status.budgetMs - now)}`
    );
  } else {
    parts.push(`took ${formatDuration(status.updatedAt - status.startedAt)}`);
  }
  if (current?.lastLine && status.state === 'running') parts.push(current.lastLine);
  return parts.join(' | ');
}

function sourceProblem(result) {
  if (result.error) return result.failures >= UNREACHABLE_POLLS ? 'unreachable' : null;
  const { status } = result;
  if (FINISHED_RUN.has(status.state)) return null;
  if (status.alive === false) return 'runner died';
  return status.now - status.updatedAt > STALE_HEARTBEAT_MS ? 'heartbeat stale' : null;
}

/** Facts worth waking the controller for. Each is reported by one watch, not by every later one. */
export function runEvents(results) {
  const events = [];
  for (const result of results) {
    const problem = sourceProblem(result);
    if (problem) events.push(`${result.name}: ${problem}`);
    if (!result.status) continue;
    for (const step of result.status.steps) {
      if (step.cleanupError) {
        const detail = step.survivors ? 'left a process behind' : 'cleanup could not be verified';
        events.push(`${result.name}: ${step.id} ${detail} (${step.cleanupError})`);
      }
      if (ATTENTION_STEP.has(step.state)) {
        events.push(`${result.name}: ${step.id} ${step.state} (${step.reason}), log ${step.log}`);
      } else if (step.state === 'skipped' && step.reason === 'cleanup allowance exhausted') {
        events.push(`${result.name}: ${step.id} did not run, ${step.reason}`);
      } else if (step.state === 'running' && step.quiet) {
        events.push(`${result.name}: ${step.id} is quiet, log ${step.log}`);
      }
    }
    if (FINISHED_RUN.has(result.status.state)) {
      events.push(`${result.name}: run ${result.status.state}`);
    }
  }
  return events;
}

const isSettled = (result) =>
  result.status
    ? FINISHED_RUN.has(result.status.state) || sourceProblem(result) === 'runner died'
    : false;

export function formatResults(results) {
  return results
    .map((result) => {
      const problem = sourceProblem(result);
      const detail = result.status
        ? describeStatus(result.status, result.status.now)
        : `NO STATUS | ${result.error}`;
      return `${result.name}: ${problem ? `${problem.toUpperCase()} | ` : ''}${detail}`;
    })
    .join('\n');
}

async function readSource(source, failures, timeout) {
  try {
    if (source.out) return { name: source.name, status: await readRunStatus(source.out) };
    const [command, ...args] = source.command;
    const { stdout } = await promisify(execFile)(command, args, {
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    let status = JSON.parse(stdout);
    // Remote command tools such as `control call <node> exec.run` wrap the worker's output.
    if (typeof status.stdout === 'string') {
      if (status.exitCode) throw new Error(status.stderr || `exit ${String(status.exitCode)}`);
      status = JSON.parse(status.stdout);
    }
    if (!Array.isArray(status.steps)) throw new Error('the command did not print a run status');
    return { name: source.name, status };
  } catch (error) {
    const reason = String(error.stderr || error.message)
      .trim()
      .split('\n')[0];
    return { name: source.name, error: reason.slice(0, 200), failures: failures + 1 };
  }
}

/** Waits for news from every source at once and always returns by the deadline. */
export async function watchSources({ sources, waitMs, pollMs = 5_000, seen = [], once = false }) {
  const deadline = Date.now() + waitMs;
  const reported = new Set(seen);
  let failures = sources.map(() => 0);
  for (;;) {
    // Even a status check gets a few seconds, and a late poll cannot overrun the watch by more.
    const sourceTimeoutMs = Math.min(SOURCE_TIMEOUT_MS, Math.max(5_000, deadline - Date.now()));
    const results = await Promise.all(
      sources.map((source, index) => readSource(source, failures[index], sourceTimeoutMs))
    );
    failures = results.map((result) => result.failures ?? 0);
    const events = runEvents(results);
    const fresh = events.filter((event) => !reported.has(event));
    const settled = results.every(isSettled);
    if (once || settled || fresh.length > 0 || Date.now() + pollMs >= deadline) {
      return { results, events, fresh, settled };
    }
    await delay(pollMs);
  }
}

export function nextAction({ results, fresh, settled }) {
  const lost = results.filter((result) => sourceProblem(result)).map((result) => result.name);
  if (settled) {
    return 'NEXT: every run has ended. Review the logs named above, clean up, and write the report.';
  }
  if (lost.length > 0) {
    // These can never settle by themselves, so watching again would not end.
    return `NEXT: no current status from ${lost.join(', ')}. Tell the user, check that machine's task and process directly, and restart the unfinished steps or remove it from the sources before watching again.`;
  }
  return `NEXT: tell the user what changed in one or two sentences${fresh.length > 0 ? ', look at the new items' : ''}, then run the same watch command again. Do not replace it with a sleep or until loop.`;
}

async function loadSources(values) {
  if (values.sources) {
    const file = path.resolve(values.sources);
    const sources = JSON.parse(await readFile(file, 'utf8'));
    const valid =
      Array.isArray(sources) &&
      sources.length > 0 &&
      sources.every(
        (source) =>
          typeof source.name === 'string' &&
          (typeof source.out === 'string' || Array.isArray(source.command))
      );
    if (!valid) throw new Error('--sources needs [{ "name", "out" }] or [{ "name", "command" }]');
    return { sources, seenPath: `${file}.seen` };
  }
  const out = path.resolve(required(values, 'out'));
  return { sources: [{ name: path.basename(out), out }], seenPath: path.join(out, 'watch.seen') };
}

function required(values, name) {
  if (!values[name]) throw new Error(`Missing --${name}\n${USAGE}`);
  return values[name];
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      plan: { type: 'string' },
      out: { type: 'string' },
      only: { type: 'string' },
      sources: { type: 'string' },
      minutes: { type: 'string' },
      step: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const [command] = positionals;
  if (command === 'run') {
    const plan = parsePlan(
      JSON.parse(await readFile(required(values, 'plan'), 'utf8')),
      values.only?.split(',') ?? null
    );
    const interrupted = new AbortController();
    const aborted = new AbortController();
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(name, () => (interrupted.signal.aborted ? aborted : interrupted).abort());
    }
    if (process.platform === 'darwin') {
      // Idle sleep suspends the run and every timer in it. This ends with the runner.
      spawn('caffeinate', ['-ims', '-w', String(process.pid)], { stdio: 'ignore' })
        .once('error', () => {})
        .unref();
    }
    const status = await runPlan({
      plan,
      out: path.resolve(required(values, 'out')),
      signal: interrupted.signal,
      abort: aborted.signal,
    });
    // Exit even if a killed child left a handle behind; that is the failure this runner prevents.
    process.exit(
      status.steps.every((step) => step.state === 'passed' && !step.cleanupError) ? 0 : 1
    );
  }
  if (command === 'status' && values.json) {
    process.stdout.write(
      `${JSON.stringify(await readRunStatus(path.resolve(required(values, 'out'))))}\n`
    );
    return;
  }
  if (command === 'status' || command === 'watch') {
    const minutes = Number(values.minutes ?? DEFAULT_WATCH_MINUTES);
    if (!(minutes > 0 && minutes <= MAX_WATCH_MINUTES)) {
      throw new Error(`--minutes must be between 0 and ${String(MAX_WATCH_MINUTES)}`);
    }
    const { sources, seenPath } = await loadSources(values);
    const seen = await readFile(seenPath, 'utf8').then(JSON.parse, () => []);
    const watched = await watchSources({
      sources,
      waitMs: command === 'watch' ? minutes * MINUTE : SOURCE_TIMEOUT_MS,
      once: command === 'status',
      seen,
    });
    process.stdout.write(`${formatResults(watched.results)}\n`);
    if (command === 'status') return;
    for (const event of watched.fresh) process.stdout.write(`NEW ${event}\n`);
    process.stdout.write(`${nextAction(watched)}\n`);
    await writeFile(seenPath, JSON.stringify(watched.events));
    return;
  }
  if (command === 'skip' || command === 'stop') {
    const out = path.resolve(required(values, 'out'));
    await stat(path.join(out, 'status.json'));
    if (command === 'skip') {
      const step = required(values, 'step');
      const running = (await readRunStatus(out)).steps.find((item) => item.state === 'running');
      if (running?.id !== step) throw new Error(`${step} is not the running step`);
      await writeFile(path.join(out, `skip-${step}.request`), '');
    } else {
      await writeFile(path.join(out, 'stop.request'), '');
    }
    process.stdout.write(`Requested ${command}; confirm it with watch.\n`);
    return;
  }
  throw new Error(USAGE);
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  });
}
