import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { processSnapshot } from './process-tree.mjs';
import { needsLock, runE2E } from './run-e2e.mjs';
import { acquireLock } from './run-e2e-lock.mjs';
import { checkoutVite } from './run-e2e-port.mjs';

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL('..', import.meta.url));
const runner = new URL('run-e2e.mjs', import.meta.url).href;

async function temporaryLock(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'varro-e2e-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'run.lock');
}

test('checkout lock reports the live PID, start time and stop instructions', async (t) => {
  const lock = await temporaryLock(t);
  const release = await acquireLock(lock);
  try {
    await assert.rejects(
      acquireLock(lock),
      new RegExp(`PID ${String(process.pid)}.*started.*stop`, 'i')
    );
  } finally {
    release();
  }
  assert.equal(existsSync(lock), false);
});

test('checkout lock recovers after owner death or PID reuse', async (t) => {
  const lock = await temporaryLock(t);
  await exec(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { acquireLock } from ${JSON.stringify(new URL('run-e2e-lock.mjs', import.meta.url).href)};
    await acquireLock(${JSON.stringify(lock)});
  `,
    ],
    { timeout: 8000 }
  );
  assert.ok(existsSync(lock));
  const release = await acquireLock(lock);
  const replacement = await acquireLock(lock, async () => [{ pid: process.pid, start: 1 }]);
  release();
  assert.ok(existsSync(lock));
  replacement();
  assert.equal(existsSync(lock), false);
});

test('only discovery, CI shards, playback and explicit opt-out bypass the checkout lock', () => {
  assert.ok(needsLock([], { VARRO_E2E_PORT: '4184' }));
  assert.ok(needsLock(['--shard=2/4'], {}));
  assert.ok(!needsLock(['--shard', '2/4'], { CI: 'true' }));
  assert.ok(!needsLock(['--list'], {}));
  assert.ok(!needsLock([], { VARRO_E2E_MODE: 'playback' }));
  assert.ok(!needsLock([], { VARRO_E2E_ALLOW_CONCURRENT: '1' }));
});

test('normal and failed child exits release the lock', async (t) => {
  const lockPath = await temporaryLock(t);
  for (const code of [0, 3]) {
    const command = ['-e', `process.exitCode = ${String(code)}`];
    assert.equal(await runE2E([], { lockPath, command }), code);
    assert.equal(existsSync(lockPath), false);
  }
});

test('identifies a Vite listener in the same checkout and leaves it running', async (t) => {
  const checkout = await realpath(path.dirname(await temporaryLock(t)));
  const listener = spawn(
    process.execPath,
    [
      '-e',
      `
    const server = require('node:net').createServer();
    server.listen(0, '127.0.0.1', () => console.log(String(server.address().port)));
    process.stdin.resume().on('end', () => server.close());
    setTimeout(() => process.exit(1), 12000).unref();
  `,
      path.join(checkout, 'node_modules/vite/bin/vite.js'),
    ],
    {
      cwd: checkout,
      stdio: ['pipe', 'pipe', 'inherit'],
    }
  );
  const closed = once(listener, 'close');
  try {
    const [line] = await once(listener.stdout, 'data', { signal: AbortSignal.timeout(3000) });
    const port = Number(line);
    assert.equal(await checkoutVite(checkout, port), listener.pid);
    assert.equal(await checkoutVite(cwd, port), undefined);
    assert.equal(listener.exitCode, null);
  } finally {
    listener.stdin.end();
    await closed;
  }
});

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(
    `${signal} stops the detached child tree and releases the lock`,
    { skip: process.platform === 'win32' },
    async (t) => {
      const lockPath = await temporaryLock(t);
      // Node colors logged numbers when the test runner sets FORCE_COLOR in a terminal.
      const sleeper = 'console.log(String(process.pid)); setTimeout(() => {}, 10000)';
      const command = [
        '-e',
        `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], {
      detached: true, stdio: 'inherit'
    });
    setTimeout(() => {}, 10000);
  `,
      ];
      const wrapper = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
    import { runE2E } from ${JSON.stringify(runner)};
    process.exitCode = await runE2E([], ${JSON.stringify({ lockPath, command })});
  `,
        ],
        {
          stdio: ['ignore', 'pipe', 'inherit'],
          // Exercise the lock even when the outer suite allows parallel browser runs.
          env: { ...process.env, VARRO_E2E_ALLOW_CONCURRENT: '0', VARRO_E2E_MODE: '' },
        }
      );
      const closed = once(wrapper, 'close');
      try {
        const [line] = await once(wrapper.stdout, 'data', { signal: AbortSignal.timeout(5000) });
        assert.ok(existsSync(lockPath));
        wrapper.kill(signal);
        const [code] = await once(wrapper, 'close', { signal: AbortSignal.timeout(5000) });
        assert.notEqual(code, 0);
        assert.equal(existsSync(lockPath), false);
        const pid = Number(line);
        assert.ok(pid > 1);
        assert.ok(!(await processSnapshot()).some((row) => row.pid === pid && !row.zombie));
      } finally {
        if (wrapper.exitCode === null && !wrapper.signalCode) wrapper.kill('SIGTERM');
        await closed;
      }
    }
  );
}

async function occupyDefaultPort(t) {
  const occupied = createServer();
  try {
    occupied.listen(4174, '127.0.0.1');
    await once(occupied, 'listening');
    t.after(
      () =>
        new Promise((resolve, reject) =>
          occupied.close((error) => (error ? reject(error) : resolve()))
        )
    );
  } catch (error) {
    // An existing development server also reproduces the collision.
    if (error.code !== 'EADDRINUSE') throw error;
  }
}

// Each --list invocation loads a full Playwright project. Give each pair its
// own test deadline so startup time doesn't accumulate across all eight runs.
for (const mode of ['', 'raster', 'diagnostics', 'playback']) {
  test(`E2E startup with occupied default and explicit ports: ${mode || 'standard'}`, async (t) => {
    await occupyDefaultPort(t);
    for (const explicitPort of [undefined, '4174']) {
      const env = {
        ...process.env,
        VARRO_E2E_MODE: mode,
        VARRO_PLAYBACK_ID: '92',
        VARRO_PLAYBACK_FILE: 'nonexistent-playback-capture.json',
      };
      delete env.VARRO_E2E_PORT;
      if (explicitPort !== undefined) env.VARRO_E2E_PORT = explicitPort;
      const { stdout, stderr } = await exec(
        process.execPath,
        ['scripts/run-e2e.mjs', '--list', '--reporter=json'],
        {
          cwd,
          env,
          timeout: 30_000,
          maxBuffer: 10 * 1024 * 1024,
        }
      );
      const report = JSON.parse(stdout);
      const server = [report.config.webServer].flat()[0];
      const baseURL = new URL(server.url).origin;
      assert.equal(server.url, `${baseURL}/e2e/harness/index.html`);
      assert.equal(server.reuseExistingServer, mode === 'playback');
      if (explicitPort !== undefined || mode === 'playback') {
        assert.equal(baseURL, 'http://127.0.0.1:4174');
        assert.doesNotMatch(stderr, /is occupied/);
      } else {
        assert.notEqual(new URL(baseURL).port, '4174');
        assert.match(server.command, new RegExp(`--port ${new URL(baseURL).port} --strictPort$`));
        assert.match(stderr, /E2E port 4174 is occupied; using \d+\./);
      }
      assert.ok(report.suites.length > 0);
      const titles = [];
      const collectTitles = (suite) => {
        for (const spec of suite.specs ?? []) titles.push(spec.title);
        for (const child of suite.suites ?? []) collectTitles(child);
      };
      for (const suite of report.suites) collectTitles(suite);
      assert.equal(titles.includes('reported short transcript geometry'), mode === 'diagnostics');
      assert.equal(
        titles.includes('static native wheel raster diagnostic'),
        mode === 'raster' || mode === 'diagnostics'
      );
      assert.equal(
        titles.includes(
          'slowly scrolls a cold large session through every history page without jumps'
        ),
        mode === ''
      );
      if (mode === 'diagnostics') {
        assert.equal(report.config.workers, 1);
        assert.equal(report.config.projects[0].retries, 0);
        assert.match(
          report.config.outputDir ?? report.config.projects[0].outputDir,
          /playwright-diagnostics$/
        );
      }
    }
  });
}
