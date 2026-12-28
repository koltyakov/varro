import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Session } from '../../types/index';
import type { ClipboardImage, NativePdfAttachment } from '../../lib/app-state-types';
import { fixture } from '../../test-fixtures';
import * as bridge from '../../lib/bridge';
import * as feedback from './SessionActionFeedback';
import {
  MAX_SIDE_QUESTION_CONTEXT_LENGTH,
  MAX_SIDE_QUESTION_LENGTH,
  MAX_SIDE_QUESTION_TURNS,
  formatSideQuestion,
} from '../../../shared/side-question';
import {
  SIDE_QUESTION_UNDO_SECONDS,
  closeSideQuestion,
  discardSideQuestions,
  holdSideQuestionUndo,
  minimizeSideQuestion,
  openSideQuestion,
  openSideQuestionView,
  parkedSideQuestionView,
  sideQuestionParkedKey,
  sideQuestionUnavailableReason,
  sideQuestionView,
  sideQuestionChanges,
} from './side-question';
import { inputText, resetDefaultAppState, setInputText, setState, state } from '../../lib/state';

beforeEach(() => {
  resetDefaultAppState();
  flushSolid();
  setInputText('');
  flushSolid();
  discardSideQuestions();
  flushSolid();
  setState(storePath('serverStatus', { state: 'running', url: 'mock://opencode', apiVersion: 2 }));
  flushSolid();
  setState(storePath('sessions', [fixture<Session>({ id: 'ses_side', directory: '/repo' })]));
  flushSolid();
  setState(storePath('activeSessionId', 'ses_side'));
  flushSolid();
  setState(storePath('currentDocumentEnabled', true));
  flushSolid();
  setState(
    storePath('allAgents', [fixture<Agent>({ name: 'explore' }), fixture<Agent>({ name: 'build' })])
  );
  flushSolid();
  vi.spyOn(feedback, 'showSessionActionFeedback').mockImplementation(() => {});
});

afterEach(() => {
  discardSideQuestions();
  flushSolid();
  vi.restoreAllMocks();
  flushSolid();
});

describe('side-question prompt compatibility and context', () => {
  it('allows side questions after a move despite stale availability metadata', () => {
    setState(
      storePath('sessions', 0, 'transfer', { originDirectory: '/origin', available: false })
    );
    flushSolid();
    expect(sideQuestionUnavailableReason()).toBeNull();
  });

  it.each([
    ['/btw @explore Why?', 'subagents'],
    ['/btw $[docs] Why?', 'skills'],
    ['/btw /test example', 'commands'],
    ['/btw session:ses_other Why?', 'other conversations'],
  ])('blocks incompatible inline content in %s without losing the draft', (text, reason) => {
    setInputText(text);
    flushSolid();
    expect(sideQuestionUnavailableReason()).toContain(reason);
    expect(openSideQuestion(text)).toBe(false);
    flushSolid();
    expect(inputText()).toBe(text);
    expect(sideQuestionView()).toBeNull();
  });

  it('excludes images and their placeholders without consuming the attachments', () => {
    const image = fixture<ClipboardImage>({
      id: 'image',
      filename: 'Image 1',
      mime: 'image/png',
      url: 'data:image/png;base64,eA==',
    });
    setState(storePath('clipboardImages', [image]));
    flushSolid();
    setInputText('/btw [Image 1] Why?');
    flushSolid();
    expect(sideQuestionUnavailableReason()).toBeNull();
    expect(openSideQuestion('[Image 1] Why?')).toBe(true);
    flushSolid();
    expect(sideQuestionView()).toMatchObject({ question: 'Why?' });
    expect(sideQuestionView()?.context ?? '').toBe('');
    expect(inputText()).toBe('/btw [Image 1] Why?');
    expect(state.clipboardImages).toEqual([image]);
  });

  it('still blocks PDFs instead of silently dropping them', () => {
    setState(
      storePath('nativePdfs', [
        fixture<NativePdfAttachment>({
          id: 'pdf',
          filename: 'file.pdf',
          url: 'data:application/pdf;base64,eA==',
        }),
      ])
    );
    flushSolid();
    setInputText('/btw Why?');
    flushSolid();
    expect(sideQuestionUnavailableReason()).toBe('Remove PDFs to ask a side question');
    expect(openSideQuestion('Why?')).toBe(false);
    flushSolid();
    expect(inputText()).toBe('/btw Why?');
    expect(state.clipboardImages.length + state.nativePdfs.length).toBe(1);
  });

  it('captures normal file/line references without confusing file names with agent mentions', () => {
    setInputText('/btw @build.ts Explain this');
    flushSolid();
    setState(storePath('editorContext', 'workspacePath', '/repo'));
    flushSolid();
    setState(
      storePath('droppedFiles', [
        { path: '/repo/build.ts', relativePath: 'build.ts', type: 'file' },
        {
          path: '/repo/other.ts',
          relativePath: 'other.ts',
          type: 'file',
          lineRanges: [{ startLine: 2, endLine: 4 }],
        },
      ])
    );
    flushSolid();
    const files = state.droppedFiles;
    expect(sideQuestionUnavailableReason()).toBeNull();
    expect(openSideQuestion('@build.ts Explain this')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.question).toBe('@build.ts Explain this');
    expect(sideQuestionView()?.context).toContain('[Attached file: build.ts]');
    expect(sideQuestionView()?.context).toContain('[Selection from other.ts lines 2-4]');
    expect(state.droppedFiles).toBe(files);
  });

  it('captures editor and terminal text as an immutable snapshot', () => {
    setState(storePath('editorContext', 'workspacePath', '/repo'));
    flushSolid();
    setState(
      storePath('editorContext', 'editorText', {
        kind: 'selection',
        path: '/repo/file.ts',
        relativePath: 'file.ts',
        language: 'typescript',
        range: { startLine: 2, endLine: 3 },
        text: 'const captured = 42;',
        truncated: false,
      })
    );
    flushSolid();
    setState(storePath('terminalSelection', { terminalName: 'Tests', text: 'Assertion failed' }));
    flushSolid();
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    const context = sideQuestionView()?.context;
    expect(context).toContain('[Unsaved selection from file.ts lines 2-3]');
    expect(context).toContain('const captured = 42;');
    expect(context).toContain('[Selection from terminal Tests]');
    expect(context).toContain('Assertion failed');
    setState(storePath('editorContext', 'editorText', 'text', 'changed'));
    flushSolid();
    expect(sideQuestionView()?.context).toBe(context);
  });

  it('omits automatic file and Problems context when their settings are disabled', () => {
    setState(storePath('autoAttachActiveFile', false));
    flushSolid();
    setState(storePath('autoAttachProblems', false));
    flushSolid();
    setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        activeFile: { path: '/repo/file.ts', relativePath: 'file.ts', language: 'typescript' },
        selection: null,
        diagnostics: [
          { path: '/repo/file.ts', severity: 'error', line: 1, message: 'Automatic error' },
        ],
      })
    );
    flushSolid();
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.context ?? '').toBe('');
  });

  it('includes pasted text instead of sending an unreadable data URL', () => {
    setState(
      storePath('droppedFiles', [
        {
          path: 'varro-paste:one',
          relativePath: 'pasted.txt',
          type: 'file',
          pastedText: 'kept text',
        },
      ])
    );
    flushSolid();
    expect(openSideQuestion('Explain')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.context).toContain('[Unsaved buffer from pasted.txt lines 1-1]');
    expect(sideQuestionView()?.context).toContain('kept text');
    expect(sideQuestionView()?.context).not.toContain('data:');
  });

  it('includes explicitly attached diagnostics instead of losing inline problem context', () => {
    setState(storePath('autoAttachProblems', true));
    flushSolid();
    setState(
      storePath('attachedDiagnostics', {
        inline: true,
        total: 1,
        diagnostics: [
          { path: '/repo/file.ts', severity: 'error', message: 'Expected a number', line: 2 },
        ],
      })
    );
    flushSolid();
    setInputText('/btw [Problems] Explain');
    flushSolid();
    expect(openSideQuestion('[Problems] Explain')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.context).toContain('Expected a number');
    discardSideQuestions();
    flushSolid();
    expect(openSideQuestion()).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.question).toBe('');
    expect(sideQuestionView()?.context).toContain('Expected a number');
    expect(inputText()).toBe('/btw [Problems] Explain');
  });

  it('keeps one thread per conversation and closes only the matching one', () => {
    setState(
      storePath('sessions', [
        fixture<Session>({ id: 'ses_side', directory: '/repo' }),
        fixture<Session>({ id: 'ses_other', directory: '/repo' }),
      ])
    );
    flushSolid();
    expect(openSideQuestion('First')).toBe(true);
    flushSolid();
    setState(storePath('activeSessionId', 'ses_other'));
    flushSolid();
    expect(sideQuestionView()).toBeNull();
    expect(openSideQuestion('Second')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.question).toBe('Second');
    discardSideQuestions((view) => view.sessionID === 'ses_other');
    flushSolid();
    expect(sideQuestionView()).toBeNull();
    setState(storePath('activeSessionId', 'ses_side'));
    flushSolid();
    expect(sideQuestionView()?.question).toBe('First');
  });

  it('keeps a thread whose conversation is only missing from the loaded list', () => {
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    setState(storePath('activeSessionId', null));
    setState(storePath('sessions', []));
    flushSolid();
    expect(sideQuestionChanges().stale).toEqual([]);
    setState(storePath('serverStatus', { state: 'stopped' }));
    flushSolid();
    expect(sideQuestionChanges().stale).toHaveLength(1);
  });

  it('blocks a disabled problems marker rather than stripping it from the prompt', () => {
    setState(storePath('autoAttachProblems', false));
    flushSolid();
    setInputText('/btw [Problems] Explain');
    flushSolid();
    expect(sideQuestionUnavailableReason()).toContain('Enable problems context');
    expect(openSideQuestion('[Problems] Explain')).toBe(false);
    flushSolid();
    expect(inputText()).toBe('/btw [Problems] Explain');
  });

  function setUnsavedText(text: string) {
    setState(
      storePath('editorContext', 'editorText', {
        kind: 'dirty-buffer',
        path: '/repo/big.ts',
        relativePath: 'big.ts',
        language: 'typescript',
        range: { startLine: 1, endLine: 300 },
        text,
        truncated: true,
      })
    );
    flushSolid();
  }

  it.each([16 * 1024, 32 * 1024])(
    'opens with %i characters of automatically attached unsaved text',
    (length) => {
      setUnsavedText('x'.repeat(length));
      expect(openSideQuestion('Why?')).toBe(true);
      flushSolid();
      expect(sideQuestionView()?.question).toBe('Why?');
      expect(sideQuestionView()?.context).toContain('x'.repeat(length));
      expect(feedback.showSessionActionFeedback).not.toHaveBeenCalled();
    }
  );

  it('limits only the typed question to 8,000 characters', () => {
    setUnsavedText('x'.repeat(16 * 1024));
    expect(openSideQuestion('q'.repeat(MAX_SIDE_QUESTION_LENGTH))).toBe(true);
    flushSolid();
    discardSideQuestions();
    flushSolid();
    expect(openSideQuestion('q'.repeat(MAX_SIDE_QUESTION_LENGTH + 1))).toBe(false);
    flushSolid();
    expect(sideQuestionView()).toBeNull();
    expect(feedback.showSessionActionFeedback).toHaveBeenCalledExactlyOnceWith(
      'The question is 8,001 characters; the limit is 8,000. Shorten it.',
      'warning',
      undefined,
      true
    );
  });

  it('accepts exactly 128,000 characters and rejects one more without losing the draft', () => {
    setUnsavedText('x');
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    const overhead = formatSideQuestion(sideQuestionView()!).length - 1;
    discardSideQuestions();
    flushSolid();

    setUnsavedText('x'.repeat(MAX_SIDE_QUESTION_CONTEXT_LENGTH - overhead));
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    discardSideQuestions();
    flushSolid();

    setInputText('/btw Why?');
    setUnsavedText('x'.repeat(MAX_SIDE_QUESTION_CONTEXT_LENGTH - overhead + 1));
    expect(openSideQuestion('Why?')).toBe(false);
    flushSolid();
    expect(sideQuestionView()).toBeNull();
    expect(inputText()).toBe('/btw Why?');
    const message = vi.mocked(feedback.showSessionActionFeedback).mock.calls[0]![0];
    expect(message).toContain('128,001 characters; the limit is 128,000');
    expect(message).toContain('unsaved text from big.ts');
    expect(message).toContain('Save the file, or click its chip');
  });

  it('names the largest attachment when several exceed the budget together', () => {
    setUnsavedText('x'.repeat(16 * 1024));
    const files = [30_000, 60_000, 40_000].map((length, index) => ({
      path: `varro-paste:${index}`,
      relativePath: `pasted-${index}.txt`,
      type: 'file' as const,
      pastedText: 'x'.repeat(length),
    }));
    setState(storePath('droppedFiles', files));
    flushSolid();
    expect(openSideQuestion('Explain')).toBe(false);
    flushSolid();
    expect(state.droppedFiles).toHaveLength(3);
    const message = vi.mocked(feedback.showSessionActionFeedback).mock.calls[0]![0];
    expect(message).toContain('The largest item is pasted-1.txt (60,');
    expect(message).toContain('Remove the attachment from the composer.');
  });

  it('names an oversized terminal selection', () => {
    setState(
      storePath('terminalSelection', {
        terminalName: 'Tests',
        text: 'x'.repeat(MAX_SIDE_QUESTION_CONTEXT_LENGTH),
      })
    );
    flushSolid();
    expect(openSideQuestion('Explain')).toBe(false);
    expect(vi.mocked(feedback.showSessionActionFeedback).mock.calls[0]![0]).toContain(
      'the Tests terminal selection'
    );
  });
});

describe('minimizing, closing, and continuing a side question', () => {
  type Answer = { text: string };
  let requests: Array<{
    body: unknown;
    signal: AbortSignal;
    resolve: (answer: Answer) => void;
    reject: (cause: Error) => void;
  }>;

  beforeEach(() => {
    vi.useFakeTimers();
    requests = [];
    vi.spyOn(bridge, 'apiCall').mockImplementation(
      (_method, _path, body, options) =>
        new Promise((resolve, reject) => {
          requests.push({
            body,
            signal: options!.signal!,
            resolve,
            reject,
          });
        })
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function open(question = '') {
    expect(openSideQuestion(question)).toBe(true);
    flushSolid();
    const view = sideQuestionView()!;
    return { view, thread: view.thread };
  }

  async function answer(text = 'Because.') {
    requests.at(-1)!.resolve({ text });
    await vi.advanceTimersByTimeAsync(0);
    flushSolid();
  }

  async function wait(seconds: number) {
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    flushSolid();
  }

  function attachDroppedFile(path: string) {
    setState(
      storePath('droppedFiles', [{ path: `/repo/${path}`, relativePath: path, type: 'file' }])
    );
    flushSolid();
  }

  it('minimizes to a row, keeps the request, and reports its answer until it is seen', async () => {
    const { view, thread } = open('Why?');
    thread.ask();
    flushSolid();
    const key = sideQuestionParkedKey();
    minimizeSideQuestion(view);
    flushSolid();
    expect(sideQuestionParkedKey()).toBe(key + 1);
    expect(openSideQuestionView()).toBeNull();
    expect(parkedSideQuestionView()).toBe(view);
    expect(thread.label()).toBe('Why?');
    await answer();
    expect(requests[0]!.signal.aborted).toBe(false);
    expect(thread.unseen()).toBe('answer');
    thread.reopen();
    flushSolid();
    expect(openSideQuestionView()).toBe(view);
    thread.attach({
      isFollowingLatest: () => true,
      revealLatest: () => {},
      focusInput: () => {},
      answerArrived: () => {},
    });
    flushSolid();
    expect(thread.unseen()).toBeNull();
    expect(thread.label()).toBe('Why?');
  });

  it('reports a request that failed while minimized and keeps its question', async () => {
    const { view, thread } = open('Why?');
    thread.ask();
    minimizeSideQuestion(view);
    flushSolid();
    requests[0]!.reject(new Error('Provider unavailable'));
    await wait(0);
    expect(thread.unseen()).toBe('error');
    expect(thread.label()).toBe('Why?');
    expect(thread.question()).toBe('Why?');
  });

  it('keeps a closed thread and its request until the countdown ends, then cancels both', async () => {
    const { view, thread } = open('Why?');
    thread.ask();
    flushSolid();
    closeSideQuestion(view);
    flushSolid();
    expect(parkedSideQuestionView()).toBe(view);
    expect(thread.undoSeconds()).toBe(SIDE_QUESTION_UNDO_SECONDS);
    await wait(SIDE_QUESTION_UNDO_SECONDS - 1);
    expect(thread.undoSeconds()).toBe(1);
    expect(requests[0]!.signal.aborted).toBe(false);
    await wait(1);
    expect(sideQuestionView()).toBeNull();
    expect(requests[0]!.signal.aborted).toBe(true);
  });

  it.each([false, true])('undoes a close to where it was (minimized: %s)', async (minimized) => {
    const { view, thread } = open('Why?');
    thread.ask();
    if (minimized) minimizeSideQuestion(view);
    flushSolid();
    closeSideQuestion(view);
    flushSolid();
    await wait(SIDE_QUESTION_UNDO_SECONDS - 1);
    await answer();
    thread.undoClose();
    flushSolid();
    expect(thread.minimized()).toBe(minimized);
    expect(openSideQuestionView()).toBe(minimized ? null : view);
    expect(thread.turns()).toHaveLength(1);
    await wait(30);
    expect(sideQuestionView()).toBe(view);
  });

  it('closes an empty side question without a countdown', () => {
    const { view } = open();
    closeSideQuestion(view);
    flushSolid();
    expect(sideQuestionView()).toBeNull();
  });

  it('pauses the countdown under the pointer or keyboard focus, only for the visible chat', async () => {
    const row = document.createElement('button');
    document.body.append(row);
    holdSideQuestionUndo(row);
    const { view, thread } = open('Why?');
    closeSideQuestion(view);
    flushSolid();
    row.dispatchEvent(new Event('pointerenter'));
    await wait(20);
    expect(thread.undoSeconds()).toBe(5);
    row.dispatchEvent(new Event('pointerleave'));
    row.focus();
    await wait(20);
    expect(thread.undoSeconds()).toBe(5);
    row.blur();
    await wait(1);
    expect(thread.undoSeconds()).toBe(4);
    row.dispatchEvent(new Event('pointerenter'));
    // A row removed under the pointer reports no leave event.
    row.remove();
    await wait(1);
    expect(thread.undoSeconds()).toBe(3);
    document.body.append(row);
    setState(storePath('activeSessionId', null));
    flushSolid();
    await wait(1);
    expect(thread.undoSeconds()).toBe(2);
    row.remove();
  });

  it('starts over when asked during the countdown', async () => {
    const { view } = open('First');
    view.thread.ask();
    flushSolid();
    closeSideQuestion(view);
    flushSolid();
    const next = open('Second');
    expect(next.view).not.toBe(view);
    expect(requests[0]!.signal.aborted).toBe(true);
    await wait(20);
    expect(sideQuestionView()).toBe(next.view);
  });

  it('continues a minimized thread with the context of the new question', async () => {
    attachDroppedFile('src/one.ts');
    const { view, thread } = open('First');
    thread.ask();
    flushSolid();
    await answer('One.');
    minimizeSideQuestion(view);
    flushSolid();
    attachDroppedFile('src/two.ts');
    expect(open('Second').view).toBe(view);
    expect(openSideQuestionView()).toBe(view);
    expect(requests[1]!.body).toEqual({
      question: 'Second',
      context: expect.stringContaining('src/two.ts'),
      history: [
        { question: 'First', context: expect.stringContaining('src/one.ts'), answer: 'One.' },
      ],
    });
    await answer('Two.');
    // Unchanged context is already in the history, so it is not sent again.
    open('Third');
    expect(requests[2]!.body).toMatchObject({ question: 'Third' });
    expect(requests[2]!.body).not.toHaveProperty('context');
  });

  it('keeps an unsent draft when continuing, and queues behind a running question', async () => {
    const { thread } = open('First');
    thread.ask();
    flushSolid();
    open('Second');
    expect(requests).toHaveLength(1);
    expect(thread.question()).toBe('Second');
    await answer();
    expect(thread.question()).toBe('Second');
    open('Third');
    expect(requests[1]!.body).toMatchObject({ question: 'Third' });
    expect(thread.question()).toBe('Second');
  });

  async function fail() {
    requests.at(-1)!.reject(new Error('Provider unavailable'));
    await vi.advanceTimersByTimeAsync(0);
    flushSolid();
  }

  it('refuses a question that does not fit behind the waiting draft, and changes nothing', () => {
    const { thread } = open('First');
    thread.ask();
    flushSolid();
    const draft = 'x'.repeat(MAX_SIDE_QUESTION_LENGTH);
    thread.updateDraft(draft, draft.length);
    flushSolid();
    attachDroppedFile('src/two.ts');
    expect(openSideQuestion('Second')).toBe(false);
    flushSolid();
    expect(thread.question()).toBe(draft);
    expect(requests).toHaveLength(1);
    expect(feedback.showSessionActionFeedback).toHaveBeenCalledWith(
      expect.stringContaining('exceed 8,000 characters'),
      'warning',
      undefined,
      true
    );
  });

  it('refuses a question for a full conversation instead of consuming it', async () => {
    const { view, thread } = open('Question 1');
    thread.ask();
    flushSolid();
    await answer();
    for (let count = 2; count <= MAX_SIDE_QUESTION_TURNS; count += 1) {
      open(`Question ${count}`);
      await answer();
    }
    expect(thread.turns()).toHaveLength(MAX_SIDE_QUESTION_TURNS);
    minimizeSideQuestion(view);
    flushSolid();
    expect(openSideQuestion('One too many')).toBe(false);
    flushSolid();
    expect(requests).toHaveLength(MAX_SIDE_QUESTION_TURNS);
    expect(thread.question()).toBe('');
    expect(thread.minimized()).toBe(true);
    expect(feedback.showSessionActionFeedback).toHaveBeenCalledWith(
      expect.stringContaining('This side conversation is full'),
      'warning',
      undefined,
      true
    );
  });

  it.each(['Second', ''])(
    'retries a failed question with its own context after newer context arrived (asked: "%s")',
    async (second) => {
      attachDroppedFile('src/one.ts');
      const { thread } = open('First');
      thread.ask();
      flushSolid();
      attachDroppedFile('src/two.ts');
      open(second);
      await fail();
      expect(thread.failedQuestion()).toBe('First');
      expect(thread.question()).toBe(second);
      thread.retry();
      flushSolid();
      expect(requests[1]!.body).toEqual({
        question: 'First',
        context: expect.stringContaining('src/one.ts'),
      });
      await answer();
      // The newer context still waits for the question it was captured for.
      thread.updateDraft('Second', 6);
      flushSolid();
      thread.ask();
      flushSolid();
      expect(requests[2]!.body).toMatchObject({
        question: 'Second',
        context: expect.stringContaining('src/two.ts'),
      });
    }
  );

  it('sends context again when it returns after a change', async () => {
    attachDroppedFile('src/one.ts');
    const { thread } = open('First');
    thread.ask();
    flushSolid();
    await answer();
    attachDroppedFile('src/two.ts');
    open('Second');
    await answer();
    attachDroppedFile('src/one.ts');
    open('Third');
    expect(requests[2]!.body).toMatchObject({ context: expect.stringContaining('src/one.ts') });
    await answer();
    open('Fourth');
    expect(requests[3]!.body).not.toHaveProperty('context');
    await answer();
    // Also after it was removed for a while.
    setState(storePath('droppedFiles', []));
    flushSolid();
    open('Fifth');
    expect(requests[4]!.body).not.toHaveProperty('context');
    await answer();
    attachDroppedFile('src/one.ts');
    open('Sixth');
    expect(requests[5]!.body).toMatchObject({ context: expect.stringContaining('src/one.ts') });
  });

  it('keeps unsent context when a question that shares it fails', async () => {
    attachDroppedFile('src/one.ts');
    const { thread } = open('First');
    thread.ask();
    flushSolid();
    open('Second');
    await fail();
    expect(thread.question()).toBe('Second');
    thread.ask();
    flushSolid();
    expect(requests[1]!.body).toEqual({
      question: 'Second',
      context: expect.stringContaining('src/one.ts'),
    });
  });
});
