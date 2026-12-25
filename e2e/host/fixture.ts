import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';
import { test as base } from '@playwright/test';
import { build } from 'esbuild';
import type { PermissionRule } from '../../src/shared/opencode-types';
import type { WebviewMessage } from '../../src/shared/protocol';
import type * as ExtensionHost from './extension-host';
import { V1Server } from './v1-server';

const root = process.cwd();

/** The production host, with VS Code replaced by the stub. Each evaluation has its own state. */
let hostCode: Promise<string> | undefined;
function buildHost() {
  hostCode ??= build({
    entryPoints: [join(root, 'e2e/host/extension-host.ts')],
    alias: { vscode: join(root, 'e2e/host/vscode.ts') },
    bundle: true,
    define: { __VARRO_VERSION__: '"0.0.0"' },
    format: 'cjs',
    loader: { '.svg': 'text' },
    // The stub leaves out APIs that no spec reaches.
    logOverride: { 'import-is-undefined': 'silent' },
    mainFields: ['module', 'main'],
    platform: 'node',
    target: 'node22',
    write: false,
  }).then(({ outputFiles }) => outputFiles[0]!.text);
  return hostCode;
}

export const test = base.extend<{
  /** Opens a V1 session with these rules in the real webview, backed by the real extension host. */
  openSession: (rules: PermissionRule[]) => Promise<{ v1: V1Server; warnings: string[] }>;
}>({
  openSession: async ({ page }, use, testInfo) => {
    const stateRoot = testInfo.outputPath('host-state');
    await mkdir(stateRoot, { recursive: true });
    // The host must not find the state or the OpenCode database of the person who runs the specs.
    const isolation = {
      VARRO_TEST_STATE_ROOT: stateRoot,
      XDG_DATA_HOME: join(stateRoot, 'data'),
      OPENCODE_DB: join(stateRoot, 'opencode.db'),
    };
    const previousEnv = { ...process.env };
    Object.assign(process.env, isolation);
    let v1: V1Server | undefined;
    let host: Awaited<ReturnType<typeof ExtensionHost.startExtensionHost>> | undefined;

    await use(async (rules) => {
      // SAFETY: Evaluating the bundle below assigns the exports of extension-host.ts.
      const module = { exports: {} as typeof ExtensionHost };
      compileFunction(await buildHost(), ['module', 'exports', 'require', '__dirname', 'fetch'])(
        module,
        module.exports,
        createRequire(join(root, 'package.json')),
        join(root, 'dist/extension'),
        (input: string, init: RequestInit) =>
          input.startsWith(v1!.url)
            ? fetch(input, init)
            : Promise.reject(new Error('The host may only contact the simulated server'))
      );
      v1 = new V1Server(rules);
      await v1.listen();
      const started = await module.exports.startExtensionHost(v1.url, (message) =>
        page.evaluate((data) => {
          window.postMessage(data, '*');
          return true;
        }, message)
      );
      host = started;
      await page.exposeFunction('varroExtensionHost', (message: WebviewMessage) =>
        // Dictation looks for speech apps on this computer.
        message.type === 'dictation/request' ? undefined : started.receive(message)
      );
      await page.goto('/e2e/harness/index.html?scenario=empty');
      return { v1, warnings: started.warnings };
    });

    await host?.dispose();
    v1?.close();
    for (const name of Object.keys(isolation)) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
  },
});
