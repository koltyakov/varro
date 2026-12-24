/* oxlint-disable typescript/no-require-imports -- VS Code loads extension test suites as CommonJS. */
const assert = require('node:assert/strict');
const vscode = require('vscode');

const WAIT_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 25_000;
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(read, accept, description) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let value;
  while (Date.now() < deadline) {
    try {
      value = await read();
      if (accept(value)) return value;
    } catch (error) {
      value = error;
    }
    await delay(100);
  }
  const last = value instanceof Error ? value.message : JSON.stringify(value);
  assert.fail(`Timed out waiting for ${description}: ${last}`);
}

/** Connect to the document that Varro renders inside VS Code's nested webview frames. */
async function connectSidebar(port) {
  const { createCdpRequestClient, dispatchCdpClick, listCdpTargets, openCdpSocket } =
    await import('../vscode-launch-process.mjs');
  const targets = (await listCdpTargets(port)).filter(({ url }) =>
    url.startsWith('vscode-webview://')
  );
  for (const target of targets) {
    const socket = await openCdpSocket(target.webSocketDebuggerUrl);
    const client = createCdpRequestClient(socket);
    const contexts = [];
    socket.addEventListener('message', ({ data }) => {
      const { method, params } = JSON.parse(data);
      if (method === 'Runtime.executionContextCreated') contexts.push(params.context.id);
    });
    await client.call('Runtime.enable');
    for (const contextId of contexts) {
      const evaluate = async (fn, argument) => {
        const { result, exceptionDetails } = await client.call('Runtime.evaluate', {
          contextId,
          expression: `(${fn.toString()})(${JSON.stringify(argument) ?? ''})`,
          awaitPromise: true,
          returnByValue: true,
        });
        if (exceptionDetails)
          throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      };
      // Claim each document once, so a reload cannot reconnect to the one it is replacing.
      const claimed = await evaluate(() => {
        if (globalThis.__initialWebviewState?.webviewContext?.surface !== 'sidebar') return false;
        if (globalThis.selectionClaimed) return false;
        globalThis.selectionClaimed = true;
        return true;
      }).catch(() => false);
      if (!claimed) continue;
      return {
        evaluate,
        click: (point) => dispatchCdpClick(client, point),
        mouse: (type, point, details) =>
          client.call('Input.dispatchMouseEvent', { type, ...point, ...details }),
        close: () => {
          client.dispose();
          socket.close();
        },
      };
    }
    client.dispose();
    socket.close();
  }
  throw new Error(`No new Varro sidebar among ${String(targets.length)} webview targets`);
}

function readTranscript() {
  const list = document.querySelector('.interactive-list');
  const selection = getSelection().toString();
  const found = (pattern) => new Set(selection.match(pattern)).size;
  return {
    ready: !!list && !list.classList.contains('is-session-hydrating'),
    virtualized: !!list?.querySelector('.interactive-list-track.virtualized'),
    rows: list?.querySelectorAll('[data-msg-id]').length ?? 0,
    top: list?.scrollTop ?? 0,
    selected: {
      length: selection.length,
      prompts: found(/Prompt \d+\./g),
      starts: found(/Answer \d+ starts\./g),
      ends: found(/Answer \d+ ends\./g),
    },
  };
}

/** A point on visible transcript text that no overlay covers. */
function findTextPoint(selector) {
  const list = document.querySelector('.interactive-list');
  const bounds = list.getBoundingClientRect();
  for (const element of [...list.querySelectorAll(selector)].toReversed()) {
    const range = document.createRange();
    range.selectNodeContents(element);
    for (const rect of range.getClientRects()) {
      const point = { x: rect.left + 12, y: rect.top + rect.height / 2 };
      if (rect.width < 40 || point.y < bounds.top + 40 || point.y > bounds.bottom - 40) continue;
      if (element.contains(document.elementFromPoint(point.x, point.y))) return point;
    }
  }
  return null;
}

async function verifySelection(sidebar, turns, stage) {
  const read = () => sidebar.evaluate(readTranscript);
  const wheel = async (point, deltaY, steps) => {
    for (let step = 0; step < steps; step++) {
      await sidebar.mouse('mouseWheel', point, { deltaX: 0, deltaY });
      await delay(40);
    }
  };
  const textPoint = (selector) =>
    waitFor(() => sidebar.evaluate(findTextPoint, selector), Boolean, `${stage}: visible text`);
  const collapse = async () => {
    await sidebar.click(await textPoint('.chat-markdown p, .chat-markdown code, p, code'));
    return waitFor(read, ({ rows }) => rows < turns * 2, `${stage}: released rows`);
  };
  // Record what Chromium is about to copy, then cancel it so the user's clipboard stays as it was.
  const copy = async () => {
    await sidebar.evaluate(() => {
      globalThis.copiedText = null;
      document.addEventListener(
        'copy',
        (event) => {
          globalThis.copiedText = getSelection().toString();
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        { capture: true, once: true }
      );
    });
    await vscode.commands.executeCommand('editor.action.clipboardCopyAction');
    return waitFor(
      () => sidebar.evaluate(() => globalThis.copiedText),
      (text) => text !== null,
      `${stage}: VS Code's copy command`
    );
  };

  const opened = await waitFor(read, ({ ready, rows }) => ready && rows > 0, `${stage}: chat`);
  assert.ok(opened.virtualized, `${stage}: the code-heavy chat was not virtualized`);
  assert.ok(opened.rows < turns * 2, `${stage}: opening mounted all ${String(opened.rows)} rows`);

  await collapse();
  await vscode.commands.executeCommand('editor.action.selectAll');
  const { selected } = await waitFor(
    read,
    (state) => state.selected.length > 0,
    `${stage}: VS Code's Select All command`
  );
  assert.deepEqual(
    [selected.prompts, selected.starts, selected.ends],
    [turns, turns, turns],
    `${stage}: Select All missed part of the transcript`
  );
  const copied = await copy();
  assert.equal(copied.length, selected.length, `${stage}: copied text differs from the selection`);
  await collapse();

  // Drag from the newest answer while the wheel carries it far outside the viewport.
  const start = await textPoint('p');
  const before = await read();
  await sidebar.mouse('mousePressed', start, { button: 'left', buttons: 1, clickCount: 1 });
  const held = { x: start.x + 30, y: start.y - 30 };
  await sidebar.mouse('mouseMoved', held, { button: 'left', buttons: 1 });
  await wheel(held, -600, 12);
  await sidebar.mouse('mouseMoved', { x: held.x, y: held.y - 5 }, { button: 'left', buttons: 1 });
  const dragged = await waitFor(
    read,
    ({ top }) => top < before.top - 5_000,
    `${stage}: scrolling during a drag`
  );
  await sidebar.mouse('mouseReleased', held, { button: 'left', buttons: 0, clickCount: 1 });
  assert.ok(dragged.selected.starts >= 3, `${stage}: a drag lost rows it had crossed`);
  assert.equal((await copy()).length, (await read()).selected.length, `${stage}: drag copy`);

  // The same selection stays whole after its rows leave the viewport and return.
  const kept = (await read()).selected;
  await wheel(held, -600, 8);
  assert.deepEqual((await read()).selected, kept, `${stage}: scrolling away lost the selection`);
  await wheel(held, 600, 20);
  assert.deepEqual((await read()).selected, kept, `${stage}: scrolling back lost the selection`);
  await collapse();
}

async function run() {
  const port = Number(process.env.VARRO_SANDBOX_DEBUG_PORT);
  assert.ok(Number.isInteger(port), 'Sandbox debugging port was not provided');
  const { TRANSCRIPT_SESSION_ID, TRANSCRIPT_TURNS } = await import('./code-transcript.mjs');
  const directory = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const open = async () => {
    await vscode.commands.executeCommand('varro.chat.openSession', {
      sessionId: TRANSCRIPT_SESSION_ID,
      directory,
    });
    return waitFor(() => connectSidebar(port), Boolean, 'the Varro sidebar');
  };

  for (const stage of ['open', 'reload']) {
    if (stage === 'reload')
      await vscode.commands.executeCommand('workbench.action.webview.reloadWebviewAction');
    const sidebar = await open();
    try {
      await verifySelection(sidebar, TRANSCRIPT_TURNS, stage);
    } finally {
      sidebar.close();
    }
  }
}

module.exports = { run };
