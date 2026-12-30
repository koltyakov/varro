// @ts-check
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { constants } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { ProcessTree, SAMPLE_MS, processMarker } from './process-tree.mjs';
import { acquireLock } from './run-e2e-lock.mjs';
import { checkoutVite } from './run-e2e-port.mjs';

const checkout = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('run-e2e-cli.mjs', import.meta.url));

/** @param {string[]} args @param {NodeJS.ProcessEnv} env */
export function needsLock(args, env) {
  if (env.VARRO_E2E_ALLOW_CONCURRENT === '1' || env.VARRO_E2E_MODE === 'playback') return false;
  if (args.includes('--list')) return false;
  return !(env.CI && args.some((arg) => arg === '--shard' || arg.startsWith('--shard=')));
}

/** @param {number} port @returns {Promise<number>} */
function availablePort(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node can return a pipe name instead of a TCP address.
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not select an E2E server port'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function selectPort() {
  const port = process.env.VARRO_E2E_PORT;
  if (process.env.VARRO_E2E_MODE === 'playback' || (port && port !== '4174')) return port;
  try {
    return String(await availablePort(4174));
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EADDRINUSE') {
      throw error;
    }
    const pid = await checkoutVite(checkout, 4174);
    if (pid) {
      process.stderr.write(
        `Vite from this checkout (PID ${String(pid)}) holds port 4174 and may be orphaned. Verify its owner before stopping it.\n`
      );
    }
    if (port) return port;
    const alternative = await availablePort(0);
    process.stderr.write(`E2E port 4174 is occupied; using ${String(alternative)}.\n`);
    return String(alternative);
  }
}

/**
 * @param {string[]} args
 * @param {{ lockPath?: string, command?: string[] }} options
 */
export async function runE2E(
  args,
  { lockPath = path.join(checkout, 'tmp/e2e.lock'), command } = {}
) {
  const done = new AbortController();
  const signals = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);
  /** @param {NodeJS.Signals} name */
  const interrupt = (name) => done.abort(128 + constants.signals[name]);
  for (const name of signals) process.on(name, interrupt);
  let release;
  try {
    if (needsLock(args, process.env)) release = await acquireLock(lockPath);
    const env = { ...process.env };
    if (!command) {
      const port = await selectPort();
      if (port) env.VARRO_E2E_PORT = port;
    }
    if (done.signal.aborted) return Number(done.signal.reason);
    const marker = processMarker();
    const startedAt = Date.now();
    const child = spawn(process.execPath, command ?? [cli, ...args], {
      stdio: 'inherit',
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: { ...env, [marker]: '1' },
    });
    child.once('exit', (code) => done.abort(code ?? 1));
    child.once('error', (error) => done.abort(error));
    const tree = child.pid && new ProcessTree(child.pid, { marker, startedAt });
    try {
      while (!done.signal.aborted) {
        if (tree) await tree.sample();
        try {
          await delay(SAMPLE_MS, undefined, { signal: done.signal });
        } catch (error) {
          if (!done.signal.aborted) throw error;
        }
      }
      if (done.signal.reason instanceof Error) throw done.signal.reason;
      return Number(done.signal.reason);
    } finally {
      child.unref();
      if (tree) await tree.stop();
    }
  } finally {
    for (const name of signals) process.off(name, interrupt);
    release?.();
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await runE2E(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
