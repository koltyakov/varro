import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import solid from '@solidjs/vite-plugin';
import { configDefaults, defineConfig } from 'vitest/config';

const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8'));
const nativeProcessTests = [
  'src/extension/followup-cache.test.ts',
  'src/extension/windows-process-inspector.integration.test.ts',
  'src/extension/isolated-process.test.ts',
];
const backendTests = ['src/{extension,shared}/**/*.test.{ts,tsx}'];
const jsdomBackendTests = [
  'src/extension/about-view.test.ts',
  'src/extension/commands.test.ts',
  'src/extension/opencode-v2.integration.test.ts',
  'src/extension/schedules-view.test.ts',
  // These legacy filesystem mocks depend on jsdom's builtin-module resolution.
  'src/extension/server.test.ts',
  'src/extension/sidebar-provider.export.test.ts',
  'src/shared/attention-contract.test.ts',
];

// Webview tests that need neither a DOM nor Solid. Node skips starting jsdom for each file. A new
// webview test runs in jsdom until it is listed here, so a missing entry only costs time.
const webviewLogicTests = [
  'src/webview/components/chat-input/active-turn-selection.test.ts',
  'src/webview/components/chat-input/context-breakdown.test.ts',
  'src/webview/components/chat-input/message-history-navigation.test.ts',
  'src/webview/components/chat-input/pasted-context.test.ts',
  'src/webview/components/chat-input/queued-message-history.test.ts',
  'src/webview/components/chat-input/token-breakdown-merge.test.ts',
  'src/webview/components/chat-input/toolbar-compact.test.ts',
  'src/webview/components/chat/status-sessions.test.ts',
  'src/webview/components/message-list/chat-starters.test.ts',
  'src/webview/components/message-list/retained-row-heights.test.ts',
  'src/webview/components/message-list/virtualization.test.ts',
  'src/webview/components/ralph/ralph-runner.test.ts',
  'src/webview/hooks/connection-bootstrap.test.ts',
  'src/webview/hooks/runtime/deferred-message-removals.test.ts',
  'src/webview/hooks/session-approvals.test.ts',
  'src/webview/hooks/session-management.test.ts',
  'src/webview/hooks/session-mcp.test.ts',
  'src/webview/lib/attachment-order.test.ts',
  'src/webview/lib/command-display.test.ts',
  'src/webview/lib/composer-history.test.ts',
  'src/webview/lib/context-history.test.ts',
  'src/webview/lib/editor-problems.test.ts',
  'src/webview/lib/empty-session.test.ts',
  'src/webview/lib/external-link.test.ts',
  'src/webview/lib/image-loading.test.ts',
  'src/webview/lib/link-context.test.ts',
  'src/webview/lib/message-entry-sync.test.ts',
  'src/webview/lib/message-index.oracle.test.ts',
  'src/webview/lib/message-index.test.ts',
  'src/webview/lib/message-metrics.test.ts',
  'src/webview/lib/message-steering.test.ts',
  'src/webview/lib/message-time.test.ts',
  'src/webview/lib/model-capabilities.test.ts',
  'src/webview/lib/model-ordering.test.ts',
  'src/webview/lib/model-variants.test.ts',
  'src/webview/lib/path-display.test.ts',
  'src/webview/lib/permission-grouping.test.ts',
  'src/webview/lib/provider-icons.test.ts',
  'src/webview/lib/provider-setup.test.ts',
  'src/webview/lib/reading-positions.test.ts',
  'src/webview/lib/reasoning-content.test.ts',
  'src/webview/lib/remote-image-previews.test.ts',
  'src/webview/lib/session-event-reducer.test.ts',
  'src/webview/lib/session-history.test.ts',
  'src/webview/lib/session-tree-index.test.ts',
  'src/webview/lib/skill-permissions.test.ts',
  'src/webview/lib/skill-reference.test.ts',
  'src/webview/lib/slow-requests.test.ts',
  'src/webview/lib/state-session-markers.test.ts',
  'src/webview/lib/task-session.test.ts',
  'src/webview/lib/terminal-text.test.ts',
  'src/webview/lib/time-format.test.ts',
  'src/webview/lib/tool-file-change.test.ts',
  'src/webview/lib/tool-normalization.test.ts',
  'src/webview/lib/usage-limit.test.ts',
  'src/webview/lib/validate-diffs.test.ts',
  'src/webview/lib/vision-delegation.test.ts',
  'src/webview/perf/chat-input.perf.test.ts',
];

// A busy machine can stall any test for seconds, so the 5 s default fails random ones.
const LOADED_MACHINE_TIMEOUT_MS = 30_000;

export default defineConfig({
  define: { __VARRO_VERSION__: JSON.stringify(version) },
  // hot: false keeps vite-plugin-solid from injecting the /@solid-refresh virtual
  // module, which vite-node cannot resolve as a file URL on Windows.
  plugins: [solid()],
  resolve: {
    alias: {
      vscode: resolve(import.meta.dirname, 'src/test/vscode.ts'),
    },
  },
  test: {
    pool: 'forks',
    // Leave CPU headroom for cold runtime imports and large jsdom fixtures.
    maxWorkers: Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2))),
    projects: [
      {
        extends: true,
        test: {
          name: 'backend',
          testTimeout: LOADED_MACHINE_TIMEOUT_MS,
          setupFiles: ['./src/test/state-isolation-setup.ts'],
          environment: 'node',
          include: backendTests,
          exclude: [...configDefaults.exclude, ...nativeProcessTests, ...jsdomBackendTests],
        },
      },
      {
        extends: true,
        test: {
          name: 'unit',
          testTimeout: LOADED_MACHINE_TIMEOUT_MS,
          environment: 'jsdom',
          include: ['src/{webview,test}/**/*.test.{ts,tsx}', ...jsdomBackendTests],
          exclude: [...configDefaults.exclude, ...webviewLogicTests],
          setupFiles: ['./src/test/state-isolation-setup.ts', './vitest.setup.ts'],
        },
      },
      {
        extends: true,
        resolve: {
          alias: [
            {
              find: /^(?:solid-js|@solidjs\/(?:signals|web))(?:\/.*)?$/,
              replacement: resolve(import.meta.dirname, 'src/test/no-solid.ts'),
            },
          ],
        },
        test: {
          name: 'webview-logic',
          testTimeout: LOADED_MACHINE_TIMEOUT_MS,
          environment: 'node',
          include: webviewLogicTests,
          setupFiles: ['./src/test/state-isolation-setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'windows-native',
          environment: 'node',
          include: nativeProcessTests,
          // PowerShell startup and Add-Type must not compete with parallel unit workers.
          // Keep the production five-second bound rather than relaxing it for CI.
          sequence: { groupOrder: 1 },
          fileParallelism: false,
        },
      },
    ],
    coverage: {
      reportsDirectory: './tmp/coverage',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.d.ts',
        'src/**/*.test.{ts,tsx}',
        'src/**/*.test-support.{ts,tsx}',
        'src/test/**',
        'src/webview/perf/harness.ts',
      ],
      // Kept within ~2 points of the measured numbers so an actual regression
      // fails CI. Raise these alongside coverage rather than leaving slack.
      thresholds: {
        statements: 86,
        branches: 78,
        functions: 89,
        lines: 89,
      },
    },
  },
});
