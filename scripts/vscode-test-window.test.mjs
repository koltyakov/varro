import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
  configureVscodeWindows,
  prepareTestWindow,
  selectTestDisplay,
} from './vscode-test-window.mjs';

const displays = [
  { id: 2, name: 'DELL U3425WE' },
  { id: 28, name: 'DeskPad Display' },
];

function fakeElectron() {
  const calls = [];
  const app = new EventEmitter();
  app.setActivationPolicy = (policy) => calls.push(policy);
  const screen = { getAllDisplays: () => displays, getDisplayNearestPoint: () => displays[0] };
  const window = (offscreen) => ({
    setAlwaysOnTop: (...args) => calls.push(args),
    webContents: {
      isOffscreen: () => offscreen,
      debugger: {
        attach: (version) => calls.push(version),
        sendCommand: async (method, params) => calls.push([method, params]),
      },
    },
  });
  return { app, screen, window, calls };
}

const FOCUS_CALLS = ['1.3', ['Emulation.setFocusEmulationEnabled', { enabled: true }]];

await test('selects the secondary display or a display by name', () => {
  assert.equal(selectTestDisplay(displays, 'secondary').id, 28);
  assert.equal(selectTestDisplay(displays, 'dell').id, 2);
  assert.throws(
    () => selectTestDisplay(displays.slice(0, 1), 'secondary'),
    /VARRO_TEST_DISPLAY=secondary matches no connected display \(DELL U3425WE\)/
  );
});

await test('keeps regular windows behind other apps by default', () => {
  const { app, screen, window, calls } = fakeElectron();
  configureVscodeWindows({ app, screen }, { background: true, displayId: null });
  app.emit('ready');
  app.emit('browser-window-created', {}, window(true));
  assert.deepEqual(calls, ['prohibited']);
  app.emit('browser-window-created', {}, window(false));
  assert.deepEqual(calls, ['prohibited', [true, 'normal', -1], ...FOCUS_CALLS]);
  assert.equal(screen.getDisplayNearestPoint().id, 2);
});

await test('shows windows at the normal level on a requested display', () => {
  const { app, screen, window, calls } = fakeElectron();
  configureVscodeWindows({ app, screen }, { background: true, displayId: 28 });
  app.emit('ready');
  app.emit('browser-window-created', {}, window(false));
  assert.deepEqual(calls, ['prohibited', ...FOCUS_CALLS]);
  assert.equal(screen.getDisplayNearestPoint().id, 28);
});

await test('allows normal activation on a requested display', () => {
  const { app, screen, window, calls } = fakeElectron();
  configureVscodeWindows({ app, screen }, { background: false, displayId: 28 });
  app.emit('ready');
  app.emit('browser-window-created', {}, window(false));
  assert.deepEqual(calls, []);
  assert.equal(screen.getDisplayNearestPoint().id, 28);
});

await test('leaves launches unchanged off macOS and when the foreground is requested', async () => {
  for (const options of [
    { platform: 'linux', environment: { VARRO_TEST_DISPLAY: 'secondary' } },
    { platform: 'darwin', environment: { VARRO_TEST_FOREGROUND: '1' } },
  ]) {
    const testWindow = await prepareTestWindow(options);
    assert.equal(testWindow.background, false);
    assert.deepEqual(testWindow.args, []);
    await testWindow.start();
  }
});

await test('reports a paused process that cannot be configured', async (t) => {
  const testWindow = await prepareTestWindow({ platform: 'darwin', environment: {} });
  // Plain Node pauses the same way but has no Electron module to configure.
  const child = spawn(process.execPath, [testWindow.args[0], '-e', '0'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await assert.rejects(
    testWindow.start(),
    /Could not configure the VS Code test window: .*electron/s
  );
});
