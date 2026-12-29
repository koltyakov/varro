import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  createCdpRequestClient,
  listCdpTargets,
  openCdpSocket,
  reserveLoopbackPort,
} from './vscode-launch-process.mjs';

const START_TIMEOUT_MS = 15_000;

// macOS lists the primary display first. These IDs match Electron's display IDs.
const LIST_DISPLAYS = `
  ObjC.import('AppKit');
  JSON.stringify($.NSScreen.screens.js.map((screen) => ({
    id: screen.deviceDescription.objectForKey('NSScreenNumber').js,
    name: screen.localizedName.js,
  })));
`;

/** Resolves `secondary`, or part of a display name. The first display is the primary one. */
export function selectTestDisplay(displays, wanted) {
  const display =
    wanted.toLowerCase() === 'secondary'
      ? displays[1]
      : displays.find(({ name }) => name.toLowerCase().includes(wanted.toLowerCase()));
  if (display) return display;
  const names = displays.map(({ name }) => name).join(', ');
  throw new Error(
    `VARRO_TEST_DISPLAY=${wanted} matches no connected display (${names}). Connect it, open the virtual display app, or unset the variable`
  );
}

/**
 * Runs inside VS Code's main process before it creates a window, so it cannot use this module's
 * scope. VS Code activates itself even when macOS launches it in the background. The activation
 * policy stops that, and focus emulation keeps pages behaving as they do in a focused window.
 */
export function configureVscodeWindows({ app, screen }, { background, displayId }) {
  if (displayId !== null) {
    app.once('ready', () => {
      const display = screen.getAllDisplays().find(({ id }) => id === displayId);
      // VS Code opens a window without saved state on the display nearest to the pointer.
      if (display) screen.getDisplayNearestPoint = () => display;
    });
  }
  if (!background) return;
  app.setActivationPolicy('prohibited');
  app.on('browser-window-created', (_event, window) => {
    const { webContents } = window;
    // VS Code attaches its own debugger to offscreen windows.
    if (webContents.isOffscreen()) return;
    // One level below normal windows, so showing or focusing it cannot cover another app.
    if (displayId === null) window.setAlwaysOnTop(true, 'normal', -1);
    webContents.debugger.attach('1.3');
    webContents.debugger
      .sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      .catch((error) => process.stderr.write(`Focus emulation failed: ${error.message}\n`));
  });
}

async function findTestDisplay(wanted) {
  const { stdout } = await promisify(execFile)(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', LIST_DISPLAYS],
    { timeout: 5_000 }
  );
  return selectTestDisplay(JSON.parse(stdout), wanted);
}

async function startVscode(port, options) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let target;
  while (!target) {
    try {
      [target] = await listCdpTargets(port);
    } catch (error) {
      if (Date.now() >= deadline)
        throw new Error('VS Code did not open its startup inspector', { cause: error });
    }
    if (!target) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const socket = await openCdpSocket(target.webSocketDebuggerUrl);
  const requests = createCdpRequestClient(socket);
  let timer;
  try {
    const paused = new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('VS Code did not pause before startup')),
        START_TIMEOUT_MS
      );
      socket.addEventListener('message', (event) => {
        if (JSON.parse(event.data).method === 'Debugger.paused') resolve();
      });
    });
    await requests.call('Debugger.enable');
    await requests.call('Runtime.runIfWaitingForDebugger');
    await paused;
    const { exceptionDetails } = await requests.call('Runtime.evaluate', {
      expression: `{
        const builtin = (name) => process.getBuiltinModule(name);
        const electron = builtin('module').createRequire('/')('electron');
        (${configureVscodeWindows.toString()})(electron, ${JSON.stringify(options)});
        // close() waits for clients, so let this one disconnect first.
        setTimeout(() => builtin('inspector').close(), 1_000).unref();
      }`,
    });
    if (exceptionDetails) {
      const reason = exceptionDetails.exception?.description ?? exceptionDetails.text;
      throw new Error(`Could not configure the VS Code test window: ${reason}`);
    }
    await requests.call('Debugger.resume');
  } finally {
    clearTimeout(timer);
    requests.dispose();
    socket.close();
  }
}

/**
 * Keeps a test VS Code window on macOS behind other apps, without taking focus. Pass `args` to
 * VS Code, then call `start()` once it is spawned: it stays paused until then.
 *
 * VARRO_TEST_DISPLAY=secondary, or part of a display name, shows the window on that display.
 * VARRO_TEST_FOREGROUND=1 restores normal activation.
 */
export async function prepareTestWindow({
  environment = process.env,
  platform = process.platform,
} = {}) {
  const background = environment.VARRO_TEST_FOREGROUND !== '1';
  const wanted = environment.VARRO_TEST_DISPLAY?.trim();
  if (platform !== 'darwin' || (!background && !wanted))
    return { background: false, args: [], start: async () => {} };
  const displayId = wanted ? (await findTestDisplay(wanted)).id : null;
  const port = await reserveLoopbackPort();
  return {
    background,
    args: [
      `--inspect-brk=127.0.0.1:${String(port)}`,
      // Covered windows must keep painting and running timers at full speed.
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
    start: () => startVscode(port, { background, displayId }),
  };
}
