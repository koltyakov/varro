// @ts-check
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

export const HARNESS_PAGE = '/e2e/harness/index.html';
export const HARNESS_ASSETS = '/__harness/';
const CONTENT_TYPES = new Map([
  ['.css', 'text/css'],
  ['.html', 'text/html'],
  ['.js', 'text/javascript'],
  ['.svg', 'image/svg+xml'],
  ['.ttf', 'font/ttf'],
  ['.wasm', 'application/wasm'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);

/** @returns {Promise<Map<string, string | Uint8Array>>} The built files by URL path. */
async function buildHarness() {
  const child = spawn(process.execPath, [path.join(projectRoot, 'scripts/build-e2e-harness.mjs')], {
    cwd: projectRoot,
    // Vite's server sets NODE_ENV to development in this process, which a build would inherit.
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    serialization: 'advanced',
    windowsHide: true,
  });
  /** @type {Map<string, string | Uint8Array> | undefined} */
  let files;
  child.once('message', (message) => {
    files = /** @type {Map<string, string | Uint8Array>} */ (message);
  });
  const [code, signal] = await once(child, 'close');
  if (code !== 0 || !files)
    throw new Error(`The E2E harness build failed (${String(signal ?? code)})`);
  return files;
}

/**
 * Serves the harness page as one prebuilt bundle. From source, every test would request several
 * hundred modules again. Source modules stay available: a spec that imports or replaces one adds
 * `unbundled=1` to the page URL, so the app runs from the same modules.
 * @param {{ build?: typeof buildHarness }} options
 * @returns {import('vite').Plugin}
 */
export function e2eHarness({ build = buildHarness } = {}) {
  return {
    name: 'varro-e2e-harness',
    apply: (_config, { command, mode }) => command === 'serve' && mode === 'e2e',
    async configureServer(server) {
      // Finish before the server listens, so no test can load the page without its bundle.
      const files = await build();
      server.middlewares.use((request, response, next) => {
        const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
        const page = pathname === HARNESS_PAGE && searchParams.get('unbundled') !== '1';
        if (!page && !pathname.startsWith(HARNESS_ASSETS)) return next();
        const body = files.get(pathname);
        response.statusCode = body === undefined ? 404 : 200;
        response.setHeader(
          'Content-Type',
          CONTENT_TYPES.get(path.extname(pathname)) ?? 'application/octet-stream'
        );
        response.setHeader('Cache-Control', page ? 'no-store' : 'max-age=31536000, immutable');
        response.end(body);
      });
    },
  };
}
