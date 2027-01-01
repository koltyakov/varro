// @ts-check
import { readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';

const MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const HEARTBEAT_MS = 60 * 60 * 1000;
const EXPIRED_PREFIX = 'expired-';

/**
 * Removes the caches under `root` that no E2E server has used for seven days.
 * @param {string} root
 */
export async function pruneE2ECaches(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let cache = path.join(root, entry.name);
    try {
      // A server that stopped during its sweep leaves a renamed directory for the next one.
      if (!entry.name.startsWith(EXPIRED_PREFIX)) {
        // Check right before removal, since a server may have claimed the cache during this sweep.
        const { mtimeMs } = await stat(cache);
        if (Date.now() - mtimeMs < MAX_IDLE_MS) continue;
        // Interrupting the removal must not leave a half-empty cache that Vite would still accept.
        const expired = path.join(root, `${EXPIRED_PREFIX}${String(process.pid)}-${entry.name}`);
        await rename(cache, expired);
        cache = expired;
      }
      await rm(cache, { recursive: true, force: true });
    } catch {
      // Another server removed it first, or a file is still open. A later start tries again.
    }
  }
}

/**
 * Each E2E port has its own cache, and automatically selected ports are rarely reused.
 * @param {string} root
 * @returns {import('vite').Plugin}
 */
export function e2eCacheExpiry(root) {
  return {
    name: 'varro-e2e-cache-expiry',
    apply: (_config, { command, mode }) => command === 'serve' && mode === 'e2e',
    async configureServer(server) {
      // A server can nest its cache, but expiry applies to the top-level directory.
      const [name = ''] = path.relative(root, server.config.cacheDir).split(path.sep);
      // Vite updates the directory only when it rebuilds dependencies, not when it reuses them.
      const markUsed = async () => {
        const now = new Date();
        // Vite creates a missing cache later, with a current timestamp.
        await utimes(path.join(root, name), now, now).catch(() => {});
      };
      await markUsed();
      const heartbeat = setInterval(() => void markUsed(), HEARTBEAT_MS);
      heartbeat.unref();
      server.httpServer?.once('close', () => clearInterval(heartbeat));
      void pruneE2ECaches(root);
    },
  };
}
