import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  formatResults,
  nextAction,
  parsePlan,
  readRunStatus,
  runEvents,
  runPlan,
  watchSources,
} from './ai-run.mjs';
import { processSnapshot } from './process-tree.mjs';

const cli = fileURLToPath(new URL('ai-run.mjs', import.meta.url));
const script = (code) => ['node', '-e', code];
const HANG = 'setTimeout(() => {}, 15000)';
const seconds = (value) => value / 60;
let root;
let attempt = 0;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'varro-ai-run-'));
});
after(() => rm(root, { recursive: true, force: true }));

async function run(plan, options = {}) {
  const out = path.join(root, `run-${String(++attempt)}`);
  const lines = [];
  const status = await runPlan({
    plan: parsePlan(plan),
    out,
    tickMs: 25,
    print: (line) => lines.push(line),
    ...options,
  });
  return { out, lines, status, step: (id) => status.steps.find((item) => item.id === id) };
}

async function assertStopped(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  const processInfo = (await processSnapshot()).find((row) => row.pid === pid);
  assert.ok(!processInfo || processInfo.zombie, `process ${String(pid)} is still running`);
}

test('reaps a step that prints its result but never exits, then runs the next step', async () => {
  const { status, step } = await run({
    steps: [
      {
        id: 'leaky',
        command: script(
          `console.log(String(process.pid)); console.log('done 27 pass 1 fail'); ${HANG}`
        ),
        doneMarker: '^done \\d+ pass',
        lingerSeconds: 0.2,
      },
      { id: 'after', command: script('') },
    ],
  });
  assert.equal(step('leaky').state, 'lingered');
  assert.equal(step('leaky').lastLine, 'done 27 pass 1 fail');
  assert.equal(step('after').state, 'passed');
  assert.equal(status.state, 'finished');
  await assertStopped(Number.parseInt(await readFile(step('leaky').log, 'utf8'), 10));
});

test('a timeout kills the whole process tree and independent steps continue', async () => {
  const { step } = await run({
    steps: [
      {
        id: 'stuck',
        command: script(
          `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(HANG)}], { detached: true, stdio: 'ignore' }); console.log(String(c.pid)); ${HANG}`
        ),
        timeoutMinutes: seconds(1.5),
      },
      { id: 'dependent', command: script(''), needs: ['stuck'] },
      { id: 'independent', command: script('') },
    ],
  });
  assert.equal(step('stuck').state, 'timeout');
  assert.match(step('stuck').reason, /exceeded 2s, last output/);
  assert.equal(step('dependent').state, 'skipped');
  assert.equal(step('dependent').reason, 'needs stuck');
  assert.equal(step('independent').state, 'passed');
  await assertStopped(Number.parseInt(await readFile(step('stuck').log, 'utf8'), 10));
});

test('cleans up a detached grandchild even when the direct child exits between ticks', async () => {
  for (const code of [0, 3]) {
    const flag = path.join(root, `sleep-${String(code)}`);
    await writeFile(flag, '');
    const sleeper = `
      const fs = require('node:fs');
      const flag = ${JSON.stringify(flag)};
      fs.watchFile(flag, { interval: 100 }, () => process.exit());
      if (!fs.existsSync(flag)) process.exit();
      setTimeout(() => process.exit(), 12000);
    `;
    try {
      const { step } = await run({
        steps: [
          {
            id: 'quick',
            command: script(`
              const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], { detached: true, stdio: 'ignore' });
              console.log(child.pid);
              child.unref();
              process.exitCode = ${String(code)};
            `),
          },
        ],
      });
      const result = step('quick');
      assert.equal(result.state, code ? 'failed' : 'passed');
      assert.equal(result.cleanupError, undefined);
      await assertStopped(Number(result.lastLine));
    } finally {
      await rm(flag, { force: true });
    }
  }
});

test('an exhausted run budget skips remaining work but still cleans up', async () => {
  const { step } = await run({
    budgetMinutes: seconds(0.5),
    steps: [
      { id: 'long', command: script(HANG) },
      { id: 'later', command: script('') },
      { id: 'cleanup', command: script(''), always: true },
    ],
  });
  assert.equal(step('long').state, 'timeout');
  assert.equal(step('long').reason, 'run budget exhausted');
  assert.equal(step('later').reason, 'run budget exhausted');
  assert.equal(step('cleanup').state, 'passed');
});

test('reports nonzero exits and missing executables without stopping the run', async () => {
  const { step } = await run({
    steps: [
      { id: 'bad', command: script('console.error("boom"); process.exitCode = 3') },
      { id: 'missing', command: [path.join(os.tmpdir(), 'varro-no-such-command')] },
      { id: 'good', command: script('') },
    ],
  });
  assert.equal(step('bad').reason, 'exit 3');
  assert.equal(step('bad').lastLine, 'boom');
  assert.equal(step('missing').state, 'failed');
  assert.match(step('missing').reason, /ENOENT/);
  assert.equal(step('good').state, 'passed');
});

test('prints progress while a quiet step is still running', async () => {
  // Process snapshots can take seconds on Windows, so end the step on the line, not on a timer.
  const reported = new AbortController();
  await run(
    {
      quietMinutes: seconds(0.2),
      steps: [{ id: 'silent', command: script(HANG) }],
    },
    {
      progressMs: 100,
      signal: reported.signal,
      print: (line) => {
        if (/RUNNING 0\/1 .*silent .*QUIET/.test(line)) reported.abort();
      },
    }
  );
  assert.ok(reported.signal.aborted);
});

test('skip and stop requests end the current step', async () => {
  const out = path.join(root, 'requests');
  const finished = runPlan({
    plan: parsePlan({
      steps: [
        { id: 'one', command: script(HANG) },
        { id: 'two', command: script(HANG) },
        { id: 'three', command: script('') },
        { id: 'cleanup', command: script(''), always: true },
      ],
    }),
    out,
    tickMs: 25,
    print: () => {},
  });
  const waitFor = async (id) => {
    // Stopping the previous step takes several process snapshots, which are slow on Windows.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const status = await readRunStatus(out).catch(() => null);
      if (status?.steps.find((step) => step.id === id).state === 'running') return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`${id} never started`);
  };
  const request = (...args) => promisify(execFile)(process.execPath, [cli, ...args, '--out', out]);
  await waitFor('one');
  await request('skip', '--step', 'one');
  await waitFor('two');
  await request('stop');
  const status = await finished;
  assert.equal(status.state, 'stopped');
  assert.deepEqual(
    status.steps.map((step) => [step.state, step.reason]),
    [
      ['skipped', 'skip requested'],
      ['skipped', 'stop requested'],
      ['skipped', 'stop requested'],
      ['passed', undefined],
    ]
  );
});

test('a lingering result does not satisfy a dependent step', async () => {
  const { step } = await run({
    steps: [
      {
        id: 'probe',
        command: script(
          `console.log('done 1 pass 1 fail'); process.stdout.write('x'.repeat(200_000)); ${HANG}`
        ),
        doneMarker: '^done \\d+ pass',
        lingerSeconds: 0.1,
      },
      { id: 'dependent', command: script(''), needs: ['probe'] },
    ],
  });
  assert.equal(step('probe').state, 'lingered');
  assert.equal(step('dependent').state, 'skipped');
});

test('an interrupted run still cleans up, and a second interrupt ends cleanup', async () => {
  for (const twice of [false, true]) {
    const interrupted = new AbortController();
    const aborted = new AbortController();
    const print = (line) => {
      if (line.includes('START work')) interrupted.abort();
      if (twice && line.includes('START cleanup')) aborted.abort();
    };
    const { status, step } = await run(
      {
        steps: [
          { id: 'work', command: script(HANG) },
          { id: 'later', command: script('') },
          // On Windows the first process snapshot can outlast a short cleanup command.
          { id: 'cleanup', command: script(twice ? HANG : ''), always: true },
        ],
      },
      { signal: interrupted.signal, abort: aborted.signal, print }
    );
    assert.equal(status.state, 'stopped');
    assert.equal(step('work').state, 'skipped');
    assert.equal(step('later').reason, 'runner interrupted');
    assert.equal(step('cleanup').state, twice ? 'skipped' : 'passed');
    if (twice) assert.equal(step('cleanup').reason, 'runner interrupted');
    assert.equal(step('cleanup').cleanupError, undefined);
  }
});

test('a runner error stops the active step before the next one starts', async () => {
  let failed = false;
  let pid;
  const { step } = await run(
    {
      steps: [
        { id: 'first', command: script(`console.log(String(process.pid)); ${HANG}`) },
        { id: 'second', command: script('') },
      ],
    },
    {
      progressMs: 300,
      print: (line) => {
        if (!failed && line.includes('RUNNING')) {
          failed = true;
          pid = Number(line.split(' ').at(-1));
          throw new Error('disk full');
        }
      },
    }
  );
  assert.equal(step('first').reason, 'runner error: disk full');
  assert.equal(step('second').state, 'passed');
  await assertStopped(pid);
});

test('a verification error is not reported as a confirmed survivor', async () => {
  const { status, step } = await run(
    { steps: [{ id: 'stuck', command: script(HANG), timeoutMinutes: seconds(0.2) }] },
    {
      killTree: async (tree) => {
        await tree.stop();
        throw new Error('inventory unavailable');
      },
    }
  );
  assert.equal(step('stuck').cleanupError, 'inventory unavailable');
  const events = runEvents([{ name: 'x', status }]).join('\n');
  assert.match(events, /inventory unavailable/);
  assert.doesNotMatch(events, /left a process behind/);
});

test('a step that cannot be stopped ends ordinary work but not cleanup', async () => {
  const { status, step } = await run(
    {
      steps: [
        { id: 'stuck', command: script(HANG), timeoutMinutes: seconds(0.2) },
        { id: 'next', command: script('') },
        { id: 'cleanup', command: script(''), always: true },
      ],
    },
    {
      killTree: async (tree) => {
        try {
          await tree.stop(() => {
            throw new Error('kill EPERM');
          });
        } finally {
          await tree.stop();
        }
      },
    }
  );
  assert.match(step('stuck').cleanupError, /EPERM/);
  assert.match(runEvents([{ name: 'x', status }]).join('\n'), /left a process behind.*EPERM/);
  assert.equal(step('next').reason, 'stuck could not be stopped');
  assert.equal(step('cleanup').state, 'passed');
  assert.equal(status.state, 'stopped');
});

test('an exhausted cleanup allowance does not start further cleanup', async () => {
  const { status, step } = await run({
    cleanupMinutes: seconds(0.3),
    steps: [
      { id: 'first', command: script(HANG), always: true },
      { id: 'second', command: script(''), always: true },
    ],
  });
  assert.equal(step('first').reason, 'cleanup allowance exhausted');
  assert.equal(step('second').state, 'skipped');
  assert.ok(
    runEvents([{ name: 'x', status }]).includes(
      'x: second did not run, cleanup allowance exhausted'
    )
  );
});

test('time asleep does not use up a step or the run', async () => {
  const { status, step, lines } = await run(
    {
      budgetMinutes: seconds(0.6),
      steps: [{ id: 'work', command: script('setTimeout(() => {}, 1000)') }],
    },
    // Every tick looks like a wake-up, so no active time passes.
    { suspendGapMs: 1 }
  );
  assert.equal(step('work').state, 'passed');
  assert.ok(status.asleepMs > 600);
  assert.ok(lines.some((line) => line.includes('RESUMED')));
});

test('refuses to reuse an output directory', async () => {
  const { out } = await run({ steps: [{ id: 'a', command: script('') }] });
  await assert.rejects(
    runPlan({ plan: parsePlan({ steps: [{ id: 'a', command: script('') }] }), out }),
    /already exists/
  );
});

test('rejects invalid plans before starting anything', () => {
  assert.throws(() => parsePlan({ steps: [] }), /non-empty/);
  assert.throws(() => parsePlan({ steps: [{ id: '../a', command: ['x'] }] }), /needs an id/);
  assert.throws(() => parsePlan({ steps: [{ id: 'a', command: 'npm test' }] }), /array/);
  assert.throws(
    () => parsePlan({ steps: [{ id: 'a', command: ['x'], needs: ['b'] }] }),
    /listed before/
  );
  assert.throws(
    () =>
      parsePlan({
        steps: [
          { id: 'a', command: ['x'] },
          { id: 'A', command: ['x'] },
        ],
      }),
    /duplicated/
  );
  assert.throws(
    () => parsePlan({ steps: [{ id: 'a', command: ['x'], timeoutMinutes: 0 }] }),
    /positive/
  );
});

test('a partial rerun keeps cleanup and prerequisites that it also runs', () => {
  const plan = {
    steps: [
      { id: 'setup', command: ['x'] },
      { id: 'case', command: ['x'], needs: ['setup'] },
      { id: 'other', command: ['x'] },
      { id: 'cleanup', command: ['x'], always: true },
    ],
  };
  const chosen = (only) => parsePlan(plan, only).steps.map(({ id, needs }) => [id, ...needs]);
  assert.deepEqual(chosen(['case']), [['case'], ['cleanup']]);
  assert.deepEqual(chosen(['setup', 'case']), [['setup'], ['case', 'setup'], ['cleanup']]);
  assert.throws(() => parsePlan(plan, ['typo']), /Unknown step/);
});

const remote = (name, status) => ({
  name,
  command: [
    process.execPath,
    '-e',
    `process.stdout.write(${JSON.stringify(JSON.stringify({ exitCode: 0, stdout: JSON.stringify(status) }))})`,
  ],
});
const fakeStatus = (overrides = {}) => ({
  state: 'running',
  alive: true,
  now: 1_000_000,
  updatedAt: 999_000,
  startedAt: 0,
  budgetMs: 5_400_000,
  steps: [{ id: 'a', state: 'running', elapsedMs: 100_000, limitMs: 600_000, silentMs: 10_000 }],
  ...overrides,
});

test('one finished host is reported while another is still running', async () => {
  const sources = [
    remote('slow', fakeStatus()),
    remote('fast', fakeStatus({ state: 'finished', steps: [{ id: 'a', state: 'passed' }] })),
  ];
  const watched = await watchSources({ sources, waitMs: 60_000, pollMs: 10 });
  assert.equal(watched.settled, false);
  assert.deepEqual(watched.fresh, ['fast: run finished']);
  assert.match(formatResults(watched.results), /slow: RUNNING 0\/1/);

  // The same news must not make the next watch return at once.
  const again = await watchSources({ sources, waitMs: 300, pollMs: 100, seen: watched.events });
  assert.deepEqual(again.fresh, []);
});

test('surfaces dead runners, stale heartbeats, and unreachable hosts', async () => {
  const dead = { name: 'x', status: fakeStatus({ alive: false }) };
  assert.deepEqual(runEvents([dead]), ['x: runner died']);
  const stale = { name: 'x', status: fakeStatus({ updatedAt: 800_000 }) };
  assert.deepEqual(runEvents([stale]), ['x: heartbeat stale']);
  const watched = await watchSources({
    sources: [{ name: 'gone', command: [process.execPath, '-e', 'process.exit(1)'] }],
    waitMs: 60_000,
    pollMs: 10,
  });
  assert.deepEqual(watched.fresh, ['gone: unreachable']);
});

test('the watch command reports a runner that was killed', async () => {
  const out = path.join(root, 'killed');
  const plan = path.join(root, 'killed.json');
  await writeFile(plan, JSON.stringify({ steps: [{ id: 'a', command: script('') }] }));
  await promisify(execFile)(process.execPath, [cli, 'run', '--plan', plan, '--out', out]);
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.once('exit', resolve));
  const statusPath = path.join(out, 'status.json');
  const status = JSON.parse(await readFile(statusPath, 'utf8'));
  await writeFile(statusPath, JSON.stringify({ ...status, state: 'running', pid: child.pid }));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'watch', '--out', out]);
  assert.match(stdout, /RUNNER DIED/);
});

test('a source without a status asks for a direct check instead of another watch', async () => {
  const sources = [{ name: 'gone', out: path.join(root, 'nowhere') }];
  const watched = await watchSources({ sources, waitMs: 60_000, pollMs: 10 });
  assert.match(nextAction(watched), /no current status from gone/);
  // Still true once the news itself is old.
  assert.match(nextAction({ ...watched, fresh: [] }), /no current status from gone/);
});
