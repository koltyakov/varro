import { execFile } from 'node:child_process';
import { access, rename, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_CDP_REQUEST_TIMEOUT_MS = 15_000;

const CDP_CONNECT_TIMEOUT_MS = 5_000;
const PROCESS_PROBE = { timeout: 5_000 };

export function createCdpRequestClient(socket, timeoutMs = DEFAULT_CDP_REQUEST_TIMEOUT_MS) {
  let requestId = 0;
  let disposed = false;
  const pending = new Map();

  const removeListeners = () => {
    socket.removeEventListener('message', handleMessage);
    socket.removeEventListener('close', handleClose);
    socket.removeEventListener('error', handleError);
  };
  const rejectPending = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  const terminate = (error) => {
    if (disposed) return;
    disposed = true;
    removeListeners();
    rejectPending(error);
  };
  function handleMessage(event) {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  }
  function handleClose() {
    terminate(new Error('CDP socket closed before the request completed'));
  }
  function handleError() {
    terminate(new Error('CDP socket failed before the request completed'));
  }

  socket.addEventListener('message', handleMessage);
  socket.addEventListener('close', handleClose);
  socket.addEventListener('error', handleError);

  return {
    call(method, params = {}) {
      if (disposed) return Promise.reject(new Error('CDP request client is closed'));
      return new Promise((resolve, reject) => {
        const id = ++requestId;
        const timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          reject(new Error(`CDP request ${method} timed out after ${String(timeoutMs)}ms`));
        }, timeoutMs);
        pending.set(id, { reject, resolve, timer });
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
    dispose() {
      terminate(new Error('CDP request client was disposed'));
    },
    pendingCount() {
      return pending.size;
    },
  };
}

export const listCdpTargets = (port) =>
  fetch(`http://127.0.0.1:${String(port)}/json/list`, {
    signal: AbortSignal.timeout(CDP_CONNECT_TIMEOUT_MS),
  }).then((response) => response.json());

export const isVscodeWorkbenchTarget = (target) =>
  target.type === 'page' && target.title.includes('[Extension Development Host]');

export async function openCdpSocket(url, timeoutMs = CDP_CONNECT_TIMEOUT_MS) {
  const socket = new WebSocket(url);
  let timer;
  try {
    await new Promise((resolve, reject) => {
      const fail = (reason) => () => reject(new Error(`CDP socket ${reason}: ${url}`));
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', fail('failed to open'), { once: true });
      socket.addEventListener('close', fail('closed before it opened'), { once: true });
      timer = setTimeout(fail(`did not open within ${String(timeoutMs)}ms`), timeoutMs);
    });
  } catch (error) {
    socket.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return socket;
}

/** Dispatches one native press and release at a point through any client exposing `call`. */
export async function dispatchCdpClick(
  client,
  point,
  { button = 'left', pressed = 1, modifiers } = {}
) {
  for (const [type, buttons] of [
    ['mousePressed', pressed],
    ['mouseReleased', 0],
  ]) {
    const event = { type, ...point, button, buttons, clickCount: 1 };
    if (modifiers !== undefined) event.modifiers = modifiers;
    await client.call('Input.dispatchMouseEvent', event);
  }
}

/** Resolves the VS Code GUI executable; `expected` completes the not-found guidance. */
export async function resolveVscodeExecutable(expected) {
  const configured = process.env.VARRO_VSCODE_EXECUTABLE?.trim();
  if (configured) {
    await access(configured);
    return configured;
  }

  const candidates =
    process.platform === 'darwin'
      ? ['/Applications/Visual Studio Code.app/Contents/MacOS/Code']
      : process.platform === 'win32'
        ? [
            path.join(process.env.LOCALAPPDATA || '', 'Programs/Microsoft VS Code/Code.exe'),
            path.join(process.env.ProgramFiles || '', 'Microsoft VS Code/Code.exe'),
          ]
        : ['/usr/share/code/code', '/usr/share/code-insiders/code-insiders'];

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }

  throw new Error(
    `Could not locate the VS Code application executable; set VARRO_VSCODE_EXECUTABLE to ${expected}`
  );
}

export async function writeVscodeLaunchMetadata(filePath, details) {
  const birthIdentity = await readProcessBirthIdentity(details.pid);
  const metadata = {
    version: 1,
    launchedAt: new Date().toISOString(),
    pid: details.pid,
    birthIdentity,
    executable: details.executable,
    profileRoot: details.profileRoot,
    userDataDir: details.userDataDir,
    extensionsDir: details.extensionsDir,
    workspace: details.workspace,
    remoteDebuggingPort: details.remoteDebuggingPort ?? null,
    sidebarWidth: details.sidebarWidth ?? null,
  };
  const temporaryPath = `${filePath}.${String(process.pid)}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(metadata, null, 2)}\n`);
  await rename(temporaryPath, filePath);
  return metadata;
}

export function vscodeLaunchCommandMatches(command, launch) {
  const requiredArguments = [
    `--remote-debugging-port=${String(launch.remoteDebuggingPort)}`,
    `--user-data-dir=${launch.userDataDir}`,
    `--extensions-dir=${launch.extensionsDir}`,
  ];
  const hasArgument = (argument) => command.includes(`${argument} `) || command.endsWith(argument);
  return (
    path.dirname(launch.userDataDir) === launch.profileRoot &&
    path.dirname(launch.extensionsDir) === launch.profileRoot &&
    command.startsWith(`${launch.executable} `) &&
    requiredArguments.every(hasArgument) &&
    command.endsWith(` ${launch.workspace}`)
  );
}

export async function verifyVscodeLaunchIdentity(launch) {
  if (!Number.isInteger(launch.pid) || launch.pid <= 0 || !launch.birthIdentity) {
    throw new Error('Launch metadata does not contain a valid process identity');
  }
  if (!Number.isInteger(launch.remoteDebuggingPort) || launch.remoteDebuggingPort <= 0) {
    throw new Error('Launch metadata does not contain a valid remote debugging port');
  }
  const [birthIdentity, commandResult] =
    process.platform === 'win32'
      ? await readWindowsProcess(launch.pid).then((processInfo) => [
          processInfo ? `win32:${processInfo.birthIdentity}` : null,
          { stdout: processInfo?.command?.replaceAll('"', '') ?? '' },
        ])
      : await Promise.all([
          readProcessBirthIdentity(launch.pid),
          execFileAsync('ps', ['-p', String(launch.pid), '-o', 'command='], PROCESS_PROBE),
        ]);
  if (birthIdentity !== launch.birthIdentity) {
    throw new Error(`VS Code process ${String(launch.pid)} no longer matches its launch identity`);
  }
  const command = commandResult.stdout.trim();
  if (!vscodeLaunchCommandMatches(command, launch)) {
    throw new Error(`VS Code process ${String(launch.pid)} no longer matches its launch metadata`);
  }
  const targets = await fetch(`http://127.0.0.1:${String(launch.remoteDebuggingPort)}/json/list`, {
    signal: AbortSignal.timeout(CDP_CONNECT_TIMEOUT_MS),
  }).then((response) => {
    if (!response.ok) throw new Error(`CDP endpoint returned HTTP ${String(response.status)}`);
    return response.json();
  });
  const workbenches = targets.filter(isVscodeWorkbenchTarget);
  if (workbenches.length !== 1) {
    throw new Error(
      `Launch CDP endpoint has ${String(workbenches.length)} Extension Development Host targets`
    );
  }
}

export function reserveLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node's socket boundary returns either an address object or a pipe name.
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not reserve a VS Code debugging port'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function bringTargetToFront(webSocketDebuggerUrl) {
  const socket = await openCdpSocket(webSocketDebuggerUrl);
  const requests = createCdpRequestClient(socket);
  try {
    return await requests.call('Page.bringToFront');
  } finally {
    requests.dispose();
    socket.close();
  }
}

export function hasRecreatedVarroTarget(originalTargetId, currentTargetId, sawUnavailable) {
  if (!currentTargetId) return false;
  return originalTargetId ? currentTargetId !== originalTargetId : sawUnavailable;
}

export function getVscodeSidebarGeometry(documentValue, viewportWidth) {
  const sidebarRects = [...documentValue.querySelectorAll('.part.auxiliarybar, .part.sidebar')].map(
    (element) => element.getBoundingClientRect()
  );
  const candidates = [...documentValue.querySelectorAll('iframe.webview')].filter((iframe) => {
    if (!iframe.src.includes('extensionId=koltyakov.varro') && !iframe.title.includes('Varro')) {
      return false;
    }
    const frame = iframe.getBoundingClientRect();
    const centerX = frame.x + frame.width / 2;
    const centerY = frame.y + frame.height / 2;
    return (
      frame.width > 0 &&
      frame.height > 0 &&
      sidebarRects.some(
        (sidebar) =>
          centerX >= sidebar.x &&
          centerX <= sidebar.right &&
          centerY >= sidebar.y &&
          centerY <= sidebar.bottom
      )
    );
  });
  if (candidates.length !== 1) {
    return {
      error: `expected one visible Varro sidebar iframe, found ${String(candidates.length)}`,
    };
  }

  const frame = candidates[0].getBoundingClientRect();
  const y = frame.y + frame.height / 2;
  const sash = [...documentValue.querySelectorAll('.monaco-sash.vertical:not(.disabled)')]
    .map((element) => {
      const rect = element.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      return { element, x, distance: Math.min(Math.abs(x - frame.x), Math.abs(x - frame.right)) };
    })
    .filter(({ distance }) => distance < 12)
    .toSorted((left, right) => left.distance - right.distance)
    .find(({ element, x }) => element.contains(documentValue.elementFromPoint(x, y)));
  if (!sash) return { error: 'could not find a vertical sash beside the Varro sidebar iframe' };
  return {
    frame: [frame.x, frame.y, frame.width, frame.height],
    sashX: sash.x,
    viewportWidth,
  };
}

export async function executeVscodeCommand(
  remoteDebuggingPort,
  commandLabel,
  { alreadySelectedCommand } = {}
) {
  const targets = await listCdpTargets(remoteDebuggingPort);
  const workbenches = targets.filter(isVscodeWorkbenchTarget);
  if (workbenches.length !== 1 || !workbenches[0]?.webSocketDebuggerUrl) {
    throw new Error(`Expected one VS Code workbench target, found ${String(workbenches.length)}`);
  }
  const socket = await openCdpSocket(workbenches[0].webSocketDebuggerUrl);
  const requests = createCdpRequestClient(socket);
  try {
    const dismissPalette = async () => {
      for (const type of ['keyDown', 'keyUp']) {
        await requests.call('Input.dispatchKeyEvent', {
          type,
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
        });
      }
    };
    const pollPalette = async (expression) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const response = await requests.call('Runtime.evaluate', {
          expression,
          returnByValue: true,
        });
        if (response.result?.value === true) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    };
    const waitForPalette = async (expression, description) => {
      if (!(await pollPalette(expression)))
        throw new Error(`VS Code command palette ${description}: ${commandLabel}`);
    };
    const openPalette = async () => {
      // F1 reaches whichever frame owns keyboard focus. Activate the workbench page first, as a
      // reload does, so a background window or busy webview cannot leave the shortcut unhandled.
      await requests.call('Page.bringToFront');
      // A click just before this can hand focus back to its webview after the palette opens. The
      // command would then be typed into the composer, so let that focus change finish first.
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (const type of ['keyDown', 'keyUp']) {
        await requests.call('Input.dispatchKeyEvent', {
          type,
          key: 'F1',
          code: 'F1',
          windowsVirtualKeyCode: 112,
          modifiers: 0,
        });
      }
    };
    const focusedPalette = `document.activeElement?.matches('.quick-input-widget input') && document.activeElement.getBoundingClientRect().height > 0`;
    await openPalette();
    if (!(await pollPalette(focusedPalette))) {
      // Record where focus was so an unreproduced miss leaves evidence, then retry the
      // shortcut once from a clean state. Nothing has been typed yet, so the retry is safe.
      const focus = await requests.call('Runtime.evaluate', {
        expression: `(() => {
          const active = document.activeElement;
          return {
            hasFocus: document.hasFocus(),
            active: active ? active.tagName + '.' + String(active.className).split(' ').slice(0, 2).join('.') : null,
            paletteVisible: [...document.querySelectorAll('.quick-input-widget')].some((element) => element.getBoundingClientRect().height > 0),
          };
        })()`,
        returnByValue: true,
      });
      await dismissPalette();
      await openPalette();
      if (!(await pollPalette(focusedPalette))) {
        throw new Error(
          `VS Code command palette did not receive focus: ${commandLabel} (first attempt focus: ${JSON.stringify(focus.result?.value ?? null)})`
        );
      }
    }
    // Searching for "Show" filters out "Hide" when file diffs are already on.
    // Keep both possible labels in the results, then match the exact command below.
    const search = alreadySelectedCommand
      ? commandLabel
          .split(' ')
          .filter((word) => alreadySelectedCommand.split(' ').includes(word))
          .join(' ')
      : commandLabel;
    await requests.call('Input.insertText', { text: search || commandLabel });
    const commandRow = `[...document.querySelectorAll('.quick-input-list .monaco-list-row')].find(row => row.querySelector('.label-name')?.textContent?.trim() === ${JSON.stringify(commandLabel)})`;
    try {
      await waitForPalette(
        `(${focusedPalette}) && (${commandRow})?.getBoundingClientRect().height > 0`,
        'did not find the requested command'
      );
    } catch (error) {
      if (alreadySelectedCommand) {
        const selected = await requests.call('Runtime.evaluate', {
          expression: `[...document.querySelectorAll('.quick-input-list .monaco-list-row')].some(row => row.querySelector('.label-name')?.textContent?.trim() === ${JSON.stringify(alreadySelectedCommand)} && row.getBoundingClientRect().height > 0)`,
          returnByValue: true,
        });
        if (selected.result?.value === true) {
          await dismissPalette();
          return { alreadySelected: true };
        }
      }
      if (
        commandLabel !== 'Varro: Focus on Varro View' ||
        !(error instanceof Error) ||
        !error.message.startsWith('VS Code command palette did not find the requested command:')
      ) {
        await dismissPalette();
        throw error;
      }
      // Cold VS Code workbenches can expose the container before its generated focus command.
      await dismissPalette();
      const response = await requests.call('Runtime.evaluate', {
        expression: `(() => {
          const points = [...document.querySelectorAll('a[aria-label="Varro"]')].flatMap(element => {
            const rect = element.getBoundingClientRect();
            const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
            if (rect.width <= 0 || rect.height <= 0 || x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return [];
            const hit = document.elementFromPoint(x, y);
            return hit && element.contains(hit) ? [{ x, y }] : [];
          });
          return points.length === 1 ? points[0] : null;
        })()`,
        returnByValue: true,
      });
      const point = response.result?.value;
      if (!point) throw error;
      await dispatchCdpClick(requests, point);
      return;
    }
    // Search results can move between measuring a row and clicking it. Select the
    // exact focused result with native keys so a neighboring command cannot run.
    let selected = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const response = await requests.call('Runtime.evaluate', {
        expression: `(${commandRow})?.classList.contains('focused') === true`,
        returnByValue: true,
      });
      if (response.result?.value === true) {
        selected = true;
        break;
      }
      for (const type of ['keyDown', 'keyUp']) {
        await requests.call('Input.dispatchKeyEvent', {
          type,
          key: 'ArrowDown',
          code: 'ArrowDown',
          windowsVirtualKeyCode: 40,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!selected) {
      await dismissPalette();
      throw new Error(`VS Code command could not be selected: ${commandLabel}`);
    }
    for (const type of ['keyDown', 'keyUp']) {
      await requests.call('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      });
    }
  } finally {
    requests.dispose();
    socket.close();
  }
}

export async function waitForVscodeProcess(executable, userDataDir, timeoutMs = 15_000) {
  const expectedArgument = `--user-data-dir=${userDataDir}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const { stdout } = await execFileAsync('ps', ['axww', '-o', 'pid=,command='], {
      ...PROCESS_PROBE,
      maxBuffer: 8 * 1024 * 1024,
    });
    const candidates = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = /^(\d+)\s+(.+)$/.exec(line);
        return match ? { pid: Number(match[1]), command: match[2] } : null;
      })
      .filter(
        (candidate) =>
          candidate &&
          candidate.command.startsWith(`${executable} `) &&
          candidate.command.split(' ').includes(expectedArgument)
      );

    if (candidates.length === 1) return candidates[0].pid;
    if (candidates.length > 1) {
      throw new Error(`Found multiple VS Code processes for profile ${userDataDir}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`Could not find the VS Code process for profile ${userDataDir}`);
}

export async function resizeVscodeSidebar(remoteDebuggingPort, targetWidth, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  const geometryExpression = `(${getVscodeSidebarGeometry.toString()})(document, window.innerWidth)`;
  let lastError = null;
  let lastWidth = null;

  while (Date.now() < deadline) {
    try {
      const targets = await listCdpTargets(remoteDebuggingPort);
      const workbench = targets.find(isVscodeWorkbenchTarget);
      if (!workbench?.webSocketDebuggerUrl)
        throw new Error('VS Code workbench target is not ready');

      const socket = await openCdpSocket(workbench.webSocketDebuggerUrl);
      const requests = createCdpRequestClient(socket, Math.max(1, deadline - Date.now()));
      try {
        const geometry = await requests.call('Runtime.evaluate', {
          expression: geometryExpression,
          returnByValue: true,
        });
        const value = geometry.result.value;
        if (!value || value.error) {
          throw new Error(value?.error || 'Varro iframe or secondary-sidebar sash is not ready');
        }

        lastWidth = value.frame[2];
        if (Math.abs(lastWidth - targetWidth) <= 1) return Math.round(lastWidth);
        const sidebarOnRight = value.frame[0] + lastWidth / 2 > value.viewportWidth / 2;
        const targetX =
          value.sashX + (sidebarOnRight ? lastWidth - targetWidth : targetWidth - lastWidth);
        const y = value.frame[1] + value.frame[3] / 2;
        // On Windows a single move between press and release can leave the sash
        // at its original width. Hover first and give VS Code a drag in progress.
        for (const [type, x, buttons] of [
          ['mouseMoved', value.sashX, 0],
          ['mousePressed', value.sashX, 1],
          ['mouseMoved', (value.sashX + targetX) / 2, 1],
          ['mouseMoved', targetX, 1],
          ['mouseReleased', targetX, 0],
        ]) {
          if (process.platform === 'win32') await new Promise((resolve) => setTimeout(resolve, 42));
          await requests.call('Input.dispatchMouseEvent', {
            type,
            x,
            y,
            button: 'left',
            buttons,
            clickCount: 1,
          });
        }
        const measured = await requests.call('Runtime.evaluate', {
          expression: geometryExpression,
          returnByValue: true,
        });
        const measuredValue = measured.result.value;
        if (!measuredValue || measuredValue.error) {
          throw new Error(
            measuredValue?.error || 'Varro iframe or secondary-sidebar sash is not ready'
          );
        }
        lastWidth = measuredValue.frame[2];
        if (Math.abs(lastWidth - targetWidth) <= 1) {
          return Math.round(lastWidth);
        }
      } finally {
        requests.dispose();
        socket.close();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastError = JSON.stringify(message.slice(0, 500));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  throw new Error(
    `Could not resize the Varro sidebar to ${String(targetWidth)}px${lastWidth === null ? '' : ` (last measured ${String(lastWidth)}px)`}${lastError === null ? '' : `; last error: ${lastError}`}`
  );
}

export async function reloadVscodeWindow(
  remoteDebuggingPort,
  timeoutMs = 20_000,
  expectedVarroTargetId = null
) {
  const targets = await listCdpTargets(remoteDebuggingPort);
  const workbench = targets.find(isVscodeWorkbenchTarget);
  if (!workbench?.webSocketDebuggerUrl) throw new Error('VS Code workbench target is not ready');
  const originalVarroTargetIds = new Set(
    targets
      .filter(
        (target) => target.type === 'iframe' && target.url.includes('extensionId=koltyakov.varro')
      )
      .map((target) => target.id)
  );
  if (expectedVarroTargetId && !originalVarroTargetIds.has(expectedVarroTargetId)) {
    throw new Error(
      `Requested Varro target ${expectedVarroTargetId} is not attached to the workbench`
    );
  }

  await executeVscodeCommand(remoteDebuggingPort, 'Developer: Reload Window');

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const currentTargets = await listCdpTargets(remoteDebuggingPort);
      const currentWorkbench = currentTargets.find(isVscodeWorkbenchTarget);
      const varroTargets = currentTargets.filter(
        (target) => target.type === 'iframe' && target.url.includes('extensionId=koltyakov.varro')
      );
      const hasRecreatedVarro = varroTargets.some(
        (target) => !originalVarroTargetIds.has(target.id)
      );
      if (currentWorkbench?.webSocketDebuggerUrl && hasRecreatedVarro) {
        await bringTargetToFront(currentWorkbench.webSocketDebuggerUrl);
        return;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('VS Code did not finish reloading the Varro webview');
}

async function readProcessBirthIdentity(pid) {
  if (process.platform === 'win32') {
    const processInfo = await readWindowsProcess(pid);
    if (!processInfo) throw new Error(`VS Code process ${String(pid)} is unavailable`);
    return `win32:${processInfo.birthIdentity}`;
  }
  const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='], PROCESS_PROBE);
  const startedAt = stdout.trim();
  if (!startedAt) throw new Error(`Could not read start time for VS Code process ${String(pid)}`);
  return `${process.platform}:${startedAt}`;
}

export async function readWindowsProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid VS Code process ID');
  // PowerShell startup plus the first CIM query can exceed 10s on cold Windows CI runners.
  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference = 'Stop'; $p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; ` +
        "if (!$p) { 'null'; exit }; " +
        // CIM can retain a terminated process while Electron/CDP still holds its handle.
        `$live = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
        "if (!$live -or $live.HasExited) { 'null'; exit }; " +
        '@{ command = $p.CommandLine; birthIdentity = $p.CreationDate.ToUniversalTime().Ticks.ToString() } | ConvertTo-Json -Compress',
    ],
    { timeout: 60_000 }
  );
  return JSON.parse(stdout);
}
