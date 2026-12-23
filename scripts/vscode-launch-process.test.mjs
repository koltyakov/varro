import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createCdpRequestClient,
  executeVscodeCommand,
  getVscodeSidebarGeometry,
  hasRecreatedVarroTarget,
  reserveLoopbackPort,
  vscodeLaunchCommandMatches,
  waitForVscodeProcess,
  writeVscodeLaunchMetadata,
  openCdpSocket,
} from './vscode-launch-process.mjs';

class FakeSocket {
  listeners = new Map();
  sent = [];

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(value) {
    this.sent.push(value);
  }

  emit(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  listenerCount(type) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

/** Serves one fake workbench target and answers each CDP request with `respond(request)`. */
function mockWorkbench(t, respond) {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async () => ({
    json: async () => [
      {
        type: 'page',
        title: '[Extension Development Host]',
        webSocketDebuggerUrl: 'ws://127.0.0.1/test',
      },
    ],
  }));
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });
  globalThis.WebSocket = class extends FakeSocket {
    constructor() {
      super();
      queueMicrotask(() => this.emit('open'));
    }
    send(value) {
      const request = JSON.parse(value);
      sent.push(request);
      const result = respond(request);
      queueMicrotask(() =>
        this.emit('message', { data: JSON.stringify({ id: request.id, result }) })
      );
    }
    close() {}
  };
  return sent;
}

const keyDowns = (sent, key) =>
  sent.filter((request) => request.params?.type === 'keyDown' && request.params.key === key);

test('never types a command into an editor when the palette did not receive focus', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 1_000));
  const sent = mockWorkbench(t, (request) =>
    request.method === 'Runtime.evaluate'
      ? {
          result: {
            value: request.params.expression.includes('hasFocus') ? { hasFocus: false } : false,
          },
        }
      : {}
  );

  await assert.rejects(
    executeVscodeCommand(12345, 'View: Close Editor'),
    /command palette did not receive focus: View: Close Editor \(first attempt focus: \{"hasFocus":false\}\)/
  );
  // One bounded retry, each preceded by activating the workbench, and never any typing.
  assert.equal(keyDowns(sent, 'F1').length, 2);
  assert.equal(sent.filter((request) => request.method === 'Page.bringToFront').length, 2);
  assert.ok(!sent.some((request) => request.method === 'Input.insertText'));
  assert.ok(!sent.some((request) => request.params.key === 'Enter'));
});

test('activates the workbench and retries F1 once when the palette misses focus', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 1_000));
  let f1Presses = 0;
  const sent = mockWorkbench(t, (request) => {
    if (request.method === 'Input.dispatchKeyEvent' && request.params.type === 'keyDown')
      if (request.params.key === 'F1') f1Presses += 1;
    if (request.method !== 'Runtime.evaluate') return {};
    if (request.params.expression.includes('hasFocus')) return { result: { value: {} } };
    // The palette only receives focus after the second shortcut.
    return { result: { value: f1Presses >= 2 } };
  });

  await executeVscodeCommand(12345, 'View: Close Editor');
  const methods = sent.map((request) =>
    request.method === 'Input.dispatchKeyEvent' ? request.params.key : request.method
  );
  const firstF1 = methods.indexOf('F1');
  const escape = methods.indexOf('Escape');
  const secondF1 = methods.indexOf('F1', escape);
  assert.ok(methods.indexOf('Page.bringToFront') < firstF1);
  assert.ok(firstF1 < escape && escape < secondF1);
  assert.equal(keyDowns(sent, 'F1').length, 2);
  assert.equal(
    sent.filter((request) => request.method === 'Input.insertText')[0]?.params.text,
    'View: Close Editor'
  );
  assert.equal(keyDowns(sent, 'Enter').length, 1);
});

for (const scenario of [
  {
    name: 'opens the cold Varro tab when its generated focus command is unavailable',
    label: 'Varro: Focus on Varro View',
    point: { x: 1230, y: 50 },
    clicks: true,
  },
  {
    name: 'rejects a missing or ambiguous cold Varro tab',
    label: 'Varro: Focus on Varro View',
    point: null,
    clicks: false,
  },
  {
    name: 'does not substitute a Varro tab click for another missing command',
    label: 'View: Close Editor',
    point: { x: 1230, y: 50 },
    clicks: false,
  },
]) {
  test(scenario.name, async (t) => {
    let now = 0;
    t.mock.method(Date, 'now', () => (now += 1_000));
    const sent = mockWorkbench(t, (request) => {
      const expression = request.params.expression ?? '';
      return request.method === 'Runtime.evaluate'
        ? {
            result: {
              value: expression.includes('a[aria-label="Varro"]')
                ? scenario.point
                : !expression.includes('.quick-input-list'),
            },
          }
        : {};
    });
    if (scenario.clicks) await executeVscodeCommand(12345, scenario.label);
    else
      await assert.rejects(
        executeVscodeCommand(12345, scenario.label),
        /did not find the requested command/
      );
    const clicks = sent.filter((request) => request.method === 'Input.dispatchMouseEvent');
    assert.equal(clicks.length, scenario.clicks ? 2 : 0);
    assert.ok(!sent.some((request) => request.params.key === 'Enter'));
    if (scenario.clicks) {
      assert.deepEqual(
        clicks.map((request) => request.params),
        [
          { type: 'mousePressed', x: 1230, y: 50, button: 'left', buttons: 1, clickCount: 1 },
          { type: 'mouseReleased', x: 1230, y: 50, button: 'left', buttons: 0, clickCount: 1 },
        ]
      );
      const escape = sent.findIndex((request) => request.params.key === 'Escape');
      const click = sent.findIndex((request) => request.method === 'Input.dispatchMouseEvent');
      assert.ok(escape >= 0 && escape < click);
    }
  });
}

for (const alreadyEnabled of [false, true]) {
  test(`file-diff setup handles an ${alreadyEnabled ? 'enabled' : 'disabled'} setting without guessing from mounted previews`, async (t) => {
    let now = 0;
    t.mock.method(Date, 'now', () => (now += 1_000));
    const visibleCommand = alreadyEnabled ? 'Varro: Hide File Diffs' : 'Varro: Show File Diffs';
    let search = '';
    const sent = mockWorkbench(t, (request) => {
      if (request.method === 'Input.insertText') search = request.params.text;
      const expression = request.params.expression ?? '';
      const available =
        !expression.includes('.quick-input-list') ||
        (search.split(' ').every((word) => visibleCommand.includes(word)) &&
          expression.includes(visibleCommand));
      return request.method === 'Runtime.evaluate' ? { result: { value: available } } : {};
    });
    const result = await executeVscodeCommand(12345, 'Varro: Show File Diffs', {
      alreadySelectedCommand: 'Varro: Hide File Diffs',
    });
    assert.equal(result?.alreadySelected === true, alreadyEnabled);
    assert.equal(
      sent.filter((request) => request.params.key === 'Enter').length,
      alreadyEnabled ? 0 : 2
    );
    assert.equal(
      sent.filter((request) => request.params.key === 'Escape').length,
      alreadyEnabled ? 2 : 0
    );
  });
}

function fakeElement(rect, { src = '', title = '' } = {}) {
  return {
    src,
    title,
    contains(node) {
      return node === this;
    },
    getBoundingClientRect: () => ({
      ...rect,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
    }),
  };
}

function fakeWorkbenchDocument({ iframes, sidebars, sashes }) {
  return {
    elementFromPoint(x, y) {
      return sashes.find((element) => {
        const rect = element.getBoundingClientRect();
        return x >= rect.x && x < rect.right && y >= rect.y && y < rect.bottom;
      });
    },
    querySelectorAll(selector) {
      if (selector === 'iframe.webview') return iframes;
      if (selector === '.part.auxiliarybar, .part.sidebar') return sidebars;
      if (selector === '.monaco-sash.vertical:not(.disabled)') return sashes;
      throw new Error(`Unexpected selector: ${selector}`);
    },
  };
}

test('accepts a changed Varro target without requiring an unavailable polling frame', () => {
  assert.equal(hasRecreatedVarroTarget('old', 'new', false), true);
  assert.equal(hasRecreatedVarroTarget('same', 'same', true), false);
  assert.equal(hasRecreatedVarroTarget(undefined, 'new', false), false);
  assert.equal(hasRecreatedVarroTarget(undefined, 'new', true), true);
});

test('locates a detached Varro webview overlay by its sidebar geometry', () => {
  const geometry = getVscodeSidebarGeometry(
    fakeWorkbenchDocument({
      iframes: [
        fakeElement(
          { x: 1141, y: 68, width: 289, height: 790 },
          { src: 'vscode-webview://varro/?extensionId=koltyakov.varro' }
        ),
      ],
      sidebars: [
        fakeElement({ x: 48, y: 35, width: 296, height: 829 }),
        fakeElement({ x: 1140, y: 35, width: 292, height: 829 }),
      ],
      sashes: [
        fakeElement({ x: 344, y: 35, width: 4, height: 833 }),
        fakeElement({ x: 1141, y: 870, width: 4, height: 15 }),
        fakeElement({ x: 1136, y: 35, width: 4, height: 833 }),
      ],
    }),
    1440
  );

  assert.deepEqual(geometry, {
    frame: [1141, 68, 289, 790],
    sashX: 1138,
    viewportWidth: 1440,
  });
});

test('does not treat a detached Varro webview outside the sidebars as visible there', () => {
  const geometry = getVscodeSidebarGeometry(
    fakeWorkbenchDocument({
      iframes: [
        fakeElement(
          { x: 400, y: 68, width: 600, height: 790 },
          { src: 'vscode-webview://varro/?extensionId=koltyakov.varro' }
        ),
      ],
      sidebars: [fakeElement({ x: 1140, y: 35, width: 292, height: 829 })],
      sashes: [fakeElement({ x: 1136, y: 35, width: 4, height: 833 })],
    }),
    1440
  );

  assert.deepEqual(geometry, {
    error: 'expected one visible Varro sidebar iframe, found 0',
  });
});

test('writes atomic launch metadata for the tracked process', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vscode-launch-test-'));
  const metadataPath = path.join(root, 'launch.json');

  try {
    const metadata = await writeVscodeLaunchMetadata(metadataPath, {
      pid: process.pid,
      executable: process.execPath,
      profileRoot: root,
      userDataDir: path.join(root, 'u'),
      extensionsDir: path.join(root, 'e'),
      workspace: process.cwd(),
      remoteDebuggingPort: 9222,
      sidebarWidth: 486,
    });
    const saved = JSON.parse(await readFile(metadataPath, 'utf8'));

    assert.equal(saved.pid, process.pid);
    assert.equal(saved.executable, process.execPath);
    assert.equal(saved.userDataDir, path.join(root, 'u'));
    assert.equal(saved.remoteDebuggingPort, 9222);
    assert.equal(saved.sidebarWidth, 486);
    assert.match(saved.birthIdentity, new RegExp(`^${process.platform}:`));
    assert.deepEqual(saved, metadata);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('matches all identity-bearing launch arguments', () => {
  const launch = {
    executable: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    profileRoot: '/tmp/vfz-safe',
    userDataDir: '/tmp/vfz-safe/u',
    extensionsDir: '/tmp/vfz-safe/e',
    workspace: '/projects/opencode',
    remoteDebuggingPort: 9222,
  };
  const command = `${launch.executable} --remote-debugging-port=9222 --user-data-dir=/tmp/vfz-safe/u --extensions-dir=/tmp/vfz-safe/e /projects/opencode`;

  assert.equal(vscodeLaunchCommandMatches(command, launch), true);
  assert.equal(
    vscodeLaunchCommandMatches(command, { ...launch, remoteDebuggingPort: 9333 }),
    false
  );
  assert.equal(vscodeLaunchCommandMatches(command, { ...launch, workspace: '/projects' }), false);
});

test('reserves an available loopback port', async () => {
  const port = await reserveLoopbackPort();
  assert.equal(Number.isInteger(port), true);
  assert.equal(port > 0, true);
});

test(
  'does not match an unrelated process profile',
  { skip: process.platform === 'win32' },
  async () => {
    await assert.rejects(
      waitForVscodeProcess(process.execPath, '/tmp/varro-profile-that-does-not-exist', 1),
      /Could not find the VS Code process/
    );
  }
);

test('rejects pending CDP requests and removes listeners when the socket closes', async () => {
  const socket = new FakeSocket();
  const client = createCdpRequestClient(socket, 1_000);
  const pending = client.call('Runtime.evaluate', { expression: '1' });

  assert.equal(client.pendingCount(), 1);
  assert.equal(socket.listenerCount('message'), 1);
  socket.emit('close');

  await assert.rejects(pending, /socket closed/);
  assert.equal(client.pendingCount(), 0);
  assert.equal(socket.listenerCount('message'), 0);
  assert.equal(socket.listenerCount('close'), 0);
  assert.equal(socket.listenerCount('error'), 0);
});

test('times out a CDP request without retaining its pending entry', async () => {
  const socket = new FakeSocket();
  const client = createCdpRequestClient(socket, 1);

  await assert.rejects(client.call('Runtime.evaluate'), /timed out/);
  assert.equal(client.pendingCount(), 0);
  client.dispose();
  assert.equal(socket.listenerCount('message'), 0);
});

test('a CDP socket that never opens is closed instead of waiting forever', async (t) => {
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });
  const sockets = [];
  globalThis.WebSocket = class extends FakeSocket {
    constructor() {
      super();
      sockets.push(this);
    }
    close() {
      this.closed = true;
    }
  };
  await assert.rejects(openCdpSocket('ws://127.0.0.1/test', 20), /did not open within 20ms/);
  assert.equal(sockets[0].closed, true);

  const early = openCdpSocket('ws://127.0.0.1/test', 60_000);
  sockets[1].emit('close');
  await assert.rejects(early, /closed before it opened/);
});
