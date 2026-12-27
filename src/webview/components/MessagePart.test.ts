import { flush as flushSolid, createSignal, createStore } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { resetDefaultAppState, setShowFileDiffs, setShowThinking, setState } from '../lib/state';
import { resetToolCallExpansionState } from '../lib/tool-call-expansion-state';
import { lightBulbIcon } from '../lib/ui-icons';
import type { AssistantMessage, Part, ReasoningPart, TextPart, ToolPart } from '../types';
import { ToolCall } from './ToolCall';
import {
  MessagePart,
  formatReasoningDuration,
  formatReasoningHeader,
  splitReasoningText,
} from './MessagePart';
import { captureResizeObserverCallbacks, notifyResizeObservers } from './MessageList.test-utils';
import { toCssUrl } from './UiIcon';
import * as bridge from '../lib/bridge';
import { citationPathChecks } from '../lib/citation-path-checks';

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  resetDefaultAppState();
  flushSolid();
  resetToolCallExpansionState();
  flushSolid();
  setShowThinking(true);
  flushSolid();
});

afterEach(() => {
  vi.restoreAllMocks();
  flushSolid();
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container?.remove();
  flushSolid();
  container = null;
  resetDefaultAppState();
  flushSolid();
});

function renderPart(
  part: Part,
  options: {
    messageInfo?: AssistantMessage;
    streamedText?: string | null;
    expandReasoning?: boolean;
  } = {}
) {
  cleanup = render(
    () =>
      MessagePart({
        part,
        messageInfo: options.messageInfo,
        streamedText: options.streamedText,
        expandReasoning: options.expandReasoning,
      }),
    container!
  );
}

function reasoningPart(text: string, overrides: Partial<ReasoningPart> = {}): ReasoningPart {
  return {
    id: 'reasoning-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'reasoning',
    text,
    time: { start: 0, end: 1 },
    ...overrides,
  };
}

function nextFrame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

it.each(['text', 'reasoning'] as const)(
  'opens %s citations using the child message owner and directory',
  async (type) => {
    const open = vi.spyOn(bridge, 'openPathWithResult').mockResolvedValue('opened');
    const checks = vi
      .spyOn(citationPathChecks, 'peek')
      .mockReturnValue('/repo/packages/child/models/file.py');
    setState(storePath('activeSessionId', 'parent-session'));
    flushSolid();
    setState(storePath('editorContext', 'workspacePath', '/other'));
    flushSolid();
    const text = '`models/file.py:710-744`';
    const part =
      type === 'reasoning'
        ? reasoningPart(`Inspecting implementation\n\n${text}`, { sessionID: 'child-session' })
        : { id: 'text-1', sessionID: 'child-session', messageID: 'message-1', type, text };
    renderPart(part, {
      messageInfo: assistantMessage('message-1', {
        sessionID: 'child-session',
        path: { cwd: '/repo/packages/child', root: '/repo' },
      }),
    });
    flushSolid();
    if (type === 'reasoning')
      container!.querySelector<HTMLButtonElement>('.thinking-header')!.click();
    flushSolid();
    await nextFrame();
    flushSolid();
    container!.querySelector<HTMLAnchorElement>('a.file-path-link')!.click();
    flushSolid();
    expect(open).toHaveBeenCalledWith({
      path: '/repo/packages/child/models/file.py',
      line: 710,
      endLine: 744,
      kind: 'file',
      exact: true,
      sessionID: 'child-session',
      directory: '/repo/packages/child',
    });
    expect(checks).toHaveBeenCalledWith('models/file.py', {
      directory: '/repo/packages/child',
      sessionID: 'child-session',
    });
  }
);

it('retains the Markdown renderer when a text part snapshot is replaced', async () => {
  const [part, setPart] = createSignal<TextPart>({
    id: 'text-1',
    messageID: 'message-1',
    sessionID: 'session-1',
    type: 'text',
    text: 'Stable paragraph.\n\nLive paragraph.',
  });
  cleanup = render(
    () =>
      MessagePart({
        get part() {
          return part();
        },
      }),
    container!
  );
  flushSolid();
  await nextFrame();
  flushSolid();
  const renderer = container!.querySelector('.rendered-markdown');
  const first = renderer!.querySelector('p');
  setPart({ ...part() });
  flushSolid();
  await nextFrame();
  flushSolid();
  expect(container!.querySelector('.rendered-markdown')).toBe(renderer);
  expect(renderer!.querySelector('p')).toBe(first);
  setPart({ ...part(), text: 'Stable paragraph.\n\nLive paragraph. More content.' });
  flushSolid();
  await nextFrame();
  flushSolid();
  expect(container!.querySelector('.rendered-markdown')).toBe(renderer);
  expect(renderer!.querySelector('p')).toBe(first);
  expect(renderer!.textContent).toContain('More content.');
});

it.each([
  { name: 'MessagePart', Component: MessagePart },
  { name: 'ToolCall', Component: ToolCall },
])(
  '$name retains an expanded diff across tool replacement and updates its content',
  async ({ Component }) => {
    setShowFileDiffs(true);
    flushSolid();
    container!.className = 'interactive-list-shell';
    const input = {
      filePath: 'src/preview.css',
      oldString: Array.from({ length: 40 }, (_, index) => `.row-${index} { width: 1px; }`).join(
        '\n'
      ),
      newString: Array.from({ length: 40 }, (_, index) => `.row-${index} { width: 2px; }`).join(
        '\n'
      ),
    };
    const initial: ToolPart = {
      id: 'edit-1',
      messageID: 'message-1',
      sessionID: 'session-1',
      type: 'tool',
      tool: 'edit',
      callID: 'call-1',
      state: { status: 'running', input, time: { start: 1 } },
    };
    const [part, setPart] = createSignal(initial);
    cleanup = render(
      () =>
        Component({
          get part() {
            return part();
          },
        }),
      container!
    );
    flushSolid();
    await nextFrame();
    flushSolid();
    container!.querySelector<HTMLButtonElement>('.diff-view-toggle')!.click();
    flushSolid();
    await nextFrame();
    flushSolid();
    const overlay = container!.querySelector<HTMLElement>('.diff-view-overlay');
    expect(overlay).not.toBeNull();
    const viewport = overlay!.querySelector<HTMLElement>('.diff-view-overlay-lines')!;
    viewport.scrollTop = 120;
    const completed: ToolPart = {
      ...initial,
      state: {
        status: 'completed',
        input,
        title: 'Edited',
        output: 'Updated',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    setPart(completed);
    flushSolid();
    await nextFrame();
    flushSolid();
    expect(overlay!.isConnected).toBe(true);
    expect(container!.querySelector('.diff-view-overlay')).toBe(overlay);
    expect(viewport.scrollTop).toBe(120);
    expect(container!.querySelector('.file-edit-card')).toBeNull();

    setPart({
      ...completed,
      state: {
        ...completed.state,
        input: {
          ...input,
          oldString: '.row-0 { width: 1px; }',
          newString: input.newString.replaceAll('2px', '3px'),
        },
      },
    });
    flushSolid();
    await nextFrame();
    flushSolid();
    expect(container!.querySelector('.diff-view-overlay')).toBe(overlay);
    expect(overlay!.textContent).toContain('width: 3px');
    expect(overlay!.textContent).not.toContain('width: 2px');
    expect(container!.querySelector('.diff-view-file')!.textContent).toContain('width: 3px');
  }
);

function assistantMessage(id: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  const base: AssistantMessage = {
    id,
    sessionID: 'session-1',
    role: 'assistant',
    time: { created: 0, completed: 1 },
    parentID: 'user-1',
    modelID: 'model-1',
    providerID: 'provider-1',
    mode: 'default',
    path: { cwd: '/repo', root: '/repo' },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  };

  return {
    ...base,
    ...overrides,
    time: overrides.time ?? base.time,
    path: overrides.path ?? base.path,
    tokens: overrides.tokens ?? base.tokens,
  };
}

describe('formatReasoningDuration', () => {
  it('returns null while reasoning is still running', () => {
    expect(formatReasoningDuration({ start: 12 })).toBeNull();
  });

  it('formats completed reasoning time', () => {
    expect(formatReasoningDuration({ start: 0, end: 7000 })).toBe('7s');
  });

  it('hides sub-second reasoning durations', () => {
    expect(formatReasoningDuration({ start: 10, end: 17 })).toBeNull();
  });
});

describe('formatReasoningHeader', () => {
  it('shows the subject without the Thinking prefix when present', () => {
    expect(formatReasoningHeader('Inspecting extension util files')).toBe(
      'Inspecting extension util files'
    );
  });

  it('falls back to Thinking when there is no subject', () => {
    expect(formatReasoningHeader(null)).toBe('Thinking');
  });

  it('appends detail labels after the primary heading', () => {
    expect(formatReasoningHeader('Inspecting extension util files', 'GPT-5 · High Reasoning')).toBe(
      'Inspecting extension util files · GPT-5 · High Reasoning'
    );
  });
});

describe('splitReasoningText', () => {
  it('moves a bold first line into the thinking header', () => {
    expect(
      splitReasoningText(
        '**Considering layout options**\n\nI am weighing warning and error displays.'
      )
    ).toEqual({
      subject: 'Considering layout options',
      body: 'I am weighing warning and error displays.',
    });
  });

  it('ignores reasoning text without a standalone bold subject line', () => {
    expect(splitReasoningText('Thinking through the layout options.')).toEqual({
      subject: null,
      body: 'Thinking through the layout options.',
    });
  });

  it('skips leading blank lines before extracting the subject', () => {
    expect(splitReasoningText('\n\n**Plan the migration**\n\nStep one\nStep two')).toEqual({
      subject: 'Plan the migration',
      body: 'Step one\nStep two',
    });
  });
});

describe('MessagePart', () => {
  it('starts reasoning blocks collapsed', () => {
    renderPart(reasoningPart('**Planning**\n\nStep one'));
    flushSolid();

    expect(container?.querySelector('.thinking-content')).toBeNull();
    expect(container?.querySelector('.thinking-header')?.getAttribute('aria-expanded')).toBe(
      'false'
    );
    const icon = container?.querySelector<HTMLElement>('.thinking-topic-icon');
    expect(icon).toBeInstanceOf(HTMLSpanElement);
    expect(icon?.classList).toContain('ui-icon');
    expect(icon?.style.getPropertyValue('--ui-icon-width')).toBe('12px');
    expect(icon?.style.getPropertyValue('--ui-icon-height')).toBe('12px');
    expect(icon?.style.getPropertyValue('--ui-icon-mask')).toBe(toCssUrl(lightBulbIcon));
  });

  it('uses an unnamed reasoning description as the collapsed ellipsized label', () => {
    renderPart(reasoningPart('Let me inspect the source tree.\n\nThen I will check the tests.'));
    flushSolid();

    const header = container?.querySelector<HTMLButtonElement>('.thinking-header');
    const label = header?.querySelector<HTMLElement>('.thinking-label-text');
    expect(label?.textContent).toBe('Let me inspect the source tree. Then I will check the tests.');
    expect(label?.classList).toContain('thinking-label-text');

    header?.click();
    flushSolid();
    expect(label?.textContent).toBe('Reasoning');

    header?.click();
    flushSolid();
    expect(label?.textContent).toBe('Let me inspect the source tree. Then I will check the tests.');
  });

  it('starts configured active reasoning blocks expanded', () => {
    renderPart(reasoningPart('**Planning**\n\nStep one', { time: { start: 0 } }), {
      expandReasoning: true,
    });
    flushSolid();

    expect(container?.querySelector('.thinking-content')?.textContent).toContain('Step one');
    expect(container?.querySelector('.thinking-header')?.getAttribute('aria-expanded')).toBe(
      'true'
    );
  });

  it('keeps auto-expanded reasoning open when it finishes and after a remount', () => {
    const [part, setPart] = createStore(
      reasoningPart('**Planning**\n\nStep one', { time: { start: 0 } })
    );
    cleanup = render(() => MessagePart({ part, expandReasoning: true }), container!);
    flushSolid();
    const content = container?.querySelector('.thinking-content');
    expect(content?.textContent).toContain('Step one');

    setPart(storePath('time', 'end', 1_000));
    flushSolid();
    expect(container?.querySelector('.thinking-content')).toBe(content);

    cleanup();
    container!.innerHTML = '';
    cleanup = render(() => MessagePart({ part, expandReasoning: false }), container!);
    flushSolid();
    expect(container?.querySelector('.thinking-content')?.textContent).toContain('Step one');
  });

  it('does not reopen auto-expanded reasoning the reader closed', () => {
    const [expandReasoning, setExpandReasoning] = createSignal(true);
    const part = reasoningPart('**Planning**\n\nStep one', { time: { start: 0 } });
    cleanup = render(
      () =>
        MessagePart({
          part,
          get expandReasoning() {
            return expandReasoning();
          },
        }),
      container!
    );
    flushSolid();
    container?.querySelector<HTMLButtonElement>('.thinking-header')?.click();
    flushSolid();
    setExpandReasoning(false);
    flushSolid();
    setExpandReasoning(true);
    flushSolid();
    expect(container?.querySelector('.thinking-content')).toBeNull();
  });

  it('keeps configured completed reasoning collapsed', () => {
    renderPart(reasoningPart('**Planning**\n\nStep one'), { expandReasoning: true });
    flushSolid();

    expect(container?.querySelector('.thinking-content')).toBeNull();
    expect(container?.querySelector('.thinking-header')?.getAttribute('aria-expanded')).toBe(
      'false'
    );
  });

  it('renders reasoning details as markdown at the thinking text size', () => {
    renderPart(
      reasoningPart('**Planning**\n\nUse **care** with `inline value`.', { time: { start: 0 } }),
      { expandReasoning: true }
    );
    flushSolid();

    const details = container?.querySelector('.thinking-text');
    expect(details?.classList).toContain('rendered-markdown');
    expect(details?.querySelector('strong')?.textContent).toBe('care');
    expect(details?.querySelector('code')?.textContent).toBe('inline value');
  });

  it('lets the user collapse and reopen auto-expanded reasoning', () => {
    renderPart(reasoningPart('**Planning**\n\nStep one', { time: { start: 0 } }), {
      expandReasoning: true,
    });
    flushSolid();

    const header = container?.querySelector<HTMLButtonElement>('.thinking-header');
    header?.click();
    flushSolid();
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    expect(container?.querySelector('.thinking-content')).toBeNull();

    header?.click();
    flushSolid();
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(container?.querySelector('.thinking-content')?.textContent).toContain('Step one');
  });

  it('keeps a user-expanded reasoning block open when virtualization remounts it', () => {
    const part = reasoningPart('**Planning**\n\nStep one');
    renderPart(part);
    flushSolid();

    container?.querySelector<HTMLButtonElement>('.thinking-header')?.click();
    flushSolid();
    expect(container?.querySelector('.thinking-content')?.textContent).toContain('Step one');

    cleanup?.();
    flushSolid();
    cleanup = undefined;
    container!.innerHTML = '';
    renderPart({ ...part, text: '**Planning**\n\nStep one\nStep two' });
    flushSolid();

    expect(container?.querySelector('.thinking-content')?.textContent).toContain('Step two');
    expect(container?.querySelector('.thinking-header')?.getAttribute('aria-expanded')).toBe(
      'true'
    );
  });

  describe('expanded reasoning viewport', () => {
    let contentHeight = 500;
    let resizeCallbacks: ResizeObserverCallback[] = [];
    const originalResizeObserver = globalThis.ResizeObserver;

    beforeEach(() => {
      contentHeight = 500;
      resizeCallbacks = captureResizeObserverCallbacks();
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(
        () => contentHeight
      );
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
    });

    afterEach(() => {
      vi.useRealTimers();
      globalThis.ResizeObserver = originalResizeObserver;
    });

    function openReasoning(time: ReasoningPart['time'], messageInfo?: AssistantMessage) {
      const [part, setPart] = createStore(reasoningPart('Step one', { time }));
      cleanup = render(() => MessagePart({ part, messageInfo }), container!);
      flushSolid();
      container!.querySelector<HTMLButtonElement>('.thinking-header')!.click();
      flushSolid();
      return {
        viewport: container!.querySelector<HTMLDivElement>('.thinking-content')!,
        finish: () => {
          setPart(storePath('time', 'end', 1000));
          flushSolid();
        },
      };
    }

    function growTo(height: number) {
      contentHeight = height;
      notifyResizeObservers(resizeCallbacks);
    }

    function scrollTo(viewport: HTMLDivElement, top: number) {
      viewport.scrollTop = top;
      viewport.dispatchEvent(new Event('scroll'));
    }

    it('opens live reasoning at the latest line and eases toward new text', () => {
      vi.useFakeTimers();
      const { viewport } = openReasoning({ start: 0 });
      expect(viewport.scrollTop).toBe(300);

      growTo(540);
      expect(viewport.scrollTop).toBe(300);
      vi.advanceTimersToNextFrame();
      expect(viewport.scrollTop).toBeGreaterThan(300);
      expect(viewport.scrollTop).toBeLessThan(340);
      vi.advanceTimersByTime(1000);
      expect(viewport.scrollTop).toBe(340);
    });

    it('stops following when the reader scrolls up and resumes at the bottom', () => {
      vi.useFakeTimers();
      const { viewport, finish } = openReasoning({ start: 0 });
      scrollTo(viewport, 290);
      growTo(600);
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
      expect(viewport.scrollTop).toBe(290);

      scrollTo(viewport, 400);
      growTo(640);
      vi.advanceTimersByTime(1000);
      expect(viewport.scrollTop).toBe(440);

      scrollTo(viewport, 100);
      finish();
      expect(viewport.scrollTop).toBe(100);
    });

    it('moves directly to new text with reduced motion', () => {
      vi.stubGlobal('matchMedia', () => ({ matches: true }));
      try {
        const { viewport } = openReasoning({ start: 0 });
        growTo(540);
        expect(viewport.scrollTop).toBe(340);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('keeps the reading position when a part snapshot replaces live reasoning', async () => {
      const [part, setPart] = createSignal<Part>(reasoningPart('Step one', { time: { start: 0 } }));
      cleanup = render(
        () =>
          MessagePart({
            get part() {
              return part();
            },
          }),
        container!
      );
      flushSolid();
      container!.querySelector<HTMLButtonElement>('.thinking-header')!.click();
      flushSolid();
      const viewport = container!.querySelector<HTMLDivElement>('.thinking-content')!;
      scrollTo(viewport, 100);
      setPart(() => reasoningPart('Step one\n\nStep two', { time: { start: 0 } }));
      flushSolid();
      await vi.waitFor(() => expect(viewport.textContent).toContain('Step two'));
      expect(container!.querySelector('.thinking-content')).toBe(viewport);
      expect(viewport.scrollTop).toBe(100);
    });

    it('keeps following when shrinking text clamps the scroll position', () => {
      vi.useFakeTimers();
      const { viewport } = openReasoning({ start: 0 });
      contentHeight = 480;
      scrollTo(viewport, 280);
      growTo(560);
      vi.advanceTimersByTime(1000);
      expect(viewport.scrollTop).toBe(360);
    });

    it('returns followed reasoning to the top when it completes', () => {
      const { viewport, finish } = openReasoning({ start: 0 });
      expect(viewport.scrollTop).toBe(300);
      finish();
      expect(viewport.scrollTop).toBe(0);
    });

    it('opens completed reasoning at the top without following', async () => {
      const { viewport } = openReasoning({ start: 0, end: 1 });
      expect(viewport.scrollTop).toBe(0);
      growTo(700);
      await nextFrame();
      expect(viewport.scrollTop).toBe(0);
    });

    it('opens interrupted reasoning in a finished message at the top', () => {
      const { viewport } = openReasoning(
        { start: 0 },
        assistantMessage('message-1', { time: { created: 0, completed: 2 } })
      );
      expect(viewport.scrollTop).toBe(0);
    });
  });

  it('marks additional reasoning content above and below the viewport', () => {
    renderPart(reasoningPart('Step one'));
    flushSolid();
    container?.querySelector<HTMLButtonElement>('.thinking-header')?.click();
    flushSolid();
    const content = container?.querySelector<HTMLDivElement>('.thinking-content');
    Object.defineProperties(content!, {
      scrollHeight: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 180 },
    });

    content!.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(content?.classList.contains('has-more-above')).toBe(false);
    expect(content?.classList.contains('has-more-below')).toBe(true);

    content!.scrollTop = 100;
    content!.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(content?.classList.contains('has-more-above')).toBe(true);
    expect(content?.classList.contains('has-more-below')).toBe(true);

    content!.scrollTop = 220;
    content!.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(content?.classList.contains('has-more-above')).toBe(true);
    expect(content?.classList.contains('has-more-below')).toBe(false);
  });

  it('keeps a reasoning summary but hides an empty HTML-comment body', () => {
    renderPart(reasoningPart('**Designing shared finder cache with TTL**\n\n<!-- -->'));
    flushSolid();

    expect(container?.querySelector('.thinking-label-text')?.textContent).toBe(
      'Designing shared finder cache with TTL'
    );
    expect(container?.querySelector('.thinking-content')).toBeNull();
    expect(container?.querySelector('.thinking-chevron')).toBeNull();
    expect(container?.textContent).not.toContain('<!-- -->');
  });

  it('renders streamed text for text parts', () => {
    renderPart(
      {
        id: 'text-1',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'text',
        text: 'stale text',
      },
      { streamedText: 'live streamed text' }
    );
    flushSolid();

    expect(container?.textContent).toContain('live streamed text');
    expect(container?.textContent).not.toContain('stale text');
  });

  it('renders usage-limit retry notices with the special copy', () => {
    renderPart({
      id: 'retry-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'retry',
      attempt: 2,
      error: { name: 'RateLimitError', data: { message: '429 usage limit reached, retry in 2s' } },
      time: { created: 0 },
    });
    flushSolid();

    const notice = container?.querySelector('.chat-retry-notice');
    expect(notice?.classList.contains('usage-limit')).toBe(true);
    expect(notice?.textContent).toContain('Retry attempt 2');
    expect(notice?.textContent).toContain('usage limit reached');
  });

  it('hides service-unavailable notices until the fourth retry', () => {
    const part = {
      id: 'retry-service',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'retry' as const,
      attempt: 3,
      error: { name: 'ServiceUnavailable', data: { message: 'Server is overloaded' } },
      time: { created: 0 },
    };

    renderPart(part);
    flushSolid();
    expect(container?.querySelector('.chat-retry-notice')).toBeNull();

    cleanup?.();
    flushSolid();
    cleanup = undefined;
    container!.textContent = '';
    renderPart({ ...part, attempt: 4 });
    flushSolid();
    expect(container?.querySelector('.chat-retry-notice')?.textContent).toContain(
      'Retry attempt 4'
    );
  });

  it('renders non-limit retry messages verbatim', () => {
    renderPart({
      id: 'retry-2',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'retry',
      attempt: 3,
      error: { name: 'NetworkError', data: { message: 'socket disconnected' } },
      time: { created: 0 },
    });
    flushSolid();

    expect(container?.querySelector('.chat-retry-notice')?.classList.contains('usage-limit')).toBe(
      false
    );
    expect(container?.querySelector('.chat-retry-error')?.textContent).toBe(
      '- socket disconnected'
    );
  });

  it.each([
    { speed: '', count: 0 },
    { speed: ' Fast', count: 1 },
    { speed: ' Ultrafast', count: 2 },
  ])(
    'shows model$speed and variant labels when subagent reasoning changes models',
    ({ speed, count }) => {
      setState(
        storePath('providers', [
          {
            id: 'openai',
            name: 'OpenAI',
            source: 'api',
            models: {
              'gpt-4o': {
                id: 'gpt-4o',
                name: 'GPT-4o',
                capabilities: { toolcall: true },
                cost: { input: 0, output: 0 },
              },
              'gpt-5': {
                id: 'gpt-5',
                name: `GPT-5${speed}`,
                capabilities: { toolcall: true, reasoning: true },
                cost: { input: 0, output: 0 },
                variants: {
                  'high-reasoning': {},
                },
              },
            },
          },
        ])
      );
      flushSolid();

      const parent = assistantMessage('parent-1', {
        providerID: 'openai',
        modelID: 'gpt-4o',
      });
      const child = assistantMessage('child-1', {
        parentID: 'parent-1',
        providerID: 'openai',
        modelID: 'gpt-5',
        mode: 'subagent',
        variant: 'high-reasoning',
      });

      setState(
        storePath('messages', [
          { info: parent, parts: [] },
          { info: child, parts: [] },
        ])
      );
      flushSolid();

      renderPart(reasoningPart('**Planning**\n\nStep one', { messageID: child.id }), {
        messageInfo: child,
      });
      flushSolid();

      const label = container?.querySelector('.thinking-label-text');
      expect(label?.textContent?.replace(/\s+/g, ' ')).toBe('Planning · GPT-5 · High Reasoning');
      flushSolid();
      expect(label?.querySelectorAll('.model-speed-icon')).toHaveLength(count);
      expect(label?.textContent).not.toContain('⚡');
    }
  );

  it('shows a No thinking detail when a subagent drops an unsupported variant', () => {
    setState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-4o-mini': {
              id: 'gpt-4o-mini',
              name: 'GPT-4o mini',
              capabilities: { toolcall: true },
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    flushSolid();

    const parent = assistantMessage('parent-2', {
      providerID: 'openai',
      modelID: 'gpt-4o-mini',
      variant: 'high-reasoning',
    });
    const child = assistantMessage('child-2', {
      parentID: 'parent-2',
      providerID: 'openai',
      modelID: 'gpt-4o-mini',
      mode: 'subagent',
    });

    setState(
      storePath('messages', [
        { info: parent, parts: [] },
        { info: child, parts: [] },
      ])
    );
    flushSolid();

    renderPart(reasoningPart('**Routing**\n\nStep one', { messageID: child.id }), {
      messageInfo: child,
    });
    flushSolid();

    expect(container?.querySelector('.thinking-label-text')?.textContent).toBe(
      'Routing · No thinking'
    );
  });

  it('renders agent chips and compaction notices', () => {
    renderPart({
      id: 'agent-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'agent',
      name: 'explore',
    });
    flushSolid();

    const chip = container?.querySelector('.message-attachment-chip');
    expect(chip?.textContent).toBe('Explore');
    expect(chip?.getAttribute('data-copy-marker')).toBe('@explore');
    expect(chip?.getAttribute('title')).toBe('Agent: Explore');

    cleanup?.();
    flushSolid();
    cleanup = undefined;

    renderPart({
      id: 'compaction-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'compaction',
      auto: true,
      overflow: true,
    });
    flushSolid();

    expect(container?.querySelector('.assistant-activity-compaction')?.textContent).toBe(
      'Context compacted (auto, after overflow)'
    );
  });

  it('hides empty subtask agent metadata', () => {
    renderPart({
      id: 'subtask-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'subtask',
      prompt: 'Inspect failures',
      description: 'Inspect failing tests',
      agent: '',
    });
    flushSolid();

    expect(container?.textContent).toContain('Inspect failing tests');
    expect(container?.querySelector('.subtask-meta')).toBeNull();
  });

  it('renders workspace-relative file chips for non-image attachments', () => {
    setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    flushSolid();

    renderPart({
      id: 'file-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'file',
      mime: 'application/pdf',
      filename: '/repo/docs/spec.pdf',
      url: 'https://example.test/spec.pdf',
    });
    flushSolid();

    expect(container?.querySelector('.chip-label')?.textContent).toBe('docs/spec.pdf');
    expect(container?.querySelector('.file-type-icon')).toBeInstanceOf(HTMLImageElement);
  });

  it('opens and closes image previews for image attachments', () => {
    setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    flushSolid();

    renderPart({
      id: 'file-2',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'file',
      mime: 'image/png',
      url: 'blob:image-1',
      source: {
        type: 'file',
        path: '/repo/images/chart.png',
        text: { value: '', start: 0, end: 0 },
      },
    });
    flushSolid();

    const trigger = container?.querySelector<HTMLButtonElement>('.chat-image-preview-trigger');
    expect(trigger?.getAttribute('aria-label')).toBe('Open image preview: images/chart.png');
    expect(trigger?.hasAttribute('title')).toBe(false);

    trigger?.click();
    flushSolid();

    expect(document.body.classList.contains('chat-image-preview-open')).toBe(true);
    expect(
      document.body.querySelector('.chat-image-preview-overlay')?.getAttribute('aria-label')
    ).toBe('Image preview: images/chart.png');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSolid();

    expect(document.body.classList.contains('chat-image-preview-open')).toBe(false);
    expect(document.body.querySelector('.chat-image-preview-overlay')).toBeNull();
  });
});
