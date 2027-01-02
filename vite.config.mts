import tailwindcss from '@tailwindcss/vite';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import solid from '@solidjs/vite-plugin';
import { defineConfig, type Plugin } from 'vite';

import { e2eCacheExpiry } from './scripts/e2e-cache.mjs';
import { e2eHarness } from './scripts/e2e-harness.mjs';

const projectRoot = dirname(fileURLToPath(import.meta.url));
const e2eCacheRoot = resolve(projectRoot, 'node_modules/.vite-e2e');

const webviewAssetVersionPlugin: Plugin = {
  name: 'varro-webview-asset-version',
  generateBundle(_options, bundle) {
    const imports = new Set<string>();
    const visitImports = (fileName: string) => {
      const output = bundle[fileName];
      if (output?.type !== 'chunk') return;
      for (const imported of output.imports) {
        if (
          imported === 'webview.mjs' ||
          imports.has(imported) ||
          bundle[imported]?.type !== 'chunk'
        )
          continue;
        imports.add(imported);
        visitImports(imported);
      }
    };
    visitImports('webview.mjs');
    this.emitFile({
      type: 'asset',
      fileName: 'webview.imports.json',
      source: JSON.stringify([...imports].toSorted()),
    });
    const hash = createHash('sha256');
    for (const fileName of Object.keys(bundle).toSorted()) {
      const output = bundle[fileName]!;
      hash.update(fileName);
      hash.update(output.type === 'chunk' ? output.code : output.source);
    }
    this.emitFile({
      type: 'asset',
      fileName: 'webview.version',
      source: hash.digest('hex').slice(0, 16),
    });
  },
};

export default defineConfig(({ mode }) => ({
  base: './',
  // Independent E2E servers must not invalidate each other's optimized module URLs.
  cacheDir:
    mode === 'e2e' ? resolve(e2eCacheRoot, process.env.VARRO_E2E_PORT ?? '4174') : undefined,
  plugins: [
    // Solid's Performance panel tracks record every recomputation. In E2E they took most of the
    // update time during tool streams, so slower machines ran out of test time. Builds omit them.
    solid({ performanceTracks: mode !== 'e2e' }),
    tailwindcss(),
    webviewAssetVersionPlugin,
    e2eCacheExpiry(e2eCacheRoot),
    e2eHarness(),
  ],
  worker: { format: 'iife' },
  optimizeDeps: {
    // Workers are loaded after startup; discover their CJS dependencies before serving tests.
    entries: ['preview.html', 'e2e/harness/index.html', 'src/webview/lib/highlight-worker.ts'],
  },
  // Disabling HMR alone still lets Vite reload the page after a socket reconnect.
  server: mode === 'e2e' ? { hmr: false, ws: false, watch: null } : undefined,
  build: {
    outDir: resolve(projectRoot, 'dist/webview'),
    emptyOutDir: true,
    rolldownOptions: {
      input: resolve(projectRoot, 'src/webview/index.tsx'),
      output: {
        entryFileNames: 'webview.mjs',
        chunkFileNames: 'chunks/[name]-[hash].js',
        // Same-name assets get numeric suffixes in emission order, which varies between builds.
        // Content hashes keep the font names, and so webview.version, reproducible.
        assetFileNames: ({ names }) =>
          names.some((name) => /\.(?:woff2?|ttf)$/.test(name))
            ? 'webview-[hash].[ext]'
            : 'webview.[ext]',
        codeSplitting: {
          groups: [
            // Share Mermaid helpers but keep optional layout engines lazy.
            {
              name: 'diagram-utils',
              test: /node_modules[\\/]@mermaid-js[\\/](?:shared|core)[\\/](?!dist[\\/]layout[\\/])/,
              includeDependenciesRecursively: false,
            },
            // One lazy chunk per diagram package keeps the VSIX under its file budget.
            {
              debugName: 'mermaid-diagrams',
              name: (id) =>
                id.match(/node_modules[\\/]@mermaid-js[\\/](diagram-[^\\/]+)[\\/]/)?.[1],
              includeDependenciesRecursively: false,
            },
            // Only the lazy agent-icon catalog query, so static status icons stay in their importer.
            ...['a-c', 'd-f', 'g-i', 'j-l', 'm-o', 'p-r', 's-u', 'v-z0-9'].map(
              (letters, index) => ({
                name: `agent-icons-${index}`,
                test: new RegExp(
                  `node_modules[/\\\\]iconoir[/\\\\]icons[/\\\\](?:regular|solid)[/\\\\][${letters}][^/\\\\]*\\.svg\\?raw&agent-icon$`
                ),
              })
            ),
          ],
        },
      },
    },
    minify: 'oxc',
    sourcemap: false,
    target: 'es2022',
    // Webviews run in the editor's Chromium. Older default targets lack :has(), so the CSS
    // minifier wrapped merged rules in :is(), which Chromium cannot index by class and which
    // raised their specificity above the authored rules that development builds serve.
    cssTarget: 'chrome120',
    chunkSizeWarningLimit: 2048,
  },
}));
