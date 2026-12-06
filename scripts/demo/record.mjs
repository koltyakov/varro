import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { isolateVarroTestState } from '../varro-test-state.mjs';
import {
  executeVscodeCommand,
  resizeVscodeSidebar,
  resolveVscodeExecutable,
} from '../vscode-launch-process.mjs';
import edition from './edition.json' with { type: 'json' };
import { prepareWorkspace } from './workspace.mjs';
import { playTour } from './tour.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = path.join(root, 'scripts/demo');
let viewport;
const executable = await resolveVscodeExecutable('the VS Code GUI executable');
await run('ffmpeg', ['-version']);
await run('ffprobe', ['-version']);
const artifacts = path.join(root, 'artifacts/demo');
await mkdir(artifacts, { recursive: true });
const output = await mkdtemp(path.join(artifacts, `${edition.edition}-`));
const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vdr-')));
const profile = path.join(scratch, 'u');
const extension = path.join(scratch, 'extension');
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const shots = [];
const encoder = (args) =>
  run('ffmpeg', ['-nostdin', '-loglevel', 'error', '-n', ...args], { cwd: output });

async function exportCut(name, scenes) {
  const list = `${name}.list`;
  await writeFile(path.join(output, list), scenes.map(({ id }) => `file '${id}.webm'`).join('\n'));
  await encoder([
    '-f',
    'concat',
    '-safe',
    '1',
    '-i',
    list,
    '-an',
    '-vf',
    'fps=30,pad=ceil(iw/2)*2:ceil(ih/2)*2',
    '-c:v',
    'libx264',
    '-crf',
    '17',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    `${name}.mp4`,
  ]);
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height,duration',
    '-of',
    'json',
    path.join(output, `${name}.mp4`),
  ]);
  const [stream] = JSON.parse(stdout).streams;
  if (
    stream.width !== Math.ceil(viewport.width / 2) * 2 ||
    stream.height !== Math.ceil(viewport.height / 2) * 2 ||
    Number(stream.duration) <= 1
  )
    throw new Error(`Invalid ${name} movie: ${stdout}`);
  return Number(stream.duration);
}

let host,
  browser,
  page,
  hostExit,
  success = false;
// Keep signals on the same cleanup path as storyboard failures.
const interrupt = () => host?.kill();
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
try {
  const workspace = await prepareWorkspace(scratch, root);
  await mkdir(path.join(profile, 'User/globalStorage'), { recursive: true });
  // VS Code restores these bounds for the extension development host. Smaller
  // displays can clamp them; the catalog shot scrolls to its final row there.
  await writeFile(
    path.join(profile, 'User/globalStorage/storage.json'),
    JSON.stringify({
      windowsState: {
        lastPluginDevelopmentHostWindow: {
          folder: pathToFileURL(workspace).href,
          uiState: { mode: 1, x: 40, y: 40, width: 1440, height: 1024 },
        },
        openedWindows: [],
      },
    })
  );
  await mkdir(extension);
  for (const dir of ['dist', 'assets'])
    await cp(path.join(root, dir), path.join(extension, dir), { recursive: true });
  await writeFile(
    path.join(extension, 'package.json'),
    JSON.stringify({
      ...manifest,
      activationEvents: [...(manifest.activationEvents ?? []), 'onStartupFinished'],
    })
  );
  // Keep the shipping activation, panels, context provider, markdown renderer and
  // report generator. The demo entry point seeds only this new profile.
  await build({
    entryPoints: [path.join(source, 'activate.ts')],
    outfile: path.join(extension, manifest.main),
    bundle: true,
    platform: 'node',
    mainFields: ['module', 'main'],
    format: 'cjs',
    target: 'node22',
    external: ['vscode'],
    define: { __VARRO_VERSION__: JSON.stringify(manifest.version) },
    plugins: [
      {
        name: 'demo-data',
        setup(context) {
          context.onResolve(
            { filter: /^\.\/(?:server|provider-limit-service|decision-providers)$/ },
            (args) =>
              args.resolveDir === path.join(root, 'src/extension')
                ? {
                    path: path.join(
                      source,
                      args.path === './decision-providers'
                        ? 'decision-providers.ts'
                        : 'mock-server.mjs'
                    ),
                  }
                : undefined
          );
        },
      },
    ],
  });
  const settings = {
    'workbench.colorTheme': 'Dark+',
    'workbench.experimental.modernUI': false,
    'window.title': 'control',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'visible',
    'workbench.activityBar.location': 'hidden',
    'workbench.navigationControl.enabled': false,
    'workbench.editor.enablePreview': false,
    'editor.minimap.enabled': false,
    'editor.fontSize': 15,
    'editor.wordWrap': 'on',
    'chat.disableAIFeatures': true,
    'chat.fontSize': 15,
    'window.zoomLevel': 0,
    'editor.stickyScroll.enabled': false,
    'extensions.autoCheckUpdates': false,
    'extensions.autoUpdate': false,
    'update.mode': 'none',
    'telemetry.telemetryLevel': 'off',
    'security.workspace.trust.enabled': false,
    'varro.server.autoStart': false,
    'varro.server.autoUpdate': false,
    'varro.permissions.defaultMode': 'auto',
    'varro.followups.model': edition.routes.followup,
    'varro.commitMessage.model': edition.routes.commit,
    'varro.permissions.approveModel': edition.routes.approve,
    'varro.walkthrough.model': edition.routes.review,
  };
  await writeFile(path.join(profile, 'User/settings.json'), JSON.stringify(settings));
  await writeFile(
    path.join(profile, 'User/keybindings.json'),
    JSON.stringify([
      { key: 'f6', command: 'workbench.action.toggleMaximizedAuxiliaryBar' },
      { key: 'f7', command: 'varro.chat.showFileDiffs' },
      { key: 'f9', command: 'workbench.action.toggleSidebarVisibility' },
      { key: 'f10', command: 'workbench.view.scm' },
    ])
  );
  const env = Object.fromEntries(
    [
      'PATH',
      'SystemRoot',
      'WINDIR',
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR',
      'LANG',
      'LC_ALL',
    ]
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]])
  );
  await isolateVarroTestState(env, scratch);
  Object.assign(env, {
    VARRO_DEMO_WORKSPACE: workspace,
    XDG_DATA_HOME: path.join(scratch, 'data'),
    XDG_CONFIG_HOME: path.join(scratch, 'config'),
    XDG_CACHE_HOME: path.join(scratch, 'cache'),
    OPENCODE_DB: path.join(scratch, 'unused.db'),
  });
  host = spawn(
    executable,
    [
      `--user-data-dir=${profile}`,
      `--extensions-dir=${path.join(scratch, 'empty-extensions')}`,
      `--extensionDevelopmentPath=${extension}`,
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--disable-updates',
      '--disable-extension=GitHub.copilot',
      '--disable-extension=GitHub.copilot-chat',
      '--disable-workspace-trust',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--skip-welcome',
      '--skip-release-notes',
      '--password-store=basic',
      '--use-mock-keychain',
      '--new-window',
      workspace,
      path.join(workspace, 'docs/browser.md'),
    ],
    { env, stdio: 'ignore' }
  );
  hostExit = new Promise((resolve) => {
    host.once('exit', resolve);
    host.once('error', resolve);
  });
  let port;
  for (let i = 0; i < 200 && !port; i++) {
    if (host.exitCode !== null || host.signalCode)
      throw new Error(`VS Code exited during launch: ${host.exitCode ?? host.signalCode}`);
    try {
      port = Number(
        (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]
      );
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!port) await delay(100);
  }
  if (!port) throw new Error(`No debugger for the isolated profile ${profile}`);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });
  const context = browser.contexts()[0];
  page = context.pages()[0] ?? (await context.waitForEvent('page'));
  page.setDefaultTimeout(9000);
  await page.locator('.monaco-workbench').waitFor({ timeout: 30000 });
  viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  if (await page.locator('.part.sidebar').isVisible()) await page.keyboard.press('F9');
  const sidebarFrame = page.locator('iframe.webview[src*="extensionId=koltyakov.varro"]');
  try {
    await sidebarFrame.waitFor({ timeout: 6000 });
  } catch {
    await executeVscodeCommand(port, 'Varro: Focus on Varro View');
  }
  const panel = page.locator('.part.auxiliarybar');
  await sidebarFrame.waitFor();
  const panelWidth = async () => (await panel.boundingBox()).width;
  const chromeWidth = (await panelWidth()) - (await sidebarFrame.boundingBox()).width;
  await resizeVscodeSidebar(port, edition.sidebarMaxWidthPx - Math.ceil(chromeWidth) - 1);
  async function checkNarrowWidth() {
    const width = await panelWidth();
    if (width > edition.sidebarMaxWidthPx) throw new Error(`Narrow sidebar is ${width}px wide`);
    return width;
  }
  const sidebarWidthPx = await checkNarrowWidth();

  async function shot(id, hero, action) {
    process.stdout.write(`  ${id}\n`);
    await page.screencast.start({
      path: path.join(output, `${id}.webm`),
      size: viewport,
      fps: 30,
      quality: 92,
    });
    try {
      await action();
    } finally {
      await page.screencast.stop();
    }
    shots.push({ id, hero });
  }
  await playTour({
    page,
    workspace,
    shot,
    checkNarrowWidth,
    runCommand: (label) => executeVscodeCommand(port, label),
  });
  const heroSeconds = await exportCut(
    'hero',
    shots.filter((s) => s.hero)
  );
  const tourSeconds = await exportCut('tour', shots);
  await encoder([
    '-i',
    'hero.mp4',
    '-filter_complex',
    'fps=15,scale=960:-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer:bayer_scale=3',
    '-loop',
    '0',
    'hero.gif',
  ]);
  const { stdout: revision } = await run('git', ['rev-parse', 'HEAD'], { cwd: root });
  await writeFile(
    path.join(output, 'edition.json'),
    JSON.stringify(
      {
        ...edition,
        viewport,
        sidebarWidthPx,
        theme: settings['workbench.colorTheme'],
        modernUI: settings['workbench.experimental.modernUI'],
        varroVersion: manifest.version,
        revision: revision.trim(),
        webviewBuild: (
          await readFile(path.join(extension, 'dist/webview/webview.version'), 'utf8')
        ).trim(),
        browser: browser.version(),
        shots,
        heroSeconds,
        tourSeconds,
        responses: 'authored fixtures',
      },
      null,
      2
    )
  );
  success = true;
  process.stdout.write(`Demo: ${output}\n`);
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: path.join(output, 'failed.png'), timeout: 3000 }).catch(() => {});
    const frames = await Promise.all(
      page.frames().map(async (frame) => ({
        url: frame.url(),
        text: (
          await frame
            .locator('body')
            .innerText({ timeout: 2000 })
            .catch(() => '')
        ).slice(-4000),
      }))
    );
    await writeFile(path.join(output, 'failed.json'), JSON.stringify(frames, null, 2));
  }
  process.stderr.write(`Recording stopped. Diagnostics: ${output}\nIsolated profile: ${scratch}\n`);
  throw error;
} finally {
  await browser?.close().catch(() => {});
  if (host && host.exitCode === null && !host.signalCode) host.kill();
  if (hostExit) {
    await Promise.race([hostExit, delay(3000)]);
    if (host.exitCode === null && !host.signalCode && host.pid) {
      host.kill('SIGKILL');
      await hostExit;
    }
  }
  if (success) await rm(scratch, { recursive: true, force: true });
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
