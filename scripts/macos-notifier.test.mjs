// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let directory = '';
let executable = '';
let dismissalExecutable = '';

before(async () => {
  if (process.platform !== 'darwin') return;
  directory = await mkdtemp(join(tmpdir(), 'varro-notification-response-'));
  executable = join(directory, 'response-test');
  await run(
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
      join(root, 'native/macos-notifications/response.test.m'),
      '-o',
      executable,
    ],
    { timeout: 30_000 }
  );
  dismissalExecutable = join(directory, 'dismissal-test');
  await run(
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
      join(root, 'native/macos-notifications/dismissal.test.m'),
      '-o',
      dismissalExecutable,
    ],
    { timeout: 30_000 }
  );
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
for (const scenario of [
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
        [scenario.action, scenario.url, scenario.result],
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
  });
}
