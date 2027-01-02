// @ts-check
// Builds the E2E harness and sends its files to the parent process, so an interrupted run leaves no
// output behind. It stays apart from e2e-harness.mjs: Vite bundles its config with the modules it
// imports, so an entry point there would run again each time a build loads the config.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

import { HARNESS_ASSETS, HARNESS_PAGE } from './e2e-harness.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const source = path.join(projectRoot, HARNESS_PAGE);
const names = `${HARNESS_ASSETS.slice(1)}[name]-[hash]`;
const output = {
  entryFileNames: `${names}.js`,
  chunkFileNames: `${names}.js`,
  assetFileNames: `${names}.[ext]`,
};
const result = await build({
  root: projectRoot,
  mode: 'e2e',
  base: '/',
  logLevel: 'error',
  worker: { rolldownOptions: { output } },
  build: {
    write: false,
    // Readable stacks in failures. Styles stay minified, since that step can change the cascade.
    minify: false,
    cssMinify: true,
    rolldownOptions: { input: source, output },
  },
});
if (!('output' in result)) throw new Error('Expected one E2E harness build');
/** @type {Map<string, string | Uint8Array>} */
const files = new Map(
  result.output.map((file) => [
    `/${file.fileName}`,
    file.type === 'chunk' ? file.code : file.source,
  ])
);

// The page's own styles stand in for the variables VS Code injects, which no build step touches.
// Minifying turned #ffffff into #fff there.
const STYLE = /<style>[\s\S]*?<\/style>/;
const authored = STYLE.exec(await readFile(source, 'utf8'))?.[0];
const page = String(files.get(HARNESS_PAGE));
if (!authored || !STYLE.test(page)) throw new Error('The E2E harness page has no <style> element');
files.set(
  HARNESS_PAGE,
  page.replace(STYLE, () => authored)
);

if (!process.send) throw new Error('Start this build from the E2E server');
process.send(files, () => process.disconnect?.());
