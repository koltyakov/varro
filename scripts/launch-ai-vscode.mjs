import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireIsolatedTestServer, testServerOrigin } from './ai-test-isolation.mjs';
import { startAiTestServer } from './ai-test-server.mjs';
import { copyHostModelPreferences } from './ai-test-host-settings.mjs';
import { isolateVarroTestState } from './varro-test-state.mjs';

import {
  executeVscodeCommand,
  reserveLoopbackPort,
  resolveVscodeExecutable,
  resizeVscodeSidebar,
  waitForVscodeProcess,
  writeVscodeLaunchMetadata,
} from './vscode-launch-process.mjs';
import { prepareTestWindow } from './vscode-test-window.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const executable = await resolveVscodeExecutable('the GUI executable');
const workspace = path.resolve(process.env.VARRO_AI_WORKSPACE?.trim() || projectRoot);
await access(workspace);
const replayUrl = process.env.VARRO_AI_REPLAY_URL;
const managedServer =
  !replayUrl && !process.env.VARRO_AI_SERVER_URL ? await startAiTestServer(workspace) : undefined;
const testServerUrl = testServerOrigin(
  replayUrl ?? process.env.VARRO_AI_SERVER_URL ?? managedServer?.url
);
// A failed editor launch must not leave its automatically provisioned server running.
let launchComplete = false;
let editorMetadataPath = null;
process.once('beforeExit', () => {
  if (!launchComplete)
    managedServer?.stop().catch((error) => {
      process.stderr.write(`Failed to stop AI test server: ${error.stack || error.message}\n`);
      process.exitCode = 1;
    });
});
process.once('uncaughtException', (error) => {
  const fail = () => {
    process.stderr.write(`${error.stack || error.message}\n`);
    if (editorMetadataPath)
      process.stderr.write(`The editor is still running. Launch metadata: ${editorMetadataPath}\n`);
    process.exit(1);
  };
  (managedServer?.stop() ?? Promise.resolve()).then(fail, (cleanupError) => {
    process.stderr.write(
      `Failed to stop AI test server: ${cleanupError.stack || cleanupError.message}\n`
    );
    fail();
  });
});
let isolation;
if (replayUrl) {
  const response = await fetch(new URL('/varro/test-isolation', testServerUrl), {
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok || (await response.json()).kind !== 'read-only-replay') {
    throw new Error('The replay endpoint is not a read-only replay server');
  }
} else {
  isolation =
    managedServer?.isolation ?? (await requireIsolatedTestServer(testServerUrl, workspace));
}
// Keep this short because macOS limits local IPC socket paths to roughly 103 bytes.
const profileRoot = await mkdtemp(path.join(os.tmpdir(), 'vfz-'));
const userData = path.join(profileRoot, 'u');
const extensions = path.join(profileRoot, 'e');
await mkdir(userData);
await mkdir(extensions);
await mkdir(path.join(userData, 'User'));
if (managedServer) {
  const hostUserData =
    process.env.VARRO_AI_HOST_USER_DATA ||
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library/Application Support/Code')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || '', 'Code')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Code'));
  await copyHostModelPreferences(hostUserData, userData);
}
// Varro reads its executable path from user settings only, so a caller's CLI goes in this profile.
const userSettings = {
  'varro.server.port': Number(new URL(testServerUrl).port),
  'varro.server.autoStart': false,
  'varro.server.autoUpdate': false,
};
const serverCommand = process.env.VARRO_AI_SERVER_COMMAND?.trim();
if (serverCommand) userSettings['varro.server.command'] = serverCommand;
await writeFile(path.join(userData, 'User/settings.json'), JSON.stringify(userSettings));
const remoteDebuggingPort = await reserveLoopbackPort();
const configuredSidebarWidth = Number(process.env.VARRO_AI_SIDEBAR_WIDTH ?? 486);
if (!Number.isFinite(configuredSidebarWidth) || configuredSidebarWidth < 300) {
  throw new Error('VARRO_AI_SIDEBAR_WIDTH must be a number of at least 300 CSS pixels');
}

const environment = { ...process.env };
delete environment.ELECTRON_RUN_AS_NODE;
delete environment.OPENCODE_PID;
environment.VARRO_TEST_SERVER_URL = testServerUrl;
environment.XDG_DATA_HOME = isolation?.xdgDataHome ?? path.join(profileRoot, 'data');
environment.XDG_STATE_HOME = path.join(profileRoot, 'state');
environment.XDG_CACHE_HOME = path.join(profileRoot, 'cache');
environment.XDG_CONFIG_HOME = managedServer?.configHome ?? path.join(profileRoot, 'config');
environment.OPENCODE_DB = isolation?.sourceDatabase ?? path.join(profileRoot, 'opencode.db');
environment.OPENCODE_PID = '';
await isolateVarroTestState(environment, profileRoot);

const testWindow = await prepareTestWindow();
const vscodeArgs = [
  ...testWindow.args,
  '--no-sandbox',
  '--disable-gpu-sandbox',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-updates',
  '--disable-workspace-trust',
  '--skip-welcome',
  '--skip-release-notes',
  '--new-window',
  '--remote-debugging-address=127.0.0.1',
  `--remote-debugging-port=${String(remoteDebuggingPort)}`,
  `--user-data-dir=${userData}`,
  `--extensions-dir=${extensions}`,
  `--extensionDevelopmentPath=${projectRoot}`,
  workspace,
];
const launchExecutable = process.platform === 'darwin' ? '/usr/bin/open' : executable;
const launchArgs =
  process.platform === 'darwin'
    ? [
        '-n',
        ...(testWindow.background ? ['-g'] : []),
        '-a',
        path.resolve(executable, '../../..'),
        ...[
          'VARRO_TEST_SERVER_URL',
          'VARRO_TEST_STATE_ROOT',
          'HOME',
          'USERPROFILE',
          'LOCALAPPDATA',
          'TMPDIR',
          'TMP',
          'TEMP',
          'XDG_DATA_HOME',
          'XDG_STATE_HOME',
          'XDG_CACHE_HOME',
          'XDG_CONFIG_HOME',
          'OPENCODE_DB',
          'OPENCODE_PID',
          'OPENCODE_SERVER_USERNAME',
          'OPENCODE_SERVER_PASSWORD',
        ]
          .filter((key) => environment[key] !== undefined)
          .flatMap((key) => ['--env', `${key}=${environment[key]}`]),
        '--args',
        ...vscodeArgs,
      ]
    : vscodeArgs;
// Preserve recovery identifiers before macOS hands the launch to LaunchServices.
if (process.env.VARRO_AI_LAUNCH_INTENT) {
  await writeFile(
    process.env.VARRO_AI_LAUNCH_INTENT,
    `${JSON.stringify(
      {
        executable,
        workspace,
        profileRoot,
        userDataDir: userData,
        extensionsDir: extensions,
        remoteDebuggingPort,
      },
      null,
      2
    )}\n`,
    { flag: 'wx', mode: 0o600 }
  );
}
const child = spawn(launchExecutable, launchArgs, {
  cwd: projectRoot,
  detached: true,
  env: environment,
  stdio: 'ignore',
});

await new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, 2_000);
  child.once('error', (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once('exit', (code, signal) => {
    clearTimeout(timer);
    if (process.platform === 'darwin' && code === 0) {
      resolve();
      return;
    }
    reject(
      new Error(
        `VS Code exited during startup (${signal ? `signal ${signal}` : `code ${String(code)}`})`
      )
    );
  });
});

const codePid =
  process.platform === 'darwin' ? await waitForVscodeProcess(executable, userData) : child.pid;
// Keep birth-aware recovery metadata even when focusing or sizing the webview fails.
const metadataPath = path.join(profileRoot, 'launch.json');
const metadata = await writeVscodeLaunchMetadata(metadataPath, {
  pid: codePid,
  executable,
  profileRoot,
  userDataDir: userData,
  extensionsDir: extensions,
  workspace,
  remoteDebuggingPort,
});
editorMetadataPath = metadataPath;
metadata.testServerUrl = testServerUrl;
metadata.varroTestStateRoot = environment.VARRO_TEST_STATE_ROOT;
metadata.isolation = isolation ?? { kind: 'read-only-replay' };
if (managedServer) metadata.managedServerRoot = managedServer.root;
await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
await testWindow.start();
// On a fresh Linux desktop, portal startup can consume 25 seconds before the
// workbench registers commands. Replay has a separate 90-second setup budget.
const focusDeadline = Date.now() + (replayUrl && process.platform === 'linux' ? 60_000 : 30_000);
let sidebarWidth;
while (true) {
  try {
    await executeVscodeCommand(remoteDebuggingPort, 'Varro: Focus on Varro View');
    sidebarWidth = await resizeVscodeSidebar(remoteDebuggingPort, configuredSidebarWidth, 2_000);
    break;
  } catch (error) {
    if (Date.now() >= focusDeadline) throw error;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
metadata.sidebarWidth = sidebarWidth;
await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });

child.unref();
launchComplete = true;
process.stdout.write(
  `Launched persistent VS Code Extension Development Host (Code PID ${String(metadata.pid)})\n`
);
process.stdout.write(`Profile: ${profileRoot}\n`);
process.stdout.write(`Workspace: ${workspace}\n`);
process.stdout.write(`Launch metadata: ${metadataPath}\n`);
process.stdout.write(`Remote debugging: http://127.0.0.1:${String(remoteDebuggingPort)}\n`);
process.stdout.write(`AI server: ${testServerUrl}\n`);
if (isolation) process.stdout.write(`AI data directory: ${isolation.data}\n`);
if (managedServer)
  process.stdout.write(
    `Controller credentials: ${path.join(managedServer.root, 'controller-env.json')}\n`
  );
process.stdout.write(`Varro sidebar width: ${String(sidebarWidth)}px\n`);
