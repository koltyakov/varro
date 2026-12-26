import { storePath } from '@solidjs/signals';
import { OBSERVE } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { render } from '@solidjs/web';
import type * as AssistantDialogModule from '../components/message-list/assistant-dialog';
import type * as MessageRowsModule from '../components/message-list/MessageRows';
import type * as StickyPreviewModule from '../components/message-list/sticky-preview';
import type * as AssistantActivityModule from '../lib/assistant-activity';

const {
  activityGroupingPasses,
  assistantDialogSummaryPasses,
  messageRowMounts,
  stickyPreviewMessageReads,
  stickyPreviewSelectionPasses,
  selectedStickyPrompt,
} = vi.hoisted(() => ({
  activityGroupingPasses: { value: 0, entries: 0 },
  assistantDialogSummaryPasses: { value: 0 },
  messageRowMounts: { current: 0, peak: 0 },
  stickyPreviewMessageReads: { value: 0 },
  stickyPreviewSelectionPasses: { value: 0 },
  selectedStickyPrompt: { id: '' },
}));

/* oxlint-disable anti-slop/no-module-mocking -- This benchmark isolates MessageList module integration from unrelated render work. */
vi.mock('../components/message-list/MessageRows', async (importOriginal) => {
  const actual = await importOriginal<typeof MessageRowsModule>();
  const { onCleanup, onSettled } = await import('solid-js');
  return {
    ...actual,
    MessageRow: (props: Parameters<typeof actual.MessageRow>[0]) => {
      onSettled(() => {
        messageRowMounts.current += 1;
        messageRowMounts.peak = Math.max(messageRowMounts.peak, messageRowMounts.current);
      });
      onCleanup(() => {
        messageRowMounts.current -= 1;
      });
      return actual.MessageRow(props);
    },
  };
});

vi.mock('../lib/assistant-activity', async (importOriginal) => {
  const actual = await importOriginal<typeof AssistantActivityModule>();
  return {
    ...actual,
    getAssistantActivityGroupMap: (
      ...args: Parameters<typeof actual.getAssistantActivityGroupMap>
    ) => {
      activityGroupingPasses.value += 1;
      activityGroupingPasses.entries += args[0].length;
      return actual.getAssistantActivityGroupMap(...args);
    },
  };
});

vi.mock('../components/message-list/assistant-dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof AssistantDialogModule>();
  return {
    ...actual,
    getAssistantDialogSummaryMap: (
      ...args: Parameters<typeof actual.getAssistantDialogSummaryMap>
    ) => {
      assistantDialogSummaryPasses.value += 1;
      return actual.getAssistantDialogSummaryMap(...args);
    },
  };
});

vi.mock('../components/message-list/sticky-preview', async (importOriginal) => {
  const actual = await importOriginal<typeof StickyPreviewModule>();
  return {
    ...actual,
    getStickyUserMessagePreview: (
      ...args: Parameters<typeof actual.getStickyUserMessagePreview>
    ) => {
      stickyPreviewSelectionPasses.value += 1;
      const countedMessages = new Proxy(args[0], {
        get(target, property, _receiver) {
          if (/^\d+$/.test(String(property))) {
            stickyPreviewMessageReads.value += 1;
          }
          // SAFETY: Proxy keys follow the target array's own property contract.
          return target[property as keyof typeof target];
        },
      });
      const preview = actual.getStickyUserMessagePreview(
        countedMessages,
        args[1],
        args[2],
        args[3]
      );
      selectedStickyPrompt.id = preview?.id ?? '';
      return preview;
    },
  };
});

import { MessageList } from '../components/MessageList';
import { VirtualizedContent } from '../components/message-list/VirtualizedContent';
import { buildVirtualMetrics } from '../components/message-list/virtualization';
import { resetMessageEditState, startEditingMessage } from '../lib/message-edit-state';
import {
  replaceMessages,
  resetDefaultAppState,
  setMessagesIncremental,
  setState,
  state,
  upsertMessageInfo,
} from '../lib/state';
import { resetReadingPositions } from '../lib/reading-positions';
import { setMessageBlockExpanded } from '../lib/tool-call-expansion-state';
import {
  settlePerfEffects as settleMicrotasks,
  createAssistantMessage,
  createTextPart,
  createUserMessage,
  entry,
} from './harness';
import { fixture } from '../test-fixtures';

describe('Virtual metrics perf guards', () => {
  it('does not scan same-reference IDs for a late height-only rebuild', () => {
    const rawIds = Array.from({ length: 20_000 }, (_, index) => `message-${index}`);
    let numericReads = 0;
    const itemIds = new Proxy(rawIds, {
      get(target, property, _receiver) {
        if (/^\d+$/.test(String(property))) numericReads += 1;
        // SAFETY: Proxy keys follow the target array's own property contract.
        return target[property as keyof typeof target];
      },
    });
    const measuredHeights = new Map(rawIds.map((id) => [id, 40]));
    const previous = buildVirtualMetrics({ itemIds, measuredHeights });
    const prefixReads = vi.spyOn(previous.prefix, 'at');

    measuredHeights.set(rawIds.at(-1)!, 80);
    numericReads = 0;
    const rebuilt = buildVirtualMetrics({
      itemIds,
      measuredHeights,
      previous: { metrics: previous, itemIds },
      dirtyFromIndex: rawIds.length - 1,
    });

    expect(rebuilt.prefix.at(-2)).toBe((rawIds.length - 1) * 40);
    expect(rebuilt.totalHeight).toBe(rawIds.length * 40 + 40);
    expect(numericReads).toBeLessThan(10);
    expect(prefixReads.mock.calls.length).toBeLessThan(10);
    expect(previous.prefix.at(-1)).toBe(rawIds.length * 40);
    prefixReads.mockRestore();
  });
});

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;
let originalResizeObserver: typeof globalThis.ResizeObserver | undefined;
let originalWindowResizeObserver: typeof window.ResizeObserver | undefined;
let originalRequestAnimationFrame: typeof globalThis.requestAnimationFrame | undefined;
let originalWindowRequestAnimationFrame: typeof window.requestAnimationFrame | undefined;
let originalCancelAnimationFrame: typeof globalThis.cancelAnimationFrame | undefined;
let originalWindowCancelAnimationFrame: typeof window.cancelAnimationFrame | undefined;
const pendingAnimationFrames = new Map<number, FrameRequestCallback>();
let nextAnimationFrameId = 1;
let animationFrameTime = 0;

async function settlePerfEffects() {
  await settleMicrotasks();
  // Frames requested during a callback belong to the next frame, never the same call stack.
  animationFrameTime += 16;
  const frames = [...pendingAnimationFrames];
  for (const [id, callback] of frames) {
    if (!pendingAnimationFrames.delete(id)) continue;
    callback(animationFrameTime);
  }
  await settleMicrotasks();
}

function resizeObserverEntry(
  target: Element,
  inlineSize: number,
  blockSize: number
): ResizeObserverEntry {
  const size: ResizeObserverSize = { inlineSize, blockSize };
  return {
    target,
    borderBoxSize: [size],
    contentBoxSize: [size],
    contentRect: new DOMRect(0, 0, inlineSize, blockSize),
    devicePixelContentBoxSize: [size],
  };
}

// Initial and subsequent mounts must stay bounded. Allow for DOM setup under parallel suite
// load; the assertions below enforce row and work-count budgets rather than elapsed time.
describe('MessageList virtualization perf guards', { timeout: 60_000 }, () => {
  beforeEach(() => {
    resetDefaultAppState();
    resetReadingPositions();
    activityGroupingPasses.value = 0;
    assistantDialogSummaryPasses.value = 0;
    messageRowMounts.current = 0;
    messageRowMounts.peak = 0;
    stickyPreviewMessageReads.value = 0;
    stickyPreviewSelectionPasses.value = 0;
    selectedStickyPrompt.id = '';
    container = document.createElement('div');
    document.body.appendChild(container);

    originalResizeObserver = globalThis.ResizeObserver;
    originalWindowResizeObserver = window.ResizeObserver;
    originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    originalWindowRequestAnimationFrame = window.requestAnimationFrame;
    originalCancelAnimationFrame = globalThis.cancelAnimationFrame;
    originalWindowCancelAnimationFrame = window.cancelAnimationFrame;

    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    pendingAnimationFrames.clear();
    nextAnimationFrameId = 1;
    animationFrameTime = performance.now();
    const requestAnimationFrameStub = vi.fn((cb: FrameRequestCallback) => {
      const id = nextAnimationFrameId++;
      pendingAnimationFrames.set(id, cb);
      return id;
    });
    const cancelAnimationFrameStub = vi.fn((id: number) => pendingAnimationFrames.delete(id));

    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: ResizeObserverStub,
    });
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: ResizeObserverStub,
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: requestAnimationFrameStub,
    });
    Object.defineProperty(window, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: requestAnimationFrameStub,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: cancelAnimationFrameStub,
    });
    Object.defineProperty(window, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: cancelAnimationFrameStub,
    });
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    pendingAnimationFrames.clear();
    container?.remove();
    container = null;

    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: originalResizeObserver,
    });
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: originalWindowResizeObserver,
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: originalRequestAnimationFrame,
    });
    Object.defineProperty(window, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: originalWindowRequestAnimationFrame,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: originalCancelAnimationFrame,
    });
    Object.defineProperty(window, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: originalWindowCancelAnimationFrame,
    });

    resetDefaultAppState();
    resetMessageEditState();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders only a bounded row window for large transcripts', async () => {
    // Principle: large transcripts must use a bounded DOM window from the initial render,
    // not mount the whole transcript to measure offscreen rows.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('interactive-item-container')) {
        return new DOMRect(0, 0, 500, 120);
      }
      if (this.classList.contains('interactive-list-track')) {
        return new DOMRect(0, 0, 500, 24_000);
      }
      return new DOMRect(0, 0, 500, 500);
    });

    replaceMessages(
      Array.from({ length: 200 }, (_, index) => {
        const id = `message-${index}`;
        const info = index % 2 === 0 ? createUserMessage(id) : createAssistantMessage(id);
        return entry(info, [createTextPart(`part-${index}`, id, `Message ${index}`)]);
      })
    );
    setState(storePath('activeSessionId', 'session-1'));

    cleanup = render(() => MessageList(), container!);
    await settlePerfEffects();

    // The opening frame measures only the viewport. The next frame adds the buffer.
    expect(container?.querySelector('.interactive-item-off-core')).toBeNull();
    await settlePerfEffects();
    expect(messageRowMounts.peak).toBeGreaterThan(0);
    expect(messageRowMounts.peak).toBeLessThan(80);
    expect(messageRowMounts.current).toBe(container?.querySelectorAll('[data-msg-id]').length);
    expect(container?.querySelectorAll('[data-msg-id]').length).toBeLessThan(80);
    expect(container?.querySelector('.interactive-item-off-core')).toBeTruthy();
    expect(container?.querySelector('[data-msg-id="message-0"]')).toBeNull();
    expect(container?.querySelector('.virtual-spacer-top')).toBeTruthy();
  });

  it('keeps only the activity owner after virtualization and remounts a changed member', async () => {
    const diagnostics = OBSERVE!.diagnostics.capture();
    onTestFinished(() => {
      diagnostics.stop();
    });
    // Give the initial viewport room for both the prompt and its activity owner.
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('interactive-list') ? 500 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('interactive-item-render-empty'))
        return new DOMRect(0, 0, 500, 0);
      return new DOMRect(0, 0, 500, 120);
    });
    const prompt = createUserMessage('prompt');
    const messages = [
      entry(prompt, [createTextPart('prompt-text', prompt.id, 'Inspect')]),
      ...Array.from({ length: 400 }, (_, index) => {
        const id = `message-${index}`;
        const info = createAssistantMessage(id);
        info.parentID = prompt.id;
        info.finish = 'tool-calls';
        return entry(info, [
          {
            id: `reasoning-${index}`,
            messageID: id,
            sessionID: 'session-1',
            type: 'reasoning',
            text: 'Completed historical reasoning',
            time: { start: 1, end: 2 },
          },
        ]);
      }),
    ];
    replaceMessages(messages.slice(0, 49));
    setState(storePath('activeSessionId', 'session-1'));
    cleanup = render(() => MessageList(), container!);
    await settleMicrotasks();
    expect(container?.querySelector('.interactive-item-render-empty')).not.toBeNull();
    setMessagesIncremental(messages);
    // Bootstrap must complete before paint, even when no observer re-delivers the unchanged zeros.
    await settleMicrotasks();

    expect(container?.querySelector('.interactive-item-render-empty')).toBeNull();
    expect(container?.querySelector('.interactive-list-track.virtualized')).not.toBeNull();
    expect(messageRowMounts.current).toBe(2);
    const owner = container?.querySelector('[data-msg-id^="message-"]');
    expect(owner?.classList).toContain('interactive-response-follows-request');
    expect(container?.querySelector('[data-msg-id="message-200"]')).toBeNull();
    const changed = messages[201]!;
    setMessagesIncremental(
      messages.map((message) =>
        message === changed
          ? {
              ...changed,
              parts: [...changed.parts, createTextPart('new-text', changed.info.id, 'New output')],
            }
          : message
      )
    );
    await settleMicrotasks();
    expect(container?.querySelector('[data-msg-id="message-200"]')?.textContent).toContain(
      'New output'
    );
    expect(messageRowMounts.current).toBeLessThan(6);
    // Collapsed rows have no height, so the mounted range spans the whole transcript.
    expect(diagnostics.events.filter((event) => event.code === 'HUGE_FAN_IN')).toEqual([]);
  });

  it('omits collapsed automatic notices but remounts a notice that gains a prompt', async () => {
    const notices = Array.from({ length: 80 }, (_, index) => {
      const id = `notice-${index}`;
      return entry(createUserMessage(id), [
        { ...createTextPart(`text-${index}`, id, 'Background command completed'), synthetic: true },
      ]);
    });
    const messages = [
      entry(createUserMessage('prompt'), [createTextPart('request', 'prompt', 'Inspect')]),
      ...notices,
    ];
    replaceMessages(messages);
    setState(storePath('activeSessionId', 'session-1'));
    cleanup = render(() => MessageList(), container!);
    await settlePerfEffects();
    expect(container?.querySelector('[data-msg-id="notice-0"]')).not.toBeNull();
    expect(container?.querySelectorAll('[data-msg-id^="notice-"]')).toHaveLength(1);
    const changed = notices[40]!;
    setMessagesIncremental(
      messages.map((message) =>
        message === changed
          ? entry(message.info, [createTextPart('text-40', message.info.id, 'New prompt')])
          : message
      )
    );
    await settlePerfEffects();
    expect(
      container?.querySelector('[data-msg-id="notice-40"] .user-message-card')?.textContent
    ).toContain('New prompt');
  });

  it.each([100, 200])('bounds adjacency work for %i forced empty rows', async (count) => {
    const messages = Array.from({ length: count + 2 }, (_, index) =>
      entry(createAssistantMessage(`m-${index}`), [])
    );
    const empty = new Set(messages.slice(1, -1).map((message) => message.info.id));
    const probes = vi.spyOn(empty, 'has');
    cleanup = render(
      () =>
        VirtualizedContent({
          messages,
          messageSnapshots: messages,
          renderEmptyMessageIds: empty,
          forceVirtualContent: () => true,
          outerListVirtualized: true,
          modelChangeMap: new Map(),
          promptNumberMap: new Map(),
          showPromptNumbers: false,
          showSentTimestamps: false,
          lastAssistantID: null,
          previousTrailingFileEventSignatureMap: new Map(),
          assistantDialogSummaryMap: new Map(),
          isFinalAssistantMessage: () => false,
          hasBuildAgent: false,
          latestPlanImplementationMessageId: null,
          questionRequestForTool: () => null,
          permissionMatchForTool: () => null,
        }),
      container!
    );
    await settleMicrotasks();
    expect(messageRowMounts.current).toBe(count + 2);
    expect(container?.querySelector(`[data-msg-id="m-${count + 1}"]`)?.classList).toContain(
      'interactive-response-follows-response'
    );
    expect(probes.mock.calls.length).toBeLessThan(5 * messages.length);
  });

  it.each([0, 599])(
    'does not hydrate unrelated activity across a gap pinned at row %i',
    async (pinnedIndex) => {
      const messages = Array.from({ length: 600 }, (_, index) => {
        const id = `message-${index}`;
        return entry(createAssistantMessage(id), [createTextPart(`part-${index}`, id, 'Result')]);
      });
      const groups = new Map<string, AssistantActivityModule.AssistantActivityGroupInfo[]>(
        messages.map((message) => [
          message.info.id,
          [
            {
              key: `group-${message.info.id}`,
              ownerMessageId: message.info.id,
              ownerPartId: '',
              parts: [],
            },
          ],
        ])
      );
      // The pinned row still needs its cross-message group owner, unlike unrelated historical groups.
      const sharedGroup: AssistantActivityModule.AssistantActivityGroupInfo = {
        key: 'shared-group',
        ownerMessageId: 'message-190',
        ownerPartId: '',
        parts: [],
      };
      groups.set('message-190', [sharedGroup]);
      groups.set(`message-${pinnedIndex}`, [sharedGroup]);
      const ids = messages.map((message) => message.info.id);
      cleanup = render(
        () =>
          VirtualizedContent({
            messages,
            messageSnapshots: messages,
            visibleRange: {
              start: 0,
              end: 600,
              coreStart: pinnedIndex === 0 ? 590 : 0,
              coreEnd: pinnedIndex === 0 ? 600 : 10,
              pinnedIndex,
              pinnedGapStart: pinnedIndex === 0 ? 1 : 20,
              pinnedGapEnd: pinnedIndex === 0 ? 580 : 599,
            },
            virtualMetrics: buildVirtualMetrics({
              itemIds: ids,
              measuredHeights: new Map(ids.map((id) => [id, 120])),
            }),
            assistantActivityGroupMap: groups,
            forceVirtualContent: (id) => id === 'message-150',
            canReleaseVirtualPlaceholders: () => false,
            outerListVirtualized: true,
            modelChangeMap: new Map(),
            promptNumberMap: new Map(),
            showPromptNumbers: false,
            showSentTimestamps: false,
            lastAssistantID: null,
            previousTrailingFileEventSignatureMap: new Map(),
            assistantDialogSummaryMap: new Map(),
            isFinalAssistantMessage: () => false,
            hasBuildAgent: false,
            latestPlanImplementationMessageId: null,
            questionRequestForTool: () => null,
            permissionMatchForTool: () => null,
          }),
        container!
      );
      await settlePerfEffects();

      expect(messageRowMounts.peak).toBe(23);
      expect(container?.querySelector('[data-msg-id="message-300"]')).toBeNull();
      for (const id of ['message-150', 'message-190', `message-${pinnedIndex}`]) {
        expect(container?.querySelector(`[data-msg-id="${id}"]`)).not.toBeNull();
        expect(container?.querySelector(`[data-msg-id="${id}"]`)?.classList).not.toContain(
          'interactive-item-virtual-placeholder'
        );
      }
      expect(container?.querySelectorAll('.virtual-pinned-gap')).toHaveLength(3);
    }
  );

  it('skips settled turns on prepend but observes expansion even when the prefix has no activity', async () => {
    const prompt = (id: string) =>
      entry(createUserMessage(id), [createTextPart(`${id}-text`, id, id)]);
    const steps = Array.from({ length: 120 }, (_, i) => {
      const id = `step-${i}`;
      const info = createAssistantMessage(id);
      info.parentID = 'prompt';
      return entry(info, [
        {
          id: `tool-${i}`,
          sessionID: 'session-1',
          messageID: id,
          callID: `call-${i}`,
          type: 'tool',
          tool: 'read',
          state: {
            status: 'completed',
            input: {},
            output: 'ok',
            title: 'read',
            metadata: {},
            time: { start: 1, end: 2 },
          },
        },
      ]);
    });
    replaceMessages([prompt('prompt'), ...steps, prompt('tail')]);
    setState(storePath('activeSessionId', 'session-1'));
    cleanup = render(() => MessageList(), container!);
    await settlePerfEffects();

    activityGroupingPasses.entries = 0;
    setMessagesIncremental([prompt('older'), ...state.messages]);
    await settlePerfEffects();
    expect(state.messages[0]?.info.id).toBe('older');
    expect(activityGroupingPasses.entries).toBeLessThan(10);
    // The last step also hosts the dialog summary, even when collapsed.
    const member = '[data-msg-id="step-118"]';
    expect(container?.querySelector(member)).toBeNull();

    const key = 'activity-segment\u0000session-1\u0000prompt\u0000tool-0';
    try {
      setMessageBlockExpanded(key, true);
      await settlePerfEffects();
      expect(activityGroupingPasses.entries).toBeGreaterThanOrEqual(steps.length);
      expect(container?.querySelector(member)).not.toBeNull();
    } finally {
      setMessageBlockExpanded(key, false);
    }
  });

  it('does not regroup the transcript as visible streaming text grows', async () => {
    const messageId = 'message-1';
    replaceMessages([
      entry(createUserMessage('prompt-1'), [createTextPart('prompt-text', 'prompt-1', 'Inspect')]),
      entry(createAssistantMessage(messageId), [
        {
          id: 'tool-1',
          sessionID: 'session-1',
          messageID: messageId,
          callID: 'call-1',
          type: 'tool',
          tool: 'read',
          state: {
            status: 'completed',
            input: { filePath: 'src/app.ts' },
            output: 'source',
            title: 'src/app.ts',
            metadata: {},
            time: { start: 1, end: 2 },
          },
        },
        createTextPart('streaming-text', messageId, ''),
      ]),
    ]);
    setState(storePath('activeSessionId', 'session-1'));
    setState(storePath('streamingPartId', 'streaming-text'));
    setState(storePath('streamingText', 'First visible token'));

    cleanup = render(() => MessageList(), container!);
    await settlePerfEffects();
    const initialGroupingPasses = activityGroupingPasses.value;

    for (let index = 0; index < 20; index += 1) {
      setState(storePath('streamingText', `First visible token ${'x'.repeat(index + 1)}`));
      await settlePerfEffects();
    }

    expect(activityGroupingPasses.value).toBe(initialGroupingPasses);
  });

  it('keeps the rendered row window bounded while inline editing', async () => {
    // Use a production-sized history page, still well above the 80-row mount budget.
    const messageCount = 200;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('interactive-item-container')) {
        return new DOMRect(0, 0, 500, 120);
      }
      if (this.classList.contains('interactive-list-track')) {
        return new DOMRect(0, 0, 500, messageCount * 120);
      }
      return new DOMRect(0, 0, 500, 500);
    });

    replaceMessages(
      Array.from({ length: messageCount }, (_, index) => {
        const id = `message-${index}`;
        const info = index % 2 === 0 ? createUserMessage(id) : createAssistantMessage(id);
        return entry(info, [createTextPart(`part-${index}`, id, `Message ${index}`)]);
      })
    );
    setState(storePath('activeSessionId', 'session-1'));

    cleanup = render(() => MessageList(), container!);
    await settlePerfEffects();
    expect(container?.querySelectorAll('[data-msg-id]').length).toBeLessThan(80);

    startEditingMessage('message-0', 'session-1', 'Message 0');
    await settlePerfEffects();

    expect(container?.querySelector('.inline-edit-composer-slot')).toBeTruthy();
    expect(container?.querySelectorAll('[data-msg-id]').length).toBeLessThan(80);
    expect(container?.querySelector('.virtual-spacer-bottom')).toBeTruthy();
  });

  it('does not rebuild assistant dialog summaries as the virtual window scrolls', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('interactive-item-container')) {
        return new DOMRect(0, 0, 500, 120);
      }
      if (this.classList.contains('interactive-list-track')) {
        return new DOMRect(0, 0, 500, 24_000);
      }
      return new DOMRect(0, 0, 500, 500);
    });

    replaceMessages(
      Array.from({ length: 200 }, (_, index) => {
        const id = `message-${index}`;
        const info = index % 2 === 0 ? createUserMessage(id) : createAssistantMessage(id);
        return entry(info, [createTextPart(`part-${index}`, id, `Message ${index}`)]);
      })
    );
    setState(storePath('activeSessionId', 'session-1'));

    cleanup = render(() => MessageList(), container!);
    await settlePerfEffects();

    const list = container!.querySelector<HTMLElement>('.interactive-list')!;
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 24_000 });
    Object.defineProperty(list, 'scrollTop', { configurable: true, writable: true, value: 0 });
    const initialPasses = assistantDialogSummaryPasses.value;

    for (let step = 1; step <= 10; step += 1) {
      list.scrollTop = step * 1_200;
      list.dispatchEvent(new Event('scroll'));
      await settlePerfEffects();
    }

    expect(assistantDialogSummaryPasses.value).toBe(initialPasses);

    upsertMessageInfo({
      ...createAssistantMessage('message-199'),
      tokens: {
        input: 10,
        output: 5,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    });
    await settlePerfEffects();

    expect(assistantDialogSummaryPasses.value).toBe(initialPasses + 1);
  });

  it('coalesces sticky viewport and virtual-range work into one frame pass', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('interactive-item-container')) {
        return new DOMRect(0, 0, 500, 120);
      }
      if (this.classList.contains('interactive-list-track')) {
        return new DOMRect(0, 0, 500, 24_000);
      }
      return new DOMRect(0, 0, 500, 500);
    });

    replaceMessages(
      Array.from({ length: 200 }, (_, index) => {
        const id = `message-${index}`;
        const info = index % 2 === 0 ? createUserMessage(id) : createAssistantMessage(id);
        if (info.role === 'assistant') info.parentID = `message-${index - 1}`;
        return entry(info, [createTextPart(`part-${index}`, id, `Message ${index}`)]);
      })
    );
    setState(storePath('activeSessionId', 'session-1'));

    cleanup = render(() => MessageList(), container!);
    await settlePerfEffects();

    const list = container!.querySelector<HTMLElement>('.interactive-list')!;
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 24_000 });
    Object.defineProperty(list, 'scrollTop', { configurable: true, writable: true, value: 6_000 });
    list.dispatchEvent(new Event('scroll'));
    await settlePerfEffects();

    stickyPreviewSelectionPasses.value = 0;
    stickyPreviewMessageReads.value = 0;
    list.scrollTop = 7_320;
    list.dispatchEvent(new Event('scroll'));
    await settleMicrotasks();
    expect(stickyPreviewSelectionPasses.value).toBe(0);
    await settlePerfEffects();

    expect(stickyPreviewSelectionPasses.value).toBe(1);
    expect(stickyPreviewMessageReads.value).toBeLessThan(10);
  });

  it('reuses sticky prompt selection while scrolling inside the same message', async () => {
    let list: HTMLElement | null = null;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const row = this.closest<HTMLElement>('[data-msg-id]');
      if (row) {
        const index = Number(row.dataset.msgId?.replace('message-', ''));
        return new DOMRect(
          0,
          index * 160 - (list?.scrollTop ?? 0),
          500,
          this.classList.contains('user-message-card') ? 40 : 160
        );
      }
      if (this.classList.contains('interactive-list-track')) {
        return new DOMRect(0, -(list?.scrollTop ?? 0), 500, 32_000);
      }
      return new DOMRect(0, 0, 500, 500);
    });
    replaceMessages(
      Array.from({ length: 200 }, (_, index) => {
        const id = `message-${index}`;
        const info = index % 2 === 0 ? createUserMessage(id) : createAssistantMessage(id);
        if (info.role === 'assistant') info.parentID = `message-${index - 1}`;
        return entry(info, [createTextPart(`part-${index}`, id, `Message ${index}`)]);
      })
    );
    setState(storePath('activeSessionId', 'session-1'));
    cleanup = render(() => MessageList(), container!);
    await settlePerfEffects();
    list = container!.querySelector<HTMLElement>('.interactive-list')!;
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 32_000 });
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    list.scrollTop = 7_240;
    list.dispatchEvent(new Event('scroll'));
    await settlePerfEffects();
    await settlePerfEffects();

    const stickyMessageId = selectedStickyPrompt.id;
    expect(stickyMessageId).toBeTruthy();
    const stickyMessageIndex = Number(stickyMessageId!.replace('message-', ''));
    stickyPreviewSelectionPasses.value = 0;
    for (let step = 0; step < 20; step += 1) {
      list.scrollTop += 1;
      list.dispatchEvent(new Event('scroll'));
      await settlePerfEffects();
    }
    expect(stickyPreviewSelectionPasses.value).toBe(0);

    setState(
      storePath('messages', stickyMessageIndex, 'parts', 0, (part) =>
        part.type === 'text' ? { ...part, text: 'Updated prompt' } : part
      )
    );
    await settlePerfEffects();
    expect(stickyPreviewSelectionPasses.value).toBeGreaterThan(0);
  });

  it('keeps the rendered row window bounded across width changes', async () => {
    vi.useFakeTimers();
    const observers: Array<{
      callback: ResizeObserverCallback;
      targets: Set<Element>;
    }> = [];
    class ResizeObserverHarness {
      readonly targets = new Set<Element>();

      constructor(readonly callback: ResizeObserverCallback) {
        observers.push(this);
      }

      observe(target: Element) {
        this.targets.add(target);
      }

      unobserve(target: Element) {
        this.targets.delete(target);
      }

      disconnect() {
        this.targets.clear();
      }
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: ResizeObserverHarness,
    });
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: ResizeObserverHarness,
    });

    let listWidth = 500;
    let fontHeightAdjustment = 0;
    const getRowHeight = () => 120 + Math.round((500 - listWidth) * 0.5) + fontHeightAdjustment;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.classList.contains('interactive-list') ? listWidth : 500;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('interactive-item-container')) {
        const index = Number(this.getAttribute('data-msg-id')?.replace('message-', '') ?? 0);
        const rowHeight = getRowHeight();
        return new DOMRect(0, index * rowHeight, listWidth, rowHeight);
      }
      if (this.classList.contains('interactive-list-track')) {
        return new DOMRect(0, 0, listWidth, getRowHeight() * 200);
      }
      return new DOMRect(0, 0, listWidth, 500);
    });

    replaceMessages(
      Array.from({ length: 200 }, (_, index) => {
        const id = `message-${index}`;
        const info = index % 2 === 0 ? createUserMessage(id) : createAssistantMessage(id);
        return entry(info, [createTextPart(`part-${index}`, id, `Message ${index}`)]);
      })
    );
    setState(storePath('activeSessionId', 'session-1'));

    cleanup = render(() => MessageList(), container!);
    // Let cold tail measurements and initial range selection settle before observing reflow.
    for (let frame = 0; frame < 8; frame += 1) await settlePerfEffects();

    const list = container!.querySelector<HTMLElement>('.interactive-list')!;
    const track = container!.querySelector<HTMLElement>('.interactive-list-track')!;
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    list.scrollTop = 0;
    list.dispatchEvent(new Event('scroll'));
    for (let frame = 0; frame < 8; frame += 1) await settlePerfEffects();
    expect(container?.querySelectorAll('[data-msg-id]').length).toBeLessThan(80);

    const initialBottomSpacerHeight = container
      ?.querySelector<HTMLElement>('.virtual-spacer-bottom')
      ?.style.getPropertyValue('height');
    let maxRenderedRows = container?.querySelectorAll('[data-msg-id]').length ?? 0;
    let totalAddedRows = 0;
    let totalRemovedRows = 0;
    const mutationObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          totalAddedRows += node.matches('[data-msg-id]') ? 1 : 0;
          totalAddedRows += node.querySelectorAll('[data-msg-id]').length;
        }
        for (const node of record.removedNodes) {
          if (!(node instanceof Element)) continue;
          totalRemovedRows += node.matches('[data-msg-id]') ? 1 : 0;
          totalRemovedRows += node.querySelectorAll('[data-msg-id]').length;
        }
      }
      maxRenderedRows = Math.max(
        maxRenderedRows,
        container?.querySelectorAll('[data-msg-id]').length ?? 0
      );
    });
    mutationObserver.observe(container!, { childList: true, subtree: true });

    const layoutObserver = observers.find(
      (observer) => observer.targets.has(list) && observer.targets.has(track)
    );
    expect(layoutObserver).toBeDefined();
    const rowObserver = observers.find((observer) =>
      [...observer.targets].some((target) => target.hasAttribute('data-msg-id'))
    );
    expect(rowObserver).toBeDefined();

    for (let step = 1; step <= 20; step += 1) {
      listWidth = 500 - step * 4;
      // SAFETY: The fixture provides the unknown fields read by this statement.
      layoutObserver!.callback(
        [
          resizeObserverEntry(list, listWidth, 500),
          resizeObserverEntry(track, listWidth, getRowHeight() * 200),
        ],
        fixture<ResizeObserver>(layoutObserver)
      );
      // SAFETY: The fixture provides the unknown fields read by this statement.
      rowObserver!.callback(
        [...rowObserver!.targets]
          .filter((target) => target.isConnected)
          .map((target) => resizeObserverEntry(target, listWidth, getRowHeight())),
        fixture<ResizeObserver>(rowObserver)
      );
      await vi.advanceTimersByTimeAsync(16);
    }

    await Promise.resolve();
    expect(container?.querySelector<HTMLElement>('.virtual-spacer-bottom')?.style.height).toBe(
      initialBottomSpacerHeight
    );
    expect(totalAddedRows).toBe(0);
    expect(totalRemovedRows).toBe(0);

    await vi.advanceTimersByTimeAsync(83);
    expect(container?.querySelector<HTMLElement>('.virtual-spacer-bottom')?.style.height).toBe(
      initialBottomSpacerHeight
    );
    await vi.advanceTimersByTimeAsync(1);
    await settlePerfEffects();
    await Promise.resolve();

    const widthSettledBottomSpacerHeight =
      container?.querySelector<HTMLElement>('.virtual-spacer-bottom')?.style.height;
    expect(widthSettledBottomSpacerHeight).not.toBe(initialBottomSpacerHeight);

    // Row observers are created before the layout observer, so a font-only reflow can arrive first.
    // It must still enter the settled width path rather than publishing once per row delivery.
    fontHeightAdjustment = 20;
    list.style.fontSize = '18px';
    // SAFETY: The fixture provides the unknown fields read by this statement.
    rowObserver!.callback(
      [...rowObserver!.targets]
        .filter((target) => target.isConnected)
        .map((target) => resizeObserverEntry(target, listWidth, getRowHeight())),
      fixture<ResizeObserver>(rowObserver)
    );
    // SAFETY: The fixture provides the unknown fields read by this statement.
    layoutObserver!.callback(
      [resizeObserverEntry(track, listWidth, getRowHeight() * 200)],
      fixture<ResizeObserver>(layoutObserver)
    );
    await vi.advanceTimersByTimeAsync(99);
    expect(container?.querySelector<HTMLElement>('.virtual-spacer-bottom')?.style.height).toBe(
      widthSettledBottomSpacerHeight
    );
    await vi.advanceTimersByTimeAsync(1);
    await settlePerfEffects();
    await Promise.resolve();
    mutationObserver.disconnect();

    expect(container?.querySelector<HTMLElement>('.virtual-spacer-bottom')?.style.height).not.toBe(
      widthSettledBottomSpacerHeight
    );
    expect(maxRenderedRows).toBeLessThan(80);
    expect(totalAddedRows).toBeLessThan(80);
    expect(totalRemovedRows).toBeLessThan(80);
    expect(container?.querySelectorAll('[data-msg-id]').length).toBeLessThan(80);
    expect(container?.querySelector('.interactive-list-track.virtualized')).toBeTruthy();
  });
});
