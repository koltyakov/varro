// @ts-check
// Explores the webview harness with random input through Bombadil and checks the rules in
// e2e/explore/webview.ts. See docs/ai-fuzzy-verification.md#exploratory-harness-check.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { build } from 'vite';

import { ProcessTree, processMarker } from './process-tree.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const SPECIFICATION = path.join(root, 'e2e/explore/webview.ts');
const HARNESS = 'e2e/harness/index.html';

const BOMBADIL_VERSION = '0.9.0';
/** SHA-256 of each release executable. Bombadil has no build for Windows or Intel Macs. */
const BOMBADIL_BUILDS = {
  'darwin-arm64': [
    'bombadil-aarch64-darwin',
    '032a89982290e4170f04ef723b8773d452eae7b18e00eeb7c7befb3a1209a837',
  ],
  'linux-arm64': [
    'bombadil-aarch64-linux',
    '8e3203b60dd072436373b087e6d6da889460052a0b173ef75400a051bfbd8ba7',
  ],
  'linux-x64': [
    'bombadil-x86_64-linux',
    '8c5d4a2963a2856931f3251630c5627b8b5e84cd1c5f02f0198f6db23c00b7a4',
  ],
};

// Together these exercise every rule below.
export const SCENARIOS = [
  'blank',
  'pending-permission',
  'grouped-permissions',
  'todo-queue',
  'multi-agent-streaming',
];
const RUN_SECONDS = 20;
// A run that is still loading or exporting its trace can outlast the campaign limit.
const GRACE_SECONDS = 90;

/**
 * Whether a state could have broken each rule. A rule whose situation never occurred passes
 * without checking anything, and Bombadil does not report that.
 */
export const EXERCISED = {
  staysMounted: (values) => values.mounted === true,
  noHorizontalOverflow: (values) => values.mounted === true && values.layout.width <= 360,
  promptSentOnce: (values) => values.promptIds.length > 1,
  permissionAnsweredOnce: (values) => values.answeredIds.length > 0,
  pendingPermissionIsVisible: (values) => values.permissionInOpenChat === true,
};

/**
 * Adds one state of a trace, as printed by `bombadil trace --json`, to the totals.
 * @param {{ states: number, violations: Map<string, number>, exercised: Set<string> }} totals
 */
export function readState(totals, line) {
  const { index, metadata } = JSON.parse(line);
  // A run that the time limit stops during an action ends with that action instead of a state.
  if (!metadata) return;
  totals.states += 1;
  for (const { name } of metadata.violations ?? []) {
    if (!totals.violations.has(name)) totals.violations.set(name, index);
    totals.exercised.add(name);
  }
  const values = Object.fromEntries(metadata.snapshots.map(({ name, value }) => [name, value]));
  for (const [rule, applies] of Object.entries(EXERCISED)) {
    if (!totals.exercised.has(rule) && applies(values)) totals.exercised.add(rule);
  }
}

/**
 * Runs that ended with an error, such as a crashed page, from the closing summary of a campaign log.
 * @param {string} log
 */
export function failedRuns(log) {
  const [, list = ''] = /^\d+ runs? errored:$(.*)/ms.exec(log) ?? [];
  return new Map([...list.matchAll(/^ {2}run (\d+): (.+)$/gm)].map(([, run, why]) => [run, why]));
}

/** The run passes only for rules that were exercised. Missing coverage blocks, it never fails. */
export function summarize(scenarios) {
  const violations = scenarios.flatMap((scenario) => scenario.violations);
  const errors = scenarios.filter((scenario) => scenario.errors.length);
  const exercised = new Set(scenarios.flatMap((scenario) => scenario.exercised));
  const unexercised = Object.keys(EXERCISED).filter((rule) => !exercised.has(rule));
  const states = scenarios.reduce((sum, scenario) => sum + scenario.states, 0);
  const notes = [];
  if (violations.length) {
    notes.push(`broken: ${[...new Set(violations.map(({ rule }) => rule))].join(', ')}`);
  }
  if (errors.length) notes.push(`not completed: ${errors.map(({ name }) => name).join(', ')}`);
  if (unexercised.length) notes.push(`not exercised: ${unexercised.join(', ')}`);
  const result = violations.length ? 'FAIL' : notes.length ? 'BLOCKED' : 'PASS';
  return {
    result,
    unexercised,
    line: [
      `${result} ${String(states)} states in ${String(scenarios.length)} scenarios`,
      ...notes,
    ].join('; '),
  };
}

/** The harness opens its blank scenario for a name it does not know, which would hide a typo. */
export function requireScenarios(names, harnessSource) {
  const [, list = ''] = /const SCENARIO_NAMES = \[(.*?)\]/s.exec(harnessSource) ?? [];
  const known = new Set([...list.matchAll(/'([^']+)'/g)].map(([, name]) => name));
  const unknown = names.filter((name) => !known.has(name));
  if (unknown.length) throw new Error(`Unknown harness scenario: ${unknown.join(', ')}`);
}

/** Downloads the pinned executable once and checks it on every use. */
async function bombadil() {
  const [asset, sha256] = BOMBADIL_BUILDS[`${process.platform}-${process.arch}`];
  const directory = path.join(root, 'node_modules/.cache', `bombadil-${BOMBADIL_VERSION}`);
  const executable = path.join(directory, asset);
  const verify = (bytes) => createHash('sha256').update(bytes).digest('hex') === sha256;
  const cached = await readFile(executable).catch(() => null);
  if (cached && verify(cached)) return executable;
  process.stdout.write(`Downloading Bombadil ${BOMBADIL_VERSION}\n`);
  const response = await fetch(
    `https://github.com/antithesishq/bombadil/releases/download/v${BOMBADIL_VERSION}/${asset}`,
    { signal: AbortSignal.timeout(300_000) }
  );
  if (!response.ok) throw new Error(`Bombadil download returned ${String(response.status)}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!verify(bytes)) throw new Error(`Checksum mismatch: ${asset}`);
  await mkdir(directory, { recursive: true });
  const partial = `${executable}.${String(process.pid)}`;
  await writeFile(partial, bytes);
  await chmod(partial, 0o755);
  await rename(partial, executable);
  return executable;
}

/**
 * Runs a command and stops everything it started, including a browser that outlives it.
 * @param {string} command
 * @param {string[]} args
 * @param {{ log: string, env: NodeJS.ProcessEnv, seconds: number, signal: AbortSignal }} options
 * @returns {Promise<number | null>} The exit code, or null after a timeout.
 */
async function runOwned(command, args, { log, env, seconds, signal }) {
  const output = await open(log, 'w');
  const marker = processMarker();
  const startedAt = Date.now();
  const limit = AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]);
  const child = spawn(command, args, {
    cwd: root,
    detached: true,
    env: { ...env, [marker]: '1' },
    stdio: ['ignore', output.fd, output.fd],
  });
  /** @type {Promise<number | null>} */
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
    limit.addEventListener('abort', () => resolve(null), { once: true });
    if (limit.aborted) resolve(null);
  });
  const tree = child.pid ? new ProcessTree(child.pid, { marker, startedAt }) : null;
  try {
    await tree?.sample();
    return await exited;
  } finally {
    child.unref();
    await tree?.stop();
    await output.close();
  }
}

/** Reads a trace without loading it into memory, since long runs exceed 100 MB as JSON. */
async function readTrace(executable, trace, onLine) {
  const child = spawn(executable, ['trace', trace, '--json', '--drop-excluded'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  for await (const line of createInterface({ input: child.stdout })) onLine(line);
  const code = await exited;
  if (code !== 0) throw new Error(`Could not read ${trace}: exit ${String(code)}`);
}

const CONTENT_TYPES = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml',
};

/**
 * Serves a production build of the harness. The development server loads hundreds of modules, so
 * Bombadil would start before the webview does, and its client logs errors without a WebSocket.
 * @param {string} temporary
 */
async function serveHarness(temporary) {
  const site = path.join(temporary, 'site');
  await build({
    root,
    configFile: path.join(root, 'vite.config.mts'),
    mode: 'e2e',
    logLevel: 'warn',
    build: {
      outDir: site,
      emptyOutDir: true,
      rolldownOptions: { input: path.join(root, HARNESS) },
    },
  });
  // Vite's preview server exits the process on SIGTERM, before the browsers are stopped.
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
    // The URL parser resolved any dot segments. Decoding the path here could add new ones.
    const file = path.join(site, pathname);
    readFile(file).then(
      (body) => {
        const type = CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream';
        response.writeHead(200, { 'content-type': type }).end(body);
      },
      () => response.writeHead(404).end()
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    /** @param {string} scenario */
    address: (scenario) =>
      `http://127.0.0.1:${String(port)}/${HARNESS}?scenario=${encodeURIComponent(scenario)}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/**
 * On macOS every Chromium, even a headless one, adds a search icon to the menu bar. Bombadil cannot
 * pass the flag that prevents it, so give it a script that does.
 * @param {string} temporary
 */
async function chromeLauncher(temporary) {
  const executable = chromium.executablePath();
  if (process.platform !== 'darwin') return executable;
  const launcher = path.join(temporary, 'chrome');
  const quoted = `'${executable.replaceAll("'", String.raw`'\''`)}'`;
  const script = `#!/bin/sh\nexec ${quoted} --disable-features=OmniboxEverywhere "$@"\n`;
  await writeFile(launcher, script, { mode: 0o755 });
  return launcher;
}

const BROWSER_OPTIONS = ['--headless', '--width', '480', '--height', '800'];

/** @param {{ scenarios: string[], seconds: number, out: string, signal: AbortSignal }} options */
async function explore({ scenarios, seconds, out, signal }, { executable, env, address }) {
  const results = [];
  for (const name of scenarios) {
    if (signal.aborted) break;
    process.stdout.write(`${name}: exploring for ${String(seconds)}s\n`);
    const log = path.join(out, `${name}.log`);
    const code = await runOwned(
      executable,
      [
        'browser',
        'fuzz',
        ...BROWSER_OPTIONS,
        '--swarm',
        '--parallelism',
        '3',
        '--time-limit-fuzz',
        `${String(seconds)}s`,
        '--time-limit-run',
        `${String(RUN_SECONDS)}s`,
        '--output-path',
        path.join(out, `${name}.bin`),
        address(name),
        SPECIFICATION,
      ],
      { log, env, seconds: seconds + GRACE_SECONDS, signal }
    );
    if (signal.aborted) break;
    /** @type {{ rule: string, state: number, trace: string }[]} */
    const violations = [];
    const result = { name, states: 0, violations, exercised: new Set() };
    const failed = failedRuns(await readFile(log, 'utf8'));
    const runs = (await readdir(out)).flatMap((file) => {
      const run = file.startsWith(`${name}-`) && file.slice(name.length + 1, -'.bin'.length);
      return run && /^\d+$/.test(run) ? [run] : [];
    });
    for (const run of runs) {
      const trace = path.join(out, `${name}-${run}.bin`);
      const totals = { states: 0, violations: new Map(), exercised: result.exercised };
      await readTrace(executable, trace, (line) => readState(totals, line));
      result.states += totals.states;
      for (const [rule, state] of totals.violations) violations.push({ rule, state, trace });
      // Keep only the evidence. Every state holds a screenshot.
      if (!totals.violations.size && !failed.has(run)) await rm(trace);
    }
    const errors = [...failed].map(([run, why]) => `run ${run} failed: ${why}`);
    if (code === null) errors.push('timed out');
    // Exit 2 reports a violation, which the traces describe.
    else if (code !== 0 && code !== 2 && !errors.length) errors.push(`exit ${String(code)}`);
    results.push({ ...result, exercised: [...result.exercised], errors });
    process.stdout.write(
      `${name}: ${String(result.states)} states in ${String(runs.length)} runs\n`
    );
    for (const error of errors) process.stdout.write(`  ${error}, see ${log}\n`);
    for (const { rule, state, trace } of violations) {
      process.stdout.write(`  ${rule} broken at state ${String(state)} of ${trace}\n`);
    }
  }
  return results;
}

async function replay({ trace, times, out, signal }, { executable, env, address }) {
  let scenario = '';
  const original = new Map();
  await readTrace(executable, trace, (line) => {
    const totals = { states: 0, violations: original, exercised: new Set() };
    const { metadata } = JSON.parse(line);
    // The time limit can also stop a run before its first state.
    if (metadata) scenario ||= new URL(metadata.state.url).searchParams.get('scenario') ?? '';
    readState(totals, line);
  });
  const rules = [...original.keys()];
  if (!rules.length) throw new Error(`No rule is broken in ${trace}`);
  let reproduced = 0;
  for (let attempt = 1; attempt <= times && !signal.aborted; attempt += 1) {
    const result = path.join(out, `replay-${String(attempt)}.bin`);
    await runOwned(
      executable,
      [
        'browser',
        'test',
        ...BROWSER_OPTIONS,
        '--reproduce',
        trace,
        '--output-path',
        result,
        address(scenario),
        SPECIFICATION,
      ],
      { log: `${result}.log`, env, seconds: RUN_SECONDS * 3 + GRACE_SECONDS, signal }
    );
    if (signal.aborted) break;
    const totals = { states: 0, violations: new Map(), exercised: new Set() };
    await readTrace(executable, result, (line) => readState(totals, line));
    const again = rules.some((rule) => totals.violations.has(rule));
    if (again) reproduced += 1;
    process.stdout.write(`replay ${String(attempt)}: ${again ? 'reproduced' : 'not reproduced'}\n`);
  }
  return `${rules.join(', ')}: reproduced in ${String(reproduced)} of ${String(times)} replays`;
}

const USAGE = `Usage:
  ai-explore.mjs run [--scenarios blank,todo-queue] [--seconds 60] [--out <new directory>]
  ai-explore.mjs replay <trace.bin> [--times 5] [--out <new directory>]`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      scenarios: { type: 'string', default: SCENARIOS.join(',') },
      seconds: { type: 'string', default: '60' },
      times: { type: 'string', default: '5' },
      out: { type: 'string' },
    },
  });
  const [command, trace] = positionals;
  const seconds = Number(values.seconds);
  const times = Number(values.times);
  const valid = command === 'run' ? !trace : command === 'replay' && trace;
  if (!valid || !(seconds >= 1) || !(Number.isInteger(times) && times >= 1)) throw new Error(USAGE);
  const scenarios = values.scenarios.split(',');
  requireScenarios(scenarios, await readFile(path.join(root, 'e2e/harness/main.ts'), 'utf8'));
  const platform = `${process.platform}-${process.arch}`;
  if (!Object.hasOwn(BOMBADIL_BUILDS, platform)) {
    process.stdout.write(`BLOCKED Bombadil ${BOMBADIL_VERSION} has no build for ${platform}\n`);
    return;
  }

  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const out = path.resolve(values.out ?? path.join(root, `artifacts/ai-fuzzy/explore-${stamp}`));
  await mkdir(path.dirname(out), { recursive: true });
  await mkdir(out);

  const interrupted = new AbortController();
  for (const name of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
    process.once(name, () => interrupted.abort(128 + constants.signals[name]));
  }
  const { signal } = interrupted;
  // Bombadil leaves its browser profile behind when it is stopped.
  const temporary = await mkdtemp(path.join(tmpdir(), 'varro-explore-'));
  try {
    const executable = await bombadil();
    const harness = await serveHarness(temporary);
    const env = { ...process.env, CHROME: await chromeLauncher(temporary), TMPDIR: temporary };
    const context = { executable, env, address: harness.address };
    try {
      if (command === 'replay') {
        const line = await replay({ trace: path.resolve(trace), times, out, signal }, context);
        if (!signal.aborted) process.stdout.write(`${line}\n`);
        return;
      }
      const results = await explore({ scenarios, seconds, out, signal }, context);
      if (signal.aborted) return;
      const { result, unexercised, line } = summarize(results);
      const summary = path.join(out, 'summary.json');
      const details = {
        result,
        bombadil: BOMBADIL_VERSION,
        seconds,
        unexercised,
        scenarios: results,
      };
      await writeFile(summary, `${JSON.stringify(details, null, 2)}\n`);
      process.stdout.write(`Summary: ${summary}\n${line}\n`);
      if (result === 'FAIL') process.exitCode = 1;
    } finally {
      harness.close();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
    if (signal.aborted) process.exitCode = Number(signal.reason);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
