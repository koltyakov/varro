import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, resolveConfig } from 'vite';

import { e2eHarness } from './e2e-harness.mjs';

const PAGE = 'e2e/harness/index.html';

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'varro-e2e-harness-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'e2e/harness'), { recursive: true });
  await writeFile(path.join(root, PAGE), '<p>source</p>');
  return root;
}

const bundle = async () =>
  new Map([
    [`/${PAGE}`, '<p>bundle</p>'],
    ['/__harness/app-1.js', 'export {};'],
    ['/__harness/empty-1.css', ''],
    ['/private.txt', 'outside the served paths'],
  ]);

function start(root, build) {
  return createServer({
    configFile: false,
    root,
    mode: 'e2e',
    logLevel: 'silent',
    cacheDir: path.join(root, 'cache'),
    plugins: [e2eHarness({ build })],
    server: { host: '127.0.0.1', port: 0, ws: false, watch: null },
  });
}

test('serves the bundled page, and the source page on request', async (t) => {
  const server = await start(await temporaryRoot(t), bundle);
  t.after(() => server.close());
  await server.listen();
  const url = `http://127.0.0.1:${server.httpServer.address().port}`;

  const page = await fetch(`${url}/${PAGE}?scenario=blank`);
  assert.equal(await page.text(), '<p>bundle</p>');
  assert.equal(page.headers.get('content-type'), 'text/html');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const source = await fetch(`${url}/${PAGE}?scenario=blank&unbundled=1`);
  assert.match(await source.text(), /<p>source<\/p>/);

  const script = await fetch(`${url}/__harness/app-1.js`);
  assert.equal(await script.text(), 'export {};');
  assert.equal(script.headers.get('content-type'), 'text/javascript');
  assert.equal((await fetch(`${url}/__harness/empty-1.css`)).status, 200);
  // Vite answers unknown paths with a page, which would hide a missing script.
  assert.equal((await fetch(`${url}/__harness/gone.js`)).status, 404);
  assert.doesNotMatch(await (await fetch(`${url}/private.txt`)).text(), /outside the served/);
});

test('builds before the server can answer, and a failed build stops it', async (t) => {
  const root = await temporaryRoot(t);
  let finish;
  const held = new Promise((resolve) => {
    finish = resolve;
  });
  let created = false;
  const starting = start(root, async () => {
    await held;
    return bundle();
  }).then((server) => {
    created = true;
    return server;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(created, false);
  finish();
  await (await starting).close();
  assert.equal(created, true);

  await assert.rejects(
    start(root, () => Promise.reject(new Error('broken harness'))),
    /broken harness/
  );
});

test('the Vite config bundles the harness only for E2E servers', async () => {
  const configFile = fileURLToPath(new URL('../vite.config.mts', import.meta.url));
  const bundles = async (command, mode) => {
    const config = await resolveConfig({ configFile, mode, logLevel: 'silent' }, command);
    return config.plugins.some((plugin) => plugin.name === 'varro-e2e-harness');
  };
  assert.equal(await bundles('serve', 'e2e'), true);
  assert.equal(await bundles('serve', 'development'), false);
  // The harness build loads this config too, and must not start another build.
  assert.equal(await bundles('build', 'e2e'), false);
});
