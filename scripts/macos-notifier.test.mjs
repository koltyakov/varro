// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let directory = '';
let executable = '';
let dismissalExecutable = '';

/** @param {string} source @param {string} output */
function compile(source, output) {
  return run(
    '/usr/bin/xcrun',
    [
      'clang',
      '-fobjc-arc',
      '-framework',
      'Cocoa',
      '-framework',
      'CoreGraphics',
      '-framework',
      'UserNotifications',
      '-mmacosx-version-min=11.0',
      join(root, 'native/macos-notifications', source),
      '-o',
      output,
    ],
    { timeout: 30_000 }
  );
}

before(async () => {
  if (process.platform !== 'darwin') return;
  directory = await mkdtemp(join(tmpdir(), 'varro-notification-response-'));
  executable = join(
    directory,
    'notifications',
    'checksum',
    'Varro.app',
    'Contents',
    'MacOS',
    'response-test'
  );
  await mkdir(dirname(executable), { recursive: true });
  await mkdir(join(directory, 'notification-clicks'));
  dismissalExecutable = join(directory, 'dismissal-test');
  // The helpers are independent, so compile them in parallel.
  await Promise.all([
    compile('response.test.m', executable),
    compile('dismissal.test.m', dismissalExecutable),
  ]);
});

// A helper that times out cannot retract its marker. Without this, every later test fails too.
afterEach(async () => {
  if (directory) {
    await rm(join(directory, 'notification-clicks', key), { recursive: true, force: true });
  }
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

test(
  'dismisses only explicit window-owned IDs and waits for the center',
  {
    skip: process.platform !== 'darwin',
  },
  async () => {
    const { stdout } = await run(dismissalExecutable, [], { timeout: 5000 });
    assert.deepEqual(JSON.parse(stdout), {
      status: 'dismissed',
      ids: ['window-a-first', 'window-a-second'],
    });
  }
);

const url = 'vscode://file/Users/test/Project%20%231/Project.code-workspace';
const safeUrl = `${url}?windowId=_blank`;
const key = '0123456789abcdef'.repeat(4);
const callback = `vscode://koltyakov.varro/notification?session%3Dchild%26windowId%3D1#${key}`;

test(
  'a live sender takes the click without opening a VS Code URL',
  {
    skip: process.platform !== 'darwin',
  },
  async () => {
    const clicks = join(directory, 'notification-clicks');
    const watcher = watch(clicks, (_, name) => {
      if (name !== key) return;
      watcher.close();
      void rmdir(join(clicks, name));
    });
    try {
      const { stdout } = await run(executable, ['default', callback, 'success'], { timeout: 5000 });
      assert.deepEqual(JSON.parse(stdout), { events: ['complete'], url: '', exitCode: 0 });
      assert.deepEqual(await readdir(clicks), []);
    } finally {
      watcher.close();
    }
  }
);

test(
  'a helper that times out leaves its marker',
  { skip: process.platform !== 'darwin' },
  async () => {
    await assert.rejects(
      run(executable, ['default', callback, 'success', '1', '200'], { timeout: 5000 }),
      { code: 99 }
    );
    assert.deepEqual(await readdir(join(directory, 'notification-clicks')), [key]);
  }
);

test(
  'the next test starts without that marker',
  { skip: process.platform !== 'darwin' },
  async () => {
    assert.deepEqual(await readdir(join(directory, 'notification-clicks')), []);
  }
);

for (const scenario of [
  {
    name: 'retracts an unclaimed click and hands the original callback to VS Code',
    action: 'default',
    url: callback,
    result: 'success',
    events: ['open', 'complete'],
    code: 0,
  },
  {
    // Forty polls at this length take four seconds, longer than the harness allows.
    name: 'hands off an unclaimed click after a second even if every poll is slow',
    action: 'default',
    url: callback,
    result: 'success',
    sleepScale: '4',
    events: ['open', 'complete'],
    code: 0,
  },
  {
    name: 'does not signal a sender on dismissal',
    action: 'dismiss',
    url: callback,
    result: 'success',
    events: ['complete'],
    code: 0,
  },
  {
    name: 'protects other windows when opening an already-delivered encoded project URI',
    action: 'default',
    url,
    openedUrl: safeUrl,
    result: 'success',
    events: ['open', 'complete'],
    code: 0,
  },
  {
    name: 'acknowledges an open failure and reports it',
    action: 'default',
    url,
    openedUrl: safeUrl,
    result: 'failure',
    events: ['open', 'complete'],
    code: 6,
  },
  {
    name: 'opens a window-safe project URI before acknowledging the click',
    action: 'default',
    url: safeUrl,
    result: 'success',
    events: ['open', 'complete'],
    code: 0,
  },
  {
    name: 'protects other windows when opening an already-delivered folder URI',
    action: 'default',
    url: 'vscode://file/Users/test/project',
    openedUrl: 'vscode://file/Users/test/project?windowId=_blank',
    result: 'success',
    events: ['open', 'complete'],
    code: 0,
  },
  {
    name: 'does not open a project on dismissal',
    action: 'dismiss',
    url,
    result: 'success',
    events: ['complete'],
    code: 0,
  },
  {
    name: 'handles older notifications without a URL',
    action: 'default',
    url: '',
    result: 'success',
    events: ['complete'],
    code: 0,
  },
  {
    name: 'supports already-delivered chat links',
    action: 'default',
    url: 'vscode://koltyakov.varro/notification?session%3Dses_test%26windowId%3D42',
    result: 'success',
    events: ['open', 'complete'],
    code: 0,
  },
  {
    name: 'hands an encoded window-targeted chat and its saved workspace to VS Code unchanged',
    action: 'default',
    url: 'vscode://koltyakov.varro/notification?session%3Dchild%26root%3Droot%26directory%3D%252Frepo%26origin%3Dtest-origin%26project%3D%252Fwork%252FProject%2BNotes.code-workspace%26windowId%3D42',
    result: 'success',
    events: ['open', 'complete'],
    code: 0,
  },
  {
    name: 'opens the window-routed scratch callback unchanged before acknowledging the click',
    action: 'default',
    url: 'vscode://koltyakov.varro/notification?session=ses_test&root=ses_root&directory=%2Fvarro%2Fscratch&windowId=42',
    result: 'success',
    events: ['open', 'complete'],
    code: 0,
  },
  {
    name: 'rejects a non-editor protocol',
    action: 'default',
    url: 'https://file/Users/test/project',
    result: 'success',
    events: ['complete'],
    code: 0,
  },
  {
    name: 'rejects project links with action parameters',
    action: 'default',
    url: 'vscode://file/Users/test/project?session=other',
    result: 'success',
    events: ['complete'],
    code: 0,
  },
  {
    name: 'rejects a URL for a different extension',
    action: 'default',
    url: 'vscode://other.extension/notification',
    result: 'success',
    events: ['complete'],
    code: 0,
  },
  ...[
    'windowId=42',
    'windowId=_self',
    'windowId=_blank&session=other',
    'windowId=_blank&windowId=42',
  ].map((query) => ({
    name: `rejects unsafe project routing parameters: ${query}`,
    action: 'default',
    url: `vscode://file/Users/test/project?${query}`,
    result: 'success',
    events: ['complete'],
    code: 0,
  })),
]) {
  test(scenario.name, { skip: process.platform !== 'darwin' }, async () => {
    // The test process replaces NSWorkspace.openURL, so these checks open no application windows.
    const result = await new Promise((accept, reject) => {
      execFile(
        executable,
        [scenario.action, scenario.url, scenario.result, scenario.sleepScale ?? '1'],
        { timeout: 5000 },
        (error, stdout) => {
          if (error && error.code !== scenario.code) reject(error);
          else accept(JSON.parse(stdout));
        }
      );
    });
    assert.deepEqual(result, {
      events: scenario.events,
      url: scenario.events.includes('open') ? (scenario.openedUrl ?? scenario.url) : '',
      exitCode: scenario.code,
    });
    assert.deepEqual(await readdir(join(directory, 'notification-clicks')), []);
  });
}
