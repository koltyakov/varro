import { createSignal, flush as flushSolid, Show } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import * as bridge from '../lib/bridge';
import { citationPathChecks } from '../lib/citation-path-checks';
import * as clipboard from '../lib/write-clipboard';
import * as feedback from './chat/SessionActionFeedback';
import {
  error,
  inputText,
  isLoading,
  requestComposerFocus,
  resetDefaultAppState,
  setInputText,
  setIsLoading,
  setShowMcpSettings,
  setState,
  state,
} from '../lib/state';
import { MAX_SIDE_QUESTION_CONTEXT_LENGTH } from '../../shared/side-question';
import type { SideQuestionContextSource } from '../../shared/side-question';
import {
  SIDE_QUESTION_UNDO_SECONDS,
  closeSideQuestion,
  createSideQuestionThread,
  discardSideQuestions,
  openSideQuestion,
  openSideQuestionView,
} from './chat/side-question';
import type { SideQuestionThread } from './chat/side-question';
import { flushInputDraft } from '../lib/input-draft-persistence';
import type { Session } from '../types';
import { fixture } from '../test-fixtures';
import { SideQuestionDialog } from './SideQuestionDialog';
import type { SideQuestionPlacement } from './SideQuestionDialog';

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

async function settle() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

function mount(question = '', context?: string, largestContext?: SideQuestionContextSource) {
  const thread = createSideQuestionThread({
    sessionID: 'ses_side',
    directory: '/repo',
    question,
    context,
    largestContext,
  });
  return mountThread(thread);
}

function unmount() {
  cleanup?.();
  cleanup = undefined;
  flushSolid();
}

function mountThread(thread: SideQuestionThread, placement?: () => SideQuestionPlacement) {
  const onClose = vi.fn(() => {
    thread.dispose();
    cleanup?.();
    cleanup = undefined;
  });
  cleanup = render(
    () => (
      <SideQuestionDialog
        sessionID="ses_side"
        directory="/repo"
        thread={thread}
        placement={placement?.() ?? 'dialog'}
        onMinimize={() => {}}
        onClose={onClose}
      />
    ),
    container
  );
  return onClose;
}

function dialog() {
  return document.querySelector<HTMLElement>('.side-question-dialog')!;
}

function button(text: string) {
  const element = [...dialog().querySelectorAll<HTMLButtonElement>('button')].find(
    (entry) => entry.textContent === text || entry.getAttribute('aria-label') === text
  );
  if (!element) throw new Error(`Missing button: ${text}`);
  return element;
}

function edit(text: string) {
  const input = dialog().querySelector<HTMLDivElement>('.rich-composer')!;
  input.textContent = text;
  const range = document.createRange();
  range.selectNodeContents(input);
  range.collapse(false);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  flushSolid();
  return input;
}

function paste(input: HTMLElement, text: string, source: 'text' | 'image-items' | 'image-files') {
  const getAsFile = vi.fn(() => new File([], 'pasted.png', { type: 'image/png' }));
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: source === 'image-items' ? [{ kind: 'file', type: 'image/png', getAsFile }] : [],
      files: source === 'image-files' ? [new File([], 'pasted.png', { type: 'image/png' })] : [],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  });
  input.dispatchEvent(event);
  return { event, getAsFile };
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class implements ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  resetDefaultAppState();
  flushSolid();
  setIsLoading(false);
  flushSolid();
  setState(
    storePath('sessions', [
      fixture<Session>({
        id: 'ses_side',
        directory: '/repo',
        title: 'Fix migration',
        time: { created: 1, updated: 2 },
      }),
    ])
  );
  flushSolid();
  setState(storePath('activeSessionId', 'ses_side'));
  flushSolid();
  setState(
    storePath('serverStatus', { state: 'running', apiVersion: 2, url: 'http://localhost:4096' })
  );
  flushSolid();
  setInputText('Unsent task draft');
  flushSolid();
  container = document.createElement('div');
  document.body.append(container);
  vi.spyOn(bridge, 'apiCall').mockResolvedValue({ text: '**Because** the default was missing.' });
  vi.spyOn(clipboard, 'writeClipboard').mockResolvedValue(true);
  vi.spyOn(feedback, 'showSessionActionFeedback').mockImplementation(() => {});
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container.remove();
  flushSolid();
  flushInputDraft();
  flushSolid();
  vi.restoreAllMocks();
  flushSolid();
  vi.unstubAllGlobals();
});

describe('SideQuestionDialog', () => {
  it('opens answer citations in the modal session even when another session is active', async () => {
    vi.mocked(bridge.apiCall).mockResolvedValue({ text: '`models/file.py:710-744`' });
    const checks = vi.spyOn(citationPathChecks, 'peek').mockReturnValue('/repo/models/file.py');
    const open = vi.spyOn(bridge, 'openPathWithResult').mockResolvedValue('opened');
    mount('Where is the implementation?');
    flushSolid();
    await settle();
    flushSolid();
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    setState(storePath('activeSessionId', 'another-session'));
    flushSolid();
    setState(storePath('editorContext', 'workspacePath', '/other'));
    flushSolid();
    dialog().querySelector<HTMLAnchorElement>('a.file-path-link')!.click();
    flushSolid();
    expect(open).toHaveBeenCalledWith({
      path: '/repo/models/file.py',
      line: 710,
      endLine: 744,
      kind: 'file',
      exact: true,
      sessionID: 'ses_side',
      directory: '/repo',
    });
    expect(checks).toHaveBeenCalledWith('models/file.py', {
      directory: '/repo',
      sessionID: 'ses_side',
    });
  });

  it('sends successive questions without creating unowned computations', async () => {
    const warn = vi.spyOn(console, 'warn');
    mount();
    flushSolid();
    await settle();
    flushSolid();
    for (const question of ['First question', 'Second question', 'Third question']) {
      expect(button('Send (Enter)').disabled).toBe(true);
      edit(question);
      expect(button('Send (Enter)').disabled).toBe(false);
      button('Send (Enter)').click();
      flushSolid();
      await settle();
      flushSolid();
    }
    expect(bridge.apiCall).toHaveBeenCalledTimes(3);
    expect(dialog().querySelectorAll('.side-question-answer')).toHaveLength(3);
    button('Close side question').click();
    flushSolid();
    expect(document.querySelector('.side-question-dialog')).toBeNull();
    expect(warn).not.toHaveBeenCalledWith(
      'computations created outside a `createRoot` or `render` will never be disposed'
    );
  });

  it('sends captured context once and renders the usual attachment chips in the bubble', async () => {
    const context = '[Attached file: src/file.ts]\n\n[Selection from src/other.ts lines 2-4]';
    mount('Explain these', context);
    flushSolid();
    await settle();
    flushSolid();
    expect(vi.mocked(bridge.apiCall).mock.calls[0]![2]).toEqual({
      question: 'Explain these',
      context,
    });
    expect(dialog().querySelector('.message-attachment-chip')).not.toBeNull();
    expect(dialog().querySelector('.side-question-question')?.textContent).toContain('file.ts');
    edit('And why?');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(vi.mocked(bridge.apiCall).mock.calls[1]![2]).toEqual({
      question: 'And why?',
      history: [
        { question: 'Explain these', context, answer: '**Because** the default was missing.' },
      ],
    });
  });

  it('keeps context on retry without inserting serialized attachment blocks into the editor', async () => {
    vi.mocked(bridge.apiCall).mockRejectedValueOnce(new Error('Provider unavailable'));
    mount('Explain', '[Attached file: src/file.ts]');
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().querySelector('.rich-composer')?.textContent).toBe('Explain');
    button('Retry').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(vi.mocked(bridge.apiCall).mock.calls[1]![2]).toEqual({
      question: 'Explain',
      context: '[Attached file: src/file.ts]',
    });
  });

  it('sends a question and context that exactly fill the budget, then reports a full thread', async () => {
    const context = 'x'.repeat(MAX_SIDE_QUESTION_CONTEXT_LENGTH - 'Why?\n\n'.length);
    mount('Why?', context, { label: 'big.txt', length: context.length, removal: 'Remove it.' });
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).toHaveBeenCalledOnce();
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    edit('More?');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).toHaveBeenCalledOnce();
    expect(dialog().querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'This side conversation is full at 128,000 characters. Close it and start another. Most of it is big.txt (127,994 characters). Remove it.'
    );
    expect(dialog().querySelector('.rich-composer')?.textContent).toBe('More?');
  });

  it('explains which captured item leaves no room for a question typed in the dialog', async () => {
    const context = 'x'.repeat(MAX_SIDE_QUESTION_CONTEXT_LENGTH - 'Why?\n\n'.length);
    mount('', context, { label: 'big.txt', length: context.length, removal: 'Remove it.' });
    flushSolid();
    await settle();
    flushSolid();
    edit('Why??');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).not.toHaveBeenCalled();
    expect(dialog().querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'The question and its context are 128,001 characters; the limit is 128,000. The largest item is big.txt (127,994 characters). Remove it. Then enter /btw to refresh the context.'
    );
    expect(dialog().querySelector('.rich-composer')?.textContent).toBe('Why??');
    edit('Why?');
    button('Retry').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).toHaveBeenCalledOnce();
  });

  it('blocks unsupported inline skills in follow-ups instead of sending them as plain text', async () => {
    mount('First');
    flushSolid();
    await settle();
    flushSolid();
    edit('$[docs] Explain');
    expect(button('Send (Enter)').disabled).toBe(true);
    dialog()
      .querySelector('.rich-composer')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).toHaveBeenCalledTimes(1);
    expect(feedback.showSessionActionFeedback).toHaveBeenCalledWith(
      'Side questions cannot use skills',
      'warning',
      expect.any(HTMLElement)
    );
  });
  it.each(['image-items', 'image-files'] as const)(
    'warns on %s paste without reading images, losing drafts, or changing main attachments',
    async (source) => {
      mount();
      flushSolid();
      await settle();
      flushSolid();
      const input = edit('Keep this side draft');
      const attachments = state.clipboardImages;
      const documentPaste = vi.fn();
      document.addEventListener('paste', documentPaste);
      flushSolid();
      try {
        const { event, getAsFile } = paste(input, '', source);
        flushSolid();
        await settle();
        flushSolid();
        expect(event.defaultPrevented).toBe(true);
        expect(getAsFile).not.toHaveBeenCalled();
        expect(documentPaste).not.toHaveBeenCalled();
        expect(feedback.showSessionActionFeedback).toHaveBeenCalledExactlyOnceWith(
          'Side questions support text only',
          'warning',
          input.closest('.chat-input-container')
        );
        flushSolid();
        expect(input.textContent).toBe('Keep this side draft');
        expect(input.querySelector('img')).toBeNull();
        expect(state.clipboardImages).toBe(attachments);
        expect(inputText()).toBe('Unsent task draft');
        expect(bridge.apiCall).not.toHaveBeenCalled();
        expect(dialog().querySelector('[role="alert"]')).toBeNull();
      } finally {
        document.removeEventListener('paste', documentPaste);
        flushSolid();
      }
    }
  );

  it('warns for a mixed image/text paste but preserves and sends only the text', async () => {
    mount();
    flushSolid();
    await settle();
    flushSolid();
    const input = edit('Question: ');
    const { getAsFile } = paste(input, 'keep this text', 'image-items');
    flushSolid();
    await settle();
    flushSolid();
    expect(input.textContent).toBe('Question: keep this text');
    expect(getAsFile).not.toHaveBeenCalled();
    expect(feedback.showSessionActionFeedback).toHaveBeenCalledOnce();
    expect(state.clipboardImages).toEqual([]);
    expect(bridge.apiCall).not.toHaveBeenCalled();
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(vi.mocked(bridge.apiCall).mock.calls[0]![2]).toEqual({
      question: 'Question: keep this text',
    });
    expect(inputText()).toBe('Unsent task draft');
  });

  it('pastes ordinary text without a warning', async () => {
    mount();
    flushSolid();
    await settle();
    flushSolid();
    const input = edit('Question: ');
    paste(input, 'plain text', 'text');
    flushSolid();
    await settle();
    flushSolid();
    expect(input.textContent).toBe('Question: plain text');
    expect(feedback.showSessionActionFeedback).not.toHaveBeenCalled();
  });

  it("shows each answer's response time without sending timing metadata in follow-up history", async () => {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    let complete!: (value: { text: string }) => void;
    vi.mocked(bridge.apiCall).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    mount('First question');
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().querySelector('.side-question-response-time')).toBeNull();
    now = 3_400;
    complete({ text: 'First answer' });
    await settle();
    flushSolid();
    expect(dialog().querySelector('.side-question-response-time')?.textContent).toBe('2s');
    expect(dialog().querySelector('.side-question-response-time')?.getAttribute('aria-label')).toBe(
      'Response time: 2s'
    );

    now = 10_000;
    edit('Second question');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(vi.mocked(bridge.apiCall).mock.calls[1]![2]).toEqual({
      question: 'Second question',
      history: [{ question: 'First question', answer: 'First answer' }],
    });
    now = 10_250;
    complete({ text: 'Second answer' });
    await settle();
    flushSolid();
    expect(
      [...dialog().querySelectorAll('.side-question-response-time')].map(
        (element) => element.textContent
      )
    ).toEqual(['2s', '250ms']);
  });

  it.each(['Copy', 'Copy markdown'])(
    'offers %s for a selected part of a side answer',
    async (action) => {
      mount('Why?');
      flushSolid();
      await settle();
      flushSolid();
      const passage = dialog().querySelector('strong')!;
      const range = document.createRange();
      range.selectNodeContents(passage);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      passage.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      flushSolid();
      await settle();
      const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      expect(items.map((item) => item.textContent)).toEqual(['Copy', 'Copy markdown']);
      expect(document.activeElement).toBe(items[0]);
      items.find((item) => item.textContent === action)!.click();
      flushSolid();
      expect(clipboard.writeClipboard).toHaveBeenCalledExactlyOnceWith(
        action === 'Copy' ? 'Because' : '**Because**'
      );
      expect(document.querySelector('.chat-annotation-popup')).toBeNull();
      expect(document.activeElement).toBe(dialog());
      expect(inputText()).toBe('Unsent task draft');
    }
  );

  it('puts Copy below the answer in a divider row without an extra composer toolbar and preserves the main task', async () => {
    const messages = state.messages;
    mount('Why did the migration fail?');
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).toHaveBeenCalledExactlyOnceWith(
      'POST',
      '/session/ses_side/side-question?directory=%2Frepo',
      { question: 'Why did the migration fail?' },
      expect.objectContaining({ signal: expect.any(AbortSignal), retries: 0, reportSlow: false })
    );
    expect(dialog().querySelector('strong')?.textContent).toBe('Because');
    expect(
      dialog().querySelector('.side-question-question .user-message-card')?.textContent
    ).toContain('Why did the migration fail?');
    expect(dialog().querySelector('.side-question-role')).toBeNull();
    expect(dialog().querySelector('textarea')).toBeNull();
    expect(dialog().querySelector('.user-message-card-editable')).toBeNull();
    expect(dialog().textContent).not.toContain("isn't saved");
    expect(dialog().textContent).not.toContain("Won't add to history");
    const answer = dialog().querySelector('.side-question-answer')!;
    expect(answer.firstElementChild?.classList.contains('chat-turn-content')).toBe(true);
    expect(answer.firstElementChild?.querySelector('.rendered-markdown')).not.toBeNull();
    expect(answer.lastElementChild?.classList.contains('side-question-answer-actions')).toBe(true);
    const copy = answer.querySelector<HTMLButtonElement>(
      '.assistant-dialog-summary-turn-actions [aria-label="Copy answer"]'
    )!;
    copy.click();
    flushSolid();
    await settle();
    flushSolid();
    expect(clipboard.writeClipboard).toHaveBeenCalledWith('**Because** the default was missing.');
    expect(copy.getAttribute('aria-label')).toBe('Answer copied');
    expect(copy.classList.contains('assistant-dialog-summary-copy')).toBe(true);
    expect(dialog().querySelector('.chat-input-toolbars')).toBeNull();
    expect(dialog().querySelector('.interactive-request .user-message-card')).not.toBeNull();
    expect(
      dialog().querySelector('.side-question-composer-actions [aria-label="Send (Enter)"]')
    ).not.toBeNull();
    expect(dialog().querySelector('[aria-label="Follow-up question"]')).not.toBeNull();
    expect(inputText()).toBe('Unsent task draft');
    expect(state.messages).toBe(messages);
    expect(state.queuedMessages).toEqual([]);
    expect(isLoading()).toBe(false);
    expect(error()).toBeNull();
  });

  it('opens an empty form without generating and restores focus on close', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const onClose = mount();
    flushSolid();
    await settle();
    flushSolid();
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
    expect(bridge.apiCall).not.toHaveBeenCalled();
    expect(button('Send (Enter)').disabled).toBe(true);
    const emptyState = dialog().querySelector('.side-question-empty-state')!;
    expect(emptyState.textContent).toContain('Ask anything about this session.');
    expect(emptyState.querySelectorAll('p')).toHaveLength(1);
    expect(emptyState.querySelector('img.chat-empty-logo')?.getAttribute('src')).toBeTruthy();
    expect(emptyState.querySelector('img')?.getAttribute('aria-hidden')).toBe('true');
    expect(emptyState.querySelector('.chat-empty-logo-waves')).not.toBeNull();
    dialog().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    );
    flushSolid();
    expect(onClose).toHaveBeenCalledOnce();
    await settle();
    expect(document.activeElement).toBe(opener);
    opener.remove();
    expect(inputText()).toBe('Unsent task draft');
  });

  it('keeps the welcome while drafting and removes it as soon as the first question is sent', async () => {
    let complete!: (answer: { text: string }) => void;
    vi.mocked(bridge.apiCall).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    mount();
    flushSolid();
    await settle();
    flushSolid();
    edit('Why did that fail?');
    expect(dialog().querySelector('.side-question-empty-state')).not.toBeNull();
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().querySelector('.side-question-empty-state')).toBeNull();
    expect(dialog().querySelector('[role="status"]')).not.toBeNull();
    complete({ text: 'Because of the missing default.' });
    await settle();
    flushSolid();
    expect(dialog().querySelector('.side-question-empty-state')).toBeNull();
    expect(dialog().querySelector('[aria-label="Follow-up question"]')).not.toBeNull();
  });

  it('retains the measured welcome height while waiting and after receiving an answer', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.classList.contains('side-question-dialog')
        ? new DOMRect(0, 0, 640, 372)
        : new DOMRect();
    });
    let complete!: (answer: { text: string }) => void;
    vi.mocked(bridge.apiCall).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    mount();
    flushSolid();
    await settle();
    flushSolid();
    edit('Why?');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().style.getPropertyValue('--side-question-min-height')).toBe('372px');
    expect(dialog().querySelector('.chat-empty-logo-waves')).toBeNull();
    complete({ text: 'Because.' });
    await settle();
    flushSolid();
    expect(dialog().style.getPropertyValue('--side-question-min-height')).toBe('372px');
  });

  it('retains the question and offers Retry after a request error without a chat-wide error', async () => {
    vi.mocked(bridge.apiCall).mockRejectedValueOnce(new Error('Provider unavailable'));
    mount('Why?');
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().querySelector('.rich-composer')?.textContent).toBe('Why?');
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Provider unavailable');
    expect(dialog().querySelector('.side-question-empty-state')).toBeNull();
    expect(error()).toBeNull();
    button('Retry').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).toHaveBeenCalledTimes(2);
    expect(dialog().querySelector('strong')?.textContent).toBe('Because');
  });

  it('asks while the main task is busy without changing its state', async () => {
    setState(storePath('sessionStatus', 'ses_side', { type: 'busy' }));
    flushSolid();
    mount();
    flushSolid();
    const input = edit('Why?');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    );
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).toHaveBeenCalledTimes(1);
    expect(dialog().querySelector('.side-question-answer')?.textContent).toContain('Because');
    expect(state.sessionStatus.ses_side).toEqual({ type: 'busy' });
    expect(state.queuedMessages).toEqual([]);
  });

  it('cancels the request once the close can no longer be undone, without task interruption', async () => {
    vi.useFakeTimers();
    try {
      let complete!: (value: { text: string }) => void;
      vi.mocked(bridge.apiCall).mockImplementation(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          })
      );
      expect(openSideQuestion('Why?')).toBe(true);
      flushSolid();
      const view = openSideQuestionView()!;
      cleanup = render(
        () => (
          <Show when={openSideQuestionView()} keyed>
            {(open) => (
              <SideQuestionDialog
                sessionID={open.sessionID}
                directory={open.directory}
                thread={open.thread}
                placement="dialog"
                onMinimize={() => {}}
                onClose={() => closeSideQuestion(open)}
              />
            )}
          </Show>
        ),
        container
      );
      flushSolid();
      await settle();
      flushSolid();
      const signal = vi.mocked(bridge.apiCall).mock.calls[0]![3]!.signal!;
      button('Close side question').click();
      flushSolid();
      expect(document.querySelector('.side-question-dialog')).toBeNull();
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(SIDE_QUESTION_UNDO_SECONDS * 1000);
      flushSolid();
      expect(signal.aborted).toBe(true);
      complete({ text: 'Late answer' });
      await settle();
      flushSolid();
      expect(view.thread.turns()).toEqual([]);
      expect(bridge.apiCall).toHaveBeenCalledTimes(1);
      expect(inputText()).toBe('Unsent task draft');
    } finally {
      discardSideQuestions();
      vi.useRealTimers();
    }
  });

  it('finishes a request while hidden and shows its answer once on return', async () => {
    let complete!: (value: { text: string }) => void;
    vi.mocked(bridge.apiCall).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    const thread = createSideQuestionThread({
      sessionID: 'ses_side',
      directory: '/repo',
      question: 'Why?',
    });
    mountThread(thread);
    flushSolid();
    await settle();
    flushSolid();
    const signal = vi.mocked(bridge.apiCall).mock.calls[0]![3]!.signal!;
    setState(storePath('activeSessionId', 'another-session'));
    unmount();
    expect(signal.aborted).toBe(false);

    // Returning before the answer resumes the same pending request.
    mountThread(thread);
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().querySelector('[role="status"]')).not.toBeNull();
    unmount();
    complete({ text: 'Hidden answer' });
    await settle();
    flushSolid();

    mountThread(thread);
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().querySelector('[role="status"]')).toBeNull();
    expect(dialog().querySelectorAll('.side-question-answer')).toHaveLength(1);
    expect(dialog().querySelector('.side-question-answer')?.textContent).toContain('Hidden answer');
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
    expect(bridge.apiCall).toHaveBeenCalledOnce();
  });

  it('restores the question and Retry when a hidden request fails', async () => {
    let fail!: (cause: Error) => void;
    vi.mocked(bridge.apiCall).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        })
    );
    const thread = createSideQuestionThread({
      sessionID: 'ses_side',
      directory: '/repo',
      question: 'Why?',
    });
    mountThread(thread);
    flushSolid();
    await settle();
    unmount();
    fail(new Error('Provider unavailable'));
    await settle();
    flushSolid();
    mountThread(thread);
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Provider unavailable');
    expect(dialog().querySelector('.rich-composer')?.textContent).toBe('Why?');
    expect(bridge.apiCall).toHaveBeenCalledOnce();
    button('Retry').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(dialog().querySelector('strong')?.textContent).toBe('Because');
  });

  it('retries the failed question and keeps a newer draft', async () => {
    let fail!: (cause: Error) => void;
    vi.mocked(bridge.apiCall)
      .mockResolvedValueOnce({ text: 'First answer' })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          })
      );
    mount('First question');
    flushSolid();
    await settle();
    flushSolid();
    edit('Second question');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    edit('Third question, still typing');
    fail(new Error('Provider unavailable'));
    await settle();
    flushSolid();

    const bubbles = () =>
      [...dialog().querySelectorAll('.side-question-question .user-message-card')].map((element) =>
        element.textContent?.trim()
      );
    expect(bubbles()).toEqual(['First question', 'Second question']);
    // The draft keeps its own Send action next to the failed question's Retry.
    expect(button('Send (Enter)').disabled).toBe(false);
    button('Retry').click();
    flushSolid();
    await settle();
    flushSolid();

    expect(vi.mocked(bridge.apiCall).mock.calls[2]![2]).toEqual({
      question: 'Second question',
      history: [{ question: 'First question', answer: 'First answer' }],
    });
    expect(bubbles()).toEqual(['First question', 'Second question']);
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    expect(dialog().querySelector('.rich-composer')?.textContent).toBe(
      'Third question, still typing'
    );
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
  });

  it('answers a composer focus request while it covers the chat', async () => {
    mount();
    flushSolid();
    await settle();
    flushSolid();
    button('Minimize').focus();
    requestComposerFocus();
    flushSolid();
    await settle();
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
  });

  it('closes on Escape after a click on the dimmed chat, but not from another control', async () => {
    const header = document.createElement('button');
    document.body.append(header);
    const onClose = mount();
    flushSolid();
    await settle();
    flushSolid();
    const escape = () =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    header.focus();
    escape();
    expect(onClose).not.toHaveBeenCalled();
    header.blur();
    expect(document.activeElement).toBe(document.body);
    // Settings cover the dialog, so this Escape is theirs.
    setShowMcpSettings(true);
    flushSolid();
    escape();
    expect(onClose).not.toHaveBeenCalled();
    setShowMcpSettings(false);
    flushSolid();
    escape();
    expect(onClose).toHaveBeenCalledOnce();
    header.remove();
  });

  it('leaves the keyboard on a control in the panel when an answer arrives, except Stop', async () => {
    const answers: Array<(answer: { text: string }) => void> = [];
    vi.mocked(bridge.apiCall).mockImplementation(
      () => new Promise((resolve) => void answers.push(resolve))
    );
    const arrive = async () => {
      answers.at(-1)!({ text: 'Because.' });
      await settle();
      flushSolid();
      await settle();
    };
    mount('First question');
    flushSolid();
    await settle();
    flushSolid();
    button('Minimize').focus();
    await arrive();
    expect(document.activeElement).toBe(button('Minimize'));

    edit('Second question');
    button('Send (Enter)').focus();
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    // Send is gone, so the keyboard moves on to the input.
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
    button('Copy answer').focus();
    await arrive();
    expect(document.activeElement).toBe(button('Copy answer'));

    edit('Third question');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    dialog().querySelector<HTMLButtonElement>('.side-question-composer-actions button')!.focus();
    await arrive();
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
  });

  it.each(['column', 'expanded'] as const)(
    'is not a dialog in the %s placement, and leaves the keyboard elsewhere',
    async (placement) => {
      let complete!: (answer: { text: string }) => void;
      vi.mocked(bridge.apiCall).mockImplementation(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          })
      );
      const main = document.createElement('button');
      document.body.append(main);
      const onClose = mountThread(
        createSideQuestionThread({ sessionID: 'ses_side', directory: '/repo', question: 'Why?' }),
        () => placement
      );
      flushSolid();
      await settle();
      flushSolid();
      expect(dialog().getAttribute('role')).toBe('complementary');
      expect(document.activeElement).toBe(dialog());
      main.focus();
      main.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
      expect(onClose).not.toHaveBeenCalled();
      complete({ text: 'Because.' });
      await settle();
      flushSolid();
      await settle();
      expect(dialog().querySelector('.side-question-answer')).not.toBeNull();
      expect(document.activeElement).toBe(main);
      main.remove();
    }
  );

  it('keeps the same panel, draft, and caret when the placement changes', async () => {
    const [placement, setPlacement] = createSignal<SideQuestionPlacement>('dialog');
    const thread = createSideQuestionThread({
      sessionID: 'ses_side',
      directory: '/repo',
      question: '',
    });
    mountThread(thread, placement);
    flushSolid();
    await settle();
    flushSolid();
    edit('Unsent question');
    const element = dialog();
    expect([...element.querySelectorAll('header button')].map((entry) => entry.ariaLabel)).toEqual([
      'Minimize',
      'Close side question',
    ]);
    setPlacement('column');
    flushSolid();
    button('Expand').click();
    flushSolid();
    expect(thread.expanded()).toBe(true);
    setPlacement('expanded');
    flushSolid();
    expect(button('Collapse')).not.toBeNull();
    expect(dialog()).toBe(element);
    expect(element.querySelector('.rich-composer')?.textContent).toBe('Unsent question');
  });

  it('takes focus when the user opens it, but not on returning to its conversation', async () => {
    const thread = createSideQuestionThread({
      sessionID: 'ses_side',
      directory: '/repo',
      question: '',
    });
    const main = document.createElement('button');
    document.body.append(main);
    mountThread(thread, () => 'column');
    flushSolid();
    await settle();
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
    unmount();
    main.focus();
    mountThread(thread, () => 'column');
    flushSolid();
    await settle();
    expect(document.activeElement).toBe(main);
    unmount();
    thread.reopen();
    mountThread(thread, () => 'column');
    flushSolid();
    await settle();
    expect(document.activeElement).toBe(dialog().querySelector('.rich-composer'));
    main.remove();
  });

  it('keeps a side request running when the main task becomes busy', async () => {
    vi.mocked(bridge.apiCall).mockImplementation(() => new Promise(() => {}));
    mount('Why?');
    flushSolid();
    await settle();
    flushSolid();
    const signal = vi.mocked(bridge.apiCall).mock.calls[0]![3]!.signal!;
    setState(storePath('sessionStatus', 'ses_side', { type: 'busy' }));
    flushSolid();
    await settle();
    flushSolid();
    expect(signal.aborted).toBe(false);
    expect(dialog().querySelector('[role="status"]')).not.toBeNull();
    expect(state.sessionStatus.ses_side).toEqual({ type: 'busy' });
    expect(bridge.apiCall).toHaveBeenCalledTimes(1);
  });

  it('keeps an admitted context snapshot independent of later main-draft changes', async () => {
    vi.mocked(bridge.apiCall).mockImplementation(() => new Promise(() => {}));
    mount('Explain', '[Attached file: src/file.ts]');
    flushSolid();
    await settle();
    flushSolid();
    const signal = vi.mocked(bridge.apiCall).mock.calls[0]![3]!.signal!;
    setInputText('$[docs] A different main draft');
    flushSolid();
    await settle();
    flushSolid();
    expect(signal.aborted).toBe(false);
    expect(dialog().querySelector('[role="status"]')).not.toBeNull();
    expect(vi.mocked(bridge.apiCall).mock.calls[0]![2]).toEqual({
      question: 'Explain',
      context: '[Attached file: src/file.ts]',
    });
  });

  it('keeps a local question/answer thread and includes it in follow-ups without changing main history', async () => {
    const messages = state.messages;
    mount('What is the retry budget?');
    flushSolid();
    await settle();
    flushSolid();
    const input = dialog().querySelector<HTMLDivElement>('[aria-label="Follow-up question"]')!;
    expect(document.activeElement).toBe(input);
    edit('Why that number?');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    );
    flushSolid();
    await settle();
    flushSolid();
    expect(bridge.apiCall).toHaveBeenNthCalledWith(
      2,
      'POST',
      expect.stringContaining('/side-question'),
      {
        question: 'Why that number?',
        history: [
          { question: 'What is the retry budget?', answer: '**Because** the default was missing.' },
        ],
      },
      expect.anything()
    );
    expect(dialog().querySelectorAll('.side-question-turn')).toHaveLength(2);
    expect(dialog().querySelectorAll('.side-question-question')[1]?.textContent).toContain(
      'Why that number?'
    );
    expect(state.messages).toBe(messages);
    expect(inputText()).toBe('Unsent task draft');
  });

  it('preserves a follow-up being typed while a later answer is pending', async () => {
    let complete!: (value: { text: string }) => void;
    vi.mocked(bridge.apiCall)
      .mockResolvedValueOnce({ text: 'First answer' })
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          })
      );
    mount('First question');
    flushSolid();
    await settle();
    flushSolid();
    edit('Second question');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    const input = edit('Keep this next question');
    complete({ text: 'Second answer' });
    await settle();
    flushSolid();
    expect(input.textContent).toBe('Keep this next question');
    expect(dialog().querySelectorAll('.side-question-turn')).toHaveLength(2);
  });

  it('shows only the first question and Thinking while pending, with the panel focused and no composer or Stop', async () => {
    vi.mocked(bridge.apiCall).mockImplementation(() => new Promise(() => {}));
    mount('Why?');
    flushSolid();
    await settle();
    flushSolid();
    expect(
      dialog().querySelector('[role="status"] .shimmer-progress.loading-verb')?.textContent
    ).toBe('Thinking');
    expect(dialog().querySelector('[role="status"] .chat-animated-ellipsis')).not.toBeNull();
    expect(dialog().querySelector('.user-message-card')?.textContent).toContain('Why?');
    expect(dialog().querySelector('.side-question-composer')).toBeNull();
    expect(dialog().querySelector('.rich-composer')).toBeNull();
    expect(dialog().querySelector('[aria-label="Stop"]')).toBeNull();
    expect(document.activeElement).toBe(dialog());
    expect(isLoading()).toBe(false);
  });

  it('stops only the side request, preserves the next draft, and ignores a late answer', async () => {
    let complete!: (value: { text: string }) => void;
    vi.mocked(bridge.apiCall)
      .mockResolvedValueOnce({ text: 'First answer' })
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          })
      );
    mount('First question');
    flushSolid();
    await settle();
    flushSolid();
    edit('Second question');
    button('Send (Enter)').click();
    flushSolid();
    await settle();
    flushSolid();
    const signal = vi.mocked(bridge.apiCall).mock.calls[1]![3]!.signal!;
    edit('Next draft');
    button('Stop').click();
    flushSolid();
    await settle();
    flushSolid();
    expect(signal.aborted).toBe(true);
    expect(dialog().querySelector('[role="status"]')).toBeNull();
    expect(dialog().querySelector('.rich-composer')?.textContent).toBe('Next draft');
    complete({ text: 'Late answer' });
    await settle();
    flushSolid();
    expect(dialog().querySelectorAll('.side-question-answer')).toHaveLength(1);
    expect(inputText()).toBe('Unsent task draft');
    expect(bridge.apiCall).toHaveBeenCalledTimes(2);
    expect(isLoading()).toBe(false);
  });

  it('reuses composer undo and redo without touching the main draft', async () => {
    mount();
    flushSolid();
    await settle();
    flushSolid();
    const input = edit('First edit');
    edit('Second replacement');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
    );
    flushSolid();
    await settle();
    flushSolid();
    expect(input.textContent).toBe('First edit');
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'z',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
    flushSolid();
    await settle();
    flushSolid();
    expect(input.textContent).toBe('Second replacement');
    expect(inputText()).toBe('Unsent task draft');
  });
});
