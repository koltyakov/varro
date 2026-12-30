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
import { prepareTestWindow } from '../vscode-test-window.mjs';
import { resolveEdition } from './models.mjs';
import { prepareWorkspace } from './workspace.mjs';
import { playTour } from './tour.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = path.join(root, 'scripts/demo');
let viewport;
const executable = await resolveVscodeExecutable('the VS Code GUI executable');
await run('ffmpeg', ['-version']);
await run('ffprobe', ['-version']);
const { stdout: catalog } = await run(
  process.env.VARRO_DEMO_OPENCODE ?? 'opencode',
  ['api', 'model.list', '--param', `directory=${process.cwd()}`],
  { timeout: 20000, maxBuffer: 16 * 1024 * 1024 }
);
const edition = resolveEdition(JSON.parse(catalog).data);
const opencodeVersion = await latestOpenCodeVersion();
const artifacts = path.join(root, 'artifacts/demo');
await mkdir(artifacts, { recursive: true });
const output = await mkdtemp(path.join(artifacts, `${edition.edition}-`));
const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vdr-')));
const profile = path.join(scratch, 'u');
const extension = path.join(scratch, 'extension');
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const shots = [];
// The status bar shows the newest published OpenCode v2 release. Offline runs
// fall back to the client version Varro was last tested with.
async function latestOpenCodeVersion() {
  try {
    const { stdout } = await run('npm', ['view', '@opencode/cli', 'version'], { timeout: 20000 });
    const version = stdout.trim();
    if (/^\d+\.\d+\.\d+$/.test(version)) return version;
    throw new Error(`Unexpected version: ${version}`);
  } catch (error) {
    const client = path.join(root, 'node_modules/@opencode/client/package.json');
    const { version } = JSON.parse(await readFile(client, 'utf8'));
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `Could not read the latest OpenCode release (${reason}); using ${version}\n`
    );
    return version;
  }
}

const encoder = (args) =>
  run('ffmpeg', ['-nostdin', '-loglevel', 'error', '-n', ...args], { cwd: output });

// Keep the browser's PNG frames in RGB until export. Chroma subsampling can
// turn thin colored icon strokes gray before the GIF palette even sees them.
function captureShot(file) {
  const fps = 30;
  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-n',
      '-f',
      'image2pipe',
      '-c:v',
      'png',
      '-framerate',
      String(fps),
      '-i',
      'pipe:0',
      '-c:v',
      'libx264rgb',
      '-qp',
      '0',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'rgb24',
      file,
    ],
    { stdio: ['pipe', 'ignore', 'inherit'] }
  );
  const exit = new Promise((resolve, reject) => {
    ffmpeg.once('error', reject);
    ffmpeg.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code} for ${file}`))
    );
  });
  // A failed write also fails the exit status, which stop() reports.
  ffmpeg.stdin.on('error', () => {});
  let start, last;
  let written = 0;
  // Queues the latest frame into every slot before `time`. A frame replaced
  // within one slot is skipped, so bursts cannot stretch the timeline.
  function fill(time) {
    for (const until = Math.round(((time - start) * fps) / 1000); written < until; written++)
      ffmpeg.stdin.write(last);
  }
  return {
    frame({ data, metadata }) {
      const timestamp = metadata.timestamp * 1000;
      start ??= timestamp;
      if (last) fill(timestamp);
      last = Buffer.from(data, 'base64');
    },
    async stop() {
      if (!last) throw new Error(`No frames captured for ${file}`);
      fill(Math.max(Date.now(), start + 1000 / fps));
      ffmpeg.stdin.end();
      await exit;
    },
  };
}

// Joins shots, each played at its own speed, into one 30 fps stream.
function joinShots(scenes, speedOf) {
  return {
    inputs: scenes.flatMap(({ id }) => ['-i', `${id}.mkv`]),
    graph:
      scenes
        .map((scene, i) => `[${i}:v]setpts=PTS/${speedOf(scene)},fps=30,setsar=1[v${i}];`)
        .join('') + `${scenes.map((_, i) => `[v${i}]`).join('')}concat=n=${scenes.length}:v=1:a=0`,
  };
}

async function exportCut(name, scenes, speedOf) {
  const { inputs, graph } = joinShots(scenes, speedOf);
  await encoder([
    ...inputs,
    '-an',
    '-filter_complex',
    `${graph},pad=ceil(iw/2)*2:ceil(ih/2)*2`,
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
  // displays can clamp them.
  await writeFile(
    path.join(profile, 'User/globalStorage/storage.json'),
    JSON.stringify({
      windowsState: {
        lastPluginDevelopmentHostWindow: {
          folder: pathToFileURL(workspace).href,
          uiState: { mode: 1, x: 40, y: 40, ...edition.window },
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
    loader: { '.svg': 'text' },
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
          context.onLoad({ filter: /[/\\]demo[/\\]edition\.json$/ }, () => ({
            loader: 'json',
            contents: JSON.stringify(edition),
          }));
          context.onResolve(
            { filter: /^\.\/(?:server|provider-limits\/service|decision-providers)$/ },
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
    // Workbench tooltips linger over later shots once the pointer moves into a webview.
    'workbench.hover.delay': 600000,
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
      { key: 'f7', command: 'varro.chat.showFileDiffs' },
      { key: 'f8', command: 'workbench.action.toggleAuxiliaryBar' },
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
    VARRO_DEMO_OPENCODE_VERSION: opencodeVersion,
    XDG_DATA_HOME: path.join(scratch, 'data'),
    XDG_CONFIG_HOME: path.join(scratch, 'config'),
    XDG_CACHE_HOME: path.join(scratch, 'cache'),
    OPENCODE_DB: path.join(scratch, 'unused.db'),
  });
  const testWindow = await prepareTestWindow();
  host = spawn(
    executable,
    [
      ...testWindow.args,
      '--force-color-profile=srgb',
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
  await testWindow.start();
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
  const screen = await context.newCDPSession(page);
  screen.on('Page.screencastFrame', ({ sessionId }) => {
    void screen.send('Page.screencastFrameAck', { sessionId });
  });

  // `hero` is the playback speed in the short cut, or false to leave the shot out.
  async function shot(id, hero, action) {
    process.stdout.write(`  ${id}\n`);
    const capture = captureShot(path.join(output, `${id}.mkv`));
    screen.on('Page.screencastFrame', capture.frame);
    await screen.send('Page.startScreencast', {
      format: 'png',
      maxWidth: viewport.width,
      maxHeight: viewport.height,
    });
    // Show the pointer travelling to each target and a ring on each click, so
    // panels never appear to open or collapse on their own. Playwright waits
    // this long before every input action while the pointer moves.
    await page.screencast.showActions({
      cursor: 'pointer',
      duration: edition.cursorMs,
      style: {
        point:
          'width: 28px; height: 28px; border-radius: 50%; border: 2px solid rgba(255, 255, 255, 0.9); background: rgba(0, 122, 204, 0.35)',
        title: 'display: none',
      },
    });
    try {
      await action();
      // Let the last change reach the capture before it stops.
      await delay(300);
    } finally {
      await screen.send('Page.stopScreencast');
      screen.off('Page.screencastFrame', capture.frame);
      await capture.stop();
    }
    shots.push({ id, hero });
  }

  // Saves a README still under stills/ at CSS-pixel size, without the pointer
  // overlay. `height` temporarily resizes the window for a taller still, and
  // `prepare` runs after that resize, just before the capture. `style` adds CSS
  // that applies only to the capture, inside webviews too. `measure` returns a
  // clip measured after the resize.
  async function still(name, { locator, clip, measure, height, prepare, style = '' }) {
    await mkdir(path.join(output, 'stills'), { recursive: true });
    const size = await page.evaluate(() => [outerWidth, outerHeight]);
    const resize = async ([width, tall]) => {
      await page.evaluate(([w, h]) => resizeTo(w, h), [width, tall]);
      for (let i = 0; i < 50 && (await page.evaluate(() => outerHeight)) !== tall; i++)
        await delay(100);
      await delay(600);
    };
    if (height) await resize([size[0], height]);
    try {
      await prepare?.();
      const options = {
        path: path.join(output, 'stills', `${name}.png`),
        animations: 'disabled',
        caret: 'hide',
        scale: 'css',
        style: `x-pw-glass { display: none !important; } ${style}`,
      };
      if (locator) await locator.screenshot(options);
      else
        await page.screenshot({
          ...options,
          clip: measure ? await measure() : clip,
        });
    } finally {
      if (height) {
        await resize(size);
        await checkNarrowWidth();
      }
    }
  }
  await playTour({
    edition,
    page,
    workspace,
    shot,
    still,
    checkNarrowWidth,
    runCommand: (label) => executeVscodeCommand(port, label),
  });
  const heroShots = shots.filter((s) => s.hero);
  const heroSeconds = await exportCut('hero', heroShots, (s) => s.hero);
  const tourSeconds = await exportCut('tour', shots, () => 1);
  // Encode the GIF from the lossless shots at workbench resolution. Undithered
  // colors let unchanged regions stay transparent between frames.
  const hero = joinShots(heroShots, (s) => s.hero);
  await encoder([
    ...hero.inputs,
    '-filter_complex',
    `${hero.graph},fps=8,mpdecimate=max=4,split[a][b];` +
      '[a]palettegen=max_colors=256:stats_mode=diff[p];' +
      '[b][p]paletteuse=dither=none:diff_mode=rectangle',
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
        opencodeVersion,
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
