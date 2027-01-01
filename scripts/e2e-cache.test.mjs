import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer, resolveConfig } from 'vite';

import { e2eCacheExpiry, pruneE2ECaches } from './e2e-cache.mjs';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function temporaryRoot(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'varro-e2e-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, '.vite-e2e');
}

async function age(directory, ageMs) {
  const time = new Date(Date.now() - ageMs);
  await utimes(directory, time, time);
}

async function addCache(root, name, ageMs) {
  const cache = path.join(root, name);
  await mkdir(path.join(cache, 'deps'), { recursive: true });
  await writeFile(path.join(cache, 'deps/_metadata.json'), '{}');
  await age(cache, ageMs);
  return cache;
}

async function waitFor(condition) {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for the E2E cache');
    await delay(10);
  }
}

test('removes only cache directories idle for seven days', async (t) => {
  const root = await temporaryRoot(t);
  await addCache(root, '50001', 8 * DAY);
  await addCache(root, 'old-preview', 30 * DAY);
  await addCache(root, '50002', 6 * DAY);
  await addCache(root, '4174', 0);
  await writeFile(path.join(root, 'notes.txt'), '');
  await age(path.join(root, 'notes.txt'), 30 * DAY);

  await pruneE2ECaches(root);

  assert.deepEqual((await readdir(root)).toSorted(), ['4174', '50002', 'notes.txt']);
});

test('finishes a removal that an earlier server left behind', async (t) => {
  const root = await temporaryRoot(t);
  await addCache(root, 'expired-123-50001', 0);
  await addCache(root, '50001', 0);
  await pruneE2ECaches(root);
  assert.deepEqual(await readdir(root), ['50001']);
});

test('tolerates a missing root and concurrent sweeps', async (t) => {
  const root = await temporaryRoot(t);
  await pruneE2ECaches(root);
  await Promise.all(
    Array.from({ length: 20 }, (_, index) => addCache(root, String(50_000 + index), 8 * DAY))
  );
  await Promise.all([pruneE2ECaches(root), pruneE2ECaches(root), pruneE2ECaches(root)]);
  assert.deepEqual(await readdir(root), []);
});

test('leaves symlinked caches and their targets alone', async (t) => {
  const root = await temporaryRoot(t);
  await mkdir(root, { recursive: true });
  const target = await addCache(path.dirname(root), 'elsewhere', 30 * DAY);
  await symlink(target, path.join(root, '50001'), 'junction');
  await pruneE2ECaches(root);
  assert.deepEqual(await readdir(root), ['50001']);
  assert.ok(existsSync(path.join(target, 'deps/_metadata.json')));
});

test('an E2E server keeps its own old cache and expires the others', async (t) => {
  const root = await temporaryRoot(t);
  const own = await addCache(root, 'playback-runner', 30 * DAY);
  const idle = await addCache(root, '50001', 30 * DAY);
  const start = async (mode) => {
    const server = await createServer({
      configFile: false,
      root: path.dirname(root),
      mode,
      logLevel: 'silent',
      cacheDir: path.join(own, '0'),
      plugins: [e2eCacheExpiry(root)],
      server: { host: '127.0.0.1', port: 0, ws: false, watch: null },
    });
    t.after(() => server.close());
  };

  await start('development');
  assert.ok(Date.now() - (await stat(own)).mtimeMs > 29 * DAY);
  assert.ok(existsSync(idle));

  await start('e2e');
  await waitFor(() => !existsSync(idle));
  assert.ok(existsSync(path.join(own, 'deps/_metadata.json')));
  assert.ok(Date.now() - (await stat(own)).mtimeMs < DAY);
});

test('a running server keeps marking its cache as used until it closes', async (t) => {
  const root = await temporaryRoot(t);
  const own = await addCache(root, '50001', 0);
  const httpServer = new EventEmitter();
  t.mock.timers.enable({ apis: ['setInterval'] });
  await e2eCacheExpiry(root).configureServer({ config: { cacheDir: own }, httpServer });

  // Stay under the limit so the startup sweep cannot remove the cache mid-test.
  await age(own, 6 * DAY);
  t.mock.timers.tick(HOUR);
  await waitFor(async () => Date.now() - (await stat(own)).mtimeMs < DAY);

  httpServer.emit('close');
  await age(own, 6 * DAY);
  t.mock.timers.tick(2 * HOUR);
  await delay(50);
  assert.ok(Date.now() - (await stat(own)).mtimeMs > 5 * DAY);
});

test('the Vite config expires caches only for E2E servers', async () => {
  const configFile = fileURLToPath(new URL('../vite.config.mts', import.meta.url));
  const expires = async (command, mode) => {
    const config = await resolveConfig({ configFile, mode, logLevel: 'silent' }, command);
    return config.plugins.some((plugin) => plugin.name === 'varro-e2e-cache-expiry');
  };
  assert.equal(await expires('serve', 'e2e'), true);
  assert.equal(await expires('serve', 'development'), false);
  assert.equal(await expires('build', 'e2e'), false);
});
