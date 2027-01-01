import { flush as flushSolid, createSignal, createStore } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { ServerEvent, WebviewMessage } from '../../shared/protocol';
import type { UnknownRecord } from '../../shared/type-utils';
import type { AssistantMessage, ReasoningPart, ToolPart } from '../types';
import { createDeferredPart } from '../lib/deferred-content';
import { StreamingToolContent } from '../../extension/streaming-tool-content';
import { projectDeferredPart } from '../../extension/message-content';
import { createProjectedSessionEventHandler } from '../hooks/session/session-projected-events';
import { cleanupBridge, initializeBridge } from '../lib/bridge';
import {
  getMessageById,
  getMessagePartById,
  resetDefaultAppState,
  setShowFileDiffs,
  setShowThinking,
  setState,
  state,
} from '../lib/state';
import { editingMessage, resetMessageEditState } from '../lib/message-edit-state';
import { resetToolCallExpansionState } from '../lib/tool-call-expansion-state';
import { fixture } from '../test-fixtures';
import { InlineMessageImage } from './InlineMessageImage';
import { ImagePreviewOverlay } from './ImagePreview';
import { MessagePart } from './MessagePart';
import { ToolCall } from './ToolCall';
import { Message } from './Message';

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: ApiRequestPayload[];
type ApiRequestPayload = Extract<WebviewMessage, { type: 'api/request' }>['payload'];
const path = '/session/s1/message/m1/part/p1';

beforeEach(() => {
  initializeBridge();
  resetDefaultAppState();
  flushSolid();
  resetToolCallExpansionState();
  flushSolid();
  resetMessageEditState();
  flushSolid();
  setShowThinking(true);
  flushSolid();
  requests = [];
  window.__sendToExtension = (message) => {
    const request = fixture<WebviewMessage>(message);
    if (request.type === 'api/request') requests.push(request.payload);
  };
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  flushSolid();
  dispose = undefined;
  cleanupBridge();
  flushSolid();
  resetMessageEditState();
  flushSolid();
  delete window.__sendToExtension;
  document.body.replaceChildren();
  flushSolid();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Bridge replies settle through a short promise chain; poll every millisecond instead of
// sleeping through the default 50 ms interval after each reply. With real timers the next render
// frame then runs, or with `quiet` the full 50 ms poll window passes for absence, count and
// identity checks, and the condition is checked again. On a fake clock only `quiet` waits move
// the clock, by the same 50 ms; other fake-clock waits leave it where the test placed it.
async function settled(assertion: () => void, options: { quiet?: boolean } = {}) {
  await vi.waitFor(assertion, { interval: 1 });
  if (vi.isFakeTimers()) {
    if (!options.quiet) return;
    await vi.advanceTimersByTimeAsync(50);
  } else if (options.quiet) await new Promise<void>((resolve) => setTimeout(resolve, 50));
  else await nextFrame();
  flushSolid();
  assertion();
}

// Markdown applies some updates on the next animation frame. Assertions that something stayed
// on screen must run after that frame, not merely after the request was observed.
async function nextFrame() {
  // jsdom's frame timer can stall after a fake-timer test; never wait more than two frames.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 34);
    requestAnimationFrame(() => resolve());
  });
  await Promise.resolve();
  flushSolid();
}

// Detail reads are throttled to one per 100 ms by setTimeout and Date.now. Animation frames are
// faked too, so highlight commits and any frame-scheduled read run inside the advanced interval.
function useThrottleAndFrameClock() {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
}

// Runs queued promise work and zero-delay timers without moving the fake clock.
async function settleWithoutTime() {
  await vi.advanceTimersByTimeAsync(0);
  flushSolid();
}

// A coalesced read must wait exactly 100 ms after the previous read began: none at 99 ms, one at 100.
async function expectReadsAtThrottleBoundary(previousReadAt: number, expected: number) {
  await vi.advanceTimersByTimeAsync(previousReadAt + 99 - Date.now());
  flushSolid();
  expect(requests).toHaveLength(expected - 1);
  await vi.advanceTimersByTimeAsync(1);
  flushSolid();
  expect(requests).toHaveLength(expected);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- The bridge fixture deliberately exercises its untrusted response boundary.
function respond(request: ApiRequestPayload, data: unknown, error?: string) {
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'api/response', payload: { id: request.id, data, error } },
    })
  );
}

it('requests only a thumbnail near the viewport and the original only when the preview opens', async () => {
  let intersect: IntersectionObserverCallback | undefined;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  const [open, setOpen] = createSignal(false);
  const image = { url: `varro-content:${path}`, alt: 'Shot', title: 'shot.png' };
  dispose = render(
    () => (
      <>
        <InlineMessageImage src={image.url} alt={image.alt} />
        <ImagePreviewOverlay image={open() ? image : null} onClose={() => setOpen(false)} />
      </>
    ),
    container
  );
  flushSolid();
  await Promise.resolve();
  flushSolid();
  expect(requests).toHaveLength(0);
  intersect!(
    [fixture<IntersectionObserverEntry>({ isIntersecting: true })],
    fixture<IntersectionObserver>({})
  );
  await settled(() => expect(requests).toHaveLength(1), { quiet: true });
  flushSolid();
  expect(requests[0]?.path).toBe(`${path}?view=thumbnail`);
  respond(requests[0]!, { url: 'data:image/png;base64,THUMBNAIL' });
  await settled(() =>
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/png;base64,THUMBNAIL'
    )
  );
  flushSolid();
  setOpen(true);
  flushSolid();
  await settled(() => expect(requests).toHaveLength(2), { quiet: true });
  flushSolid();
  expect(requests[1]?.path).toBe(path);
  respond(requests[1]!, { type: 'file', url: 'data:image/png;base64,ORIGINAL' });
  await settled(() =>
    expect(document.querySelector('.chat-image-preview-img')?.getAttribute('src')).toBe(
      'data:image/png;base64,ORIGINAL'
    )
  );
  flushSolid();
  expect(container.querySelector('.chat-image-img')?.getAttribute('src')).toBe(
    'data:image/png;base64,THUMBNAIL'
  );
});

it('loads thinking only when expanded, reports failures, and retries without showing a partial transcript', async () => {
  const part: ReasoningPart = {
    id: 'p1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'reasoning',
    text: '**Checking**\n\nSummary',
    time: { start: 1, end: 2 },
    deferred: path,
  };
  dispose = render(() => <MessagePart part={part} />, container);
  flushSolid();
  expect(requests).toHaveLength(0);
  container.querySelector<HTMLButtonElement>('.thinking-header')!.click();
  flushSolid();
  expect(requests).toHaveLength(1);
  expect(container.textContent).toContain('Loading thinking');
  respond(requests[0]!, undefined, 'Detail request failed');
  await settled(() => expect(container.querySelector('[role="alert"]')).not.toBeNull(), {
    quiet: true,
  });
  flushSolid();
  container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
  flushSolid();
  expect(requests).toHaveLength(2);
  respond(requests[1]!, {
    ...part,
    deferred: undefined,
    text: '**Checking**\n\nThe complete thinking transcript.',
  });
  await settled(
    () => expect(container.textContent).toContain('The complete thinking transcript.'),
    { quiet: true }
  );
  flushSolid();
  container.querySelector<HTMLButtonElement>('.thinking-header')!.click();
  flushSolid();
  expect(container.querySelector('.thinking-content')).toBeNull();
  expect(part.text).toBe('**Checking**\n\nSummary');
});

it.each(['loads', 'fails'] as const)(
  'keeps open thinking on screen when a history refresh defers it and the request %s',
  async (outcome) => {
    const streamed: ReasoningPart = {
      id: 'p1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'reasoning',
      text: 'The thinking already on screen.',
      time: { start: 1, end: 2 },
    };
    const [part, setPart] = createSignal(streamed);
    dispose = render(() => <MessagePart part={part()} />, container);
    flushSolid();
    container.querySelector<HTMLButtonElement>('.thinking-header')!.click();
    flushSolid();
    const viewport = container.querySelector('.thinking-content')!;
    const paragraph = viewport.querySelector('p');
    expect(paragraph?.textContent).toBe(streamed.text);

    setPart({ ...streamed, text: 'The thinking', deferred: path });
    flushSolid();
    await settled(() => expect(requests).toHaveLength(1), { quiet: true });
    // The detail request stays pending across a render frame.
    await nextFrame();
    expect(container.querySelector('.thinking-content')).toBe(viewport);
    expect(viewport.querySelector('p')).toBe(paragraph);
    expect(viewport.textContent?.trim()).toBe(streamed.text);

    if (outcome === 'fails') {
      respond(requests[0]!, undefined, 'Detail request failed');
      await settled(() => expect(viewport.querySelector('[role="alert"]')).not.toBeNull(), {
        quiet: true,
      });
      await nextFrame();
      expect(viewport.querySelector('p')).toBe(paragraph);
      viewport.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
      flushSolid();
      expect(requests).toHaveLength(2);
      await nextFrame();
      expect(viewport.querySelector('p')).toBe(paragraph);
      respond(requests[1]!, { ...streamed, text: 'The authoritative thinking.' });
      await settled(() => expect(viewport.textContent?.trim()).toBe('The authoritative thinking.'));
      return;
    }
    respond(requests[0]!, { ...streamed, text: 'The authoritative thinking.' });
    await settled(() => expect(viewport.textContent?.trim()).toBe('The authoritative thinking.'));
  }
);

it('requests the completed path once when a running tool becomes deferred with no further update', async () => {
  const running: ToolPart = {
    id: 'p1',
    messageID: 'm1',
    sessionID: 's1',
    type: 'tool',
    tool: 'bash',
    callID: 'c1',
    state: { status: 'running', input: {}, time: { start: 1 } },
  };
  const [part, setPart] = createSignal<ToolPart>(running);
  let readPart: (() => ToolPart) | undefined;
  dispose = render(() => {
    const details = createDeferredPart(part, () => true);
    readPart = details.part;
    return null;
  }, container);
  flushSolid();
  const summary: ToolPart = {
    ...running,
    deferred: path,
    state: {
      status: 'completed',
      input: {},
      title: 'done',
      metadata: {},
      output: 'summary',
      time: { start: 1, end: 2 },
    },
  };
  setPart(summary);
  flushSolid();
  await Promise.resolve();
  expect(requests.map((r) => r.path)).toEqual([path]);
  respond(requests[0]!, { ...summary, state: { ...summary.state, output: 'full' } });
  // Wait the full 50 ms poll window so the count also catches a second read a few ticks later.
  await settled(() => expect(readPart?.().state).toMatchObject({ output: 'full' }), {
    quiet: true,
  });
  expect(requests.map((r) => r.path)).toEqual([path]);
});

it.each(['replace', 'disable', 'dispose'] as const)(
  'does not start a stale deferred fetch after %s before its first microtask',
  async (mode) => {
    const original: ReasoningPart = {
      id: 'p1',
      messageID: 'm1',
      sessionID: 's1',
      type: 'reasoning',
      text: '',
      time: { start: 1, end: 2 },
    };
    const [part, setPart] = createSignal<ReasoningPart>(original);
    const [enabled, setEnabled] = createSignal(true);
    dispose = render(() => {
      createDeferredPart(part, enabled);
      return null;
    }, container);
    flushSolid();
    setPart({ ...original, deferred: path });
    flushSolid();
    const before = requests.length;
    expect(before).toBe(0);
    if (mode === 'replace') setPart({ ...original, deferred: path + '-new' });
    else if (mode === 'disable') setEnabled(false);
    else {
      dispose();
      dispose = undefined;
    }
    await Promise.resolve();
    await Promise.resolve();
    flushSolid();
    expect(requests.slice(before).map((r) => r.path)).toEqual(
      mode === 'replace' ? [path + '-new'] : []
    );
  }
);

it('fetches full tool input and output on expansion', async () => {
  const part: ToolPart = {
    id: 'p1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    tool: 'bash',
    callID: 'call-1',
    deferred: path,
    state: {
      status: 'completed',
      input: { command: 'npm test' },
      title: 'Run tests',
      output: 'Summary',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
  dispose = render(() => <ToolCall part={part} />, container);
  flushSolid();
  expect(requests).toHaveLength(0);
  container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click();
  flushSolid();
  expect(requests).toHaveLength(1);
  expect(container.textContent).toContain('Loading tool details');
  respond(requests[0]!, {
    ...part,
    deferred: undefined,
    state: { ...part.state, output: 'Full test output, including the final result.' },
  });
  await settled(() => expect(container.textContent).toContain('including the final result.'));
  flushSolid();
});

it('acquires the selected completed edit detail while the projected stream is paused', async () => {
  useThrottleAndFrameClock();
  const messageID = 'msg_1e6a277b9001WB6ZwmZ102jLTi';
  const callID = 'call_1f47779630b847e79792e307';
  const directory = '/replay';
  const files = ['bom', 'base64', 'encode'].map((name) => ({
    id: name === 'bom' ? callID : `call_${name}`,
    path: `packages/util/src/${name}.test.ts`,
  }));
  const currentPath = (id: string) =>
    `/session/s1/message/${messageID}/part/${id}?directory=%2Freplay`;
  setState(
    storePath('messages', [
      {
        info: fixture<AssistantMessage>({
          id: messageID,
          sessionID: 's1',
          role: 'assistant',
          time: { created: 1 },
          path: { cwd: directory, root: directory },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        parts: [],
      },
    ])
  );
  setShowFileDiffs(false);
  flushSolid();
  const entry = () => state.messages[0]!;
  const projection = new StreamingToolContent();
  const { handleEvent } = createProjectedSessionEventHandler({
    isSessionInActiveTree: () => true,
    getMessages: () => state.messages,
    findAssistantMessage: (_, id) => (id ? getMessageById(id) : null),
    findPart: getMessagePartById,
    scheduleActiveMessageSync: () => {
      throw new Error('Unexpected message sync');
    },
    syncTodosFromMessages: () => {},
  });
  const emit = (stage: string, id: string, fields: UnknownRecord) => {
    const projected = projection.project(
      fixture<ServerEvent>({
        type: `session.next.tool.${stage}`,
        workspaceDirectory: directory,
        properties: { sessionID: 's1', assistantMessageID: messageID, callID: id, ...fields },
      })
    );
    expect(handleEvent(projected.type, projected.properties!)).toBe(true);
  };
  for (const { id } of files) emit('input.started', id, { name: 'edit' });
  flushSolid();
  dispose = render(() => <Message info={entry().info} parts={entry().parts} />, container);
  flushSolid();
  const summaryFields = (id: string, filePath: string) => ({
    deferred: `/session/original/message/${messageID}/part/${id}?directory=original`,
    deferredFiles: [{ kind: 'edited', path: filePath, dedupeKey: `edited:${filePath}` }],
  });
  const fullPatch = (filePath: string) =>
    `Index: ${filePath}\n${'='.repeat(67)}\n--- ${filePath}\n+++ ${filePath}\n@@ -39,4 +39,12 @@\n` +
    [
      '   expect(Bom.has(Uint8Array.of(0xef, 0xbb, 0xbf))).toBe(true)',
      '   expect(Bom.has(Uint8Array.of(0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf))).toBe(true)',
      '   expect(Bom.has(Uint8Array.of(0x61, 0xef, 0xbb, 0xbf))).toBe(false)',
      ' })',
      '+',
      '+test("decodeBytes decodes UTF-8 including astral characters and reports BOM presence", () => {',
      '+  const encoder = new TextEncoder()',
      '+  const text = "a\\u{1F600}\\u00e9"',
      '+  expect(Bom.decodeBytes(encoder.encode("\\uFEFF" + text))).toEqual({ bom: true, text })',
      '+  expect(Bom.decodeBytes(encoder.encode(text))).toEqual({ bom: false, text })',
      '+  expect(Bom.join(text, true)).toBe("\\uFEFF" + text)',
      '+})',
      '',
    ].join('\r\n');
  expect(fullPatch(files[0]!.path)).toHaveLength(818);
  for (const { id, path: filePath } of files) {
    const input = { path: filePath, newString: 'x'.repeat(512), oldString: 'before' };
    emit('input.ended', id, { ...summaryFields(id, filePath), text: JSON.stringify(input) });
    emit('called', id, { ...summaryFields(id, filePath), input });
  }
  flushSolid();
  for (const { id, path: filePath } of [files[1]!, files[0]!, files[2]!]) {
    emit('success', id, {
      ...summaryFields(id, filePath),
      content: [{ type: 'text', text: 'Edited' }],
      structured: {
        files: [
          {
            file: filePath,
            patch: fullPatch(filePath).slice(0, 512),
            status: 'modified',
            additions: 8,
            deletions: 0,
          },
        ],
      },
    });
  }
  flushSolid();
  const part = entry().parts.find((p) => p.id === callID);
  if (part?.type !== 'tool' || part.state.status !== 'completed')
    throw new Error('Missing completed edit');
  expect(requests).toHaveLength(0);
  setShowFileDiffs(true);
  flushSolid();
  await Promise.resolve();
  const toggle = container.querySelector<HTMLButtonElement>(
    '[aria-label="Expand changes in bom.test.ts"]'
  );
  expect(toggle).not.toBeNull();
  toggle!.click();
  flushSolid();
  const viewport = () =>
    document.querySelector('[aria-label="All changes in packages/util/src/bom.test.ts"]');
  const overlay = viewport();
  const lines = () =>
    Array.from(viewport()!.querySelectorAll('.diff-view-line-number'), (n) => n.textContent);
  expect(lines()).toEqual(['39', '40', '41', '42', '43', '44']);
  expect({
    mountedRoute: part.deferred,
    reads: requests.map(({ method, path: requestPath }) => `${method} ${requestPath}`).toSorted(),
  }).toEqual({
    mountedRoute: currentPath(callID),
    reads: files.map(({ id }) => `GET ${currentPath(id)}`).toSorted(),
  });
  const selected = requests.find((r) => r.path === currentPath(callID))!;
  respond(selected, {
    ...part,
    deferred: undefined,
    state: {
      ...part.state,
      deferredFiles: undefined,
      metadata: {
        files: [{ file: files[0]!.path, patch: fullPatch(files[0]!.path), status: 'modified' }],
      },
    },
  });
  await settled(
    () => expect(lines()).toEqual(Array.from({ length: 12 }, (_, i) => String(39 + i))),
    { quiet: true }
  );
  expect(viewport()).toBe(overlay);
  expect(container.querySelector('[aria-label="Collapse changes in bom.test.ts"]')).toBe(toggle);
  // A completed response must not invalidate its own owner on the next refresh interval.
  await vi.advanceTimersByTimeAsync(125);
  flushSolid();
  expect(requests).toHaveLength(3);
  expect(viewport()).toBe(overlay);
  expect(lines()).toEqual(Array.from({ length: 12 }, (_, i) => String(39 + i)));
});

it('keeps the loaded write body when a deferred completion confirms a new file', async () => {
  setShowFileDiffs(true);
  flushSolid();
  const input = { path: 'new.ts', content: 'export const value = 1;\n'.repeat(45) };
  const running: ToolPart = {
    id: 'p1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    tool: 'write',
    callID: 'call-1',
    state: { status: 'running', input, metadata: {}, time: { start: 1 } },
  };
  const summary = projectDeferredPart(running);
  const [part, setPart] = createSignal<ToolPart>(summary);
  dispose = render(() => <ToolCall part={part()} />, container);
  await settled(() => expect(requests).toHaveLength(1));
  respond(requests[0]!, running);
  const preview = () => container.querySelector('.file-change-inline-diffs');
  await settled(() => expect(preview()).not.toBeNull());
  const painted = preview();
  setPart({
    ...summary,
    state: {
      ...summary.state,
      status: 'completed',
      metadata: {},
      title: 'write',
      output: 'Created file successfully: new.ts',
      time: { start: 1, end: 2 },
    },
  });
  flushSolid();
  expect(preview()).toBe(painted);
  expect(preview()?.querySelector('.diff-lines-added')?.textContent).toBe('+45');
  expect(preview()?.querySelector('.diff-view-line-addition')?.textContent).toContain('value');
});

it('retains loaded inline diffs across lightweight core transitions', async () => {
  setShowFileDiffs(true);
  flushSolid();
  const [lightweight, setLightweight] = createSignal(false);
  const part: ToolPart = {
    id: 'p1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    tool: 'edit',
    callID: 'call-1',
    deferred: path,
    state: {
      status: 'completed',
      input: { filePath: 'src/example.ts' },
      output: 'Edited',
      title: 'Edit',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
  dispose = render(() => <ToolCall part={part} lightweight={lightweight()} />, container);
  flushSolid();
  expect(requests).toHaveLength(1);
  respond(requests[0]!, {
    ...part,
    deferred: undefined,
    state: {
      ...part.state,
      input: {
        filePath: 'src/example.ts',
        oldString: 'const oldValue = 1;',
        newString: 'const newValue = 2;',
      },
    },
  });
  await settled(() => expect(container.querySelector('.diff-view-widget')).not.toBeNull(), {
    quiet: true,
  });
  flushSolid();
  const diff = container.querySelector('.diff-view-widget');
  for (const value of [true, false, true, false]) {
    setLightweight(value);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector('.diff-view-widget')).toBe(diff);
    expect(container.textContent).toContain('newValue');
    expect(requests).toHaveLength(1);
  }
  setShowFileDiffs(false);
  flushSolid();
  expect(container.querySelector('.diff-view-widget')).toBeNull();
});

// The DIF-06 D1 replay (artifacts/ai-fuzzy/f9039f75/mac/dif2) painted the two-file card list in
// place of the preview for two frames on each later edit to the same files, then remounted it.
it('keeps a deduplicated edit preview painted while the next same-file edit loads', async () => {
  // Completed multi-file details publish on the shared preview frame.
  useThrottleAndFrameClock();
  setShowFileDiffs(true);
  flushSolid();
  const files = ['src/dif/burst-0.ts', 'src/dif/burst-1.ts'];
  const partPath = (index: number) => `/session/s1/message/m1/part/p${index}`;
  const line = (file: string, version: number) =>
    `export const ${file.replace(/^.*\/|\.ts$/g, '').replace('-', '_')} = 'v${version}';`;
  type EditStatus = 'running' | 'completed';
  const editState = (
    status: EditStatus,
    input: UnknownRecord,
    metadata: UnknownRecord
  ): ToolPart['state'] =>
    status === 'completed'
      ? {
          status,
          input,
          metadata,
          output: 'Success',
          title: 'apply_patch',
          time: { start: 1, end: 2 },
        }
      : { status, input, metadata, time: { start: 1 } };
  const editPart = (index: number, editStatus: ToolPart['state']): ToolPart => ({
    id: `p${index}`,
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    tool: 'apply_patch',
    callID: `call-${index}`,
    state: editStatus,
  });
  // The extension's deferred summary: file identities and counts without patch bodies.
  const summary = (index: number, status: EditStatus): ToolPart => {
    const summaryState = editState(status, {}, {});
    summaryState.deferredFiles = files.map((file) => ({
      kind: 'edited',
      path: file,
      additions: 1,
      deletions: 1,
      dedupeKey: `edited:${file}`,
    }));
    return { ...editPart(index, summaryState), deferred: partPath(index) };
  };
  const details = (index: number, status: EditStatus, version: number): ToolPart => {
    const patches = files.map((file) => ({
      file,
      section: `*** Update File: ${file}\n@@\n-${line(file, version - 1)}\n+${line(file, version)}`,
      unified: `--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,1 @@\n-${line(file, version - 1)}\n+${line(file, version)}\n`,
    }));
    const patchText = [
      '*** Begin Patch',
      ...patches.map((patch) => patch.section),
      '*** End Patch',
    ].join('\n');
    return editPart(
      index,
      editState(
        status,
        { patchText },
        {
          files: patches.map((patch) => ({
            filePath: patch.file,
            relativePath: patch.file,
            type: 'update',
            patch: patch.unified,
            additions: 1,
            deletions: 1,
          })),
        }
      )
    );
  };
  const [parts, setParts] = createSignal<ToolPart[]>([summary(1, 'completed')]);
  const info = fixture<AssistantMessage>({
    id: 'm1',
    sessionID: 's1',
    role: 'assistant',
    time: { created: 1 },
    path: { cwd: '/workspace', root: '/workspace' },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  dispose = render(() => <Message info={info} parts={parts()} />, container);
  flushSolid();
  const respondTo = async (index: number, status: EditStatus) => {
    const request = requests.find((candidate) => candidate.path === partPath(index));
    expect(request).toBeDefined();
    respond(request!, details(index, status, index));
    await vi.advanceTimersByTimeAsync(20);
    flushSolid();
  };
  const preview = () => container.querySelector('.file-change-inline-diffs');
  // Every frame between edits must keep the painted preview: no summary list, no remount.
  const expectRetained = (element: Element | null, version: number) => {
    expect(container.querySelector('.file-change-card-list')).toBeNull();
    expect(preview()).toBe(element);
    expect(preview()?.textContent).toContain(`'v${version}'`);
  };

  await settleWithoutTime();
  await respondTo(1, 'completed');
  const painted = preview();
  expect(painted).not.toBeNull();
  expect(painted?.textContent).toContain("'v1'");

  // A completed edit to the same files replaces the displayed tool under the run's first key.
  setParts((current) => [...current, summary(2, 'completed')]);
  flushSolid();
  expectRetained(painted, 1);
  await settleWithoutTime();
  expectRetained(painted, 1);
  await respondTo(2, 'completed');
  expectRetained(painted, 2);

  // A running edit to the same files keeps the preview below its status card too.
  setParts((current) => [...current, summary(3, 'running')]);
  flushSolid();
  expectRetained(painted, 2);
  await settleWithoutTime();
  expectRetained(painted, 2);
  await respondTo(3, 'running');
  expectRetained(painted, 3);
});

it('keeps streaming summaries local, coalesces open-detail reads, and releases them on collapse', async () => {
  useThrottleAndFrameClock();
  const [part, setPart] = createStore<ToolPart>({
    id: 'p1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    tool: 'bash',
    callID: 'call-1',
    deferred: path,
    state: {
      status: 'running',
      input: { command: 'npm test' },
      metadata: { output: 'Summary' },
      time: { start: 1 },
    },
  });
  dispose = render(() => <ToolCall part={part} />, container);
  flushSolid();
  for (let index = 0; index < 100; index++) {
    setPart(
      storePath('state', {
        status: 'running',
        input: { command: 'npm test' },
        metadata: { output: `Summary ${index}` },
        time: { start: 1 },
      })
    );
    flushSolid();
  }
  expect(requests).toHaveLength(0);
  container.querySelector<HTMLButtonElement>('.tool-invocation-header')!.click();
  flushSolid();
  expect(requests).toHaveLength(1);
  const firstReadAt = Date.now();
  for (let index = 0; index < 100; index++) {
    setPart(
      storePath('state', {
        status: 'running',
        input: { command: 'npm test' },
        metadata: { output: `Next ${index}` },
        time: { start: 1 },
      })
    );
    flushSolid();
  }
  expect(requests).toHaveLength(1);
  respond(requests[0]!, {
    ...part,
    deferred: undefined,
    state: { ...part.state, metadata: { output: 'Full running output' } },
  });
  await settleWithoutTime();
  expect(container.textContent).toContain('Full running output');
  // Updates made while the first read was in flight refresh once, 100 ms after that read began.
  await expectReadsAtThrottleBoundary(firstReadAt, 2);
  const secondReadAt = Date.now();
  setPart(
    storePath('state', {
      status: 'completed',
      input: { command: 'npm test' },
      title: 'Tests',
      output: 'Final summary',
      metadata: {},
      time: { start: 1, end: 2 },
    })
  );
  flushSolid();
  respond(requests[1]!, { ...part, deferred: undefined });
  await settleWithoutTime();
  // The completed summary arrived during that read, so one more read follows the interval.
  await expectReadsAtThrottleBoundary(secondReadAt, 3);
  respond(requests[2]!, {
    ...part,
    deferred: undefined,
    state: { ...part.state, output: 'Full final output' },
  });
  await settled(() => expect(container.textContent).toContain('Full final output'), {
    quiet: true,
  });
  flushSolid();
  expect(part.state).toMatchObject({ output: 'Final summary' });
  container.querySelector<HTMLButtonElement>('.tool-invocation-header')!.click();
  flushSolid();
  expect(container.querySelector('.tool-invocation-detail')).toBeNull();
  expect(container.textContent).not.toContain('Full final output');
  container.querySelector<HTMLButtonElement>('.tool-invocation-header')!.click();
  flushSolid();
  expect(requests).toHaveLength(4);
  container.querySelector<HTMLButtonElement>('.tool-invocation-header')!.click();
  flushSolid();
  respond(requests[3]!, {
    ...part,
    deferred: undefined,
    state: { ...part.state, output: 'Late output must not appear' },
  });
  await Promise.resolve();
  flushSolid();
  expect(container.textContent).not.toContain('Late output');
});

it('ignores a late detail response after the disclosure closes', async () => {
  const part: ReasoningPart = {
    id: 'p1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'reasoning',
    text: 'Summary',
    time: { start: 1, end: 2 },
    deferred: path,
  };
  dispose = render(() => <MessagePart part={part} />, container);
  flushSolid();
  const header = container.querySelector<HTMLButtonElement>('.thinking-header')!;
  header.click();
  flushSolid();
  expect(requests).toHaveLength(1);
  header.click();
  flushSolid();
  respond(requests[0]!, { ...part, deferred: undefined, text: 'Stale detail must not appear' });
  await Promise.resolve();
  flushSolid();
  expect(container.querySelector('.thinking-content')).toBeNull();
  expect(container.textContent).not.toContain('Stale detail');
  header.click();
  flushSolid();
  expect(requests).toHaveLength(2);
  respond(requests[1]!, { ...part, deferred: undefined, text: 'Fresh complete detail' });
  await settled(() => expect(container.textContent).toContain('Fresh complete detail'));
  flushSolid();
});

it('resolves a deferred text attachment before creating an editable draft', async () => {
  setState(storePath('activeSessionId', 's1'));
  flushSolid();
  dispose = render(
    () => (
      <Message
        info={{
          id: 'm1',
          sessionID: 's1',
          role: 'user',
          time: { created: 1 },
          agent: 'build',
          model: { providerID: 'test', modelID: 'test' },
        }}
        parts={[
          {
            id: 'p1',
            sessionID: 's1',
            messageID: 'm1',
            type: 'file',
            mime: 'text/plain',
            filename: 'notes.txt',
            url: `varro-content:${path}`,
          },
        ]}
      />
    ),
    container
  );
  flushSolid();
  expect(requests).toHaveLength(0);
  container.querySelector<HTMLElement>('.user-message-card')!.click();
  flushSolid();
  expect(requests).toHaveLength(1);
  expect(editingMessage()).toBeNull();
  respond(requests[0]!, { type: 'file', url: 'data:text/plain;base64,Y29tcGxldGUgbm90ZXM=' });
  await settled(() =>
    expect(editingMessage()?.context.files[0]?.pastedText).toBe('complete notes')
  );
  flushSolid();
});
