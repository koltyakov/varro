import { flush as flushSolid, createSignal } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { MessageEntry, Part } from '../../types';
import type { FileChange } from '../../lib/tool-file-change';
import type { SessionMessagePage } from '../../lib/client';
import * as bridge from '../../lib/bridge';
import { client } from '../../lib/client';
import {
  getSessionHistoryCursor,
  resetMessageWindowState,
  setSessionHistoryCursor,
} from '../../lib/message-window';
import { assistantMessage, session, textPart, userMessage } from '../MessageList.test-utils';
import { resetDefaultAppState, setState } from '../../lib/state';
import {
  claudeAgentStep,
  claudeEdit,
  claudeRead,
  claudeSubagent,
  claudeWrite,
} from './chat-files.test-utils';
import { SessionSearch } from './SessionSearch';

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  resetMessageWindowState();
  flushSolid();
});
afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container.remove();
  flushSolid();
  resetMessageWindowState();
  flushSolid();
  vi.useRealTimers();
  vi.restoreAllMocks();
  flushSolid();
});

const entries: MessageEntry[] = [
  { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Find this needle')] },
  {
    info: { ...assistantMessage('response'), time: { created: 2 } },
    parts: [textPart('response-text', 'The NEEDLE is here')],
  },
];

function key(value: string, options: KeyboardEventInit = {}, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', {
    key: value,
    bubbles: true,
    cancelable: true,
    ...options,
  });
  target.dispatchEvent(event);
  flushSolid();
  return event;
}
async function search(value: string) {
  const input = container.querySelector<HTMLInputElement>('input')!;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(121);
  return input;
}
function mount(messages = entries) {
  const onNavigate = vi.fn(async (_id: string) => {});
  const onClose = vi.fn();
  cleanup = render(
    () => (
      <SessionSearch
        sessionId="session-1"
        messages={messages}
        loading={false}
        onNavigate={onNavigate}
        onClose={onClose}
      />
    ),
    container
  );
  return { onNavigate, onClose };
}

describe('SessionSearch', () => {
  it('browses prompts without a query, filters only prompts, and retains the mode on reopen', async () => {
    const { onNavigate } = mount([
      ...entries,
      {
        info: { ...userMessage('new-prompt'), time: { created: 3 } },
        parts: [textPart('new-text', 'A different question')],
      },
    ]);
    flushSolid();
    key('f', { metaKey: true });
    const input = await search('needle');
    flushSolid();
    const toggle = container.querySelector<HTMLButtonElement>('.session-search-prompts-toggle')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click();
    flushSolid();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(input.value).toBe('needle');
    expect(document.activeElement).toBe(input);
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('1 matching prompt');
    container.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click();
    flushSolid();
    expect(
      [...container.querySelectorAll('[role="option"]')].map((item) =>
        item.getAttribute('aria-label')
      )
    ).toEqual(['Prompt: A different question', 'Prompt: Find this needle']);
    expect(container.querySelector('mark')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe('2 prompts');
    expect(container.querySelector('[aria-label="Assistant responses"]')).toBeNull();
    const options = container.querySelectorAll<HTMLButtonElement>('[role="option"]');
    options[1]!.scrollIntoView = vi.fn();
    key('ArrowDown', {}, input);
    container.querySelector('.session-search-results')!.scrollTop = 45;
    key('Escape');
    key('f', { metaKey: true });
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector('[aria-pressed="true"]')?.textContent).toContain('All prompts');
    expect(container.querySelector('.session-search-results')?.scrollTop).toBe(45);
    expect(container.querySelectorAll('[role="option"]')[1]?.getAttribute('aria-selected')).toBe(
      'true'
    );
    const reopenedInput = container.querySelector<HTMLInputElement>('input')!;
    key('Enter', {}, reopenedInput);
    await Promise.resolve();
    expect(onNavigate).toHaveBeenCalledWith('prompt');
    key('f', { metaKey: true });
    await Promise.resolve();
    flushSolid();
    container.querySelector<HTMLButtonElement>('.session-search-prompts-toggle')!.click();
    flushSolid();
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);
    await search('needle');
    flushSolid();
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(2);
  });

  it('loads all historical prompts without changing transcript pagination', async () => {
    setSessionHistoryCursor('session-1', 'older');
    flushSolid();
    const read = vi.spyOn(client.session, 'messages').mockResolvedValue([
      { info: userMessage('old-prompt'), parts: [textPart('old-text', 'An older question')] },
      {
        info: assistantMessage('old-response'),
        parts: [textPart('old-answer', 'An older answer')],
      },
    ]);
    const { onNavigate } = mount();
    flushSolid();
    key('f', { ctrlKey: true });
    expect(read).not.toHaveBeenCalled();
    container.querySelector<HTMLButtonElement>('.session-search-prompts-toggle')!.click();
    flushSolid();
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(read).toHaveBeenCalledOnce();
    expect(getSessionHistoryCursor('session-1')).toBe('older');
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(2);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('2 prompts');
    const oldPrompt = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (item) => item.textContent?.includes('An older question')
    )!;
    oldPrompt.click();
    flushSolid();
    await Promise.resolve();
    expect(onNavigate).toHaveBeenCalledWith('old-prompt');
    key('f', { ctrlKey: true });
    await Promise.resolve();
    flushSolid();
    expect(read).toHaveBeenCalledOnce();
  });

  it('cancels prompt browsing on close and resets the mode when switching sessions', async () => {
    setSessionHistoryCursor('session-1', 'older');
    flushSolid();
    const read = vi.spyOn(client.session, 'messages').mockImplementation(
      (_id, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    const [sessionId, setSessionId] = createSignal('session-1');
    cleanup = render(
      () => (
        <SessionSearch
          sessionId={sessionId()}
          messages={entries}
          loading={false}
          onNavigate={async () => {}}
          onClose={() => {}}
        />
      ),
      container
    );
    flushSolid();
    key('f', { metaKey: true });
    container.querySelector<HTMLButtonElement>('.session-search-prompts-toggle')!.click();
    flushSolid();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Loading history');
    key('Escape');
    expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    key('f', { metaKey: true });
    expect(read).toHaveBeenCalledTimes(2);
    setSessionId('session-2');
    flushSolid();
    expect(read.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    key('f', { metaKey: true });
    expect(
      container.querySelector('.session-search-prompts-toggle')?.getAttribute('aria-pressed')
    ).toBe('false');
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])(
    'opens with find, selects results, and restores focus on Escape with %o',
    async (modifier) => {
      const { onNavigate, onClose } = mount();
      flushSolid();
      const composer = document.createElement('textarea');
      document.body.insertBefore(composer, container);
      composer.focus();
      flushSolid();
      expect(key('f', modifier).defaultPrevented).toBe(true);
      await Promise.resolve();
      flushSolid();
      const input = await search('needle');
      flushSolid();
      expect(document.activeElement).toBe(input);
      const results = container.querySelectorAll<HTMLButtonElement>('.session-search-result');
      expect(results).toHaveLength(2);
      expect(results[0]?.getAttribute('aria-label')).toBe('Prompt: Find this needle');
      expect(results[1]?.getAttribute('aria-label')).toBe('Response: The NEEDLE is here');
      expect(container.querySelector('.session-search-role')).toBeNull();
      expect(
        container
          .querySelector('[role="group"][aria-label="Your prompts"]')
          ?.querySelectorAll('[role="option"]')
      ).toHaveLength(1);
      expect(
        container
          .querySelector('[role="group"][aria-label="Assistant responses"]')
          ?.querySelectorAll('[role="option"]')
      ).toHaveLength(1);
      expect(results[0]?.querySelector('mark')?.textContent).toBe('needle');
      expect(results[0]?.classList.contains('is-prompt')).toBe(true);
      expect(results[1]?.classList.contains('is-prompt')).toBe(false);
      expect(
        [...container.querySelectorAll('.session-search-group')].map((group) => group.textContent)
      ).toEqual(['Your prompts1', 'Assistant responses1']);
      results[0]!.click();
      flushSolid();
      await Promise.resolve();
      expect(onNavigate).toHaveBeenLastCalledWith('prompt');
      expect(container.querySelector('.session-search')).toBeNull();
      expect(onClose).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(composer);
      key('f', modifier);
      await Promise.resolve();
      flushSolid();
      const reopened = container.querySelector<HTMLInputElement>('input')!;
      expect(reopened.value).toBe('needle');
      const reopenedResults =
        container.querySelectorAll<HTMLButtonElement>('.session-search-result');
      expect(reopenedResults).toHaveLength(2);
      reopenedResults[1]!.scrollIntoView = vi.fn();
      key('ArrowDown', {}, reopened);
      key('Enter', {}, reopened);
      await Promise.resolve();
      expect(onNavigate).toHaveBeenLastCalledWith('response');
      expect(container.querySelector('.session-search')).toBeNull();
      key('f', modifier);
      await Promise.resolve();
      flushSolid();
      expect(key('Escape').defaultPrevented).toBe(true);
      expect(container.querySelector('.session-search')).toBeNull();
      expect(onClose).toHaveBeenCalledTimes(3);
      expect(document.activeElement).toBe(composer);
      composer.remove();
      flushSolid();
    }
  );

  it('reads older pages without changing transcript history state and reuses text for another query', async () => {
    setSessionHistoryCursor('session-1', 'page-1');
    flushSolid();
    const first: SessionMessagePage = [
      { info: userMessage('old-prompt'), parts: [textPart('old-text', 'Older needle')] },
    ];
    first.nextCursor = 'page-2';
    const read = vi
      .spyOn(client.session, 'messages')
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce([
        {
          info: assistantMessage('old-answer'),
          parts: [textPart('old-answer-text', 'Ancient answer')],
        },
      ]);
    mount();
    flushSolid();
    key('f', { metaKey: true });
    expect(read).not.toHaveBeenCalled();
    await search('needle');
    flushSolid();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0]?.[1]).toMatchObject({ before: 'page-1', limit: 200 });
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(3);
    expect(getSessionHistoryCursor('session-1')).toBe('page-1');
    await search('ancient');
    flushSolid();
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.session-search-result')?.textContent).toContain(
      'Ancient answer'
    );
    key('Escape');
    key('f', { metaKey: true });
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('ancient');
    expect(container.querySelector('.session-search-result')?.textContent).toContain(
      'Ancient answer'
    );
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('aborts and discards stale history when the session changes', async () => {
    setSessionHistoryCursor('session-1', 'older');
    flushSolid();
    let complete: (page: SessionMessagePage) => void = () => {};
    const read = vi.spyOn(client.session, 'messages').mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    const [sessionId, setSessionId] = createSignal<string | null>('session-1');
    cleanup = render(
      () => (
        <SessionSearch
          sessionId={sessionId()}
          messages={entries}
          loading={false}
          onNavigate={async () => {}}
          onClose={() => {}}
        />
      ),
      container
    );
    flushSolid();
    key('f', { ctrlKey: true });
    await search('needle');
    flushSolid();
    const signal = read.mock.calls[0]?.[1]?.signal;
    setSessionId('session-2');
    flushSolid();
    expect(signal?.aborted).toBe(true);
    complete([{ info: userMessage('stale'), parts: [textPart('stale-text', 'stale needle')] }]);
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector('.session-search')).toBeNull();
    key('f', { ctrlKey: true });
    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('');
    await search('needle');
    flushSolid();
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(0);
  });

  it('cancels reads on close and leaves no global shortcut handler after disposal', async () => {
    setSessionHistoryCursor('session-1', 'older');
    flushSolid();
    const read = vi.spyOn(client.session, 'messages').mockImplementation(
      (_id, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    mount();
    flushSolid();
    key('f', { ctrlKey: true });
    await search('needle');
    flushSolid();
    key('Escape');
    expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    cleanup?.();
    flushSolid();
    cleanup = undefined;
    expect(key('f', { ctrlKey: true }).defaultPrevented).toBe(false);
  });

  it('retains partial history and resumes the unread page when reopened', async () => {
    setSessionHistoryCursor('session-1', 'page-1');
    flushSolid();
    const first: SessionMessagePage = [
      { info: userMessage('old-prompt'), parts: [textPart('old-text', 'Older needle')] },
    ];
    first.nextCursor = 'page-2';
    const read = vi
      .spyOn(client.session, 'messages')
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(
        (_id, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          })
      )
      .mockResolvedValueOnce([
        {
          info: assistantMessage('old-response'),
          parts: [textPart('old-answer-text', 'Ancient needle')],
        },
      ]);
    mount();
    flushSolid();
    key('f', { metaKey: true });
    await search('needle');
    flushSolid();
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(3);
    key('Escape');
    key('f', { metaKey: true });
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(read.mock.calls.map(([, options]) => options?.before)).toEqual([
      'page-1',
      'page-2',
      'page-2',
    ]);
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(4);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps loaded matches visible when history fails and detects repeated cursors', async () => {
    setSessionHistoryCursor('session-1', 'repeat');
    flushSolid();
    const page: SessionMessagePage = [];
    page.nextCursor = 'repeat';
    const read = vi.spyOn(client.session, 'messages').mockResolvedValue(page);
    mount();
    flushSolid();
    key('f', { ctrlKey: true });
    await search('needle');
    flushSolid();
    expect(read).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'History search incomplete'
    );
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(2);
    expect(container.querySelector('[role="status"]')?.textContent).not.toContain(
      'Searching history'
    );
  });

  it('updates matches when loaded text is edited or streamed', async () => {
    const [messages, setMessages] = createSignal(entries);
    cleanup = render(
      () => (
        <SessionSearch
          sessionId="session-1"
          messages={messages()}
          loading={false}
          onNavigate={async () => {}}
          onClose={() => {}}
        />
      ),
      container
    );
    flushSolid();
    key('f', { ctrlKey: true });
    await search('needle');
    flushSolid();
    setMessages([
      { info: assistantMessage('response'), parts: [textPart('changed-text', 'Changed answer')] },
    ]);
    flushSolid();
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(0);
    setMessages([
      { info: assistantMessage('response'), parts: [textPart('changed-text', 'Streaming needle')] },
    ]);
    flushSolid();
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(1);
  });

  it('reports read failures as partial results and clears errors with the query', async () => {
    setSessionHistoryCursor('session-1', 'older');
    flushSolid();
    vi.spyOn(client.session, 'messages').mockRejectedValue(new Error('History is unavailable'));
    mount();
    flushSolid();
    key('f', { metaKey: true });
    await search('needle');
    flushSolid();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'History is unavailable'
    );
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(2);
    await search('');
    flushSolid();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('does not claim find without an open session or with other shortcut modifiers', () => {
    const [sessionId, setSessionId] = createSignal<string | null>(null);
    cleanup = render(
      () => (
        <SessionSearch
          sessionId={sessionId()}
          messages={entries}
          loading={false}
          onNavigate={async () => {}}
          onClose={() => {}}
        />
      ),
      container
    );
    flushSolid();
    expect(key('f', { metaKey: true }).defaultPrevented).toBe(false);
    setSessionId('session-1');
    flushSolid();
    expect(key('f', { metaKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(key('f', { metaKey: true, isComposing: true }).defaultPrevented).toBe(false);
    expect(container.querySelector('.session-search')).toBeNull();
  });

  it.each(['search', 'all prompts'])(
    'allows access beyond the initial result page in %s',
    async (mode) => {
      mount(
        Array.from({ length: 205 }, (_, index) => ({
          info: userMessage(`prompt-${index}`),
          parts: [textPart(`text-${index}`, `needle ${index}`)],
        }))
      );
      flushSolid();
      key('f', { metaKey: true });
      if (mode === 'search') await search('needle');
      else container.querySelector<HTMLButtonElement>('.session-search-prompts-toggle')!.click();
      flushSolid();
      expect(container.querySelectorAll('.session-search-result')).toHaveLength(200);
      const more = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Show more results'
      );
      more!.click();
      flushSolid();
      expect(container.querySelectorAll('.session-search-result')).toHaveLength(205);
    }
  );

  it('dismisses on outside pointer input without stealing focus and retains the search', async () => {
    const { onClose, onNavigate } = mount();
    flushSolid();
    key('f', { metaKey: true });
    const input = await search('needle');
    flushSolid();
    input.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSolid();
    expect(container.querySelector('.session-search')).not.toBeNull();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSolid();
    outside.focus();
    flushSolid();
    expect(container.querySelector('.session-search')).toBeNull();
    expect(document.activeElement).toBe(outside);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();
    key('f', { metaKey: true });
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('needle');
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(2);
    outside.remove();
    flushSolid();
  });

  it('ranks all prompts before newer responses and keeps newest prompts first', async () => {
    mount([
      ...entries,
      {
        info: { ...userMessage('newer-prompt'), time: { created: 3 } },
        parts: [textPart('newer-text', 'Another needle')],
      },
    ]);
    flushSolid();
    key('f', { metaKey: true });
    await search('needle');
    flushSolid();
    expect(
      [...container.querySelectorAll('.session-search-snippet')].map(
        (snippet) => snippet.textContent
      )
    ).toEqual(['Another needle', 'Find this needle', 'The NEEDLE is here']);
  });

  it('restores the selected result, result page, and scroll position when reopened', async () => {
    mount(
      Array.from({ length: 205 }, (_, index) => ({
        info: userMessage(`prompt-${index}`),
        parts: [textPart(`text-${index}`, `needle ${index}`)],
      }))
    );
    flushSolid();
    key('f', { metaKey: true });
    const input = await search('needle');
    flushSolid();
    [...container.querySelectorAll('button')]
      .find((button) => button.textContent === 'Show more results')!
      .click();
    flushSolid();
    const options = container.querySelectorAll<HTMLButtonElement>('.session-search-result');
    options[1]!.scrollIntoView = vi.fn();
    key('ArrowDown', {}, input);
    container.querySelector('.session-search-results')!.scrollTop = 240;
    key('Escape');
    key('f', { metaKey: true });
    await Promise.resolve();
    flushSolid();
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(205);
    expect(container.querySelector('.session-search-results')?.scrollTop).toBe(240);
    expect(
      container.querySelectorAll('.session-search-result')[1]?.getAttribute('aria-selected')
    ).toBe('true');
  });

  it('closes before navigation starts and reopens with an actionable error on failure', async () => {
    const { onNavigate } = mount();
    flushSolid();
    onNavigate.mockImplementation(async () => {
      expect(container.querySelector('.session-search')).toBeNull();
      throw new Error('Could not load this message. Try again.');
    });
    key('f', { metaKey: true });
    await search('needle');
    flushSolid();
    container.querySelector<HTMLButtonElement>('.session-search-result')!.click();
    flushSolid();
    await Promise.resolve();
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector('.session-search')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load this message'
    );
    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('needle');
  });

  it('uses the sessions-search clear control without closing the panel', async () => {
    const { onClose } = mount();
    flushSolid();
    key('f', { metaKey: true });
    const input = await search('needle');
    flushSolid();
    expect(input.type).toBe('text');
    expect(container.querySelector('[aria-label="Close session search"]')).toBeNull();
    const clear = container.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!;
    expect(clear.classList.contains('session-list-search-clear')).toBe(true);
    expect(clear.querySelector('.session-list-search-clear-icon')).not.toBeNull();
    clear.click();
    flushSolid();
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(container.querySelectorAll('.session-search-result')).toHaveLength(0);
    expect(container.querySelector('[aria-label="Clear search"]')).toBeNull();
    expect(container.querySelector('.session-search')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    key('Escape');
    expect(container.querySelector('.session-search')).toBeNull();
  });

  describe('chat files', () => {
    function changeTool(id: string, end: number, change: Omit<FileChange, 'dedupeKey'>): Part {
      return {
        id,
        sessionID: 'session-1',
        messageID: 'files-response',
        type: 'tool',
        callID: id,
        tool: 'apply_patch',
        state: {
          status: 'completed',
          input: {},
          output: '',
          title: '',
          metadata: {},
          time: { start: end - 1, end },
          deferredFiles: [{ ...change, dedupeKey: `${change.kind}:${change.path}` }],
        },
      };
    }
    const fileEntries: MessageEntry[] = [
      {
        info: { ...userMessage('outside-prompt'), time: { created: 4 } },
        parts: [textPart('outside-attached', '[Attached file: /elsewhere/notes/plan.md]')],
      },
      {
        info: { ...userMessage('files-prompt'), time: { created: 5 } },
        parts: [
          textPart('files-text', 'Review these'),
          textPart('files-attached', '[Selection from src/attached.ts lines 7-9]'),
        ],
      },
      {
        info: { ...assistantMessage('files-response'), time: { created: 6, completed: 10 } },
        parts: [
          {
            id: 'read-only',
            sessionID: 'session-1',
            messageID: 'files-response',
            type: 'tool',
            callID: 'read-only',
            tool: 'read',
            state: {
              status: 'completed',
              input: { filePath: '/workspace/src/read-only.ts' },
              output: '',
              title: '',
              metadata: {},
              time: { start: 6, end: 7 },
            },
          },
          changeTool('add-older', 7, {
            kind: 'added',
            path: 'src/older.ts',
            additions: 2,
            deletions: 0,
          }),
          changeTool('edit-newer', 8, {
            kind: 'edited',
            path: 'src/newer.ts',
            additions: 3,
            deletions: 1,
          }),
          changeTool('remove-gone', 9, { kind: 'removed', path: 'src/gone.ts', deletions: 4 }),
        ],
      },
    ];
    function mountFiles(messages = fileEntries, sessionId = () => 'session-1') {
      const onNavigate = vi.fn(async (_id: string) => {});
      cleanup = render(
        () => (
          <SessionSearch
            sessionId={sessionId()}
            directory="/workspace"
            messages={messages}
            loading={false}
            onNavigate={onNavigate}
            onClose={() => {}}
          />
        ),
        container
      );
      flushSolid();
      key('f', { metaKey: true });
      container.querySelector<HTMLButtonElement>('.session-search-files-toggle')!.click();
      flushSolid();
      return { onNavigate };
    }
    const fileLabels = () =>
      [...container.querySelectorAll('[role="option"]')].map((item) =>
        item.getAttribute('aria-label')
      );
    const options = () => [
      ...container.querySelectorAll<HTMLButtonElement>('.session-search-file[role="option"]'),
    ];
    const tooltipText = () => document.querySelector('[role="tooltip"]')?.textContent ?? null;
    async function settleOpen() {
      for (let step = 0; step < 4; step += 1) await Promise.resolve();
      flushSolid();
    }

    it('places Chat files before All prompts and switches modes exclusively', () => {
      mountFiles();
      const toggles = [
        ...container.querySelectorAll<HTMLButtonElement>('.session-search-mode-toggle'),
      ];
      expect(toggles.map((toggle) => toggle.textContent)).toEqual(['Chat files', 'All prompts']);
      expect(toggles[0]?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('input')?.getAttribute('placeholder')).toBe(
        'Filter files by name or path'
      );
      expect(container.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe(
        'Chat files'
      );
      expect(container.querySelector('.session-search-footer')?.textContent).toContain('Open file');
      toggles[1]!.click();
      flushSolid();
      expect(toggles.map((toggle) => toggle.getAttribute('aria-pressed'))).toEqual([
        'false',
        'true',
      ]);
      expect(fileLabels()).toEqual(['Prompt: Review these', 'Prompt: Prompt with attachments']);
      // Message rows keep their open chevron.
      expect(container.querySelectorAll('.session-search-open-icon')).toHaveLength(2);
      expect(container.querySelector('.session-search-footer')?.textContent).toContain(
        'Open message'
      );
      toggles[0]!.click();
      flushSolid();
      expect(toggles[0]?.getAttribute('aria-pressed')).toBe('true');
      toggles[0]!.click();
      flushSolid();
      expect(toggles.map((toggle) => toggle.getAttribute('aria-pressed'))).toEqual([
        'false',
        'false',
      ]);
      expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);
    });

    it('lists attachments, then changed files with status badges and known counts, without reads', async () => {
      mountFiles();
      expect(
        [...container.querySelectorAll('.session-search-group')].map((group) => group.textContent)
      ).toEqual(['Attached files2', 'Touched files3']);
      // Deleted files sort last within their group.
      expect(fileLabels()).toEqual([
        'File: src/attached.ts',
        'File: plan.md, outside project: /elsewhere/notes/plan.md',
        'File: src/newer.ts, Modified, 3 lines added, 1 line removed',
        'File: src/older.ts, Added, 2 lines added',
        'File: src/gone.ts, Removed, 4 lines removed. Deleted in this chat. src/gone.ts may no longer exist.',
      ]);
      const rows = options();
      expect(
        rows.map((row) => row.querySelector('.session-search-file-status')?.textContent)
      ).toEqual(['', '', '+3-1M', '+2A', '-4D']);
      expect(rows[2]?.querySelector('.changed-files-badge')?.getAttribute('title')).toBe(
        'Modified'
      );
      // No activity words, and no open chevron on file rows.
      expect(container.querySelector('.session-search-results')?.textContent).not.toMatch(
        /Attached(?! files)|Read/
      );
      expect(container.querySelector('.session-search-open-icon')).toBeNull();
      expect(rows[1]?.querySelector('.session-search-file-chip')?.textContent).toBe(
        'Outside project'
      );
      expect(rows[4]?.classList.contains('is-deleted')).toBe(true);
      expect(rows[4]?.querySelector('.file-type-icon')).toBeNull();
      expect(rows[4]?.querySelector('.session-search-file-alert')?.getAttribute('aria-label')).toBe(
        'Deleted'
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe('5 files');
      await search('OLD');
      flushSolid();
      expect(fileLabels()).toEqual(['File: src/older.ts, Added, 2 lines added']);
      expect(container.querySelector('mark')?.textContent).toBe('old');
      expect(container.querySelector('[role="status"]')?.textContent).toBe('1 matching file');
      // Outside files match their full path even though only the name is shown.
      await search('elsewhere');
      flushSolid();
      expect(fileLabels()).toEqual(['File: plan.md, outside project: /elsewhere/notes/plan.md']);
    });

    it('opens the exact file with the session route from keyboard and pointer', async () => {
      const open = vi.spyOn(bridge, 'openPathWithResult').mockResolvedValue('opened');
      const { onNavigate } = mountFiles();
      const input = container.querySelector<HTMLInputElement>('input')!;
      options()[1]!.scrollIntoView = vi.fn();
      key('ArrowDown', {}, input);
      expect(input.getAttribute('aria-activedescendant')).toBe(options()[1]?.id);
      key('Enter', {}, input);
      // The panel waits for the editor, then closes.
      expect(container.querySelector('.session-search')).not.toBeNull();
      await settleOpen();
      expect(open).toHaveBeenLastCalledWith({
        path: '/elsewhere/notes/plan.md',
        kind: 'file',
        line: undefined,
        sessionID: 'session-1',
        directory: '/workspace',
        exact: true,
      });
      expect(container.querySelector('.session-search')).toBeNull();
      key('f', { metaKey: true });
      await Promise.resolve();
      flushSolid();
      options()[0]!.click();
      await settleOpen();
      expect(open).toHaveBeenLastCalledWith({
        path: '/workspace/src/attached.ts',
        kind: 'file',
        line: 7,
        sessionID: 'session-1',
        directory: '/workspace',
        exact: true,
      });
      expect(onNavigate).not.toHaveBeenCalled();
    });

    it('marks a file that cannot be opened on its row without a banner or moving rows', async () => {
      vi.spyOn(bridge, 'openPathWithResult').mockResolvedValue('unavailable');
      mountFiles();
      const before = fileLabels();
      const row = options()[2]!;
      expect(row.querySelector('.file-type-icon')).not.toBeNull();
      row.click();
      await settleOpen();
      expect(container.querySelector('.session-search')).not.toBeNull();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(options()[2]).toBe(row);
      expect(row.classList.contains('is-missing')).toBe(true);
      // The warning replaces the file icon in place.
      expect(row.querySelector('.file-type-icon')).toBeNull();
      expect(row.firstElementChild?.classList.contains('session-search-file-slot')).toBe(true);
      expect(row.firstElementChild?.querySelector('.session-search-file-alert')).not.toBeNull();
      const hint = 'Could not open src/newer.ts. It may have been moved or deleted.';
      expect(row.getAttribute('aria-label')).toBe(`${before[2]}. ${hint}`);
      expect(container.querySelector('.session-search-announcement')?.textContent).toBe(hint);
      await vi.advanceTimersByTimeAsync(400);
      flushSolid();
      expect(tooltipText()).toBe(hint);
      expect(fileLabels()).toHaveLength(before.length);
    });

    it('checks listed files on disk right away and sorts missing files last', async () => {
      const missing = new Set(['/workspace/src/attached.ts', '/workspace/src/newer.ts']);
      const checks = vi
        .spyOn(bridge, 'apiCall')
        .mockImplementation(async (_method, _path, body) => {
          // SAFETY: Chat files send only path-check requests, whose body always lists `paths`.
          const { paths } = body as { paths: string[] };
          return paths.map((path) => (missing.has(path) ? null : path));
        });
      mountFiles();
      await settleOpen();
      expect(checks).toHaveBeenCalledOnce();
      expect(checks).toHaveBeenCalledWith(
        'POST',
        '/varro/citation-paths',
        {
          directory: '/workspace',
          sessionID: 'session-1',
          paths: [
            '/workspace/src/attached.ts',
            '/elsewhere/notes/plan.md',
            '/workspace/src/gone.ts',
            '/workspace/src/newer.ts',
            '/workspace/src/older.ts',
          ],
        },
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
      const gone = 'no longer exists. It may have been moved or deleted.';
      // A file deleted in this chat that exists again is no longer marked.
      expect(fileLabels()).toEqual([
        'File: plan.md, outside project: /elsewhere/notes/plan.md',
        `File: src/attached.ts. src/attached.ts ${gone}`,
        'File: src/gone.ts, Removed, 4 lines removed',
        'File: src/older.ts, Added, 2 lines added',
        `File: src/newer.ts, Modified, 3 lines added, 1 line removed. src/newer.ts ${gone}`,
      ]);
      const rows = options();
      expect(rows.map((row) => row.classList.contains('is-missing'))).toEqual([
        false,
        true,
        false,
        false,
        true,
      ]);
      expect(rows[2]?.classList.contains('is-deleted')).toBe(false);
      expect(rows[4]?.querySelector('.session-search-file-alert')?.getAttribute('aria-label')).toBe(
        'Missing'
      );
      // Reopening the list checks again, so restored files lose their marks.
      missing.clear();
      key('Escape');
      key('f', { metaKey: true });
      await settleOpen();
      expect(checks).toHaveBeenCalledTimes(2);
      expect(container.querySelectorAll('.session-search-file.is-missing')).toHaveLength(0);
    });

    it('reveals row hints from keyboard selection and pointer hover', async () => {
      mountFiles();
      const input = container.querySelector<HTMLInputElement>('input')!;
      for (const option of options()) option.scrollIntoView = vi.fn();
      key('ArrowDown', {}, input);
      await vi.advanceTimersByTimeAsync(400);
      flushSolid();
      expect(tooltipText()).toBe('/elsewhere/notes/plan.md');
      key('ArrowDown', {}, input);
      await vi.advanceTimersByTimeAsync(400);
      flushSolid();
      expect(tooltipText()).toBeNull();
      key('ArrowDown', {}, input);
      key('ArrowDown', {}, input);
      await vi.advanceTimersByTimeAsync(400);
      flushSolid();
      expect(tooltipText()).toBe('Deleted in this chat. src/gone.ts may no longer exist.');
      // Selection wraps to the first row, which has no hint.
      key('ArrowDown', {}, input);
      await vi.advanceTimersByTimeAsync(400);
      flushSolid();
      expect(tooltipText()).toBeNull();
      options()[1]!
        .querySelector('.session-search-file-chip')!
        .dispatchEvent(new MouseEvent('mouseenter'));
      await vi.advanceTimersByTimeAsync(400);
      flushSolid();
      expect(tooltipText()).toBe('/elsewhere/notes/plan.md');
    });

    it('includes older history without changing transcript pagination', async () => {
      setSessionHistoryCursor('session-1', 'older');
      flushSolid();
      const read = vi.spyOn(client.session, 'messages').mockResolvedValue([
        {
          info: { ...userMessage('old-prompt'), time: { created: 1 } },
          parts: [textPart('old-attached', '[Attached file: docs/old.md]')],
        },
        {
          info: {
            ...assistantMessage('old-response', { sessionID: 'session-2' }),
            time: { created: 2 },
          },
          parts: [changeTool('foreign', 3, { kind: 'edited', path: '/workspace/foreign.ts' })],
        },
      ]);
      mountFiles();
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(read).toHaveBeenCalledOnce();
      expect(getSessionHistoryCursor('session-1')).toBe('older');
      expect(fileLabels().map((label) => label?.split(',')[0])).toEqual([
        'File: src/attached.ts',
        'File: plan.md',
        'File: docs/old.md',
        'File: src/newer.ts',
        'File: src/older.ts',
        'File: src/gone.ts',
      ]);
    });

    it('resets the files mode and missing marks when switching sessions', async () => {
      vi.spyOn(bridge, 'openPathWithResult').mockResolvedValue('unavailable');
      const [sessionId, setSessionId] = createSignal('session-1');
      mountFiles(fileEntries, sessionId);
      options()[0]!.click();
      await settleOpen();
      expect(options()[0]?.classList.contains('is-missing')).toBe(true);
      setSessionId('session-2');
      flushSolid();
      key('f', { metaKey: true });
      expect(
        container.querySelector('.session-search-files-toggle')?.getAttribute('aria-pressed')
      ).toBe('false');
      container.querySelector<HTMLButtonElement>('.session-search-files-toggle')!.click();
      flushSolid();
      expect(fileLabels()).toEqual([]);
      expect(container.querySelector('[role="status"]')?.textContent).toBe('0 files');
      expect(container.querySelector('.session-search-announcement')?.textContent).toBe('');
    });
  });

  describe('chat files from subagents', () => {
    const childPrompt: MessageEntry = {
      info: { ...userMessage('child-prompt'), sessionID: 'ses_child', time: { created: 150 } },
      // A subagent's prompt is written by the agent; its references are not the user's attachments.
      parts: [textPart('child-prompt-text', 'Implement it\n[Attached file: notes/agent-only.md]')],
    };
    const rootEntries: MessageEntry[] = [
      {
        info: { ...userMessage('root-prompt'), time: { created: 10 } },
        parts: [textPart('root-prompt-text', 'Ship it\n[Attached file: docs/brief.md]')],
      },
      claudeAgentStep(
        'root-step',
        'session-1',
        100,
        [
          claudeEdit('root-edit', '/workspace/tmp/root.mjs', 101, { additions: 5, deletions: 0 }),
          claudeSubagent('root-subagent', 'ses_child', 102),
        ],
        '/workspace'
      ),
    ];
    const childNewest: SessionMessagePage = [
      childPrompt,
      claudeAgentStep(
        'child-step-2',
        'ses_child',
        220,
        [
          claudeRead('child-read', '/workspace/src/read-only.ts', 221),
          claudeEdit('child-edit-2', '/workspace/src/a.ts', 222, { additions: 3, deletions: 1 }),
          claudeWrite('child-write', '/workspace/src/b.ts', 223, false),
        ],
        '/workspace'
      ),
    ];
    childNewest.nextCursor = 'child-older';
    const childOlder: SessionMessagePage = [
      claudeAgentStep(
        'child-step-1',
        'ses_child',
        200,
        [
          claudeEdit('child-edit-1', '/workspace/src/a.ts', 201, { additions: 1, deletions: 0 }),
          claudeSubagent('child-subagent', 'ses_grandchild', 202),
        ],
        '/workspace'
      ),
    ];
    const pages = new Map<string, SessionMessagePage>([
      [
        'ses_grandchild',
        [
          claudeAgentStep(
            'grandchild-step',
            'ses_grandchild',
            300,
            [
              claudeEdit('deep-edit', '/workspace/src/deep.ts', 301, {
                additions: 2,
                deletions: 0,
              }),
            ],
            '/workspace'
          ),
        ],
      ],
      // Listed only by its parent link, and run in a nested folder with a relative path.
      [
        'ses_listed',
        [
          claudeAgentStep(
            'listed-step',
            'ses_listed',
            400,
            [claudeEdit('listed-edit', 'lib/listed.ts', 401, { additions: 1, deletions: 1 })],
            '/workspace/nested'
          ),
        ],
      ],
    ]);
    function readHistory() {
      return vi.spyOn(client.session, 'messages').mockImplementation(async (id, options) => {
        if (id === 'ses_child') return options?.before === 'child-older' ? childOlder : childNewest;
        const page = pages.get(id);
        if (!page) throw new Error(`Unexpected history read for ${id}`);
        return page;
      });
    }
    function listSessions() {
      setState(
        storePath('sessions', [
          session('session-1'),
          session('ses_listed', { parentID: 'session-1', directory: '/workspace/nested' }),
          session('other-root'),
          session('ses_sibling', { parentID: 'other-root' }),
        ])
      );
      flushSolid();
    }
    function mountRoot(sessionId = () => 'session-1') {
      cleanup = render(
        () => (
          <SessionSearch
            sessionId={sessionId()}
            directory="/workspace"
            messages={rootEntries}
            loading={false}
            onNavigate={async () => {}}
            onClose={() => {}}
          />
        ),
        container
      );
      flushSolid();
      key('f', { metaKey: true });
    }
    function showFiles() {
      container.querySelector<HTMLButtonElement>('.session-search-files-toggle')!.click();
      flushSolid();
    }
    async function settle() {
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
    }
    const fileLabels = () =>
      [...container.querySelectorAll('[role="option"]')].map((item) =>
        item.getAttribute('aria-label')
      );
    const status = () => container.querySelector('[role="status"]');
    const emit = (type: string, sessionID: string) =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'server/event', payload: { type, properties: { sessionID } } },
        })
      );

    // Subagents missing from the session list have their own record read for its rewind boundary.
    const readSession = () => vi.mocked(client.session.get);
    beforeEach(() => {
      vi.spyOn(client.session, 'get').mockImplementation(async (id) => session(id));
    });
    afterEach(() => {
      resetDefaultAppState();
      flushSolid();
    });

    it('lists changes of nested, paginated, and listed subagents without siblings or reads', async () => {
      listSessions();
      const read = readHistory();
      mountRoot();
      await search('anything');
      await search('');
      flushSolid();
      // Message search never reads subagents.
      expect(read).not.toHaveBeenCalled();
      showFiles();
      await settle();
      expect(fileLabels()).toEqual([
        'File: docs/brief.md',
        'File: nested/lib/listed.ts, Modified, 1 line added, 1 line removed',
        'File: src/deep.ts, Modified, 2 lines added',
        'File: src/b.ts, Added, 2 lines added',
        'File: src/a.ts, Modified, 4 lines added, 1 line removed',
        'File: tmp/root.mjs, Modified, 5 lines added',
      ]);
      const reads = read.mock.calls.map(([id, options]) => [
        id,
        options?.before,
        options?.directory,
      ]);
      expect(reads).toEqual(
        expect.arrayContaining([
          ['ses_child', undefined, '/workspace'],
          ['ses_child', 'child-older', '/workspace'],
          ['ses_grandchild', undefined, '/workspace'],
          ['ses_listed', undefined, '/workspace/nested'],
        ])
      );
      expect(reads).toHaveLength(4);
      expect(status()?.textContent).toBe('6 files');
      // Reopening reads only the newest page of each subagent again.
      key('Escape');
      read.mockClear();
      key('f', { metaKey: true });
      await settle();
      expect(read.mock.calls.map(([id, options]) => [id, options?.before])).toEqual(
        expect.arrayContaining([
          ['ses_child', undefined],
          ['ses_grandchild', undefined],
          ['ses_listed', undefined],
        ])
      );
      expect(read).toHaveBeenCalledTimes(3);
      expect(fileLabels()).toHaveLength(6);
    });

    it('keeps the chat files and reports subagents whose history could not be read', async () => {
      const read = vi
        .spyOn(client.session, 'messages')
        .mockRejectedValue(new Error('Session not found'));
      mountRoot();
      showFiles();
      await settle();
      expect(read).toHaveBeenCalledOnce();
      expect(fileLabels()).toEqual([
        'File: docs/brief.md',
        'File: tmp/root.mjs, Modified, 5 lines added',
      ]);
      expect(status()?.textContent).toBe('2 files · Some subagent files could not be loaded');
      expect(status()?.getAttribute('title')).toBe('Session not found');
      expect(container.querySelector('[role="alert"]')).toBeNull();
      // Reopening retries.
      read.mockReset();
      readHistory();
      key('Escape');
      key('f', { metaKey: true });
      await settle();
      expect(status()?.textContent).toBe('5 files');
    });

    it('follows live subagent steps of this chat only', async () => {
      listSessions();
      const read = readHistory();
      mountRoot();
      showFiles();
      await settle();
      read.mockClear();
      const live: SessionMessagePage = [
        ...childNewest,
        claudeAgentStep(
          'child-step-3',
          'ses_child',
          500,
          [claudeEdit('live-edit', '/workspace/src/live.ts', 501, { additions: 7, deletions: 0 })],
          '/workspace'
        ),
      ];
      live.nextCursor = 'child-older';
      read.mockImplementation(async (id) => {
        if (id === 'ses_child') return live;
        throw new Error(`Unexpected history read for ${id}`);
      });
      emit('session.idle', 'ses_sibling');
      emit('session.idle', 'unrelated');
      await vi.advanceTimersByTimeAsync(2_500);
      expect(read).not.toHaveBeenCalled();
      emit('session.next.step.ended', 'ses_child');
      emit('session.idle', 'ses_child');
      await vi.advanceTimersByTimeAsync(2_000);
      await settle();
      expect(read).toHaveBeenCalledOnce();
      expect(read.mock.calls[0]?.[1]?.before).toBeUndefined();
      expect(fileLabels()[1]).toBe('File: src/live.ts, Modified, 7 lines added');
    });

    it('cancels subagent reads on close and forgets them when the chat changes', async () => {
      const signals: AbortSignal[] = [];
      const read = vi.spyOn(client.session, 'messages').mockImplementation(
        (_id, options) =>
          new Promise((_resolve, reject) => {
            if (options?.signal) signals.push(options.signal);
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          })
      );
      const [sessionId, setSessionId] = createSignal('session-1');
      mountRoot(sessionId);
      showFiles();
      await settle();
      expect(status()?.textContent).toBe('2 files · Loading subagent files…');
      key('Escape');
      expect(signals[0]?.aborted).toBe(true);
      key('f', { metaKey: true });
      await settle();
      expect(read).toHaveBeenCalledTimes(2);
      setSessionId('session-2');
      flushSolid();
      expect(signals[1]?.aborted).toBe(true);
      await settle();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      key('f', { metaKey: true });
      showFiles();
      await settle();
      // The other chat's messages name no subagent of its own.
      expect(read).toHaveBeenCalledTimes(2);
      expect(fileLabels()).toEqual([]);
    });

    describe('rewound subagent changes', () => {
      // The chat edits a file that its subagent also edits.
      const overlapRoot: MessageEntry[] = [
        {
          info: { ...userMessage('root-prompt'), time: { created: 10 } },
          parts: [textPart('root-prompt-text', 'Ship it')],
        },
        claudeAgentStep(
          'root-step',
          'session-1',
          100,
          [
            claudeEdit('root-edit', '/workspace/src/a.ts', 101, { additions: 5, deletions: 0 }),
            claudeSubagent('root-subagent', 'ses_child', 102),
          ],
          '/workspace'
        ),
      ];
      function mountOverlap(messages = overlapRoot) {
        cleanup = render(
          () => (
            <SessionSearch
              sessionId="session-1"
              directory="/workspace"
              messages={messages}
              loading={false}
              onNavigate={async () => {}}
              onClose={() => {}}
            />
          ),
          container
        );
        flushSolid();
        key('f', { metaKey: true });
        showFiles();
      }
      const childSession = (revert?: string) =>
        session('ses_child', {
          parentID: 'session-1',
          revert: revert ? { messageID: revert } : undefined,
        });

      it("drops a subagent's rewound changes and what its rewound calls launched", async () => {
        readHistory();
        // Unlisted: the boundary comes from the subagent's own record.
        readSession().mockImplementation(async (id) =>
          id === 'ses_child' ? childSession('child-step-1') : session(id)
        );
        mountOverlap();
        await settle();
        // Both child steps are at or after the boundary, so the grandchild that step 1 launched
        // was rolled back too. The chat's own edit of the shared file keeps only its own counts.
        expect(fileLabels()).toEqual(['File: src/a.ts, Modified, 5 lines added']);
        expect(readSession()).toHaveBeenCalledWith('ses_child', { directory: '/workspace' });
        expect(client.session.messages).not.toHaveBeenCalledWith(
          'ses_grandchild',
          expect.anything()
        );
      });

      it('keeps changes before the boundary, and descendants that kept messages launched', async () => {
        readHistory();
        // Listed grandchild: the parent link alone would include it.
        setState(
          storePath('sessions', [
            session('session-1'),
            childSession('child-step-2'),
            session('ses_grandchild', { parentID: 'ses_child' }),
          ])
        );
        flushSolid();
        mountOverlap();
        await settle();
        expect(fileLabels()).toEqual([
          'File: src/deep.ts, Modified, 2 lines added',
          'File: src/a.ts, Modified, 6 lines added',
        ]);
        // A listed subagent's boundary is the list's own record.
        expect(readSession()).not.toHaveBeenCalledWith('ses_child', expect.anything());
      });

      it('prunes a listed descendant that only a rewound message launched', async () => {
        readHistory();
        setState(
          storePath('sessions', [
            session('session-1'),
            childSession('child-step-1'),
            session('ses_grandchild', { parentID: 'ses_child' }),
          ])
        );
        flushSolid();
        mountOverlap();
        await settle();
        expect(fileLabels()).toEqual(['File: src/a.ts, Modified, 5 lines added']);
      });

      it('follows undo and redo without dropping rows or rereading old pages', async () => {
        const read = readHistory();
        setState(storePath('sessions', [session('session-1'), childSession()]));
        flushSolid();
        mountOverlap();
        await settle();
        const all = [
          'File: src/deep.ts, Modified, 2 lines added',
          'File: src/b.ts, Added, 2 lines added',
          'File: src/a.ts, Modified, 9 lines added, 1 line removed',
        ];
        expect(fileLabels()).toEqual(all);
        read.mockClear();
        // Undo in the subagent: the list's record moves the boundary at once.
        setState(storePath('sessions', [session('session-1'), childSession('child-step-2')]));
        flushSolid();
        expect(fileLabels()).toEqual([
          'File: src/deep.ts, Modified, 2 lines added',
          'File: src/a.ts, Modified, 6 lines added',
        ]);
        emit('session.next.revert.staged', 'ses_child');
        expect(fileLabels()).toHaveLength(2);
        await settle();
        // Only the newest page is reread; the rewound messages are still in history.
        expect(read.mock.calls.map(([id, options]) => [id, options?.before])).toEqual([
          ['ses_child', undefined],
        ]);
        // Redo restores them.
        setState(storePath('sessions', [session('session-1'), childSession()]));
        flushSolid();
        emit('session.next.revert.cleared', 'ses_child');
        await settle();
        expect(fileLabels()).toEqual(all);
      });

      it("rereads an unlisted subagent's boundary when its rewind is staged", async () => {
        readHistory();
        mountOverlap();
        await settle();
        expect(fileLabels()).toHaveLength(3);
        readSession().mockImplementation(async (id) =>
          id === 'ses_child' ? childSession('child-step-2') : session(id)
        );
        emit('session.next.revert.staged', 'ses_child');
        await settle();
        expect(fileLabels()).toEqual([
          'File: src/deep.ts, Modified, 2 lines added',
          'File: src/a.ts, Modified, 6 lines added',
        ]);
      });

      it("applies the chat's own rewind to its subagents without using it for theirs", async () => {
        readHistory();
        // The chat kept its first step and rewound a later one that launched another subagent,
        // which stays loaded but hidden. Its boundary sorts before every child message, so using
        // it for the child would wrongly hide the child's changes.
        const kept = claudeAgentStep(
          'a-root-step',
          'session-1',
          100,
          [
            claudeEdit('root-edit', '/workspace/src/a.ts', 101, { additions: 5, deletions: 0 }),
            claudeSubagent('root-subagent', 'ses_child', 102),
          ],
          '/workspace'
        );
        const rewound = claudeAgentStep(
          'b-root-step',
          'session-1',
          600,
          [
            claudeEdit('rewound-edit', '/workspace/src/undone.ts', 601, {
              additions: 1,
              deletions: 0,
            }),
            claudeSubagent('root-subagent-2', 'ses_rewound', 602),
          ],
          '/workspace'
        );
        setState(
          storePath('sessions', [
            session('session-1', { revert: { messageID: 'b-root-step' } }),
            session('ses_rewound', { parentID: 'session-1' }),
            childSession(),
          ])
        );
        setState(storePath('messages', [kept, rewound]));
        flushSolid();
        mountOverlap([kept]);
        await settle();
        expect(client.session.messages).not.toHaveBeenCalledWith('ses_rewound', expect.anything());
        expect(fileLabels()).toEqual([
          'File: src/deep.ts, Modified, 2 lines added',
          'File: src/b.ts, Added, 2 lines added',
          'File: src/a.ts, Modified, 9 lines added, 1 line removed',
        ]);
      });
    });
  });
  it('uses one selection for pointer and keyboard navigation without stationary-pointer retargeting', async () => {
    const { onNavigate } = mount([
      ...entries,
      {
        info: { ...assistantMessage('new-response'), time: { created: 3 } },
        parts: [textPart('new-response-text', 'Another needle')],
      },
    ]);
    flushSolid();
    key('f', { metaKey: true });
    const input = await search('needle');
    flushSolid();
    const options = container.querySelectorAll<HTMLButtonElement>('.session-search-result');
    const move = (x: number) =>
      options[2]!.dispatchEvent(
        new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: 100 })
      );
    move(40);
    flushSolid();
    expect(options[2]?.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[2]?.id);
    options[1]!.scrollIntoView = vi.fn();
    key('ArrowUp', {}, input);
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');
    expect(options[2]?.getAttribute('aria-selected')).toBe('false');
    move(40);
    flushSolid();
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');
    move(41);
    flushSolid();
    expect(options[2]?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelectorAll('[role="option"][aria-selected="true"]')).toHaveLength(1);
    key('Enter', {}, input);
    await Promise.resolve();
    expect(onNavigate).toHaveBeenCalledWith('response');
  });
});
