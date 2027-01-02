import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { describe, expect, it, vi } from 'vitest';

import { render } from '@solidjs/web';
import { SESSION_RESUME_PROMPT } from '../../shared/session-pauses';
import {
  applyMessagePartDelta,
  composerFocusKey,
  finishMessageStreaming,
  replaceMessages,
  requestMessageListScrollToBottom,
  groupActiveEdits,
  setExpandThinking,
  setGroupActiveEdits,
  setMessagesIncremental,
  setSessions,
  setShowFileDiffs,
  setShowThinkingPreference,
  showThinking,
  setState,
  state,
  markLoadingActivity,
  startLoading,
  stopLoading,
  upsertPart,
  upsertMessage,
  upsertMessageInfo,
} from '../lib/state';
import type {
  CompactionPart,
  MessageEntry,
  Part,
  Permission,
  QuestionRequest,
  TextPart,
  ToolPart,
} from '../types';
import type { AssistantActivityGroupInfo } from '../lib/assistant-activity';
import { MessageList, getNewlyAppendedMessageIds, getPromptNumberMap } from './MessageList';
import { getRenderEmptyMessageIds } from './message-list/row-layout';
import { getVisibleThreadMessages } from './message-list/thread-visibility';
import { createAppState } from '../lib/app-state';
import { applyChatFontConfig } from '../lib/chat-font-config';
import { setMissedTranscriptPending } from '../lib/message-list-layout';
import { markSessionHistoryLoadFailed, setSessionHistoryCursor } from '../lib/message-window';
import { fixture } from '../test-fixtures';
import { STORAGE_KEYS, readStored, writeStored } from '../lib/state-storage';
import {
  assistantMessage,
  filePart,
  installMessageListTestEnvironment,
  installQueuedAnimationFrameMocks,
  reasoningPart,
  session,
  textPart,
  toolPart,
  userMessage,
  setStateRecord,
  flushFrame,
  mockElementRects,
  mockTrackRects,
  defineLayoutMetrics,
  backScrollTop,
  openSession,
  openBusySession,
} from './MessageList.test-utils';

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

installMessageListTestEnvironment({
  getContainer: () => container,
  setContainer: (element) => {
    container = element;
  },
  getCleanup: () => cleanup,
  setCleanup: (nextCleanup) => {
    cleanup = nextCleanup;
  },
});

/** Mounts MessageList into the test container and returns its scroll container. */
function mountList(): HTMLDivElement {
  cleanup = render(() => MessageList(), container!);
  flushSolid();
  // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
  return container?.querySelector('.interactive-list') as HTMLDivElement;
}

/** Builds a completed `read` of src/app.ts, the stock explored-file tool in these scenarios. */
function completedReadPart(
  id: string,
  messageID: string,
  callID: string,
  time: { start: number; end: number }
): ToolPart {
  const read = toolPart(id, messageID, callID);
  read.tool = 'read';
  read.state = {
    status: 'completed',
    input: { filePath: 'src/app.ts' },
    output: 'source',
    title: 'src/app.ts',
    metadata: {},
    time,
  };
  return read;
}

describe('message entrance detection', () => {
  it('returns only messages appended at the end of the current transcript', () => {
    expect(
      getNewlyAppendedMessageIds(['message-1'], ['message-1', 'message-2', 'message-3'])
    ).toEqual(['message-2', 'message-3']);
  });

  it('does not treat prepended history or a replaced transcript as new messages', () => {
    expect(getNewlyAppendedMessageIds(['message-2'], ['message-1', 'message-2'])).toEqual([]);
    expect(getNewlyAppendedMessageIds(['message-1'], ['other-message'])).toEqual([]);
  });
});

describe.each(['history', 'live'] as const)('subagent result notifications (%s)', (delivery) => {
  it.each(['completed', 'error', 'cancelled'] as const)(
    'groups %s notifications into Explored without duplicating the subagent card',
    async (resultState) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setSessions([session('session-1'), session('child-1', { parentID: 'session-1' })]);
      flushSolid();
      const task: ToolPart = {
        ...toolPart('task-part', 'task-message'),
        tool: 'task',
        state: {
          status: 'completed',
          input: { description: 'Audit auth', background: true },
          output: 'Working in the background.',
          title: 'Audit auth',
          metadata: { sessionID: 'child-1' },
          time: { start: 1, end: 2 },
        },
      };
      const result: TextPart = {
        id: 'native-result-part',
        messageID: 'native-result',
        sessionID: 'session-1',
        type: 'text',
        text: '<subagent sessionID="child-1">\nAudit result\n</subagent>',
        synthetic: true,
        subagentResult: { sessionID: 'child-1', state: resultState, description: 'Audit auth' },
      };
      replaceMessages([
        { info: assistantMessage('task-message'), parts: [task] },
        ...(delivery === 'history'
          ? [{ info: userMessage('native-result'), parts: [result] }]
          : []),
      ]);
      flushSolid();
      mountList();
      await Promise.resolve();
      flushSolid();
      const originalCard = container!.querySelector('.tool-invocation-task');
      if (delivery === 'live') {
        upsertMessageInfo(userMessage('native-result'));
        flushSolid();
        upsertPart(result);
        flushSolid();
        await Promise.resolve();
        flushSolid();
      }
      flushSolid();

      expect(container!.querySelectorAll('.tool-invocation-task')).toHaveLength(1);
      expect(container!.querySelector('.tool-invocation-task')).toBe(originalCard);
      expect(container!.querySelectorAll('.chat-tool-invocation-part')).toHaveLength(1);
      const summary = container!.querySelector<HTMLButtonElement>('.assistant-activity-summary');
      const resultLabel = { completed: '1 action', error: '1 failed', cancelled: '1 tool aborted' };
      expect(summary?.textContent).toContain(`Explored: ${resultLabel[resultState]}`);
      summary!.click();
      flushSolid();
      const notification = container!.querySelector('[data-msg-id="native-result"]');
      expect(notification?.querySelector('.tool-invocation-title')?.textContent).toContain(
        `Subagent ${resultState === 'error' ? 'failed' : resultState}: Audit auth`
      );
      expect(notification?.querySelector('.tool-invocation-task')).toBeNull();
      notification?.querySelector<HTMLButtonElement>('.tool-invocation-header')?.click();
      flushSolid();
      expect(notification?.textContent).toContain('Audit result');
      expect(notification?.querySelector('.user-message-card-editable')).toBeNull();
      expect(state.messages[1]?.parts[0]).toMatchObject(result);
    }
  );
});

describe('automatic compaction in Explored', () => {
  const compact: CompactionPart = {
    id: 'compact-part',
    sessionID: 'session-1',
    messageID: 'compact',
    type: 'compaction',
    auto: true,
    status: 'completed',
  };

  function transcript(part: CompactionPart, role: 'user' | 'assistant'): MessageEntry[] {
    const failed: ToolPart = {
      ...toolPart('failed', 'after', 'failed-call'),
      state: {
        status: 'error',
        input: { command: 'npm test' },
        error: 'Tests failed',
        time: { start: 4, end: 5 },
      },
    };
    return [
      { info: userMessage('prompt'), parts: [textPart('prompt-part', 'Check the tests')] },
      {
        info: assistantMessage('before', { parentID: 'prompt' }),
        parts: [completedReadPart('read-1', 'before', 'call-1', { start: 1, end: 2 })],
      },
      {
        info:
          role === 'user'
            ? userMessage('compact')
            : assistantMessage('compact', { parentID: 'prompt' }),
        parts: [part],
      },
      {
        info: assistantMessage('after', { parentID: 'prompt' }),
        parts: [completedReadPart('read-2', 'after', 'call-2', { start: 3, end: 4 }), failed],
      },
    ];
  }

  it.each(['user', 'assistant'] as const)(
    'merges across a %s marker and only shows it in order on expansion',
    (role) => {
      openSession(transcript(compact, role));
      const list = mountList();
      const summaries = list.querySelectorAll<HTMLButtonElement>(
        'button.assistant-activity-summary'
      );
      expect(summaries).toHaveLength(1);
      const summary = summaries[0]!;
      expect(summary.textContent).toBe('Explored: 2 files, 1 failed');
      expect(summary.querySelector('.assistant-activity-summary-failed')?.textContent).toBe(
        '1 failed'
      );
      expect(list.textContent).not.toContain('Context compacted');
      expect(list.querySelector('[data-msg-id="compact"]')?.classList).toContain(
        'interactive-item-render-empty'
      );
      summary.click();
      flushSolid();
      expect(
        [...list.querySelectorAll<HTMLElement>('.assistant-activity-detail')].map(
          (row) => row.dataset.toolKind
        )
      ).toEqual(['read', 'compaction', 'read', 'terminal']);
      expect(list.querySelector('.assistant-activity-compaction')?.textContent).toBe(
        'Context compacted (auto)'
      );
      expect(summary.textContent).toBe('Explored: 2 files, 1 failed');
      summary.click();
      flushSolid();
      expect(list.textContent).not.toContain('Context compacted');
      expect(list.querySelectorAll('.assistant-activity-detail')).toHaveLength(0);
    }
  );

  it('merges on completion without closing an already expanded group or crossing prose', () => {
    const messages = transcript({ ...compact, status: 'running' }, 'user');
    openSession(messages);
    const list = mountList();
    const summary = list.querySelector<HTMLButtonElement>('button.assistant-activity-summary')!;
    summary.click();
    flushSolid();
    expect(list.querySelector('.assistant-activity-compaction')).toBeNull();
    upsertPart(compact);
    flushSolid();
    expect(list.querySelectorAll('button.assistant-activity-summary')).toHaveLength(1);
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(summary.textContent).toBe('Explored: 2 files, 1 failed');
    expect(list.querySelectorAll('.assistant-activity-compaction')).toHaveLength(1);

    setMessagesIncremental([
      ...state.messages,
      {
        info: assistantMessage('prose', { parentID: 'prompt' }),
        parts: [{ ...textPart('answer', 'The tests failed.'), messageID: 'prose' }],
      },
      {
        info: userMessage('isolated'),
        parts: [{ ...compact, id: 'isolated-part', messageID: 'isolated' }],
      },
      { info: userMessage('next'), parts: [textPart('next-prompt', 'Try again')] },
    ]);
    flushSolid();
    expect(list.querySelectorAll('.assistant-activity-compaction')).toHaveLength(1);
    expect(list.querySelectorAll('button.assistant-activity-summary')).toHaveLength(1);
  });

  it('restores the failed divider and keeps groups separate when a running compaction fails', () => {
    openSession(transcript({ ...compact, status: 'running' }, 'user'));
    const list = mountList();
    expect(list.querySelector('[data-msg-id="compact"]')?.classList).toContain(
      'interactive-item-render-empty'
    );
    upsertPart({ ...compact, status: 'failed', error: 'Summary failed' });
    flushSolid();
    expect(list.querySelector('[data-msg-id="compact"]')?.classList).not.toContain(
      'interactive-item-render-empty'
    );
    expect(list.querySelector('.message-compaction-divider')?.textContent).toContain(
      'Context compaction failed (auto): Summary failed'
    );
    expect(
      [...list.querySelectorAll('button.assistant-activity-summary')].map(
        (button) => button.textContent
      )
    ).toEqual(['Explored: 1 file', 'Explored: 1 file, 1 failed']);
  });

  it('keeps consecutive markers in order and stops grouping at a manual compaction', () => {
    const messages = transcript(compact, 'user');
    messages.splice(
      3,
      0,
      {
        info: userMessage('overflow'),
        parts: [
          { ...compact, id: 'legacy', messageID: 'overflow', status: undefined, overflow: true },
        ],
      },
      {
        info: userMessage('manual'),
        parts: [{ ...compact, id: 'manual-part', messageID: 'manual', auto: false }],
      }
    );
    openSession(messages);
    const list = mountList();
    const summaries = list.querySelectorAll<HTMLButtonElement>('button.assistant-activity-summary');
    expect(summaries).toHaveLength(2);
    expect(summaries[0]?.textContent).toBe('Explored: 1 file');
    expect(list.querySelector('.manual-compaction-action')?.textContent).toBe(
      'Context compacted manually'
    );
    summaries[0]!.click();
    flushSolid();
    expect(
      [...list.querySelectorAll('.assistant-activity-compaction')].map((note) => note.textContent)
    ).toEqual(['Context compacted (auto)', 'Context compacted (auto, after overflow)']);
  });
});

describe('manual compaction actions', () => {
  it('keeps the completed turn summary before the manual compaction action', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('sessions', [session('session-1')]));
    flushSolid();
    setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    flushSolid();
    replaceMessages([
      { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Fix the layout')] },
      {
        info: {
          ...assistantMessage('response', {
            parentID: 'prompt',
            time: { created: 1, completed: 2 },
          }),
          finish: 'stop',
        },
        parts: [{ ...textPart('response-text', 'Layout fixed.'), messageID: 'response' }],
      },
      {
        info: { ...userMessage('manual-compaction'), time: { created: 3 } },
        parts: [
          {
            id: 'manual-compaction-part',
            sessionID: 'session-1',
            messageID: 'manual-compaction',
            type: 'compaction',
            auto: false,
            status: 'completed',
          },
        ],
      },
    ]);
    flushSolid();
    mountList();
    await Promise.resolve();
    flushSolid();

    const summary = container?.querySelector(
      '[data-msg-id="response"] > .assistant-dialog-summary'
    );
    const action = container?.querySelector(
      '[data-msg-id="manual-compaction"] .manual-compaction-action'
    );
    expect(summary).not.toBeNull();
    expect(action?.textContent).toContain('Context compacted manually');
    expect(
      summary!.compareDocumentPosition(action!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(container?.querySelector('.trailing-assistant-summary-row')).toBeNull();
    expect(
      container
        ?.querySelector('[data-msg-id="manual-compaction"]')
        ?.classList.contains('interactive-item-render-empty')
    ).toBe(false);
  });
});

describe('session pause dividers', () => {
  it('keeps an otherwise empty pause row measured and updates it in place on continuation', () => {
    const frames = installQueuedAnimationFrameMocks();
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('serverStatus', { state: 'running', url: 'mock://opencode', apiVersion: 2 })
    );
    flushSolid();
    setState(
      storePath('sessions', [
        session('session-1', {
          metadata: { varro: { pauses: [{ messageId: 'paused', pausedAt: 100 }] } },
        }),
      ])
    );
    flushSolid();
    replaceMessages([
      { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Work on this')] },
      { info: assistantMessage('paused', { time: { created: 1 } }), parts: [] },
    ]);
    flushSolid();
    mountList();
    const row = container!.querySelector('[data-msg-id="paused"]');
    const divider = row?.querySelector('.session-pause-divider');
    expect(divider?.textContent).toContain('Paused');
    expect(row?.classList.contains('interactive-item-render-empty')).toBe(false);
    expect(divider?.querySelector('[aria-label="Resume"]')?.textContent).toBe('');
    expect(divider?.querySelector('[aria-label="Resume"] .ui-icon')).not.toBeNull();
    expect(container!.querySelectorAll('.session-pause-divider')).toHaveLength(1);

    upsertMessage({
      info: userMessage('continue'),
      parts: [textPart('continue-text', 'Continue')],
    });
    flushSolid();
    expect(row?.querySelector('.session-pause-divider')).toBe(divider);
    expect(divider?.querySelector('.model-change-label')?.textContent).toBe('Paused and resumed');
    expect(divider?.querySelector('[aria-label="Resume"]')).toBeNull();
    frames.restore();
    flushSolid();
  });

  it('hides the resume prompt through the trailing-to-history handoff and history reload', () => {
    const frames = installQueuedAnimationFrameMocks();
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('serverStatus', { state: 'running', url: 'mock://opencode', apiVersion: 2 })
    );
    flushSolid();
    setState(
      storePath('sessions', [
        session('session-1', {
          metadata: { varro: { pauses: [{ messageId: 'paused', pausedAt: 100 }] } },
        }),
      ])
    );
    flushSolid();
    replaceMessages([
      { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Review the code')] },
      {
        info: assistantMessage('paused', {
          error: { name: 'MessageAbortedError', data: { message: 'Aborted' } },
        }),
        parts: [textPart('partial-text', 'Review in progress')],
      },
    ]);
    flushSolid();
    mountList();
    const divider = container!.querySelector(
      '.trailing-assistant-summary-row .session-pause-divider'
    );
    expect(divider).not.toBeNull();
    expect(container!.querySelectorAll('.session-pause-divider')).toHaveLength(1);
    expect(container!.querySelectorAll('.assistant-dialog-summary')).toHaveLength(1);
    expect(divider?.querySelector('.model-change-label')?.textContent).toBe('Paused');
    expect(divider?.querySelector('[aria-label="Resume"] .ui-icon')).not.toBeNull();
    expect(divider?.querySelector('[aria-label="Copy final response"]')).toBeNull();
    expect(divider?.querySelector('[aria-label="Fork chat from here"]')).not.toBeNull();
    expect(divider?.querySelector('time')).not.toBeNull();

    upsertMessage({
      info: userMessage('continue'),
      parts: [textPart('continue-text', SESSION_RESUME_PROMPT)],
    });
    flushSolid();
    expect(container!.querySelectorAll('.session-pause-divider')).toHaveLength(1);
    const historical = container!.querySelector('[data-msg-id="paused"] .session-pause-divider');
    expect(historical?.querySelector('.model-change-label')?.textContent).toBe(
      'Paused and resumed'
    );
    expect(historical?.querySelector('[aria-label="Resume"]')).toBeNull();
    const expectHiddenResume = () => {
      expect(container!.textContent).not.toContain('Continue where you left off');
      expect(container!.querySelectorAll('.user-message-card')).toHaveLength(1);
      expect(container!.querySelector('[data-msg-id="continue"]')?.classList).toContain(
        'interactive-item-render-empty'
      );
      expect(getPromptNumberMap(state.messages).has('continue')).toBe(false);
    };
    expectHiddenResume();
    const history: MessageEntry[] = JSON.parse(JSON.stringify(state.messages));
    cleanup!();
    flushSolid();
    replaceMessages(history);
    flushSolid();
    mountList();
    expectHiddenResume();
    frames.restore();
    flushSolid();
  });
});

describe('final assistant markers', () => {
  it('marks the answer and shows Worked when the last text delta arrives after idle', async () => {
    const frames = installQueuedAnimationFrameMocks();
    const info = assistantMessage('answer', { parentID: 'prompt', time: { created: 2_000 } });
    openBusySession([
      { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Run the checks')] },
      { info, parts: [{ ...textPart('answer-text', ''), messageID: info.id }] },
    ]);
    mountList();
    applyMessagePartDelta(info.id, 'answer-text', 'Checks', info.sessionID);
    flushFrame(frames);
    upsertMessageInfo({ ...info, time: { ...info.time, completed: 11_000 }, finish: 'stop' });
    finishMessageStreaming(info.id);
    setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    flushSolid();

    applyMessagePartDelta(info.id, 'answer-text', ' passed.', info.sessionID);
    flushFrame(frames);
    await vi.advanceTimersByTimeAsync(3_000);
    flushFrame(frames);

    const answer = container!.querySelector('[data-msg-id="answer"]')!;
    expect(answer.textContent).toContain('Checks passed.');
    expect(answer.querySelector('.assistant-message-flow-item-final')).not.toBeNull();
    expect(
      container?.querySelector('.trailing-assistant-summary-row [aria-label="Worked for"]')
    ).not.toBeNull();
  });

  it.each(['busy', 'retry', 'loading', 'child-busy', 'streaming'] as const)(
    'waits for %s to settle before marking a completed terminal response',
    async (workingState) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setSessions([session('session-1'), session('child-1', { parentID: 'session-1' })]);
      flushSolid();
      replaceMessages([
        {
          info: userMessage('previous-prompt'),
          parts: [textPart('previous-prompt-text', 'First')],
        },
        {
          info: {
            ...assistantMessage('previous-answer', {
              parentID: 'previous-prompt',
              time: { created: 1, completed: 2 },
            }),
            finish: 'stop',
          },
          parts: [
            { ...textPart('previous-text', 'Previous answer'), messageID: 'previous-answer' },
          ],
        },
        { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Next')] },
        {
          info: assistantMessage('answer', { parentID: 'prompt', time: { created: 3 } }),
          parts: [{ ...textPart('answer-text', 'Response so far'), messageID: 'answer' }],
        },
      ]);
      flushSolid();
      if (workingState === 'loading') startLoading(3);
      else if (workingState === 'streaming') {
        setState(storePath('streamingPartId', 'answer-text'));
        flushSolid();
        setState(storePath('streamingText', 'Response so far'));
        flushSolid();
      } else if (workingState === 'child-busy')
        setState(storePath('sessionStatus', 'child-1', { type: 'busy' }));
      else
        setState(
          storePath(
            'sessionStatus',
            'session-1',
            workingState === 'busy'
              ? { type: 'busy' }
              : { type: 'retry', attempt: 1, message: 'Retrying', next: 10_000 }
          )
        );
      flushSolid();

      mountList();
      upsertMessageInfo({
        ...assistantMessage('answer', {
          parentID: 'prompt',
          time: { created: 3, completed: 4 },
        }),
        finish: 'stop',
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(3_000);
      flushSolid();

      expect(
        container?.querySelector(
          '[data-msg-id="previous-answer"] .assistant-message-flow-item-final'
        )
      ).not.toBeNull();
      expect(
        container?.querySelector('[data-msg-id="answer"] .assistant-message-flow-item-final')
      ).toBeNull();
      expect(
        container?.querySelector('[data-msg-id="answer"] .assistant-final-mark-pulse')
      ).toBeNull();
      expect(container?.querySelector('.trailing-assistant-summary-row')).toBeNull();
      expect(container?.querySelectorAll('.assistant-dialog-summary')).toHaveLength(1);

      (() => {
        stopLoading();
        setState(storePath('streamingPartId', null));
        setState(storePath('streamingText', ''));
        setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
      })();
      await vi.advanceTimersByTimeAsync(3_000);
      flushSolid();
      expect(
        container?.querySelector('[data-msg-id="answer"] .assistant-message-flow-item-final')
      ).not.toBeNull();
      expect(container?.querySelector('.trailing-assistant-summary-row')).not.toBeNull();
      expect(container?.querySelectorAll('.assistant-dialog-summary')).toHaveLength(2);
    }
  );

  it('clears the marker on resumed work and marks only the settled continuation', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
    flushSolid();
    replaceMessages([
      { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Run the checks')] },
      {
        info: {
          ...assistantMessage('answer', {
            parentID: 'prompt',
            time: { created: 1, completed: 2 },
          }),
          finish: 'stop',
        },
        parts: [{ ...textPart('answer-text', 'Checks passed.'), messageID: 'answer' }],
      },
    ]);
    flushSolid();
    mountList();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-final')).not.toBeNull();

    setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();
    // An automatic notice can arrive as metadata first, then synthetic text.
    upsertMessage({ info: userMessage('notice'), parts: [] });
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();
    upsertPart({
      ...textPart('notice-text', '<shell id="check" state="failed">Failed</shell>', {
        synthetic: true,
      }),
      messageID: 'notice',
    });
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();
    upsertMessage({
      info: assistantMessage('continuation', { parentID: 'prompt', time: { created: 3 } }),
      parts: [
        { ...textPart('continuation-text', 'The process failed.'), messageID: 'continuation' },
      ],
    });
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();
    upsertMessageInfo({
      ...assistantMessage('continuation', {
        parentID: 'prompt',
        time: { created: 3, completed: 4 },
      }),
      finish: 'stop',
    });
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();

    setState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect(container?.querySelectorAll('.assistant-message-flow-item-final')).toHaveLength(1);
    expect(
      container?.querySelector('[data-msg-id="continuation"] .assistant-message-flow-item-final')
    ).not.toBeNull();
  });
});

describe('automatic retry notices', () => {
  it.each(['APIError', 'ProviderAuthError'] as const)(
    'hides the previous %s action as soon as a new prompt is sent',
    (name) => {
      const frames = installQueuedAnimationFrameMocks();
      flushSolid();
      openSession([
        { info: userMessage('user-1'), parts: [textPart('prompt', 'First request')] },
        {
          info: assistantMessage('failed', {
            parentID: 'user-1',
            error: {
              name,
              data: {
                message: name === 'ProviderAuthError' ? 'Token refresh failed: 401' : 'Not Found',
              },
            },
          }),
          parts: [],
        },
      ]);
      mountList();
      expect(container!.querySelector('.assistant-message-flow-item-error-action')).not.toBeNull();
      upsertMessage({
        info: userMessage('user-2'),
        parts: [textPart('next-prompt', 'New request')],
      });
      flushSolid();
      expect(container!.querySelector('.assistant-message-flow-item-error-action')).toBeNull();
      expect(container!.querySelector('.assistant-message-flow-item-error')).not.toBeNull();
      frames.restore();
      flushSolid();
    }
  );

  it.each(['busy', 'retry'] as const)(
    'keeps partial failed attempts out of Worked while %s',
    (status) => {
      const frames = installQueuedAnimationFrameMocks();
      flushSolid();
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setState(
        storePath(
          'sessionStatus',
          'session-1',
          status === 'busy'
            ? { type: 'busy' }
            : { type: 'retry', attempt: 2, next: 3000, message: 'Connection lost' }
        )
      );
      flushSolid();
      replaceMessages([
        { info: userMessage('user-1'), parts: [textPart('prompt', 'Continue working')] },
        {
          info: {
            ...assistantMessage('interrupted', {
              parentID: 'user-1',
              time: { created: 1000, completed: 2000 },
            }),
            finish: 'error',
            error: { name: 'provider.transport', data: { message: 'Connection lost' } },
            retry: { attempt: 2, at: 3000 },
          },
          parts: [
            {
              ...textPart('partial', 'I will check the implementation.'),
              messageID: 'interrupted',
            },
          ],
        },
      ]);
      flushSolid();
      mountList();
      expect(
        container!.querySelector('.assistant-message-flow-item-error-notice')?.textContent
      ).toContain('Retrying automatically');
      expect(container!.querySelector('.trailing-assistant-summary-row')).toBeNull();
      expect(container!.querySelector('.loading-indicator')).not.toBeNull();

      setState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
      flushSolid();
      expect(container!.querySelector('.trailing-assistant-summary-row')).not.toBeNull();
      expect(container!.querySelector('.loading-indicator')).toBeNull();
      frames.restore();
      flushSolid();
    }
  );

  it('updates from retrying to recovered live and preserves diagnostics after reopening', async () => {
    const frames = installQueuedAnimationFrameMocks();
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    const failed = {
      ...assistantMessage('interrupted', { parentID: 'user-1' }),
      finish: 'error',
      error: {
        name: 'provider.transport',
        data: { message: 'WebSocket closed with code 1006' },
      },
      retry: { attempt: 2, at: 3 },
    };
    replaceMessages([
      { info: userMessage('user-1'), parts: [] },
      { info: failed, parts: [] },
    ]);
    flushSolid();
    mountList();
    await Promise.resolve();
    flushSolid();
    const notice = () => container!.querySelector('.assistant-message-flow-item-error-notice');
    expect(notice()?.textContent).toContain('Retrying automatically');
    expect(container!.querySelector('.assistant-message-flow-item-error-action')).toBeNull();

    const continuation = assistantMessage('continuation', {
      parentID: 'user-1',
      time: { created: 4 },
    });
    upsertMessage({ info: continuation, parts: [] });
    flushSolid();
    expect(notice()?.textContent).toContain('Retrying automatically');
    upsertMessageInfo({
      ...continuation,
      time: { created: 4, completed: 5 },
      finish: 'tool-calls',
    });
    flushSolid();
    expect(notice()?.textContent).toContain('Recovered after an automatic retry. Work continued.');
    notice()?.querySelector<HTMLButtonElement>('button')?.click();
    flushSolid();
    expect(
      notice()?.querySelector('.assistant-message-flow-item-error-details')?.textContent
    ).toContain('WebSocket closed with code 1006');

    cleanup!();
    flushSolid();
    container!.replaceChildren();
    flushSolid();
    setState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
    flushSolid();
    mountList();
    expect(notice()?.textContent).toContain('Recovered after an automatic retry. Work continued.');
    expect(
      notice()?.querySelector('.assistant-message-flow-item-error-details')?.textContent
    ).toContain('provider.transport');
    frames.restore();
    flushSolid();
  });
});

describe('MessageList keyboard navigation', () => {
  it('makes the transcript focusable for native scrolling keys', () => {
    openSession([
      { info: userMessage('user-1'), parts: [textPart('text-1', 'Focusable transcript')] },
    ]);

    mountList();

    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    expect((container?.querySelector('.interactive-list') as HTMLElement | null)?.tabIndex).toBe(0);
  });

  it('moves the focused transcript for native page keys', () => {
    openSession([
      { info: userMessage('user-1'), parts: [textPart('text-1', 'Keyboard scrolling')] },
    ]);
    const list = mountList();
    Object.defineProperties(list, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 2_000 },
    });
    list.scrollTop = 200;
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'PageDown',
    });

    list.dispatchEvent(event);
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(list.scrollTop).toBe(600);
  });
});

describe('MessageList entrance animation', () => {
  /** Appends an assistant answer and returns its row after one update. */
  function appendAnswer(id: string) {
    upsertMessage({
      info: assistantMessage(id),
      parts: [{ ...textPart(`text-${id}`, 'Answer'), messageID: id }],
    });
    flushSolid();
    return container?.querySelector(`[data-msg-id="${id}"]`);
  }

  it('shows a transcript instantly when it loads after switching to an existing chat', async () => {
    setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
    flushSolid();
    openSession([]);

    mountList();
    await Promise.resolve();
    flushSolid();

    replaceMessages([
      {
        info: assistantMessage('message-1', { time: { created: 1 } }),
        parts: [textPart('text-1', 'Loaded history')],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[data-msg-id="message-1"]')?.classList).not.toContain(
      'interactive-item-entering'
    );
    expect(container?.querySelector('.assistant-message-flow-item-streamed')).toBeNull();
  });

  it('shows existing unfinished chat content immediately and reveals only later streamed parts', async () => {
    const info = assistantMessage('message-1', { time: { created: 1 } });
    const initialPart = textPart('text-1', 'Already loaded');
    openSession([{ info, parts: [initialPart] }]);

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(
      container?.querySelector('[data-assistant-render-key="part:text-1"]')?.classList
    ).not.toContain('assistant-message-flow-item-streamed');

    replaceMessages([
      {
        info,
        parts: [initialPart, textPart('text-2', 'Streamed after opening')],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(
      container?.querySelector('[data-assistant-render-key="part:text-2"]')?.classList
    ).toContain('assistant-message-flow-item-streamed');
  });

  it('reveals the first part streamed into an assistant row that opened empty', async () => {
    const info = assistantMessage('message-1', { time: { created: 1 } });
    openSession([{ info, parts: [] }]);

    mountList();
    await Promise.resolve();
    flushSolid();

    replaceMessages([{ info, parts: [textPart('text-1', 'First streamed content')] }]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(
      container?.querySelector('[data-assistant-render-key="part:text-1"]')?.classList
    ).toContain('assistant-message-flow-item-streamed');
  });

  it('does not collapse a newly appended user message during canonical replacement', async () => {
    openSession([{ info: userMessage('user-1'), parts: [textPart('text-1', 'First prompt')] }]);

    mountList();
    await Promise.resolve();
    flushSolid();
    startLoading(1);
    flushSolid();
    requestMessageListScrollToBottom();
    await Promise.resolve();
    flushSolid();

    replaceMessages([
      { info: userMessage('user-1'), parts: [textPart('text-1', 'First prompt')] },
      { info: userMessage('user-2'), parts: [textPart('text-2', 'Second prompt')] },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[data-msg-id="user-2"]')?.classList).not.toContain(
      'interactive-item-entering'
    );

    // A canonical replacement remount must keep the sent row at its final geometry.
    replaceMessages([
      { info: userMessage('user-1'), parts: [textPart('text-1', 'First prompt')] },
      { info: userMessage('user-2'), parts: [textPart('text-2', 'Second prompt')] },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const appendedRow = container?.querySelector('[data-msg-id="user-2"]');
    expect(appendedRow?.classList).not.toContain('measured-entrance-active');
    expect(appendedRow?.classList).not.toContain('interactive-item-entering');
  });

  it('shows newly appended image messages immediately', async () => {
    openSession([{ info: userMessage('user-1'), parts: [textPart('text-1', 'First prompt')] }]);

    mountList();
    await Promise.resolve();
    flushSolid();

    replaceMessages([
      { info: userMessage('user-1'), parts: [textPart('text-1', 'First prompt')] },
      {
        info: userMessage('user-2'),
        parts: [textPart('text-2', 'Prompt with image'), filePart('image-1', 'Image')],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const imageRow = container?.querySelector('[data-msg-id="user-2"]');
    expect(imageRow?.querySelector('.user-message-image-tile')).not.toBeNull();
    expect(imageRow?.classList).not.toContain('interactive-item-entering');
  });

  it('does not height-animate appends once row measurement is active', async () => {
    const buildMessages = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        info: userMessage(`user-${index}`),
        parts: [{ ...textPart(`text-${index}`, `Prompt ${index}`), messageID: `user-${index}` }],
      }));

    openSession(buildMessages(50));

    mountList();
    await Promise.resolve();
    flushSolid();

    // Only answers animate, so the appended message must be one.
    const appendedRow = appendAnswer('assistant-1');
    expect(appendedRow).not.toBeNull();
    expect(appendedRow?.classList).not.toContain('interactive-item-entering');
  });

  it('animates a followed answer when its row first appears, but not when it mounts again', async () => {
    openSession([{ info: userMessage('user-1'), parts: [textPart('text-1', 'First')] }]);

    mountList();
    await Promise.resolve();
    flushSolid();

    const row = appendAnswer('assistant-1');
    expect(row?.classList).toContain('interactive-item-entering');

    // A pending chat switch removes the rows, then canceling it mounts them again.
    setState(storePath('pendingSessionSelectionId', 'session-2'));
    flushSolid();
    expect(container?.querySelector('[data-msg-id]')).toBeNull();
    setState(storePath('pendingSessionSelectionId', null));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    const remountedRow = container?.querySelector('[data-msg-id="assistant-1"]');
    expect(remountedRow).not.toBe(row);
    expect(remountedRow?.classList).not.toContain('interactive-item-entering');
  });

  it('keeps an appended answer still while it is empty and reveals its first part', async () => {
    openSession([{ info: userMessage('user-1'), parts: [textPart('text-1', 'First')] }]);

    mountList();
    await Promise.resolve();
    flushSolid();

    upsertMessage({
      info: assistantMessage('assistant-1', { time: { created: 1 } }),
      parts: [],
    });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    const row = container?.querySelector('[data-msg-id="assistant-1"]');
    expect(row).not.toBeNull();
    expect(row?.classList).not.toContain('interactive-item-entering');
    expect(row?.classList).not.toContain('measured-entrance-active');

    upsertPart({ ...textPart('text-2', 'Answer'), messageID: 'assistant-1' });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(row?.classList).not.toContain('interactive-item-entering');
    expect(row?.querySelector('[data-assistant-render-key="part:text-2"]')?.classList).toContain(
      'measured-entrance-active'
    );
  });

  it('shows an answer in place when it was missed while the view was away', async () => {
    openSession([{ info: userMessage('user-1'), parts: [textPart('text-1', 'First')] }]);

    mountList();
    await Promise.resolve();
    flushSolid();

    setMissedTranscriptPending('session-1', true);
    flushSolid();
    expect(appendAnswer('assistant-1')?.classList).not.toContain('interactive-item-entering');

    setMissedTranscriptPending('session-1', false);
    flushSolid();
    expect(appendAnswer('assistant-2')?.classList).toContain('interactive-item-entering');
  });

  it('does not mark appends as entering while scrolled away from the bottom', async () => {
    openSession([{ info: userMessage('user-1'), parts: [textPart('text-1', 'First')] }]);

    mountList();
    await Promise.resolve();
    flushSolid();

    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    const list = container?.querySelector('.interactive-list') as HTMLDivElement;
    defineLayoutMetrics(list, { clientHeight: 400, scrollHeight: 7200 });
    Object.defineProperty(list, 'scrollTop', { configurable: true, writable: true, value: 0 });

    requestMessageListScrollToBottom();
    await Promise.resolve();
    flushSolid();
    expect(list.scrollTop).toBe(6800);
    expect(appendAnswer('assistant-1')?.classList).toContain('interactive-item-entering');

    list.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    flushSolid();
    list.scrollTop = 6400;
    list.dispatchEvent(new Event('scroll'));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const appendedRow = appendAnswer('assistant-2');
    expect(appendedRow).not.toBeNull();
    expect(appendedRow?.classList).not.toContain('interactive-item-entering');
  });

  it('does not animate a message that was appended while scrolled up when it mounts later', async () => {
    const animationFrames = installQueuedAnimationFrameMocks();
    flushSolid();

    const buildMessages = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        info: userMessage(`user-${index}`),
        parts: [{ ...textPart(`text-${index}`, `Prompt ${index}`), messageID: `user-${index}` }],
      }));

    try {
      openSession(buildMessages(60));

      const list = mountList();
      let rowCount = 60;
      const scrollTop = { value: 0 };
      defineLayoutMetrics(list, { clientHeight: 400 }, { scrollHeight: () => rowCount * 120 });
      backScrollTop(list, scrollTop);
      mockElementRects((element) => {
        if (element.classList.contains('interactive-item-container')) {
          return new DOMRect(0, 0, 500, 120);
        }
        return new DOMRect(0, 0, 500, 400);
      });

      await Promise.resolve();
      flushSolid();
      await Promise.resolve();
      flushFrame(animationFrames);
      await Promise.resolve();
      flushSolid();

      // Virtualization is active and pinned to the bottom.
      expect(container?.querySelector('[data-msg-id="user-0"]')).toBeNull();

      // Scroll up: new appends must not be marked as entering.
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
      flushSolid();
      scrollTop.value = 0;
      list.dispatchEvent(new Event('scroll'));
      flushFrame(animationFrames);
      await Promise.resolve();
      flushSolid();

      rowCount = 61;
      replaceMessages(buildMessages(61));
      flushSolid();
      await Promise.resolve();
      flushFrame(animationFrames);
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('[data-msg-id="user-60"]')).toBeNull();

      // Scroll back down: the row mounts now, without an entrance animation.
      scrollTop.value = rowCount * 120 - 400;
      list.dispatchEvent(new Event('scroll'));
      flushFrame(animationFrames);
      await Promise.resolve();
      flushFrame(animationFrames);
      await Promise.resolve();
      flushSolid();

      const appendedRow = container?.querySelector('[data-msg-id="user-60"]');
      expect(appendedRow).not.toBeNull();
      expect(appendedRow?.classList).not.toContain('interactive-item-entering');
    } finally {
      animationFrames.restore();
      flushSolid();
    }
  });
});

describe('MessageList loading states', () => {
  /** Starts loading `session-1` with a pending bash permission linked to `message-1`. */
  function loadSessionWithLinkedPermission(): void {
    const permission: Permission = {
      id: 'permission-1',
      type: 'bash',
      sessionID: 'session-1',
      messageID: 'message-1',
      callID: 'call-1',
      title: 'Allow command',
      metadata: { command: 'pwd' },
      time: { created: 1 },
    };
    setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('permissions', [permission]));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();
  }

  const loadingIndicator = () => container!.querySelector('[aria-label="Loading messages"]');

  /** Opens an idle session up to the point where its first positioning frame is queued. */
  async function openPositioningSession(
    sessionId: string,
    prepare?: (list: HTMLElement) => void
  ): Promise<void> {
    setSessions([
      session('session-1', { time: { created: 1, updated: 2 } }),
      session('session-2', { time: { created: 1, updated: 2 } }),
    ]);
    setState(storePath('activeSessionId', sessionId));
    setState(storePath('messagesLoading', true));
    replaceMessages([]);
    flushSolid();
    mountList();
    flushSolid();
    prepare?.(container!.querySelector<HTMLElement>('.interactive-list')!);
    const messageId = `${sessionId}-message`;
    replaceMessages([
      {
        info: { ...userMessage(messageId), sessionID: sessionId },
        parts: [
          {
            ...textPart(`${sessionId}-text`, 'Hydrating transcript'),
            messageID: messageId,
            sessionID: sessionId,
          },
        ],
      },
    ]);
    setState(storePath('messagesLoading', false));
    flushSolid();
    await Promise.resolve();
    flushSolid();
  }

  it('keeps loading visible through populated hydration on consecutive session openings', async () => {
    const frames = installQueuedAnimationFrameMocks();
    flushSolid();
    setSessions([
      session('session-1', { time: { created: 1, updated: 2 } }),
      session('session-2', { time: { created: 1, updated: 2 } }),
    ]);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();
    replaceMessages([]);
    flushSolid();
    mountList();

    const expectVisibleLoading = () => {
      const indicators = container!.querySelectorAll(
        '[role="status"][aria-label="Loading messages"]'
      );
      expect(indicators).toHaveLength(1);
      expect(indicators[0]!.closest('.is-session-hydrating')).toBeNull();
      expect(indicators[0]!.closest('[hidden], [aria-hidden="true"]')).toBeNull();
    };

    for (const sessionId of ['session-1', 'session-2']) {
      (() => {
        setState(storePath('activeSessionId', sessionId));
        setState(storePath('messagesLoading', true));
        replaceMessages([]);
      })();
      await Promise.resolve();
      flushSolid();
      expectVisibleLoading();

      // AI-08: rows arrive before messagesLoading clears. They must stay hidden,
      // but the loading status must survive this handoff outside the hidden list.
      const messageId = `${sessionId}-message`;
      replaceMessages([
        {
          info: { ...userMessage(messageId), sessionID: sessionId },
          parts: [
            {
              ...textPart(`${sessionId}-text`, 'Hydrating transcript'),
              messageID: messageId,
              sessionID: sessionId,
            },
          ],
        },
      ]);
      flushSolid();
      await Promise.resolve();
      flushSolid();
      const row = container!.querySelector(`[data-msg-id="${messageId}"]`);
      expect(row).not.toBeNull();
      expect(row!.closest('.is-session-hydrating')).not.toBeNull();
      flushSolid();
      expectVisibleLoading();

      setState(storePath('messagesLoading', false));
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(container!.querySelector(`[data-msg-id="${messageId}"]`)).toBe(row);
      expect(row!.closest('.is-session-hydrating')).not.toBeNull();
      flushSolid();
      expectVisibleLoading();
      frames.flush();
      flushFrame(frames);
      expect(row!.closest('.is-session-hydrating')).toBeNull();
      flushSolid();
      expect(container!.querySelector('[aria-label="Loading messages"]')).toBeNull();
    }
    frames.restore();
    flushSolid();
  });

  // Issue #87. At fractional zoom Chromium rounds scrollHeight and clientHeight separately, so the
  // bottom they describe can be more than a pixel past the last position it scrolls to.
  it('reveals a session whose rounded bottom cannot be reached at fractional zoom', async () => {
    const frames = installQueuedAnimationFrameMocks();
    const reachableBottom = 192.9600067138672;
    const scrollTop = { value: 0 };
    const writes: number[] = [];
    await openPositioningSession('session-1', (list) => {
      defineLayoutMetrics(list, { scrollHeight: 463, clientHeight: 269 });
      backScrollTop(list, scrollTop, (value) => {
        writes.push(value);
        scrollTop.value = Math.min(value, reachableBottom);
      });
    });
    expect(loadingIndicator()).not.toBeNull();

    for (let frame = 0; frame < 8; frame += 1) flushFrame(frames);

    expect(loadingIndicator()).toBeNull();
    expect(scrollTop.value).toBe(reachableBottom);
    // The settled follower must stop too, instead of rewriting the same position every frame.
    const settledWrites = writes.length;
    for (let frame = 0; frame < 8; frame += 1) flushFrame(frames);
    expect(writes).toHaveLength(settledWrites);
    frames.restore();
  });

  it('reveals a session when its viewport grows to fit the transcript while it settles', async () => {
    const frames = installQueuedAnimationFrameMocks();
    const scrollTop = { value: 0 };
    let clientHeight = 400;
    let list!: HTMLElement;
    mockTrackRects(() => 400);
    await openPositioningSession('session-1', (element) => {
      list = element;
      defineLayoutMetrics(element, { scrollHeight: 408 }, { clientHeight: () => clientHeight });
      backScrollTop(element, scrollTop);
    });
    expect(scrollTop.value).toBe(8);

    // A composer block leaves. Layout clamps the list, and the track keeps its height.
    clientHeight = 408;
    scrollTop.value = 0;
    list.dispatchEvent(new Event('scroll'));
    for (let frame = 0; frame < 8; frame += 1) flushFrame(frames);

    expect(loadingIndicator()).toBeNull();
    frames.restore();
  });

  // Chromium keeps an in-flight gesture on the list it started in, so the slow end of a trackpad
  // scroll reaches the next session while its transcript is still covered.
  it.each([
    { deltaY: 0.2, top: 500 },
    { deltaY: 40, top: 450 },
  ])(
    'reveals a session when a downward scroll of $deltaY px carries over from the previous one',
    async ({ deltaY, top }) => {
      const frames = installQueuedAnimationFrameMocks();
      const scrollTop = { value: 0 };
      let list!: HTMLElement;
      await openPositioningSession('session-1', (element) => {
        list = element;
        defineLayoutMetrics(element, { scrollHeight: 900, clientHeight: 400 });
        backScrollTop(element, scrollTop);
      });
      flushFrame(frames);
      expect(loadingIndicator()).not.toBeNull();
      // The second case also grew after the first bottom write, so the list is short of its end.
      scrollTop.value = top;

      list.dispatchEvent(new WheelEvent('wheel', { deltaY }));
      for (let frame = 0; frame < 8; frame += 1) flushFrame(frames);

      expect(loadingIndicator()).toBeNull();
      expect(scrollTop.value).toBe(500);
      frames.restore();
    }
  );

  it('reveals a session when toggling thinking ends a width reflow early', async () => {
    const frames = installQueuedAnimationFrameMocks();
    const font = { chatFontSize: 13, chatEditorFontSize: 12, chatFontFamily: 'default' };
    applyChatFontConfig(font);
    await openPositioningSession('session-1');
    applyChatFontConfig({ ...font, chatFontSize: 15 });
    flushSolid();

    setShowThinkingPreference(!showThinking());
    flushSolid();
    await vi.advanceTimersByTimeAsync(200);
    for (let frame = 0; frame < 8; frame += 1) flushFrame(frames);

    expect(loadingIndicator()).toBeNull();
    applyChatFontConfig(font);
    frames.restore();
  });

  it('reveals the previous session when a switch fails after its own load finished', async () => {
    const frames = installQueuedAnimationFrameMocks();
    await openPositioningSession('session-1');
    for (let frame = 0; frame < 8; frame += 1) flushFrame(frames);
    expect(loadingIndicator()).toBeNull();

    setState(storePath('pendingSessionSelectionId', 'session-2'));
    setState(storePath('messagesLoading', true));
    flushSolid();
    // The first session's own load completes while the other folder is still opening.
    setState(storePath('messagesLoading', false));
    flushSolid();
    await Promise.resolve();
    for (let frame = 0; frame < 8; frame += 1) flushFrame(frames);

    setState(storePath('pendingSessionSelectionId', null));
    flushSolid();
    await Promise.resolve();
    for (let frame = 0; frame < 8; frame += 1) flushFrame(frames);

    expect(container!.querySelector('[data-msg-id]')).not.toBeNull();
    expect(loadingIndicator()).toBeNull();
    frames.restore();
  });

  it('reveals an active restored turn without waiting for streaming to settle', async () => {
    const frames = installQueuedAnimationFrameMocks();
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    replaceMessages([
      { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Continue working')] },
      {
        info: assistantMessage('reply', { time: { created: 2 } }),
        parts: [textPart('reply-text', 'Work in progress')],
      },
    ]);
    flushSolid();
    mountList();
    expect(container!.querySelector('.is-session-hydrating')).not.toBeNull();
    await Promise.resolve();
    flushFrame(frames);
    expect(container!.querySelector('.is-session-hydrating')).toBeNull();
    expect(container!.querySelector('[aria-label="Loading messages"]')).toBeNull();
    frames.restore();
    flushSolid();
  });

  it('hides the previous transcript while a cross-workspace session activation is pending', async () => {
    setSessions([
      session('session-1', { time: { created: 1, updated: 2 } }),
      session('session-2', { time: { created: 1, updated: 2 } }),
    ]);
    flushSolid();
    openSession([{ info: userMessage('message-1'), parts: [] }]);
    (() => {
      setState(storePath('pendingSessionSelectionId', 'session-2'));
      setState(storePath('messagesLoading', true));
    })();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[data-msg-id="message-1"]')).toBeNull();
    expect(container?.querySelector('.chat-messages-loading')).not.toBeNull();
    expect(container?.querySelector('.chat-empty-state')).toBeNull();
  });

  it('shows a loading indicator instead of a blank transcript while messages load', async () => {
    setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();
    replaceMessages([]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.chat-messages-loading')).not.toBeNull();
    expect(container?.querySelector('.chat-empty-state')).toBeNull();
    expect(container?.querySelector('.interactive-loading-row')?.classList).toContain(
      'is-reserved'
    );

    setState(storePath('messagesLoading', false));
    flushSolid();
  });

  it('does not show Thinking while a busy session is still loading messages', async () => {
    setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();
    replaceMessages([]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.chat-messages-loading')).not.toBeNull();
    const thinkingRow = container?.querySelector('.interactive-loading-row');
    expect(thinkingRow?.classList).toContain('is-reserved');
    expect(thinkingRow?.getAttribute('aria-hidden')).toBe('true');
  });

  it.each(['legacy', 'native-form'] as const)(
    'waits to place a linked %s question until its message loads',
    async (kind) => {
      const legacy: QuestionRequest = {
        id: 'question-1',
        sessionID: 'session-1',
        tool: { messageID: 'message-1', callID: 'call-1' },
        questions: [{ question: 'Choose one', header: 'Question', options: [] }],
      };
      const question: QuestionRequest =
        kind === 'legacy'
          ? legacy
          : {
              ...legacy,
              kind: 'native-form',
              form: {
                id: legacy.id,
                sessionID: legacy.sessionID,
                title: 'Question',
                fields: [{ key: 'answer', type: 'boolean' }],
              },
            };
      setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
      flushSolid();
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setState(storePath('questions', [question]));
      flushSolid();
      setState(storePath('messagesLoading', true));
      flushSolid();
      replaceMessages([]);
      flushSolid();

      mountList();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('.chat-messages-loading')).not.toBeNull();
      expect(container?.querySelector('.question-prompt-card')).toBeNull();

      replaceMessages([
        {
          info: assistantMessage('message-1'),
          parts: [{ ...toolPart('tool-1'), tool: 'question' }],
        },
      ]);
      flushSolid();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('[data-msg-id="message-1"]')).not.toBeNull();
      expect(container?.querySelector('.question-prompt-card')).toBeNull();
      expect(state.questions.map((request) => request.id)).toEqual([question.id]);

      setState(storePath('messagesLoading', false));
      flushSolid();
      await Promise.resolve();
      flushSolid();

      const messageRow = container?.querySelector('[data-msg-id="message-1"]');
      expect(messageRow?.querySelectorAll('.question-prompt-card')).toHaveLength(1);
      expect(container?.querySelectorAll('.question-prompt-card')).toHaveLength(1);
    }
  );

  it('waits to render an unlinked survey until the chat loads', async () => {
    const frames = installQueuedAnimationFrameMocks();
    flushSolid();
    const question: QuestionRequest = {
      id: 'question-1',
      sessionID: 'session-1',
      questions: [{ question: 'Choose one', header: 'Survey', options: [] }],
    };
    setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('questions', [question]));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();
    replaceMessages([]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.chat-messages-loading')).not.toBeNull();
    expect(container?.querySelector('.question-prompt-card')).toBeNull();

    replaceMessages([
      { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Review this')] },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.question-prompt-card')).toBeNull();
    expect(state.questions.map((request) => request.id)).toEqual([question.id]);

    setState(storePath('messagesLoading', false));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    const prompt = container?.querySelector('.question-prompt-card');
    expect(prompt).not.toBeNull();
    expect(prompt?.closest('.is-session-hydrating')).not.toBeNull();
    flushFrame(frames);
    frames.flush();
    flushSolid();
    expect(prompt?.closest('.is-session-hydrating')).toBeNull();
    flushSolid();
    expect(container?.querySelector('.chat-messages-loading')).toBeNull();
    expect(container?.querySelectorAll('.question-prompt-card')).toHaveLength(1);
    frames.restore();
    flushSolid();
  });

  it('replaces an unlinked pending question tool with its standalone survey', async () => {
    setSessions([session('session-1')]);
    flushSolid();
    openSession([
      { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Review this')] },
      {
        info: assistantMessage('message-1'),
        parts: [{ ...toolPart('tool-1'), tool: 'question' }],
      },
    ]);
    mountList();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.tool-invocation-header')).not.toBeNull();

    setState(
      storePath('questions', [
        {
          id: 'question-1',
          sessionID: 'session-1',
          questions: [{ question: 'Choose one', header: 'Survey', options: [] }],
        },
      ])
    );
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.tool-invocation-header')).toBeNull();
    expect(container?.querySelectorAll('.question-prompt-card')).toHaveLength(1);
    expect(container?.querySelector('[data-msg-id="message-1"] .question-prompt-card')).toBeNull();

    setState(storePath('questions', []));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.question-prompt-card')).toBeNull();
    expect(container?.querySelector('.tool-invocation-header')).not.toBeNull();
  });

  it.each([false, true])(
    'reveals a retained question when loading ends without content, linked=%s',
    async (linked) => {
      const question: QuestionRequest = {
        id: 'question-1',
        sessionID: 'session-1',
        questions: [{ question: 'Choose one', header: 'Survey', options: [] }],
      };
      if (linked) question.tool = { messageID: 'message-1', callID: 'call-1' };
      setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
      flushSolid();
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setState(storePath('questions', [question]));
      flushSolid();
      setState(storePath('messagesLoading', true));
      flushSolid();
      replaceMessages([]);
      flushSolid();

      mountList();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('.question-prompt-card')).toBeNull();

      setState(storePath('messagesLoading', false));
      flushSolid();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('.chat-messages-loading')).toBeNull();
      expect(container?.querySelectorAll('.question-prompt-card')).toHaveLength(1);
      expect(state.questions.map((request) => request.id)).toEqual([question.id]);
    }
  );

  it('waits to render a linked permission until its message finishes loading', async () => {
    loadSessionWithLinkedPermission();
    replaceMessages([]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.chat-messages-loading')).not.toBeNull();
    expect(container?.querySelector('.permission-prompt')).toBeNull();

    replaceMessages([
      {
        info: assistantMessage('message-1'),
        parts: [
          toolPart('tool-1'),
          {
            ...toolPart('tool-2', 'message-1', 'call-2'),
            state: {
              status: 'completed',
              input: { command: 'git status' },
              output: '',
              title: 'git status',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
        ],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[data-msg-id="message-1"]')).not.toBeNull();
    expect(container?.querySelector('.permission-prompt')).toBeNull();

    setState(storePath('messagesLoading', false));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const messageRow = container?.querySelector('[data-msg-id="message-1"]');
    const activitySummary = messageRow?.querySelector('.assistant-activity-summary');
    const waitingTool = messageRow
      ?.querySelector('.tool-call-wait-icon')
      ?.closest('.tool-invocation-header');
    flushSolid();
    const permissionPrompt = messageRow?.querySelector('.permission-prompt');
    expect(permissionPrompt).not.toBeNull();
    expect(activitySummary).not.toBeNull();
    expect(waitingTool).not.toBeNull();
    expect(
      (activitySummary?.compareDocumentPosition(waitingTool!) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      (activitySummary?.compareDocumentPosition(permissionPrompt!) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(messageRow?.querySelectorAll('.permission-prompt')).toHaveLength(1);
    expect(container?.querySelectorAll('.permission-prompt')).toHaveLength(1);
  });

  it('waits for restored permissions before performing the initial bottom scroll', async () => {
    const animationFrames = installQueuedAnimationFrameMocks();
    flushSolid();
    loadSessionWithLinkedPermission();
    replaceMessages([
      {
        info: assistantMessage('message-1'),
        parts: [toolPart('tool-1')],
      },
    ]);
    flushSolid();

    const list: HTMLDivElement | null = mountList();
    let scrollTopValue = 0;
    let scrollWrites = 0;
    defineLayoutMetrics(list!, { clientHeight: 400 }, { scrollHeight: () => 1200 });
    Object.defineProperty(list!, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value: number) => {
        scrollTopValue = value;
        scrollWrites += 1;
      },
    });

    await Promise.resolve();
    flushFrame(animationFrames);

    expect(container?.querySelector('.permission-prompt')).toBeNull();
    expect(list?.classList).toContain('is-session-hydrating');
    expect(scrollWrites).toBe(0);

    setState(storePath('messagesLoading', false));
    flushSolid();
    await Promise.resolve();
    flushFrame(animationFrames);

    expect(container?.querySelector('.permission-prompt')).not.toBeNull();
    expect(list?.classList).not.toContain('is-session-hydrating');
    expect(scrollTopValue).toBe(800);
    expect(scrollWrites).toBeGreaterThan(0);
    animationFrames.restore();
    flushSolid();
  });

  it('reveals a retained permission when message loading ends without content', async () => {
    loadSessionWithLinkedPermission();
    replaceMessages([]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.permission-prompt')).toBeNull();

    setState(storePath('messagesLoading', false));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.permission-prompt')).toHaveLength(1);
  });

  describe('edits that would merge into another card while waiting for permission', () => {
    const outside = '/outside/notes.md';

    function editPart(
      id: string,
      messageID: string,
      status: 'running' | 'completed',
      filePath = outside
    ): ToolPart {
      const input = { filePath, oldString: 'before', newString: 'after' };
      return {
        ...toolPart(id, messageID, `call-${id}`),
        tool: 'edit',
        state:
          status === 'running'
            ? { status, input, time: { start: 1 } }
            : {
                status,
                input,
                output: 'Edited',
                title: filePath,
                metadata: {},
                time: { start: 1, end: 2 },
              },
      };
    }

    function permissionFor(
      part: ToolPart,
      type: 'external_directory' | 'edit',
      created = 1
    ): Permission {
      return {
        id: `${type}-${part.id}`,
        type,
        sessionID: 'session-1',
        messageID: part.messageID,
        callID: part.callID,
        title: `${type} ${outside}`,
        metadata: {},
        time: { created },
      };
    }

    async function settle() {
      flushSolid();
      await Promise.resolve();
      flushSolid();
    }

    const prompts = () => container!.querySelectorAll('.permission-prompt');

    it.each([
      ['the same file', outside],
      ['another file', '/outside/other.md'],
    ])('shows the prompt when the previous step edited %s', async (_label, previousFile) => {
      const waiting = editPart('edit-2', 'assistant-2', 'running');
      openBusySession([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the notes')] },
        {
          info: assistantMessage('assistant-1', { parentID: 'user-1' }),
          parts: [editPart('edit-1', 'assistant-1', 'completed', previousFile)],
        },
        { info: assistantMessage('assistant-2', { parentID: 'user-1' }), parts: [waiting] },
      ]);
      mountList();
      await settle();

      // An edit outside the workspace asks for the folder, then for the edit itself.
      for (const type of ['external_directory', 'edit'] as const) {
        setState(storePath('permissions', [permissionFor(waiting, type)]));
        await settle();
        expect(prompts()).toHaveLength(1);
        expect(prompts()[0]!.textContent).toContain(type);
      }

      setState(storePath('permissions', []));
      await settle();
      expect(prompts()).toHaveLength(0);
    });

    it('keeps the prompt when the waiting edit arrives after its permission', async () => {
      const waiting = editPart('edit-2', 'assistant-2', 'running');
      openBusySession([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the notes')] },
        {
          info: assistantMessage('assistant-1', { parentID: 'user-1' }),
          parts: [editPart('edit-1', 'assistant-1', 'completed')],
        },
        { info: assistantMessage('assistant-2', { parentID: 'user-1' }), parts: [] },
      ]);
      mountList();
      setState(storePath('permissions', [permissionFor(waiting, 'external_directory')]));
      await settle();
      expect(prompts()).toHaveLength(1);

      // The call can be published before its input, which is when it starts to merge.
      upsertPart({ ...waiting, state: { status: 'pending', input: {}, raw: '' } });
      await settle();
      expect(prompts()).toHaveLength(1);

      upsertPart(waiting);
      await settle();
      expect(prompts()).toHaveLength(1);
    });

    it('shows each prompt when parallel edits to one file wait in the same message', async () => {
      const first = editPart('edit-1', 'assistant-1', 'running');
      const second = editPart('edit-2', 'assistant-1', 'running');
      openBusySession([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the notes')] },
        { info: assistantMessage('assistant-1', { parentID: 'user-1' }), parts: [first, second] },
      ]);
      mountList();
      for (const part of [first, second]) {
        setState(storePath('permissions', [permissionFor(part, 'edit')]));
        await settle();
        expect(prompts()).toHaveLength(1);
      }
    });

    it.each([
      ['separates the edits', '', 'Next edit'],
      ['is a hidden workspace marker', '[Working', ' directory: /workspace]'],
    ])('shows one prompt while streamed text %s', async (_label, stored, delta) => {
      const first = editPart('edit-1', 'assistant-1', 'running');
      const info = assistantMessage('assistant-1', { parentID: 'user-1', time: { created: 2 } });
      openBusySession([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the notes')] },
        { info, parts: [first] },
      ]);
      mountList();
      setState(storePath('permissions', [permissionFor(first, 'edit')]));
      await settle();
      expect(prompts()).toHaveLength(1);

      // The delta is displayed before it reaches the stored part.
      upsertPart({ ...textPart('between', stored), messageID: info.id });
      applyMessagePartDelta(info.id, 'between', delta, info.sessionID);
      await settle();
      await vi.advanceTimersByTimeAsync(100);
      expect(state.messages.at(-1)?.parts[1]).toMatchObject({ text: stored });
      upsertPart(editPart('edit-2', 'assistant-1', 'running'));
      await settle();
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(prompts()).toHaveLength(1);

      finishMessageStreaming(info.id);
      await settle();
      expect(prompts()).toHaveLength(1);
    });
  });

  it('shows a retry action in the history banner when loading earlier messages failed', async () => {
    setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
    flushSolid();
    openSession([{ info: assistantMessage('message-1', { time: { created: 1 } }), parts: [] }]);
    setSessionHistoryCursor('session-1', 'cursor-1');
    flushSolid();
    markSessionHistoryLoadFailed('session-1', true);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const banner = container?.querySelector('.message-history-banner.is-error');
    expect(banner?.textContent).toContain("Couldn't load earlier messages");
    expect(banner?.getAttribute('aria-hidden')).toBeNull();
    expect(banner?.querySelector('.message-history-banner-retry')).not.toBeNull();
  });

  it('keeps the decorative wave banner when earlier history loads normally', async () => {
    setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
    flushSolid();
    openSession([{ info: assistantMessage('message-1', { time: { created: 1 } }), parts: [] }]);
    setSessionHistoryCursor('session-1', 'cursor-1');
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const banner = container?.querySelector('.message-history-banner');
    expect(banner?.classList.contains('is-error')).toBe(false);
    expect(banner?.getAttribute('aria-hidden')).toBe('true');
    expect(container?.querySelector('.message-history-banner-retry')).toBeNull();
  });
});

describe('MessageList compact activity', () => {
  it('classifies render-empty assistant messages as zero-height virtual rows', () => {
    const ownerPart = toolPart('command-1', 'assistant-owner', 'call-command-1');
    const followerParts = [
      toolPart('read-1', 'assistant-follower-1', 'call-read-1'),
      toolPart('command-2', 'assistant-follower-2', 'call-command-2'),
      toolPart('read-2', 'assistant-follower-3', 'call-read-2'),
    ];
    const messages: MessageEntry[] = [
      { info: assistantMessage('assistant-owner'), parts: [ownerPart] },
      ...followerParts.map((part) => ({
        info: assistantMessage(part.messageID),
        parts: [part],
      })),
      {
        info: assistantMessage('assistant-result'),
        parts: [{ ...textPart('result-1', 'Finished.'), messageID: 'assistant-result' }],
      },
    ];
    const hiddenTodo = toolPart('todo-1', 'assistant-hidden-todo', 'call-todo-1');
    hiddenTodo.tool = 'todowrite';
    messages.splice(4, 0, {
      info: assistantMessage('assistant-hidden-todo'),
      parts: [hiddenTodo],
    });
    const group: AssistantActivityGroupInfo = {
      key: 'activity-group-1',
      ownerMessageId: 'assistant-owner',
      ownerPartId: ownerPart.id,
      parts: [ownerPart, ...followerParts],
    };
    const groups = new Map(
      messages.slice(0, 4).map((message) => [message.info.id, [group]] as const)
    );

    expect([...getRenderEmptyMessageIds(messages, groups, () => false)]).toEqual([
      'assistant-follower-1',
      'assistant-follower-2',
      'assistant-follower-3',
      'assistant-hidden-todo',
    ]);
    expect([...getRenderEmptyMessageIds(messages, groups, () => true)]).toEqual([
      'assistant-hidden-todo',
    ]);
  });

  it('classifies empty user and aborted assistant rows as semantic zeroes', () => {
    const messages: MessageEntry[] = [
      { info: userMessage('empty-user'), parts: [] },
      {
        info: assistantMessage('aborted-assistant', {
          error: { name: 'aborted', data: { message: 'Aborted' } },
        }),
        parts: [],
      },
      {
        info: userMessage('omitted-diff-user'),
        parts: [],
      },
    ];
    if (messages[2]?.info.role === 'user') {
      messages[2].info.summary = { diffs: [], diffsOmitted: true };
    }

    expect([...getRenderEmptyMessageIds(messages, new Map(), () => false)]).toEqual([
      'empty-user',
      'aborted-assistant',
    ]);
  });

  it.each([
    { auto: true, status: undefined, empty: true },
    { auto: true, status: 'completed', empty: true },
    { auto: true, status: 'running', empty: true },
    { auto: true, status: 'failed', empty: false },
    { auto: false, status: 'completed', empty: false },
    { auto: false, status: 'running', empty: false },
    { auto: false, status: 'failed', empty: false },
  ] as const)(
    'accounts for compaction height for both roles with auto=$auto status=$status',
    ({ auto, status, empty }) => {
      const messages: MessageEntry[] = [
        userMessage('compact-user'),
        assistantMessage('compact-assistant'),
      ].map((info) => ({
        info,
        parts: [
          {
            id: `part-${info.id}`,
            messageID: info.id,
            sessionID: info.sessionID,
            type: 'compaction',
            auto,
            status,
          },
        ],
      }));

      expect([...getRenderEmptyMessageIds(messages, new Map(), () => false)]).toEqual(
        empty ? ['compact-user', 'compact-assistant'] : []
      );
    }
  );

  it('derives bordered adjacency from collapsed file-edit rows', async () => {
    const firstEdit = toolPart('edit-1', 'assistant-1', 'call-edit-1');
    firstEdit.tool = 'edit';
    firstEdit.state = {
      status: 'completed',
      input: { file_path: 'src/app.ts' },
      output: 'Edited src/app.ts',
      title: 'Edit src/app.ts',
      metadata: { additions: 1, deletions: 1 },
      time: { start: 1, end: 2 },
    };
    const duplicateEdit: ToolPart = {
      ...firstEdit,
      id: 'edit-2',
      messageID: 'assistant-2',
      callID: 'call-edit-2',
    };
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the file')] },
      {
        info: assistantMessage('assistant-1', {
          parentID: 'user-1',
          time: { created: 1 },
        }),
        parts: [firstEdit],
      },
      {
        info: assistantMessage('assistant-2', {
          parentID: 'user-1',
          time: { created: 2 },
        }),
        parts: [
          duplicateEdit,
          { ...textPart('result-1', 'The edit is complete.'), messageID: 'assistant-2' },
        ],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    const firstRow = container?.querySelector('[data-msg-id="assistant-1"]');
    const secondRow = container?.querySelector('[data-msg-id="assistant-2"]');
    expect(firstRow?.querySelector('.file-change-card')).not.toBeNull();
    expect(secondRow?.querySelector('.file-change-card')).toBeNull();
    expect(secondRow?.classList).not.toContain('interactive-item-follows-bordered-block');
  });

  it('marks an assistant response that follows a visible user request', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setShowThinkingPreference(true);
    flushSolid();
    replaceMessages([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Research this')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [
          {
            ...reasoningPart('reasoning-1', 'Thinking through the request'),
            messageID: 'assistant-1',
          },
        ],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const assistantRow = container?.querySelector('[data-msg-id="assistant-1"]');
    expect(assistantRow?.classList).toContain('interactive-response-follows-request');
  });

  it('does not classify projected streaming text after Explored as render-empty', async () => {
    const read = completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 1, end: 2 });
    const streamedText: TextPart = {
      id: 'text-2',
      sessionID: 'session-1',
      messageID: 'assistant-2',
      type: 'text',
      text: '',
    };
    openSession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Inspect the code')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [read],
      },
      {
        info: assistantMessage('assistant-2', { parentID: 'user-1' }),
        parts: [streamedText],
      },
    ]);
    (() => {
      setState(storePath('streamingPartId', streamedText.id));
      setState(storePath('streamingText', 'I found the relevant implementation.'));
    })();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file'
    );
    expect(container?.textContent).toContain('I found the relevant implementation.');
    expect(container?.querySelector('[data-msg-id="assistant-2"]')?.classList).not.toContain(
      'interactive-item-render-empty'
    );

    (() => {
      upsertPart({ ...streamedText, text: 'I found the relevant implementation.' });
      setState(storePath('streamingPartId', null));
      setState(storePath('streamingText', ''));
    })();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[data-msg-id="assistant-2"]')?.classList).not.toContain(
      'interactive-item-render-empty'
    );
  });

  it('uses one disclosure for activity across primary assistant messages', async () => {
    const command = toolPart('command-1', 'assistant-1', 'call-command-1');
    command.state = {
      status: 'completed',
      input: { command: 'npm test' },
      output: 'passed',
      title: 'npm test',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    const thought: Part = {
      id: 'reasoning-1',
      sessionID: 'session-1',
      messageID: 'assistant-2',
      type: 'reasoning',
      text: 'Verifying results',
      time: { start: 3, end: 4 },
    };
    openSession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run the checks')] },
      { info: assistantMessage('assistant-1', { parentID: 'user-1' }), parts: [command] },
      { info: assistantMessage('assistant-2', { parentID: 'user-1' }), parts: [thought] },
      {
        info: assistantMessage('assistant-3', { parentID: 'user-1' }),
        parts: [
          {
            ...textPart('result-1', 'All checks passed.'),
            messageID: 'assistant-3',
          },
        ],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    const summaries = container?.querySelectorAll<HTMLButtonElement>('.assistant-activity-summary');
    expect(summaries).toHaveLength(1);
    expect(summaries?.[0]?.textContent).toContain('Explored: 1 thought, 1 command');
    expect(container?.querySelectorAll('.assistant-activity-details')).toHaveLength(0);
    expect(container?.querySelector('[data-msg-id="assistant-2"]')?.classList).toContain(
      'interactive-item-render-empty'
    );

    summaries?.[0]?.click();
    flushSolid();

    expect(summaries?.[0]?.getAttribute('aria-expanded')).toBe('true');
    expect(container?.querySelectorAll('.assistant-activity-details')).toHaveLength(2);
    expect(container?.textContent).toContain('All checks passed.');
  });

  it('shows running activity inline before moving it into Explored', async () => {
    const read = completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 0, end: 1 });
    const search = toolPart('search-1', 'assistant-1', 'call-search-1');
    search.tool = 'grep';
    search.state = {
      status: 'running',
      input: { pattern: 'activity' },
      title: 'Searching',
      time: { start: 1 },
    };
    const user = { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Search the code')] };
    const info = assistantMessage('assistant-1', { parentID: 'user-1' });
    openBusySession([user, { info, parts: [read, search] }]);

    mountList();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file'
    );
    expect(container?.querySelector('[data-activity-part-id="search-1"]')).not.toBeNull();
    replaceMessages([
      user,
      {
        info,
        parts: [
          read,
          {
            ...search,
            state: {
              status: 'completed',
              input: { pattern: 'activity' },
              output: 'Found matches',
              title: 'Searching',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
        ],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file'
    );
    expect(
      container?.querySelector('[data-activity-part-id="search-1"].is-completed')
    ).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1_999);
    flushSolid();
    expect(
      container?.querySelector('[data-activity-part-id="search-1"].is-completed')
    ).not.toBeNull();
    expect(container?.querySelector('[data-activity-part-id="search-1"].is-exiting')).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="search-1"]')).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file, 1 search'
    );

    await vi.advanceTimersByTimeAsync(420);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="search-1"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    flushSolid();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file, 1 search'
    );
    expect(container?.querySelector('[data-activity-part-id="search-1"]')).toBeNull();
  });

  it('disconnects the reasoning exit summary observer on unmount', async () => {
    const animationFrames = installQueuedAnimationFrameMocks();
    flushSolid();
    const observers: MutationObserver[] = [];
    vi.spyOn(globalThis, 'MutationObserver').mockImplementation(function TestMutationObserver() {
      const observer = fixture<MutationObserver>({
        disconnect: vi.fn(),
        observe: vi.fn(),
        takeRecords: () => [],
      });
      observers.push(observer);
      return observer;
    });
    mockElementRects((element) => {
      return new DOMRect(0, 0, 500, element.dataset.activityPartId ? 24 : 0);
    });

    const read = completedReadPart('read-teardown', 'assistant-teardown', 'call-read-teardown', {
      start: 0,
      end: 1,
    });
    const thought: Part = {
      id: 'reasoning-teardown',
      messageID: 'assistant-teardown',
      sessionID: 'session-1',
      type: 'reasoning',
      text: 'Checking the code.',
      time: { start: 1 },
    };
    const user = {
      info: userMessage('user-teardown'),
      parts: [textPart('prompt-teardown', 'Search the code')],
    };
    const info = assistantMessage('assistant-teardown', { parentID: 'user-teardown' });
    openBusySession([user, { info, parts: [read, thought] }]);

    mountList();
    // Exit anchoring is only needed when collapsing activity can clamp a scrolled viewport.
    const list = container!.querySelector<HTMLElement>('.interactive-list')!;
    Object.defineProperties(list, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 600 },
    });
    list.scrollTop = 200;
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    replaceMessages([
      user,
      {
        info,
        parts: [
          read,
          {
            ...thought,
            time: { start: 1, end: 2 },
          },
        ],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(2_000);
    flushSolid();

    const track = container?.querySelector('.interactive-list-track');
    const activityObserver = observers.find((observer) =>
      vi.mocked(observer.observe).mock.calls.some(([target]) => target === track)
    );
    expect(activityObserver).toBeDefined();
    expect(activityObserver?.disconnect).not.toHaveBeenCalled();

    cleanup!();
    flushSolid();
    cleanup = undefined;
    expect(activityObserver?.disconnect).toHaveBeenCalledOnce();
    animationFrames.restore();
    flushSolid();
  });

  it('keeps running activity outside an expanded Explored group', async () => {
    const completed = toolPart('command-completed', 'assistant-1', 'call-command-completed');
    completed.state = {
      status: 'completed',
      input: { command: 'npm run lint' },
      output: 'passed',
      title: 'npm run lint',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    const running = toolPart('command-running', 'assistant-2', 'call-command-running');
    running.state = {
      status: 'running',
      input: { command: 'npm run test' },
      title: 'npm run test',
      time: { start: 3 },
    };
    const user = { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run checks')] };
    const first = {
      info: assistantMessage('assistant-1', { parentID: 'user-1' }),
      parts: [completed],
    };
    const second = {
      info: assistantMessage('assistant-2', { parentID: 'user-1', time: { created: 3 } }),
      parts: [running],
    };
    openBusySession([user, first]);

    mountList();
    await Promise.resolve();
    flushSolid();

    const summary = container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');
    summary?.click();
    flushSolid();
    expect(summary?.getAttribute('aria-expanded')).toBe('true');
    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(1);

    replaceMessages([user, first, second]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(1);
    expect(container?.querySelector('.assistant-active-activity-tray')).toBeNull();
    expect(summary?.textContent).toContain('Explored: 1 command');
    expect(container?.querySelector('[data-msg-id="assistant-2"]')?.classList).toContain(
      'interactive-item-render-empty'
    );

    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(1);
    expect(container?.querySelector('.assistant-active-activity-tray')).not.toBeNull();
    expect(
      container
        ?.querySelector('[data-activity-part-id="command-running"]')
        ?.closest('.assistant-activity-details')
    ).toBeNull();
    flushSolid();
    expect(container?.querySelector('[data-msg-id="assistant-2"]')?.classList).not.toContain(
      'interactive-item-render-empty'
    );
  });

  it('groups completed activity immediately when response text is available', async () => {
    const search = toolPart('search-streaming', 'assistant-1', 'call-search-streaming');
    search.tool = 'grep';
    search.state = {
      status: 'running',
      input: { pattern: 'activity' },
      title: 'Searching',
      time: { start: 1 },
    };
    const completedSearch: ToolPart = {
      ...search,
      state: {
        status: 'completed',
        input: { pattern: 'activity' },
        output: 'Found matches',
        title: 'Searching',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const response = {
      ...textPart('response-streaming', 'Streaming response'),
      messageID: 'assistant-1',
    };
    const user = { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Search the code')] };
    const info = assistantMessage('assistant-1', { parentID: 'user-1' });
    openBusySession([user, { info, parts: [search] }]);

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="search-streaming"]')).not.toBeNull();

    (() => {
      replaceMessages([user, { info, parts: [completedSearch, response] }]);
      setState(storePath('streamingPartId', response.id));
      setState(storePath('streamingText', 'Streaming response'));
    })();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[data-activity-part-id="search-streaming"]')).toBeNull();
    expect(container?.textContent).not.toContain('Streaming response');
    await vi.advanceTimersByTimeAsync(32);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="search-streaming"]')).toBeNull();
    expect(container?.textContent).toContain('Streaming response');
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 search'
    );
  });

  it('keeps active activity outside Explored while response text streams', async () => {
    const read = completedReadPart('read-before-stream', 'assistant-1', 'call-read-before-stream', {
      start: 0,
      end: 1,
    });
    const running = toolPart('search-before-stream', 'assistant-1', 'call-search-before-stream');
    running.tool = 'grep';
    running.state = {
      status: 'running',
      input: { pattern: 'activity' },
      title: 'Searching',
      time: { start: 1 },
    };
    const laterRunning = toolPart(
      'command-after-stream',
      'assistant-3',
      'call-command-after-stream'
    );
    laterRunning.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      time: { start: 2 },
    };
    // SAFETY: The fixture provides the TextPart fields read by this statement.
    const response: TextPart = {
      ...(textPart('response-streaming', '') as TextPart),
      messageID: 'assistant-2',
    };
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    flushSolid();
    replaceMessages([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Search the code')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [read, running],
      },
      {
        info: assistantMessage('assistant-2', { parentID: 'user-1' }),
        parts: [response],
      },
      {
        info: assistantMessage('assistant-3', { parentID: 'user-1' }),
        parts: [laterRunning],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    const runningSearch = container?.querySelector(
      '[data-activity-part-id="search-before-stream"]'
    );
    expect(runningSearch).not.toBeNull();
    expect(runningSearch?.closest('.assistant-activity-details')).toBeNull();
    flushSolid();

    (() => {
      setState(storePath('streamingPartId', response.id));
      setState(storePath('streamingText', 'I found the relevant implementation.'));
    })();
    await vi.advanceTimersByTimeAsync(300);
    flushSolid();

    expect(
      container?.querySelector('[data-activity-part-id="search-before-stream"]')
    ).not.toBeNull();
    expect(
      container?.querySelector('[data-activity-part-id="command-after-stream"]')
    ).not.toBeNull();
    expect(container?.querySelectorAll('.assistant-active-activity-item')).toHaveLength(2);
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file'
    );
    expect(container?.textContent).toContain('I found the relevant implementation.');

    const explored = [
      ...container!.querySelectorAll<HTMLButtonElement>('.assistant-activity-summary'),
    ].find((summary) => summary.textContent?.includes('Explored: 1 file'));
    expect(explored).toBeDefined();
    explored?.click();
    flushSolid();

    expect(container?.querySelector('.assistant-activity-details')?.textContent).not.toContain(
      'Search: activity'
    );
    expect(
      container
        ?.querySelector('[data-activity-part-id="search-before-stream"]')
        ?.closest('.assistant-activity-details')
    ).toBeNull();
    flushSolid();

    (() => {
      upsertPart({ ...response, text: 'I found the relevant implementation.' });
      setState(storePath('streamingPartId', null));
      setState(storePath('streamingText', ''));
    })();
    await Promise.resolve();
    flushSolid();

    expect(
      container?.querySelector('[data-activity-part-id="search-before-stream"]')
    ).not.toBeNull();

    upsertPart({
      ...running,
      state: {
        status: 'completed',
        input: { pattern: 'activity' },
        output: 'Found matches',
        title: 'Searching',
        metadata: {},
        time: { start: 1, end: 1_001 },
      },
    });
    flushSolid();
    await vi.advanceTimersByTimeAsync(300);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="search-before-stream"]')).toBeNull();
    expect(
      container?.querySelector('[data-activity-part-id="command-after-stream"]')
    ).not.toBeNull();
  });

  it('keeps an active patch outside expanded Explored before its identity arrives', async () => {
    const search = toolPart('search-before-patch', 'assistant-1', 'call-search-before-patch');
    search.tool = 'grep';
    search.state = {
      status: 'completed',
      input: { pattern: 'contextFile' },
      output: 'Found matches',
      title: 'Searching',
      metadata: {},
      time: { start: 0, end: 1 },
    };
    const thought: Part = {
      id: 'thought-before-patch',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'reasoning',
      text: 'Applying patch tests',
      time: { start: 1, end: 2 },
    };
    const patch = toolPart('patch-running', 'assistant-1', 'call-patch-running');
    patch.tool = 'tool';
    patch.state = {
      status: 'running',
      input: {
        patchText: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch',
      },
      title: 'apply_patch',
      time: { start: 2 },
    };
    // SAFETY: The fixture provides the TextPart fields read by this test.
    const response: TextPart = {
      ...(textPart('response-after-patch', '') as TextPart),
      messageID: 'assistant-2',
    };
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    flushSolid();
    replaceMessages([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Update the file')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [search, thought, patch],
      },
      {
        info: assistantMessage('assistant-2', { parentID: 'user-1' }),
        parts: [response],
      },
    ]);
    flushSolid();

    mountList();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    (() => {
      setState(storePath('streamingPartId', response.id));
      setState(storePath('streamingText', 'Applying the requested change.'));
    })();
    await Promise.resolve();
    flushSolid();

    const patchTitle = [...container!.querySelectorAll<HTMLElement>('.tool-invocation-title')].find(
      (element) => element.textContent === 'apply_patch'
    );
    expect(patchTitle).toBeDefined();
    expect(patchTitle?.closest('.assistant-activity-details')).toBeNull();
    flushSolid();
    expect(
      patchTitle?.closest('.chat-tool-invocation-part')?.querySelector('.tool-status-running')
    ).not.toBeNull();
    flushSolid();
    const explored = container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');
    expect(explored?.textContent).toContain('Explored: 1 thought, 1 search');
    explored?.click();
    flushSolid();
    expect(patchTitle?.closest('.assistant-activity-details')).toBeNull();
    flushSolid();
    expect(container?.querySelector('.assistant-activity-details')?.textContent).not.toContain(
      'apply_patch'
    );

    upsertPart({
      ...patch,
      tool: 'functions.apply_patch',
      state: { ...patch.state, title: 'apply_patch' },
    });
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const storedPatch = state.messages
      .flatMap((message) => message.parts)
      .find((part) => part.id === patch.id);
    expect(storedPatch).toMatchObject({
      tool: 'functions.apply_patch',
      state: { status: 'running' },
    });
    const identifiedPatch = container?.querySelector<HTMLElement>('.file-change-card');
    expect(identifiedPatch).not.toBeNull();
    expect(identifiedPatch?.closest('.assistant-activity-details')).toBeNull();
    flushSolid();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).not.toContain(
      'tool call'
    );
    expect(container?.querySelector('.assistant-activity-details')?.textContent).not.toContain(
      'apply_patch'
    );
  });

  it('keeps active activity visible behind streamed reasoning', async () => {
    const running = toolPart(
      'search-before-reasoning',
      'assistant-1',
      'call-search-before-reasoning'
    );
    running.tool = 'grep';
    running.state = {
      status: 'running',
      input: { pattern: 'activity' },
      title: 'Searching',
      time: { start: 1 },
    };
    const reasoning: Part = {
      id: 'reasoning-streaming',
      sessionID: 'session-1',
      messageID: 'assistant-2',
      type: 'reasoning',
      text: '',
      time: { start: 2 },
    };
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Search the code')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [running],
      },
      {
        info: assistantMessage('assistant-2', { parentID: 'user-1' }),
        parts: [reasoning],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();

    (() => {
      setState(storePath('streamingPartId', reasoning.id));
      setState(storePath('streamingText', 'Considering the relevant implementation.'));
    })();
    await Promise.resolve();
    flushSolid();

    expect(
      container?.querySelector('[data-activity-part-id="search-before-reasoning"]')
    ).not.toBeNull();
  });

  it('retains activity while it joins a group owned by an earlier message', async () => {
    const completed = toolPart('command-completed', 'assistant-1', 'call-command-completed');
    completed.state = {
      status: 'completed',
      input: { command: 'npm run lint' },
      output: 'passed',
      title: 'npm run lint',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    const running = toolPart('command-running', 'assistant-2', 'call-command-running');
    running.state = {
      status: 'running',
      input: { command: 'npm run test' },
      title: 'npm run test',
      time: { start: 3 },
    };
    const completedRunning: ToolPart = {
      ...running,
      state: {
        status: 'completed',
        input: { command: 'npm run test' },
        output: 'passed',
        title: 'npm run test',
        metadata: {},
        time: { start: 3, end: 4 },
      },
    };
    const user = { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run checks')] };
    const first = {
      info: assistantMessage('assistant-1', { parentID: 'user-1' }),
      parts: [completed],
    };
    const secondInfo = assistantMessage('assistant-2', {
      parentID: 'user-1',
      time: { created: 3 },
    });
    const response = {
      info: assistantMessage('assistant-3', { parentID: 'user-1' }),
      parts: [{ ...textPart('response-1', 'Checks passed.'), messageID: 'assistant-3' }],
    };
    openBusySession([user, first, { info: secondInfo, parts: [running] }]);

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="command-running"]')).not.toBeNull();

    replaceMessages([user, first, { info: secondInfo, parts: [completedRunning] }]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const followerRow = container?.querySelector('[data-msg-id="assistant-2"]');
    expect(
      followerRow?.querySelector('[data-activity-part-id="command-running"].is-completed')
    ).not.toBeNull();
    expect(followerRow?.classList).not.toContain('interactive-item-render-empty');

    await vi.advanceTimersByTimeAsync(2_000);
    flushSolid();
    expect(followerRow?.querySelector('[data-activity-part-id="command-running"]')).toBeNull();
    expect(followerRow?.classList).toContain('interactive-item-render-empty');

    await vi.advanceTimersByTimeAsync(420);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="command-running"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="command-running"]')).toBeNull();
    expect(followerRow?.classList).toContain('interactive-item-render-empty');
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 2 commands'
    );
    replaceMessages([user, first, { info: secondInfo, parts: [completedRunning] }, response]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(32);
    flushSolid();
    expect(container?.textContent).toContain('Checks passed.');
  });

  it('previews tools that complete inside the collection interval before grouping them', async () => {
    const read = completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 0, end: 1 });
    const command = toolPart('command-fast', 'assistant-1', 'call-command-fast');
    command.state = {
      status: 'running',
      input: { command: 'npm run lint' },
      title: 'npm run lint',
      time: { start: 2 },
    };
    const completedCommand: ToolPart = {
      ...command,
      state: {
        status: 'completed',
        input: { command: 'npm run lint' },
        output: 'passed',
        title: 'npm run lint',
        metadata: {},
        time: { start: 2, end: 3 },
      },
    };
    const user = { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run checks')] };
    const info = assistantMessage('assistant-1', {
      parentID: 'user-1',
      time: { created: 1 },
    });
    openBusySession([user, { info, parts: [read] }]);

    mountList();
    await Promise.resolve();
    flushSolid();
    replaceMessages([user, { info, parts: [read, command] }]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(40);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="command-fast"]')).toBeNull();

    replaceMessages([user, { info, parts: [read, completedCommand] }]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(400);
    flushSolid();

    expect(container?.querySelector('[data-activity-part-id="command-fast"]')).not.toBeNull();
    expect(
      container?.querySelector('[data-activity-part-id="command-fast"] .tool-status-running')
    ).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="command-fast"]')).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file, 1 command'
    );
  });

  it('keeps a delayed trailing tool row collapsed below visible reasoning', async () => {
    const user = { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Investigate')] };
    const thought = {
      ...reasoningPart('reasoning-1', '**Ruminating**\n\nInspecting the layout.'),
      messageID: 'assistant-1',
    };
    const running = toolPart('command-1', 'assistant-2', 'call-command-1');
    running.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      time: { start: 2 },
    };
    const reasoningMessage = {
      info: assistantMessage('assistant-1', { parentID: 'user-1' }),
      parts: [thought],
    };
    const toolMessage = {
      info: assistantMessage('assistant-2', { parentID: 'user-1' }),
      parts: [running],
    };
    openBusySession([user, reasoningMessage]);

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    expect(container?.textContent).toContain('Ruminating');

    replaceMessages([user, reasoningMessage, toolMessage]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const toolRow = () => container?.querySelector('[data-msg-id="assistant-2"]');
    expect(toolRow()?.classList).toContain('interactive-item-render-empty');
    expect(toolRow()?.classList).not.toContain('measured-entrance-active');
    expect(container?.querySelector('[data-activity-part-id="command-1"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(99);
    flushSolid();
    expect(toolRow()?.classList).toContain('interactive-item-render-empty');

    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(toolRow()?.classList).toContain('interactive-item-render-empty');
    expect(container?.querySelector('[data-activity-part-id="command-1"]')).toBeNull();
    if (thought.type !== 'reasoning') throw new Error('Expected reasoning fixture');
    upsertPart({ ...thought, time: { ...thought.time, end: 600 } });
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect(toolRow()?.classList).not.toContain('interactive-item-render-empty');
    expect(container?.querySelector('[data-activity-part-id="command-1"]')).not.toBeNull();
  });

  it('keeps stale running tools in completed history compact while the latest turn works', async () => {
    const staleCommand = toolPart('command-stale', 'assistant-1', 'call-command-stale');
    staleCommand.state = {
      status: 'running',
      input: { command: 'npm run old-check' },
      title: 'npm run old-check',
      time: { start: 1 },
    };
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run the old check')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [staleCommand],
      },
      { info: userMessage('user-2'), parts: [textPart('prompt-2', 'Continue working')] },
      {
        info: assistantMessage('assistant-2', {
          parentID: 'user-2',
          time: { created: 3 },
        }),
        parts: [{ ...textPart('response-2', 'Working on it.'), messageID: 'assistant-2' }],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();

    expect(container?.querySelector('[data-activity-part-id="command-stale"]')).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 command'
    );
    expect(container?.textContent).toContain('Working on it.');
  });

  it('renders Explored before earlier parallel activity becomes visible', async () => {
    const running = toolPart('command-running', 'assistant-1', 'call-command-running');
    running.state = {
      status: 'running',
      input: { command: 'npm run test:e2e' },
      title: 'npm run test:e2e',
      time: { start: 1 },
    };
    const completed = ['command-completed-1', 'command-completed-2'].map((id, index) => {
      const part = toolPart(id, `assistant-${index + 2}`, `call-${id}`);
      part.state = {
        status: 'completed',
        input: { command: `npm run check:${index + 1}` },
        output: 'passed',
        title: `npm run check:${index + 1}`,
        metadata: {},
        time: { start: index + 2, end: index + 3 },
      };
      return part;
    });
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run checks')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1', time: { created: 1 } }),
        parts: [running],
      },
      {
        info: assistantMessage('assistant-2', { parentID: 'user-1' }),
        parts: [completed[0]!],
      },
      {
        info: assistantMessage('assistant-3', { parentID: 'user-1' }),
        parts: [completed[1]!],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 2 commands'
    );
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();

    const summary = container?.querySelector<HTMLElement>('.assistant-activity-summary');
    const activeItem = container?.querySelector<HTMLElement>(
      '[data-activity-part-id="command-running"]'
    );
    expect(container?.querySelectorAll('.assistant-activity-summary')).toHaveLength(1);
    expect(summary?.textContent).toContain('Explored: 2 commands');
    expect(summary?.closest('.assistant-active-activity-tray')).toBe(
      activeItem?.closest('.assistant-active-activity-tray')
    );
    flushSolid();
    expect(summary?.compareDocumentPosition(activeItem!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('keeps one Explored group while a command between completed tools is retained', async () => {
    const completedCommand = (id: string, command: string, start: number) => {
      const part = toolPart(id, 'assistant-1', `call-${id}`);
      part.state = {
        status: 'completed',
        input: { command },
        output: 'passed',
        title: command,
        metadata: {},
        time: { start, end: start + 1 },
      };
      return part;
    };
    const first = completedCommand('command-1', 'npm run lint', 1);
    const running = toolPart('command-2', 'assistant-1', 'call-command-2');
    running.state = {
      status: 'running',
      input: { command: 'npm run test:e2e' },
      title: 'npm run test:e2e',
      time: { start: 3 },
    };
    const last = completedCommand('command-3', 'npm run typecheck', 5);
    const user = { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run checks')] };
    const info = assistantMessage('assistant-1', {
      parentID: 'user-1',
      time: { created: 1 },
    });
    openBusySession([user, { info, parts: [first, running, last] }]);

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    expect(container?.querySelectorAll('.assistant-activity-summary')).toHaveLength(1);
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 2 commands'
    );

    const retained = completedCommand('command-2', 'npm run test:e2e', 3);
    replaceMessages([user, { info, parts: [first, retained, last] }]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.assistant-activity-summary')).toHaveLength(1);
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 2 commands'
    );
    expect(
      container?.querySelector('[data-activity-part-id="command-2"].is-completed')
    ).not.toBeNull();

    await vi.advanceTimersByTimeAsync(2_000);
    flushSolid();

    expect(container?.querySelectorAll('.assistant-activity-summary')).toHaveLength(1);
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 3 commands'
    );
  });

  it('expands a running command in the active tray before output arrives', async () => {
    const command = toolPart('command-waiting', 'assistant-1', 'call-command-waiting');
    command.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      metadata: {},
      time: { start: 1 },
    };
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run tests')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1', time: { created: 1 } }),
        parts: [command],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();

    const item = container?.querySelector<HTMLElement>('[data-activity-part-id="command-waiting"]');
    item?.querySelector<HTMLButtonElement>('.tool-invocation-header')?.click();
    flushSolid();
    await vi.advanceTimersByTimeAsync(50);
    flushSolid();

    expect(item?.querySelector('.tool-invocation-chevron.expanded')).not.toBeNull();
    expect(item?.querySelector('.terminal-command-output-waiting')?.textContent).toBe(
      'Waiting for output…'
    );
  });

  it('reserves an inert Exploring row before the first tool can be summarized', async () => {
    const command = toolPart('command-1', 'assistant-1', 'call-command-1');
    command.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      time: { start: 1 },
    };
    const completedCommand: ToolPart = {
      ...command,
      state: {
        status: 'completed',
        input: { command: 'npm test' },
        output: 'passed',
        title: 'npm test',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const user = { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run tests')] };
    const info = assistantMessage('assistant-1', {
      parentID: 'user-1',
      time: { created: 1 },
    });
    openBusySession([user, { info, parts: [command] }]);

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();

    const placeholder = container?.querySelector<HTMLElement>(
      '.assistant-activity-summary-placeholder'
    );
    const activeItem = container?.querySelector<HTMLElement>('[data-activity-part-id="command-1"]');
    expect(placeholder?.textContent).toBe('Exploring');
    expect(placeholder?.querySelector('.assistant-activity-chevron')).toBeNull();
    expect(placeholder?.getAttribute('aria-expanded')).toBeNull();
    expect(placeholder?.compareDocumentPosition(activeItem!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );

    replaceMessages([
      user,
      {
        info,
        parts: [completedCommand],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary-placeholder')).not.toBeNull();
    expect(container?.querySelector('button.assistant-activity-summary')).toBeNull();

    await vi.advanceTimersByTimeAsync(2_000);
    flushSolid();

    const tray = container?.querySelector('.assistant-active-activity-tray');
    expect(tray).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 command'
    );
    expect(container?.querySelector('button.assistant-activity-summary')).not.toBeNull();
    expect(container?.querySelector('[data-activity-part-id="command-1"]')).toBeNull();

    replaceMessages([
      user,
      {
        info,
        parts: [
          completedCommand,
          { ...textPart('response-1', 'Tests passed.'), messageID: 'assistant-1' },
        ],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('[data-activity-part-id="command-1"].is-exiting')).toBeNull();

    await vi.advanceTimersByTimeAsync(32);
    flushSolid();

    expect(container?.querySelector('.assistant-active-activity-tray')).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 command'
    );
    expect(container?.textContent).toContain('Tests passed.');
  });

  it('starts a separate disclosure for activity after response text', async () => {
    const command = toolPart('command-before', 'assistant-1', 'call-command-before');
    command.state = {
      status: 'completed',
      input: { command: 'npm test' },
      output: 'passed',
      title: 'npm test',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    const response = { ...textPart('response-mid', 'Initial response.'), messageID: 'assistant-1' };
    const thought: Part = {
      id: 'thought-after',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'reasoning',
      text: 'Checking after the response',
      time: { start: 3, end: 4 },
    };
    openSession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run the checks')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [command, response, thought],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    const summaries = [
      ...(container?.querySelectorAll<HTMLButtonElement>('.assistant-activity-summary') || []),
    ];
    expect(summaries).toHaveLength(2);
    expect(summaries[0]?.textContent).toContain('Explored: 1 command');
    expect(summaries[1]?.textContent).toContain('Explored: 1 thought');

    const renderKeys = [
      ...(container?.querySelectorAll<HTMLElement>('[data-assistant-render-key]') || []),
    ].map((element) => element.dataset.assistantRenderKey);
    expect(renderKeys).toEqual([
      'activity-group:command-before',
      'part:response-mid',
      'activity-group:thought-after',
    ]);
  });

  it('keeps completed diffs inline across later prompts while the chat stays open', async () => {
    const edit: ToolPart = {
      id: 'edit-inline-1',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'tool',
      callID: 'call-edit-inline-1',
      tool: 'edit',
      state: {
        status: 'completed',
        input: {
          filePath: 'src/app.ts',
          oldString: 'const value = 1;',
          newString: 'const value = 2;',
        },
        output: 'Done',
        title: 'Edited src/app.ts',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const secondEdit: ToolPart = {
      ...edit,
      id: 'edit-inline-2',
      messageID: 'assistant-2',
      callID: 'call-edit-inline-2',
      state: {
        status: 'completed',
        input: {
          filePath: 'src/second.ts',
          oldString: 'const second = 1;',
          newString: 'const second = 2;',
        },
        output: 'Done',
        title: 'Edited src/second.ts',
        metadata: {},
        time: { start: 3, end: 4 },
      },
    };
    const historicalEdit: ToolPart = {
      ...edit,
      id: 'edit-history',
      messageID: 'assistant-history',
      callID: 'call-edit-history',
      state: {
        ...edit.state,
        input: {
          filePath: 'src/history.ts',
          oldString: 'const historical = 1;',
          newString: 'const historical = 2;',
        },
      },
    };
    const read = completedReadPart('read-current', 'assistant-1', 'call-read-current', {
      start: 0,
      end: 1,
    });
    setShowFileDiffs(true);
    flushSolid();
    openBusySession([
      { info: userMessage('user-history'), parts: [textPart('prompt-history', 'Earlier edit')] },
      {
        info: assistantMessage('assistant-history', { parentID: 'user-history' }),
        parts: [historicalEdit],
      },
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the file')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [read, edit],
      },
      {
        info: assistantMessage('assistant-2', { parentID: 'user-1' }),
        parts: [secondEdit],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    const summaries = () => [
      ...(container?.querySelectorAll<HTMLElement>('.assistant-activity-summary') || []),
    ];
    expect(summaries()).toHaveLength(2);
    expect(summaries().map((summary) => summary.textContent)).toEqual([
      expect.stringContaining('Explored: 1 edit'),
      expect.stringContaining('Explored: 1 file'),
    ]);
    expect(container?.querySelector('.file-change-inline-diffs-unwrapped')).not.toBeNull();
    expect(container?.querySelector('.assistant-file-edit-pager')).toBeNull();
    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(2);
    expect(
      [...(container?.querySelectorAll('.diff-view-filename') || [])].map(
        (element) => element.textContent
      )
    ).toEqual(['app.ts', 'second.ts']);

    setShowFileDiffs(false);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(0);
    expect(
      container?.querySelectorAll('.assistant-file-edit-stack .file-change-card')
    ).toHaveLength(2);
    expect(summaries().map((summary) => summary.textContent)).toEqual([
      expect.stringContaining('Explored: 1 edit'),
      expect.stringContaining('Explored: 1 file'),
    ]);

    setShowFileDiffs(true);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(2);

    setState(storePath('questions', [{ id: 'question-1', sessionID: 'session-1', questions: [] }]));
    flushSolid();
    setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(2);

    setState(storePath('questions', []));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(2);

    replaceMessages([
      { info: userMessage('user-history'), parts: [textPart('prompt-history', 'Earlier edit')] },
      {
        info: assistantMessage('assistant-history', { parentID: 'user-history' }),
        parts: [historicalEdit],
      },
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the file')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [read, edit],
      },
      {
        info: assistantMessage('assistant-2', { parentID: 'user-1' }),
        parts: [secondEdit],
      },
      { info: userMessage('user-2'), parts: [textPart('prompt-2', 'One more change')] },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(2);
    expect(summaries()).toHaveLength(2);
    expect(summaries()[1]?.textContent).toContain('Explored: 1 file');
    expect(summaries()[1]?.textContent).not.toContain('edit');
  });

  it('retains sustained active-turn thinking through later turns until the chat reopens', async () => {
    const historicalThought: Extract<Part, { type: 'reasoning' }> = {
      id: 'reasoning-history',
      sessionID: 'session-1',
      messageID: 'assistant-history',
      type: 'reasoning',
      text: '**Earlier thought**\n\nHistorical details',
      time: { start: 1, end: 2 },
    };
    const activeThought: Extract<Part, { type: 'reasoning' }> = {
      id: 'reasoning-active',
      sessionID: 'session-1',
      messageID: 'assistant-active',
      type: 'reasoning',
      text: '**Current thought**\n\nActive details',
      time: { start: 3 },
    };
    const completedActiveThought: Extract<Part, { type: 'reasoning' }> = {
      id: 'reasoning-active-completed',
      sessionID: 'session-1',
      messageID: 'assistant-active',
      type: 'reasoning',
      text: '**Previous active thought**\n\nCompleted active details',
      time: { start: 2, end: 3 },
    };
    setExpandThinking(true);
    flushSolid();
    openBusySession([
      { info: userMessage('user-history'), parts: [textPart('prompt-history', 'Earlier')] },
      {
        info: assistantMessage('assistant-history', { parentID: 'user-history' }),
        parts: [historicalThought],
      },
      { info: userMessage('user-active'), parts: [textPart('prompt-active', 'Current')] },
      {
        info: assistantMessage('assistant-active', { parentID: 'user-active' }),
        parts: [completedActiveThought, activeThought],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.thinking-content')).toBeNull();

    await vi.advanceTimersByTimeAsync(1_999);
    flushSolid();
    expect(container?.querySelector('.thinking-content')).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    const summaries = [...(container?.querySelectorAll('.assistant-activity-summary') || [])];
    expect(summaries.some((summary) => summary.textContent?.includes('Explored: 1 thought'))).toBe(
      true
    );
    expect(container?.querySelectorAll('.chat-thinking-box')).toHaveLength(2);
    const thinkingHeaders = [...(container?.querySelectorAll('.thinking-header') || [])];
    expect(
      thinkingHeaders
        .find((header) => header.textContent?.includes('Previous active thought'))
        ?.getAttribute('aria-expanded')
    ).toBe('false');
    expect(
      thinkingHeaders
        .find((header) => header.textContent?.includes('Current thought'))
        ?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(container?.textContent).toContain('Active details');
    expect(container?.textContent).not.toContain('Completed active details');
    expect(container?.textContent).not.toContain('Historical details');

    upsertPart({ ...activeThought, time: { start: 3, end: 2_003 } });
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.thinking-content')).toHaveLength(1);
    expect(container?.textContent).toContain('Active details');
    expect(container?.querySelectorAll('.chat-thinking-box')).toHaveLength(2);

    const nextThought: Extract<Part, { type: 'reasoning' }> = {
      id: 'reasoning-next',
      sessionID: 'session-1',
      messageID: 'assistant-active',
      type: 'reasoning',
      text: '**Next thought**\n\nNext active details',
      time: { start: 2_004 },
    };
    upsertPart(nextThought);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.thinking-content')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_999);
    flushSolid();
    expect(container?.querySelectorAll('.thinking-content')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(container?.querySelectorAll('.thinking-content')).toHaveLength(2);
    expect(container?.textContent).toContain('Next active details');

    upsertPart({ ...nextThought, time: { start: 2_004, end: 4_004 } });
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.thinking-content')).toHaveLength(2);

    setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.chat-thinking-box')).toHaveLength(3);
    expect(container?.querySelectorAll('.thinking-content')).toHaveLength(2);

    replaceMessages([
      { info: userMessage('user-history'), parts: [textPart('prompt-history', 'Earlier')] },
      {
        info: assistantMessage('assistant-history', { parentID: 'user-history' }),
        parts: [historicalThought],
      },
      { info: userMessage('user-active'), parts: [textPart('prompt-active', 'Current')] },
      {
        info: assistantMessage('assistant-active', { parentID: 'user-active' }),
        parts: [completedActiveThought, { ...activeThought, time: { start: 3, end: 2_003 } }],
      },
      { info: userMessage('user-next'), parts: [textPart('prompt-next', 'Next turn')] },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    // Like file edits, thoughts that ran while the chat was open survive the next prompt.
    expect(container?.querySelectorAll('.chat-thinking-box')).toHaveLength(2);
    expect(container?.querySelectorAll('.thinking-content')).toHaveLength(1);
    expect(container?.textContent).toContain('Explored: 1 thought');

    replaceMessages([]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    replaceMessages([
      { info: userMessage('user-active'), parts: [textPart('prompt-active', 'Current')] },
      {
        info: assistantMessage('assistant-active', { parentID: 'user-active' }),
        parts: [completedActiveThought, { ...activeThought, time: { start: 3, end: 2_003 } }],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.chat-thinking-box')).toHaveLength(0);
  });

  it('compacts a just-completed diff when the chat is reopened', async () => {
    const edit = toolPart('edit-inline-1', 'assistant-1', 'call-edit-inline-1');
    edit.tool = 'edit';
    edit.state = {
      status: 'completed',
      input: {
        filePath: 'src/app.ts',
        oldString: 'const value = 1;',
        newString: 'const value = 2;',
      },
      output: 'Done',
      title: 'Edited src/app.ts',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    const transcript: MessageEntry[] = [
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the file')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [edit],
      },
    ];
    setShowFileDiffs(true);
    flushSolid();
    openBusySession(transcript);

    mountList();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(1);

    setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(1);

    replaceMessages([]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    replaceMessages(transcript);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(0);
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 edit'
    );

    startLoading();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelectorAll('.diff-view-file')).toHaveLength(0);
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 edit'
    );
  });

  describe('varro.chat.groupActiveEdits', () => {
    /** Builds a completed `edit` of src/app.ts that renders one inline diff. */
    function completedEditPart(id: string): ToolPart {
      const edit = toolPart(id, 'assistant-1', `call-${id}`);
      edit.tool = 'edit';
      edit.state = {
        status: 'completed',
        input: {
          filePath: 'src/app.ts',
          oldString: 'const value = 1;',
          newString: 'const value = 2;',
        },
        output: 'Done',
        title: 'Edited src/app.ts',
        metadata: {},
        time: { start: 1, end: 2 },
      };
      return edit;
    }

    /** Shows a busy active turn whose assistant message holds `parts`. */
    function showActiveTurn(parts: Part[]) {
      setShowFileDiffs(true);
      flushSolid();
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
      flushSolid();
      replaceMessages([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Edit the file')] },
        // A live turn's assistant message has no completion time yet.
        {
          info: assistantMessage('assistant-1', { parentID: 'user-1', time: { created: 1 } }),
          parts,
        },
      ]);
      flushSolid();
    }

    const summaryText = () =>
      container?.querySelector('.assistant-activity-summary')?.textContent ?? null;
    const inlineDiffCount = () => container?.querySelectorAll('.diff-view-file').length ?? 0;

    it('keeps a settled edit grouped when busy precedes the next prompt content', async () => {
      setShowFileDiffs(true);
      setState(storePath('activeSessionId', 'session-1'));
      setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
      replaceMessages([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Previous edit')] },
        {
          info: { ...assistantMessage('assistant-1', { parentID: 'user-1' }), finish: 'stop' },
          parts: [completedEditPart('edit-history')],
        },
      ]);
      flushSolid();
      mountList();
      await Promise.resolve();
      flushSolid();
      expect(summaryText()).toContain('1 edit');
      setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
      flushSolid();
      expect(summaryText()).toContain('1 edit');
      expect(inlineDiffCount()).toBe(0);
    });

    it('defaults to off and keeps finished active-turn edits inline', async () => {
      expect(createAppState().groupActiveEdits()).toBe(false);
      expect(groupActiveEdits()).toBe(false);
      showActiveTurn([
        completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 0, end: 1 }),
        completedEditPart('edit-default'),
      ]);

      mountList();
      await Promise.resolve();
      flushSolid();

      expect(inlineDiffCount()).toBe(1);
      expect(summaryText()).toContain('Explored: 1 file');
      expect(summaryText()).not.toContain('edit');

      // Inline edits are not an activity preview, so no exit timer moves them later.
      await vi.advanceTimersByTimeAsync(5_000);
      flushSolid();

      expect(inlineDiffCount()).toBe(1);
      expect(summaryText()).not.toContain('edit');
    });

    it('runs an unfinished patch in the active tray like any tool and groups it after it finishes', async () => {
      const patchText =
        '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch';
      const patch = toolPart('patch-running', 'assistant-1', 'call-patch-running');
      patch.tool = 'apply_patch';
      patch.state = {
        status: 'running',
        input: { patchText },
        title: 'apply_patch',
        time: { start: 1 },
      };
      const read = completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 0, end: 1 });
      setGroupActiveEdits(true);
      showActiveTurn([read, patch]);

      mountList();
      await Promise.resolve();
      flushSolid();

      const trayItem = () =>
        container?.querySelector<HTMLElement>(
          '.assistant-active-activity-tray [data-activity-part-id="patch-running"]'
        );
      // An edit never paints as its own row in this mode, so it cannot leave one behind.
      const inlineCards = () =>
        [...(container?.querySelectorAll<HTMLElement>('.file-change-card') ?? [])].filter(
          (card) =>
            !card.closest('.assistant-active-activity-tray') &&
            !card.closest('.assistant-activity-details')
        );
      expect(inlineCards()).toHaveLength(0);
      expect(summaryText()).not.toContain('edit');

      // Hydrated running activity takes the tray at once.
      expect(trayItem()).not.toBeNull();
      expect(trayItem()?.querySelector('.diff-view-file')).toBeNull();

      await vi.advanceTimersByTimeAsync(300);
      flushSolid();
      expect(trayItem()).not.toBeNull();
      expect(inlineCards()).toHaveLength(0);
      expect(summaryText()).not.toContain('edit');

      upsertPart({
        ...patch,
        state: {
          status: 'completed',
          input: { patchText },
          output: 'Success. Updated the following files:\nM src/app.ts',
          title: 'apply_patch',
          metadata: {},
          time: { start: 1, end: 2 },
        },
      });
      flushSolid();

      // Completion inside the preview keeps the same tray item instead of removing and replaying it.
      const completedItem = trayItem();
      expect(completedItem?.classList).toContain('is-completed');
      expect(inlineCards()).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(5_000);
      flushSolid();

      expect(trayItem()).toBeNull();
      expect(inlineCards()).toHaveLength(0);
      expect(summaryText()).toContain('Explored: 1 file, 1 edit');
    });

    it('groups finished edits as soon as it is enabled during an active turn', async () => {
      showActiveTurn([
        completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 0, end: 1 }),
        completedEditPart('edit-enabled-mid-turn'),
      ]);

      mountList();
      await Promise.resolve();
      flushSolid();

      expect(inlineDiffCount()).toBe(1);
      expect(summaryText()).not.toContain('edit');

      setGroupActiveEdits(true);
      flushSolid();

      expect(inlineDiffCount()).toBe(0);
      expect(summaryText()).toContain('Explored: 1 file, 1 edit');
      expect(state.sessionStatus['session-1']).toEqual({ type: 'busy' });

      // It must not come back as an activity preview before settling into Explored again.
      for (const step of [100, 400, 2_000]) {
        await vi.advanceTimersByTimeAsync(step);
        flushSolid();
        expect(container?.querySelector('[data-activity-part-id]')).toBeNull();
        expect(summaryText()).toContain('Explored: 1 file, 1 edit');
      }
    });

    it('hands a running inline edit straight to the tray when it is enabled', async () => {
      const edit = toolPart('edit-running', 'assistant-1', 'call-edit-running');
      edit.tool = 'edit';
      edit.state = {
        status: 'running',
        input: { filePath: 'src/app.ts', oldString: 'const a = 1;', newString: 'const a = 2;' },
        title: 'edit',
        time: { start: 1 },
      };
      showActiveTurn([
        completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 0, end: 1 }),
        edit,
      ]);

      mountList();
      await Promise.resolve();
      flushSolid();

      const trayItem = () =>
        container?.querySelector('.assistant-active-activity-tray [data-activity-part-id]');
      const inlineCards = () =>
        [...(container?.querySelectorAll('.file-change-card') ?? [])].filter(
          (card) => !card.closest('.assistant-active-activity-tray')
        );
      expect(inlineCards()).toHaveLength(1);
      expect(trayItem()).toBeNull();

      setGroupActiveEdits(true);
      flushSolid();

      // The edit was already painted, so it skips the collection delay of a newly observed tool.
      expect(inlineCards()).toHaveLength(0);
      expect(trayItem()?.getAttribute('data-activity-part-id')).toBe('edit-running');
      expect(summaryText()).not.toContain('edit');
    });

    it('accumulates parallel edits in one tray block and groups them together', async () => {
      const runningEdit = (index: number): ToolPart => {
        const edit = toolPart(`edit-parallel-${index}`, 'assistant-1', `call-parallel-${index}`);
        edit.tool = 'edit';
        edit.state = {
          status: 'running',
          input: { filePath: `src/file-${index}.ts`, oldString: 'a', newString: 'b' },
          title: 'edit',
          time: { start: 1 },
        };
        return edit;
      };
      const completed = (edit: ToolPart): ToolPart => ({
        ...edit,
        state: {
          status: 'completed',
          input: edit.state.input,
          output: 'Done',
          title: 'edit',
          metadata: {},
          time: { start: 1, end: 2 },
        },
      });
      const edits = [runningEdit(0), runningEdit(1), runningEdit(2)];
      setGroupActiveEdits(true);
      showActiveTurn(edits);

      mountList();
      await Promise.resolve();
      flushSolid();
      await vi.advanceTimersByTimeAsync(1_000);
      flushSolid();

      const trayItemIds = () =>
        [
          ...(container?.querySelectorAll<HTMLElement>(
            '.assistant-active-activity-tray [data-activity-part-id]'
          ) ?? []),
        ].map((item) => item.dataset.activityPartId);
      expect(container?.querySelectorAll('.assistant-active-activity-tray')).toHaveLength(1);
      expect(trayItemIds()).toEqual(['edit-parallel-0', 'edit-parallel-1', 'edit-parallel-2']);

      for (const edit of edits.slice(0, 2)) upsertPart(completed(edit));
      flushSolid();
      await vi.advanceTimersByTimeAsync(3_000);
      flushSolid();
      // Finished edits stay in the block while another one still runs.
      expect(trayItemIds()).toEqual(['edit-parallel-0', 'edit-parallel-1', 'edit-parallel-2']);
      expect(summaryText()).not.toContain('edit');

      upsertPart(completed(edits[2]!));
      flushSolid();
      await vi.advanceTimersByTimeAsync(3_000);
      flushSolid();
      expect(trayItemIds()).toEqual([]);
      expect(summaryText()).toContain('Explored: 3 edits');
    });

    it('keeps a grouped edit in Explored when the next edit changes the same file', async () => {
      setGroupActiveEdits(true);
      const first = completedEditPart('edit-same-0');
      showActiveTurn([first]);

      mountList();
      await Promise.resolve();
      flushSolid();
      await vi.advanceTimersByTimeAsync(3_000);
      flushSolid();
      expect(summaryText()).toContain('Explored: 1 edit');

      // Same file as the first edit; it finishes before the tray collects it.
      upsertPart(completedEditPart('edit-same-1'));
      flushSolid();

      expect(container?.querySelectorAll('.assistant-file-edit-stack')).toHaveLength(0);
      expect(summaryText()).toContain('Explored: 1 edit');

      await vi.advanceTimersByTimeAsync(3_000);
      flushSolid();
      expect(container?.querySelectorAll('.assistant-file-edit-stack')).toHaveLength(0);
      expect(summaryText()).toContain('Explored: 2 edits');
    });

    it('returns grouped edits inline when it is turned off during an active turn', async () => {
      setGroupActiveEdits(true);
      showActiveTurn([completedEditPart('edit-grouped-1')]);

      mountList();
      await Promise.resolve();
      flushSolid();

      expect(inlineDiffCount()).toBe(0);
      expect(summaryText()).toContain('Explored: 1 edit');

      setGroupActiveEdits(false);
      flushSolid();
      await Promise.resolve();
      flushSolid();

      expect(inlineDiffCount()).toBe(1);
      expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    });
  });

  it('omits unparsed edit tools from shared activity summaries when inline previews are enabled', async () => {
    const edit = toolPart('edit-pending', 'assistant-1', 'call-edit-pending');
    edit.tool = 'apply_patch';
    const read = completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 1, end: 2 });
    setShowFileDiffs(true);
    flushSolid();
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Inspect and edit')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [edit, read],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      '1 file'
    );
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).not.toContain(
      'edit'
    );
  });

  it.each(['apply_patch', 'patch'])(
    'keeps pending %s calls out of shared activity summaries',
    async (tool) => {
      const patch = toolPart('patch-pending', 'assistant-1', 'call-patch-pending');
      patch.tool = tool;
      patch.state = { status: 'pending', input: {}, raw: '' };
      const read = completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 1, end: 2 });
      openSession([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Inspect and edit')] },
        {
          info: assistantMessage('assistant-1', { parentID: 'user-1' }),
          parts: [patch, read],
        },
      ]);

      mountList();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
        'Explored: 1 file'
      );
      expect(container?.querySelector('.assistant-activity-summary')?.textContent).not.toContain(
        'edit'
      );
      expect(container?.querySelector('.tool-invocation-title')?.textContent).toBe('Editing');
    }
  );

  it.each(['apply_patch', 'patch'])(
    'renders an isolated pending %s row immediately',
    async (tool) => {
      const patch = toolPart('patch-pending', 'assistant-2', 'call-patch-pending');
      patch.tool = tool;
      patch.state = { status: 'pending', input: {}, raw: '' };
      openBusySession([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Update the files')] },
        {
          info: assistantMessage('assistant-1', { parentID: 'user-1' }),
          parts: [textPart('commentary-1', 'I will update the recovery path.')],
        },
        {
          info: assistantMessage('assistant-2', {
            parentID: 'user-1',
            time: { created: 2 },
          }),
          parts: [patch],
        },
      ]);

      mountList();
      await Promise.resolve();
      flushSolid();

      const patchRow = container?.querySelector('[data-msg-id="assistant-2"]');
      expect(patchRow?.classList).not.toContain('interactive-item-render-empty');
      expect(patchRow?.querySelector('.tool-invocation-title')?.textContent).toBe('Editing');
      expect(patchRow?.querySelector('.tool-status-running')).not.toBeNull();
    }
  );

  it.each(['apply_patch', 'patch'])(
    'removes a pending tool from Explored when it is identified as %s',
    async (tool) => {
      const patch = toolPart('patch-pending', 'assistant-1', 'call-patch-pending');
      patch.tool = '';
      patch.state = { status: 'pending', input: {}, raw: '' };
      const read = completedReadPart('read-1', 'assistant-1', 'call-read-1', { start: 1, end: 2 });
      openBusySession([
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Inspect and edit')] },
        {
          info: assistantMessage('assistant-1', { parentID: 'user-1' }),
          parts: [read, patch],
        },
      ]);

      mountList();
      await vi.advanceTimersByTimeAsync(500);
      flushSolid();
      container?.querySelector<HTMLButtonElement>('.assistant-activity-summary')?.click();
      flushSolid();

      upsertPart({ ...patch, tool: `functions.${tool}` });
      flushSolid();

      const patchTitle = [...(container?.querySelectorAll('.tool-invocation-title') || [])].find(
        (element) => element.textContent === 'Editing'
      );
      expect(patchTitle).not.toBeUndefined();
      expect(patchTitle?.closest('.assistant-activity-details')).toBeNull();
      flushSolid();
      expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
        'Explored: 1 file'
      );
      expect(container?.querySelector('.assistant-activity-summary')?.textContent).not.toContain(
        'tool call'
      );
    }
  );

  it('keeps an expanded activity group open when history extends it backward', async () => {
    const command = toolPart('command-1', 'assistant-1', 'call-command-1');
    command.state = {
      status: 'completed',
      input: { command: 'npm test' },
      output: 'passed',
      title: 'npm test',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    const thought: Part = {
      id: 'reasoning-1',
      sessionID: 'session-1',
      messageID: 'assistant-2',
      type: 'reasoning',
      text: 'Verifying results',
      time: { start: 3, end: 4 },
    };
    openSession([
      { info: assistantMessage('assistant-2', { parentID: 'user-1' }), parts: [thought] },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();
    container?.querySelector<HTMLButtonElement>('.assistant-activity-summary')?.click();
    flushSolid();
    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(1);

    replaceMessages([
      { info: assistantMessage('assistant-1', { parentID: 'user-1' }), parts: [command] },
      { info: assistantMessage('assistant-2', { parentID: 'user-1' }), parts: [thought] },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(
      container?.querySelector('.assistant-activity-summary')?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(2);
    expect(
      container
        ?.querySelector('[data-msg-id="assistant-2"]')
        ?.classList.contains('interactive-response-continues-activity-group')
    ).toBe(true);
  });
});

describe('MessageList empty state', () => {
  it('focuses the composer when the blank chat area is clicked', () => {
    const previousFocusKey = composerFocusKey();

    mountList();
    container?.querySelector<HTMLElement>('.interactive-list')?.click();
    flushSolid();

    expect(composerFocusKey()).toBe(previousFocusKey + 1);
  });

  it('does not focus the composer for an existing chat whose messages have not loaded', () => {
    setState(
      storePath('sessions', [
        session('session-1', { title: 'Existing session', time: { created: 100, updated: 200 } }),
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const previousFocusKey = composerFocusKey();

    mountList();
    container?.querySelector<HTMLElement>('.interactive-list')?.click();
    flushSolid();

    expect(composerFocusKey()).toBe(previousFocusKey);
  });

  it('waits for equal-timestamp session hydration before enabling blank-area focus', () => {
    setState(
      storePath('sessions', [
        session('session-1', { title: 'Hydrating session', time: { created: 100, updated: 100 } }),
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();
    const previousFocusKey = composerFocusKey();

    mountList();
    const list = container?.querySelector<HTMLElement>('.interactive-list');
    list?.click();
    flushSolid();

    expect(composerFocusKey()).toBe(previousFocusKey);
    expect(container?.querySelector('.chat-messages-loading')).not.toBeNull();

    setState(storePath('messagesLoading', false));
    flushSolid();
    list?.click();
    flushSolid();

    expect(composerFocusKey()).toBe(previousFocusKey + 1);
  });

  it('shows contextual starters for a blank new chat and keeps shortcuts available', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
    setState(storePath('emptyStateLogoUri', 'https://example.test/logo.svg'));
    flushSolid();
    setState(
      storePath('sessions', [
        session('session-1', { title: 'Blank session', time: { created: 100, updated: 100 } }),
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();

    mountList();

    expect(container?.querySelector('.chat-empty-state')).toBeInstanceOf(HTMLDivElement);
    expect(container?.querySelector('.chat-starter-plane')).toBeInstanceOf(HTMLImageElement);
    expect(container?.querySelectorAll('.chat-starter-prompt')).toHaveLength(3);
    expect(container?.querySelector('.chat-shortcut-list')).toBeNull();
    container?.querySelector<HTMLButtonElement>('.chat-shortcuts button')?.click();
    flushSolid();
    expect(container?.querySelector('.chat-shortcut-list')?.textContent).toContain('CtrlV');
  });

  it('shows Cmd+V for pasting images on macOS', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Macintosh; Intel Mac OS X 10_15_7');

    mountList();

    container?.querySelector<HTMLButtonElement>('.chat-shortcuts button')?.click();
    flushSolid();
    expect(container?.querySelector('.chat-shortcut-list')?.textContent).toContain('CmdV');
  });

  it('remembers dismissed suggestions without focusing the composer and lets users restore them', () => {
    const previousDismissal = readStored<unknown>(STORAGE_KEYS.starterHintsDismissed);
    try {
      writeStored(STORAGE_KEYS.starterHintsDismissed, null);
      mountList();
      const previousFocusKey = composerFocusKey();
      expect(container?.querySelector('.chat-starters')).not.toBeNull();

      container?.querySelector<HTMLButtonElement>('.chat-starter-hide')?.click();
      flushSolid();

      expect(container?.querySelector('.chat-starters')).toBeNull();
      expect(readStored<unknown>(STORAGE_KEYS.starterHintsDismissed)).toBe(true);
      expect(composerFocusKey()).toBe(previousFocusKey);

      cleanup!();
      flushSolid();
      mountList();
      expect(container?.querySelector('.chat-starters')).toBeNull();
      container?.querySelector<HTMLButtonElement>('.chat-starter-show')?.click();
      flushSolid();
      expect(container?.querySelector('.chat-starters')).not.toBeNull();
      expect(readStored<unknown>(STORAGE_KEYS.starterHintsDismissed)).toBe(false);
    } finally {
      writeStored(STORAGE_KEYS.starterHintsDismissed, previousDismissal);
    }
  });

  it('offers suggestions without a logo URI', () => {
    setState(storePath('emptyStateLogoUri', ''));
    flushSolid();
    setState(
      storePath('sessions', [
        session('session-1', { title: 'Blank session', time: { created: 100, updated: 100 } }),
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();

    mountList();

    expect(container?.querySelector('.chat-empty-state')).toBeInstanceOf(HTMLDivElement);
    expect(container?.querySelector('.chat-empty-logo')).toBeNull();
    expect(container?.querySelectorAll('.chat-starter-prompt')).toHaveLength(3);
  });

  it('does not show the starter logo while switching to an existing chat with no loaded messages yet', () => {
    setState(storePath('emptyStateLogoUri', 'https://example.test/logo.svg'));
    flushSolid();
    setState(
      storePath('sessions', [
        session('session-1', { title: 'Existing session', time: { created: 100, updated: 200 } }),
      ])
    );
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();

    mountList();

    expect(container?.querySelector('.chat-empty-state')).toBeNull();
    expect(container?.querySelector('.chat-empty-logo')).toBeNull();
  });

  it('shows the parent starter state when only a hidden child message is retained', () => {
    setState(storePath('emptyStateLogoUri', 'https://example.test/logo.svg'));
    flushSolid();
    setSessions([
      session('session-1'),
      session('child-1', { parentID: 'session-1', time: { created: 2, updated: 3 } }),
    ]);
    flushSolid();
    openSession([
      {
        info: assistantMessage('child-assistant', { sessionID: 'child-1' }),
        parts: [
          {
            ...textPart('child-text', 'Hidden child response'),
            sessionID: 'child-1',
            messageID: 'child-assistant',
          },
        ],
      },
    ]);

    mountList();

    expect(container?.querySelector('[data-msg-id]')).toBeNull();
    expect(container?.querySelector('.chat-empty-state')).toBeInstanceOf(HTMLDivElement);
  });
});

describe('MessageList session scoping', () => {
  it('reacts synchronously when only the active session changes', async () => {
    setSessions([session('session-1'), session('session-2')]);
    flushSolid();
    openSession([
      {
        info: userMessage('session-1-message'),
        parts: [
          {
            ...textPart('session-1-text', 'Session one'),
            messageID: 'session-1-message',
          },
        ],
      },
      {
        info: { ...userMessage('session-2-message'), sessionID: 'session-2' },
        parts: [
          {
            ...textPart('session-2-text', 'Session two'),
            sessionID: 'session-2',
            messageID: 'session-2-message',
          },
        ],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(
      [...container!.querySelectorAll<HTMLElement>('[data-msg-id]')].map((row) => row.dataset.msgId)
    ).toEqual(['session-1-message']);

    setState(storePath('activeSessionId', 'session-2'));
    flushSolid();

    expect(
      [...container!.querySelectorAll<HTMLElement>('[data-msg-id]')].map((row) => row.dataset.msgId)
    ).toEqual(['session-2-message']);
  });

  it('hides child-session user prompts in the parent thread before subagent output arrives', () => {
    setSessions([
      session('session-1', { title: 'Root session', time: { created: 0, updated: 10 } }),
      session('child-1', {
        title: 'Research child',
        parentID: 'session-1',
        time: { created: 1, updated: 11 },
      }),
    ]);
    flushSolid();

    const messages: MessageEntry[] = [
      { info: userMessage('user-root-1'), parts: [textPart('text-root-1', 'Root prompt')] },
      {
        info: {
          id: 'user-child-1',
          sessionID: 'child-1',
          role: 'user',
          time: { created: 3 },
          agent: 'explore',
          model: { providerID: 'openai', modelID: 'gpt-5.4' },
        },
        parts: [
          {
            id: 'text-child-1',
            sessionID: 'child-1',
            messageID: 'user-child-1',
            type: 'text',
            text: 'Research worktree internals',
          },
        ],
      },
    ];

    expect(
      getVisibleThreadMessages(messages, 'session-1').map((messageEntry) => messageEntry.info.id)
    ).toEqual(['user-root-1']);
    expect(
      getVisibleThreadMessages(messages, 'child-1').map((messageEntry) => messageEntry.info.id)
    ).toEqual(['user-child-1']);
  });

  it('does not expose a detached session transcript in a new-chat draft', () => {
    const messages: MessageEntry[] = [
      { info: userMessage('user-root-1'), parts: [textPart('text-root-1', 'Root prompt')] },
    ];

    expect(getVisibleThreadMessages(messages, null)).toEqual([]);
  });

  it('hides messages from a staged rewind boundary until it is cleared', () => {
    const messages: MessageEntry[] = [
      { info: userMessage('msg_01'), parts: [] },
      { info: assistantMessage('msg_02'), parts: [] },
      { info: userMessage('msg_03'), parts: [] },
      { info: assistantMessage('msg_04'), parts: [] },
    ];
    const rootSession = session('session-1', { time: { created: 0, updated: 0 } });

    expect(
      getVisibleThreadMessages(messages, 'session-1', [
        { ...rootSession, revert: { messageID: 'msg_03' } },
      ]).map((entry) => entry.info.id)
    ).toEqual(['msg_01', 'msg_02']);
    expect(
      getVisibleThreadMessages(messages, 'session-1', [rootSession]).map((entry) => entry.info.id)
    ).toEqual(['msg_01', 'msg_02', 'msg_03', 'msg_04']);
  });

  it('indexes child sessions once when filtering a large transcript', () => {
    let parentIdReads = 0;
    const sessions = Array.from({ length: 100 }, (_, index) => ({
      id: `session-${index}`,
      projectID: 'project-1',
      directory: '/workspace',
      title: `Session ${index}`,
      version: '1',
      get parentID() {
        parentIdReads += 1;
        return index === 0 ? undefined : 'session-0';
      },
      time: { created: index, updated: index },
    }));
    const messages = Array.from({ length: 1_000 }, (_, index) => ({
      info: userMessage(`user-${index}`),
      parts: [],
    }));

    getVisibleThreadMessages(messages, 'session-0', sessions);

    expect(parentIdReads).toBeLessThan(500);
  });

  it('hides child-session assistant output in the parent thread filter', () => {
    setSessions([
      session('session-1', { title: 'Root session', time: { created: 0, updated: 10 } }),
      session('child-1', {
        title: 'Research child',
        parentID: 'session-1',
        time: { created: 1, updated: 11 },
      }),
    ]);
    flushSolid();

    const messages: MessageEntry[] = [
      { info: userMessage('user-root-1'), parts: [textPart('text-root-1', 'Root prompt')] },
      {
        info: assistantMessage('assistant-child-1', {
          sessionID: 'child-1',
          mode: 'subagent',
          parentID: 'assistant-root-1',
        }),
        parts: [
          {
            id: 'text-child-1',
            sessionID: 'child-1',
            messageID: 'assistant-child-1',
            type: 'text',
            text: 'Streaming child output',
          },
        ],
      },
    ];

    expect(
      getVisibleThreadMessages(messages, 'session-1').map((messageEntry) => messageEntry.info.id)
    ).toEqual(['user-root-1']);
    expect(
      getVisibleThreadMessages(messages, 'child-1').map((messageEntry) => messageEntry.info.id)
    ).toEqual(['assistant-child-1']);
  });

  it('hides child-session messages in the parent thread', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessions([
      session('session-1', { title: 'Root session', time: { created: 0, updated: 10 } }),
      session('child-1', {
        title: 'Explore Varro codebase structure',
        parentID: 'session-1',
        time: { created: 1, updated: 11 },
      }),
    ]);
    flushSolid();
    replaceMessages([
      { info: userMessage('user-root-1'), parts: [textPart('text-root-1', 'Root prompt')] },
      {
        info: assistantMessage('assistant-root-1', { parentID: 'user-root-1' }),
        parts: [textPart('text-root-2', 'Root response')],
      },
      {
        info: {
          id: 'user-child-1',
          sessionID: 'child-1',
          role: 'user',
          time: { created: 3 },
          agent: 'build',
          model: { providerID: 'openai', modelID: 'gpt-5.4' },
        },
        parts: [
          {
            id: 'text-child-1',
            sessionID: 'child-1',
            messageID: 'user-child-1',
            type: 'text',
            text: 'Explore Varro codebase structure',
          },
        ],
      },
      {
        info: assistantMessage('assistant-child-1', {
          sessionID: 'child-1',
          mode: 'subagent',
          agent: 'explore',
          parentID: 'assistant-root-1',
          time: { created: 4, completed: 5 },
        }),
        parts: [
          {
            id: 'text-child-2',
            sessionID: 'child-1',
            messageID: 'assistant-child-1',
            type: 'text',
            text: 'Subagent result',
          },
        ],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('Root prompt');
    expect(container?.textContent).toContain('Root response');
    expect(container?.textContent).not.toContain('Explore Varro codebase structure');
    expect(container?.textContent).not.toContain('Subagent result');
  });

  it('keeps the visible parent error retryable when a hidden child assistant is newer', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessions([session('session-1'), session('child-1', { parentID: 'session-1' })]);
    flushSolid();
    replaceMessages([
      { info: userMessage('user-root-1'), parts: [textPart('text-root-1', 'Root prompt')] },
      {
        info: assistantMessage('assistant-root-1', {
          error: { name: 'APIError', data: { message: 'Root response failed' } },
          parentID: 'user-root-1',
        }),
        parts: [],
      },
      {
        info: assistantMessage('assistant-child-1', {
          mode: 'subagent',
          parentID: 'assistant-root-1',
          sessionID: 'child-1',
        }),
        parts: [
          {
            ...textPart('text-child-1', 'Hidden child response'),
            messageID: 'assistant-child-1',
            sessionID: 'child-1',
          },
        ],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const retry = [...(container?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent?.trim() === 'Retry'
    );
    expect(retry).toBeInstanceOf(HTMLButtonElement);
  });

  it('does not let hidden child-session models create parent-thread switch markers', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5.4': {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              capabilities: { reasoning: true, toolcall: true, attachment: true },
              cost: { input: 0, output: 0 },
              variants: { medium: {}, high: {} },
            },
          },
        },
      ])
    );
    flushSolid();
    setSessions([
      session('session-1', { title: 'Root session', time: { created: 0, updated: 10 } }),
      session('child-1', {
        title: 'Explore Varro codebase structure',
        parentID: 'session-1',
        time: { created: 1, updated: 11 },
      }),
    ]);
    flushSolid();
    replaceMessages([
      { info: userMessage('user-root-1'), parts: [textPart('text-root-1', 'Root prompt')] },
      {
        info: assistantMessage('assistant-root-1', { parentID: 'user-root-1', variant: 'high' }),
        parts: [textPart('text-root-2', 'Root response')],
      },
      {
        info: assistantMessage('assistant-child-1', {
          sessionID: 'child-1',
          parentID: 'assistant-root-1',
          variant: 'medium',
        }),
        parts: [textPart('text-child-1', 'Hidden child response')],
      },
      {
        info: assistantMessage('assistant-root-2', { parentID: 'user-root-1', variant: 'high' }),
        parts: [textPart('text-root-3', 'Continuing root response')],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('Root response');
    expect(container?.textContent).toContain('Continuing root response');
    expect(container?.textContent).not.toContain('Hidden child response');
    expect(container?.textContent).not.toContain('GPT-5.4 Medium → High');
  });

  it.each([
    { name: 'interruption', providerID: '', modelID: '', errorName: 'MessageAbortedError' },
    {
      name: 'failure without a model',
      providerID: 'openai',
      modelID: '',
      errorName: 'UnknownError',
    },
    { name: 'status without a provider', providerID: '', modelID: 'gpt-5.4', errorName: undefined },
  ])('ignores $name rows without losing genuine model or thinking changes', async (status) => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5.4': {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              capabilities: { reasoning: true },
              cost: { input: 0, output: 0 },
              variants: { medium: {}, high: {} },
            },
            other: {
              id: 'other',
              name: 'Other',
              capabilities: { reasoning: true },
              cost: { input: 0, output: 0 },
              variants: { medium: {} },
            },
          },
        },
      ])
    );
    flushSolid();
    const statusRow = (id: string): MessageEntry => ({
      info: assistantMessage(id, {
        providerID: status.providerID,
        modelID: status.modelID,
        error: status.errorName ? { name: status.errorName, data: {} } : undefined,
      }),
      parts: [],
    });
    replaceMessages([
      statusRow('leading-status'),
      {
        info: assistantMessage('assistant-1', { variant: 'high' }),
        parts: [textPart('text-1', 'First response')],
      },
      statusRow('intermediate-status'),
      {
        info: assistantMessage('assistant-2', { variant: 'high' }),
        parts: [textPart('text-2', 'Same thinking level')],
      },
      statusRow('before-thinking-change'),
      {
        info: assistantMessage('assistant-3', { variant: 'medium' }),
        parts: [textPart('text-3', 'Changed thinking level')],
      },
      statusRow('before-model-change'),
      {
        info: assistantMessage('assistant-4', { modelID: 'other', variant: 'medium' }),
        parts: [textPart('text-4', 'Changed model')],
      },
      {
        info: assistantMessage('assistant-5', {
          modelID: 'other',
          variant: 'none',
          error: { name: 'MessageAbortedError', data: {} },
        }),
        parts: [],
      },
      statusRow('trailing-status'),
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const labels = container!.querySelectorAll(
      '.model-change-indicator:not(.assistant-dialog-summary) .model-change-label'
    );
    expect(
      [...labels].map((label) => label.querySelector('.model-change-normal')?.textContent?.trim())
    ).toEqual(['GPT-5.4 High → Medium', 'GPT-5.4 Medium → Other Medium', 'Other Medium → None']);
    expect(
      [...labels].map((label) => label.closest('[data-msg-id]')?.getAttribute('data-msg-id'))
    ).toEqual(['assistant-3', 'assistant-4', 'assistant-5']);
    if (status.errorName === 'MessageAbortedError') {
      expect(container!.textContent).toContain('Interrupted');
    }
  });

  it('shows model transitions with unchanged details omitted and full details in a tooltip', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5.4': {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              capabilities: { reasoning: true, toolcall: true, attachment: true },
              cost: { input: 0, output: 0 },
              variants: { medium: {}, high: {} },
            },
            xhigh: {
              id: 'xhigh',
              name: 'Xhigh',
              capabilities: { reasoning: true, toolcall: true, attachment: true },
              cost: { input: 0, output: 0 },
              variants: { high: {} },
            },
          },
        },
      ])
    );
    flushSolid();
    replaceMessages([
      {
        info: assistantMessage('assistant-1', { modelID: 'gpt-5.4', variant: 'medium' }),
        parts: [textPart('text-1', 'First response')],
      },
      {
        info: assistantMessage('assistant-2', { modelID: 'gpt-5.4', variant: 'high' }),
        parts: [textPart('text-2', 'Second response')],
      },
      {
        info: assistantMessage('assistant-3', { modelID: 'xhigh', variant: 'high' }),
        parts: [textPart('text-3', 'Third response')],
      },
      {
        info: assistantMessage('assistant-4', { modelID: 'gpt-5.4', variant: 'medium' }),
        parts: [textPart('text-4', 'Fourth response')],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const labels = [
      ...(container?.querySelectorAll(
        '.model-change-indicator:not(.assistant-dialog-summary) .model-change-label'
      ) ?? []),
    ];
    expect(
      labels.map((label) => label.querySelector('.model-change-normal')?.textContent?.trim())
    ).toEqual([
      'GPT-5.4 Medium → High',
      'GPT-5.4 High → Xhigh High',
      'Xhigh High → GPT-5.4 Medium',
    ]);
    expect(labels.some((label) => label.textContent?.includes('OpenAI'))).toBe(false);
    expect(labels.every((label) => !label.textContent?.includes('·'))).toBe(true);
    expect(
      labels.map((label) => label.querySelector('.model-change-narrow')?.textContent?.trim())
    ).toEqual(['Medium → High', 'GPT-5.4 → Xhigh', 'Xhigh → GPT-5.4 Medium']);

    labels[1]?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(299);
    flushSolid();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();

    const tooltipCells = [
      ...document.querySelectorAll('[role="tooltip"] .model-change-tooltip > span'),
    ];
    expect(tooltipCells.map((cell) => cell.textContent?.trim())).toEqual([
      'From:',
      'GPT-5.4 High (OpenAI)',
      'To:',
      'Xhigh High (OpenAI)',
    ]);
  });

  it.each([
    { speed: 'Fast', count: 1 },
    { speed: 'Ultrafast', count: 2 },
  ])(
    'uses $count speed icons for $speed model transitions and tooltips',
    async ({ speed, count }) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setState(
        storePath('providers', [
          {
            id: 'openai',
            name: 'OpenAI',
            source: 'api',
            models: {
              standard: {
                id: 'standard',
                name: 'GPT-6.1 Sol',
                capabilities: { reasoning: true, toolcall: true },
                cost: { input: 0, output: 0 },
              },
              speedy: {
                id: 'speedy',
                name: `GPT-6.1 Sol ${speed}`,
                capabilities: { reasoning: true, toolcall: true },
                cost: { input: 0, output: 0 },
              },
            },
          },
        ])
      );
      flushSolid();
      replaceMessages([
        {
          info: assistantMessage('assistant-1', { modelID: 'standard' }),
          parts: [textPart('text-1', 'First response')],
        },
        {
          info: assistantMessage('assistant-2', { modelID: 'speedy' }),
          parts: [textPart('text-2', 'Second response')],
        },
        {
          info: assistantMessage('assistant-3', { modelID: 'standard' }),
          parts: [textPart('text-3', 'Third response')],
        },
      ]);
      flushSolid();

      mountList();
      await Promise.resolve();
      flushSolid();

      const labels = container!.querySelectorAll(
        '.model-change-indicator:not(.assistant-dialog-summary) .model-change-label'
      );
      expect(labels).toHaveLength(2);
      for (const label of labels) {
        expect(label.textContent).not.toContain('⚡');
        for (const selector of ['.model-change-normal', '.model-change-narrow']) {
          const version = label.querySelector(selector);
          expect(version?.querySelectorAll('.model-speed-icon')).toHaveLength(count);
          expect(version?.querySelector('.model-speed-icons-ultrafast') !== null).toBe(
            speed === 'Ultrafast'
          );
        }
      }

      labels[0]?.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(300);
      flushSolid();
      const tooltip = document.querySelector('[role="tooltip"] .model-change-tooltip');
      expect(tooltip).not.toBeNull();
      expect(tooltip?.textContent).not.toContain('⚡');
      expect(tooltip?.querySelectorAll('.model-speed-icon')).toHaveLength(count);
    }
  );

  it('does not treat manual compaction as a reasoning-level change', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5.4': {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              capabilities: { reasoning: true, toolcall: true, attachment: true },
              cost: { input: 0, output: 0 },
              variants: { xhigh: {} },
            },
          },
        },
      ])
    );
    flushSolid();
    replaceMessages([
      {
        info: assistantMessage('assistant-1', { modelID: 'gpt-5.4', variant: 'xhigh' }),
        parts: [textPart('text-1', 'Response before compaction')],
      },
      {
        info: assistantMessage('assistant-compaction', { modelID: 'gpt-5.4' }),
        parts: [
          {
            id: 'compaction-1',
            sessionID: 'session-1',
            messageID: 'assistant-compaction',
            type: 'compaction',
            auto: false,
          },
        ],
      },
      {
        info: assistantMessage('assistant-2', { modelID: 'gpt-5.4', variant: 'xhigh' }),
        parts: [textPart('text-2', 'Response after compaction')],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('Context compacted manually');
    expect(
      container?.querySelector('.model-change-indicator:not(.assistant-dialog-summary)')
    ).toBeNull();
  });

  it('shows both provider names when only the provider changes', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            shared: {
              id: 'shared',
              name: 'Shared',
              capabilities: { toolcall: true },
              cost: { input: 0, output: 0 },
            },
          },
        },
        {
          id: 'copilot',
          name: 'GitHub Copilot',
          source: 'api',
          models: {
            shared: {
              id: 'shared',
              name: 'Shared',
              capabilities: { toolcall: true },
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    flushSolid();
    replaceMessages([
      {
        info: assistantMessage('assistant-1', { providerID: 'openai', modelID: 'shared' }),
        parts: [textPart('text-1', 'First response')],
      },
      {
        info: assistantMessage('assistant-2', { providerID: 'copilot', modelID: 'shared' }),
        parts: [textPart('text-2', 'Second response')],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const label = container?.querySelector(
      '.model-change-indicator:not(.assistant-dialog-summary) .model-change-label'
    );
    expect(label?.querySelector('.model-change-normal')?.textContent?.trim()).toBe(
      'Shared No thinking (OpenAI) → Shared No thinking (GitHub Copilot)'
    );
    expect(label?.querySelector('.model-change-narrow')?.textContent?.trim()).toBe(
      'Shared (OpenAI) → Shared (GitHub Copilot)'
    );
  });

  it.each([
    { name: 'before the next prompt', continued: true },
    { name: 'as the latest turn', continued: false },
  ])(
    'shows Interrupted before the model change of an empty interrupted response $name',
    async ({ continued }) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
      flushSolid();
      setState(
        storePath('providers', [
          {
            id: 'openai',
            name: 'OpenAI',
            source: 'api',
            models: {
              'gpt-5.4': {
                id: 'gpt-5.4',
                name: 'GPT-5.4',
                capabilities: { reasoning: true },
                cost: { input: 0, output: 0 },
                variants: { medium: {}, high: {} },
              },
            },
          },
        ])
      );
      flushSolid();
      replaceMessages([
        { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Run follow-ups')] },
        {
          info: {
            ...assistantMessage('assistant-1', {
              parentID: 'prompt',
              variant: 'medium',
              time: { created: 2, completed: 3 },
            }),
            finish: 'tool-calls',
          },
          parts: [{ ...textPart('text-1', 'Working on it'), messageID: 'assistant-1' }],
        },
        {
          info: assistantMessage('assistant-2', {
            parentID: 'prompt',
            variant: 'high',
            time: { created: 4, completed: 5 },
            error: { name: 'MessageAbortedError', data: {} },
          }),
          parts: [],
        },
        ...(continued
          ? [
              {
                info: { ...userMessage('continue'), time: { created: 6 } },
                parts: [textPart('continue-text', 'Continue')],
              },
              {
                info: {
                  ...assistantMessage('assistant-3', {
                    parentID: 'continue',
                    variant: 'high',
                    time: { created: 7, completed: 8 },
                  }),
                  finish: 'stop',
                },
                parts: [{ ...textPart('text-3', 'Resumed'), messageID: 'assistant-3' }],
              },
            ]
          : []),
      ]);
      flushSolid();

      mountList();
      await Promise.resolve();
      flushSolid();

      const row = container?.querySelector('[data-msg-id="assistant-2"]');
      const summary = row?.querySelector(':scope > .assistant-dialog-summary');
      const modelChange = row?.querySelector(
        ':scope > .model-change-indicator.model-change-after-summary'
      );
      expect(summary?.textContent).toContain('Interrupted');
      expect(modelChange?.textContent).toContain('GPT-5.4 Medium → High');
      expect(
        summary!.compareDocumentPosition(modelChange!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(
        container?.querySelectorAll('.model-change-indicator:not(.assistant-dialog-summary)')
      ).toHaveLength(1);
      expect(
        container?.querySelector('.trailing-assistant-summary-row')?.textContent ?? ''
      ).not.toContain('Interrupted');
    }
  );

  it.each([
    { placement: 'in its row', partial: false, status: 'busy' },
    { placement: 'in its row', partial: false, status: 'idle' },
    { placement: 'in the trailing slot', partial: true, status: 'busy' },
    { placement: 'in the trailing slot', partial: true, status: 'idle' },
  ] as const)(
    'keeps the model change and $placement summary while the prompt record gains text ($status)',
    async ({ partial, status }) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setState(storePath('sessions', [session('session-1')]));
      flushSolid();
      setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
      flushSolid();
      replaceMessages([
        { info: userMessage('prompt'), parts: [textPart('prompt-text', 'Run follow-ups')] },
        {
          info: {
            ...assistantMessage('assistant-1', {
              parentID: 'prompt',
              variant: 'medium',
              time: { created: 2, completed: 3 },
            }),
            finish: 'tool-calls',
          },
          parts: [{ ...textPart('text-1', 'Working on it'), messageID: 'assistant-1' }],
        },
        {
          info: assistantMessage('assistant-2', {
            parentID: 'prompt',
            variant: 'high',
            time: { created: 4, completed: 5 },
            error: { name: 'MessageAbortedError', data: {} },
          }),
          parts: partial
            ? [{ ...textPart('text-2', 'Partial output'), messageID: 'assistant-2' }]
            : [],
        },
      ]);
      flushSolid();
      mountList();
      await Promise.resolve();
      flushSolid();

      const readRow = (step: string) => {
        const row = container?.querySelector('[data-msg-id="assistant-2"]');
        const changes = container!.querySelectorAll(
          '.model-change-indicator:not(.assistant-dialog-summary)'
        );
        expect(changes, step).toHaveLength(1);
        expect(changes[0]!.closest('[data-msg-id]')?.getAttribute('data-msg-id'), step).toBe(
          'assistant-2'
        );
        expect(row?.classList.contains('interactive-item-render-empty'), step).toBe(false);
        const summary = [...container!.querySelectorAll('.assistant-dialog-summary')].find(
          (element) => element.textContent?.includes('Interrupted')
        );
        return { row, summary, change: changes[0]! };
      };
      const expectRowSummaryFirst = (step: string) => {
        const { row, summary, change } = readRow(step);
        expect(summary?.parentElement, step).toBe(row);
        expect(
          summary!.compareDocumentPosition(change) & Node.DOCUMENT_POSITION_FOLLOWING,
          step
        ).toBeTruthy();
      };

      const initial = readRow('before the prompt');
      expect(!!initial.summary?.closest('.trailing-assistant-summary-row')).toBe(partial);

      // A live prompt arrives as a metadata-only record, then its text part. The record's
      // message.updated marks the session busy before the text exists.
      upsertMessageInfo({ ...userMessage('continue'), time: { created: 6 } });
      if (status === 'busy') {
        setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
        startLoading();
      }
      flushSolid();
      await Promise.resolve();
      flushSolid();
      if (partial) readRow('after the user record');
      else expectRowSummaryFirst('after the user record');

      upsertPart({ ...textPart('continue-text', 'Continue'), messageID: 'continue' });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      // The next turn owns the trailing slot, so both placements now paint in the row.
      const prompted = readRow('after the text part');
      expect(prompted.summary?.parentElement).toBe(prompted.row);
      if (!partial) expectRowSummaryFirst('after the text part');
    }
  );

  it.each(['full message', 'record only'] as const)(
    'never duplicates a repeated edit card when a busy session receives a %s user insert',
    async (insert) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
      flushSolid();
      const completedEdit = (id: string, messageID: string, callID: string): ToolPart => ({
        ...toolPart(id, messageID, callID),
        tool: 'edit',
        state: {
          status: 'completed',
          input: { file_path: 'src/app.ts' },
          output: 'Edited src/app.ts',
          title: 'Edit src/app.ts',
          metadata: { additions: 1, deletions: 1 },
          time: { start: 1, end: 2 },
        },
      });
      replaceMessages([
        {
          info: userMessage('user-1'),
          parts: [{ ...textPart('prompt-1', 'Edit the file'), messageID: 'user-1' }],
        },
        {
          info: assistantMessage('assistant-1', {
            parentID: 'user-1',
            time: { created: 2, completed: 3 },
          }),
          parts: [completedEdit('edit-1', 'assistant-1', 'call-edit-1')],
        },
        {
          // Repeats assistant-1's trailing edit, so its leading card collapses into that one.
          info: assistantMessage('assistant-2', {
            parentID: 'user-1',
            time: { created: 4, completed: 5 },
          }),
          parts: [
            completedEdit('edit-2', 'assistant-2', 'call-edit-2'),
            { ...textPart('result-1', 'The edit is complete.'), messageID: 'assistant-2' },
          ],
        },
      ]);
      flushSolid();
      mountList();
      await Promise.resolve();
      flushSolid();

      const cards = (messageId: string) =>
        container!
          .querySelector(`[data-msg-id="${messageId}"]`)!
          .querySelectorAll('.file-change-card').length;
      expect(cards('assistant-1')).toBe(1);
      expect(cards('assistant-2')).toBe(0);

      let duplicateCards = 0;
      const observer = new MutationObserver(() => {
        const row = container!.querySelector('[data-msg-id="assistant-2"]');
        duplicateCards = Math.max(
          duplicateCards,
          row?.querySelectorAll('.file-change-card').length ?? 0
        );
      });
      observer.observe(container!, { subtree: true, childList: true });
      const settle = async (step: string) => {
        flushSolid();
        await Promise.resolve();
        flushSolid();
        expect(cards('assistant-2'), step).toBe(0);
        expect(cards('assistant-1'), step).toBe(1);
      };

      const user = { ...userMessage('user-2'), time: { created: 6 } };
      const prompt = { ...textPart('prompt-2', 'Next request'), messageID: 'user-2' };
      if (insert === 'full message') {
        upsertMessage({ info: user, parts: [prompt] });
        await settle('after the full message');
      } else {
        upsertMessageInfo(user);
        await settle('after the user record');
        upsertPart(prompt);
        await settle('after its text part');
      }
      observer.disconnect();
      expect(duplicateCards).toBe(0);
    }
  );

  it('keeps child-session streaming text out of the parent thread', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessions([
      session('session-1', { title: 'Root session', time: { created: 0, updated: 10 } }),
      session('child-1', {
        title: 'Explore Varro codebase structure',
        parentID: 'session-1',
        time: { created: 1, updated: 11 },
      }),
    ]);
    flushSolid();
    replaceMessages([
      { info: userMessage('user-root-1'), parts: [textPart('text-root-1', 'Root prompt')] },
      {
        info: assistantMessage('assistant-child-1', {
          sessionID: 'child-1',
          mode: 'subagent',
          agent: 'explore',
          parentID: 'assistant-root-1',
          time: { created: 4 },
        }),
        parts: [
          {
            id: 'text-child-1',
            sessionID: 'child-1',
            messageID: 'assistant-child-1',
            type: 'text',
            text: 'Partial subagent result',
          },
        ],
      },
    ]);
    flushSolid();
    setState(storePath('streamingPartId', 'text-child-1'));
    flushSolid();
    setState(storePath('streamingText', 'Partial subagent result that should stay hidden'));
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('Root prompt');
    expect(container?.textContent).not.toContain('Partial subagent result');
    expect(container?.textContent).not.toContain('should stay hidden');
  });

  it('shows child-session assistant messages when the child session is active', async () => {
    setState(storePath('activeSessionId', 'child-1'));
    flushSolid();
    setSessions([
      session('session-1', { title: 'Root session', time: { created: 0, updated: 10 } }),
      session('child-1', {
        title: 'Explore Varro codebase structure',
        parentID: 'session-1',
        time: { created: 1, updated: 11 },
      }),
    ]);
    flushSolid();
    replaceMessages([
      { info: userMessage('user-root-1'), parts: [textPart('text-root-1', 'Root prompt')] },
      {
        info: assistantMessage('assistant-child-1', {
          sessionID: 'child-1',
          mode: 'subagent',
          agent: 'explore',
          parentID: 'assistant-root-1',
          time: { created: 4, completed: 5 },
        }),
        parts: [
          {
            id: 'text-child-1',
            sessionID: 'child-1',
            messageID: 'assistant-child-1',
            type: 'text',
            text: 'Subagent result',
          },
        ],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).not.toContain('Root prompt');
    expect(container?.textContent).toContain('Subagent result');
  });
});

describe('MessageList loading row', () => {
  it.each(['text', 'reasoning', 'assistant'] as const)(
    'counts from completed %s events but ignores child-session completions',
    async (kind) => {
      vi.setSystemTime(140_000);
      flushSolid();
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
      flushSolid();
      const part: Part = {
        id: 'done',
        sessionID: 'session-1',
        messageID: 'assistant-1',
        type: kind === 'reasoning' ? 'reasoning' : 'text',
        text: kind === 'reasoning' ? 'Analyzed' : 'I will continue.',
        time: { start: 60_000, end: kind === 'assistant' ? undefined : 80_000 },
      };
      replaceMessages([
        { info: userMessage('user-1'), parts: [textPart('prompt', 'Continue')] },
        {
          info: {
            ...assistantMessage('assistant-1', {
              parentID: 'user-1',
              time: { created: 50_000, completed: kind === 'assistant' ? 80_000 : undefined },
            }),
            finish: 'tool-calls',
          },
          parts: [part],
        },
        {
          info: assistantMessage('assistant-2', { parentID: 'user-1', time: { created: 90_000 } }),
          parts: [],
        },
        {
          info: assistantMessage('child', {
            sessionID: 'child-1',
            mode: 'subagent',
            parentID: 'assistant-2',
            time: { created: 90_000, completed: 99_000 },
          }),
          parts: [],
        },
      ]);
      flushSolid();
      startLoading(50_000);
      flushSolid();
      markLoadingActivity();
      flushSolid();
      mountList();
      await vi.advanceTimersByTimeAsync(2_500);
      flushSolid();
      expect(container?.querySelector('.loading-elapsed')?.textContent).toBe('1m 02s');
    }
  );

  it('hides the loading row once a running tool timer mounts', async () => {
    vi.setSystemTime(64_000);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
    flushSolid();
    const tool = toolPart('tool-active', 'assistant-1');
    tool.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      time: { start: 1 },
    };
    replaceMessages([
      { info: userMessage('user-1'), parts: [textPart('prompt', 'Run tests')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1', time: { created: 1 } }),
        parts: [
          {
            id: 'last-completed-event',
            sessionID: 'session-1',
            messageID: 'assistant-1',
            type: 'text',
            text: 'Running tests.',
            time: { start: 1_000, end: 4_000 },
          },
          tool,
        ],
      },
    ]);
    flushSolid();
    startLoading(1);
    flushSolid();
    mountList();
    expect(container?.querySelector('.loading-elapsed')?.textContent).toBe('1m 00s');
    await vi.advanceTimersByTimeAsync(1_000);
    flushSolid();
    expect(container?.querySelector('.tool-invocation-duration')?.textContent).toBe('1m 5s');
    expect(container?.querySelector('.interactive-loading-row')?.classList).toContain(
      'is-reserved'
    );
    vi.setSystemTime(65_001);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_000);
    flushSolid();
    expect(container?.querySelector('.tool-invocation-duration')?.textContent).toBe('1m 6s');
    expect(container?.querySelector('.interactive-loading-row')?.classList).toContain(
      'is-reserved'
    );
    expect(container?.querySelector('.loading-verb')?.textContent).not.toBe('Waiting');
  });

  it.each(['completed', 'error'] as const)(
    'counts from the latest %s tool in the current turn and hides the timer at completion',
    async (status) => {
      vi.setSystemTime(140_000);
      flushSolid();
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
      flushSolid();
      const tool = toolPart('finished', 'assistant-1');
      tool.state =
        status === 'completed'
          ? {
              status,
              input: {},
              output: '',
              title: 'Done',
              metadata: {},
              time: { start: 60_000, end: 80_000 },
            }
          : { status, input: {}, error: 'Failed', time: { start: 60_000, end: 80_000 } };
      replaceMessages([
        {
          info: assistantMessage('old', {
            parentID: 'old-prompt',
            time: { created: 1, completed: 99_000 },
          }),
          parts: [],
        },
        { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Continue')] },
        {
          info: assistantMessage('assistant-1', { parentID: 'user-1', time: { created: 50_000 } }),
          parts: [tool],
        },
      ]);
      flushSolid();
      startLoading(50_000);
      flushSolid();
      markLoadingActivity();
      flushSolid();
      mountList();
      await Promise.resolve();
      flushSolid();
      await vi.advanceTimersByTimeAsync(2_500);
      flushSolid();
      const verb = container?.querySelector('.loading-verb')?.textContent;
      expect(container?.querySelector('.loading-elapsed')?.textContent).toBe('1m 02s');
      upsertPart({ ...tool, state: { ...tool.state, time: { start: 60_000, end: Date.now() } } });
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(container?.querySelector('.loading-elapsed')).toBeNull();
      expect(container?.querySelector('.loading-verb')?.textContent).toBe(verb);
      await vi.advanceTimersByTimeAsync(10_500);
      flushSolid();
      expect(container?.querySelector('.loading-elapsed')).toBeNull();
    }
  );

  it('shows hours and minutes without seconds for hour-long durations', async () => {
    vi.setSystemTime(69 * 60_000 + 32_000);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    startLoading(0);
    flushSolid();
    markLoadingActivity();
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.loading-elapsed')?.textContent).toBe('1h 9m');
  });

  it('replaces the reserved row with the worked summary when an existing chat loads', async () => {
    setSessions([session('session-1', { time: { created: 1, updated: 2 } })]);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(storePath('messagesLoading', true));
    flushSolid();
    replaceMessages([]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(
      container?.querySelector('.interactive-loading-row')?.classList.contains('is-reserved')
    ).toBe(true);

    replaceMessages([
      {
        info: { ...userMessage('user-1'), time: { created: 1_000 } },
        parts: [textPart('text-user-1', 'Prompt')],
      },
      {
        info: assistantMessage('assistant-1', {
          time: { created: 2_000, completed: 11_000 },
          tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        parts: [textPart('text-assistant-1', 'Final response')],
      },
    ]);
    flushSolid();
    setState(storePath('messagesLoading', false));
    flushSolid();
    stopLoading();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('10s ↑ 42 ↓ 7');
    expect(
      container?.querySelector('.interactive-loading-row.trailing-assistant-summary-row')
    ).toBeInstanceOf(HTMLDivElement);
  });

  it('marks the loading row as stale after prolonged inactivity', async () => {
    vi.setSystemTime(0);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    startLoading(0);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
    expect(container?.textContent).not.toContain('No updates');

    vi.advanceTimersByTime(91_000);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('No updates for 1 min');
    expect(container?.querySelector('.loading-action')).toBeInstanceOf(HTMLButtonElement);
  });

  it('shows the loading row while visible reasoning is streaming', async () => {
    openSession([
      { info: assistantMessage('message-1'), parts: [reasoningPart('reason-1', 'Analyzing')] },
    ]);
    setState(storePath('streamingPartId', 'reason-1'));
    flushSolid();
    setState(storePath('streamingText', 'Analyzing'));
    flushSolid();
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
  });

  it('shows the loading row while hidden reasoning is streaming', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setShowThinkingPreference(false);
    flushSolid();
    replaceMessages([
      { info: assistantMessage('message-1'), parts: [reasoningPart('reason-1', 'Analyzing')] },
    ]);
    flushSolid();
    setState(storePath('streamingPartId', 'reason-1'));
    flushSolid();
    setState(storePath('streamingText', 'Analyzing'));
    flushSolid();
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
  });

  it('shows the loading row while the active session status is busy', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(false);
  });

  it('shows the loading row while automatic permission review is in progress', async () => {
    setSessions([session('session-1'), session('child-1', { parentID: 'session-1' })]);
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('sessionAutoPermissionCounts', 'child-1', {
        inFlight: 1,
        approved: 0,
        rejected: 0,
      })
    );
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(false);
    expect(row?.textContent).toContain('Thinking');
  });

  it('keeps the loading row while the visible assistant reply is incomplete', async () => {
    openSession([{ info: assistantMessage('message-1', { time: { created: 1 } }), parts: [] }]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    stopLoading();
    flushSolid();
    await Promise.resolve();
    flushSolid();
    vi.advanceTimersByTime(600);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(false);
  });

  it('does not keep the loading label for older incomplete assistant replies', async () => {
    openSession([
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'First prompt')] },
      {
        info: assistantMessage('assistant-1', { time: { created: 2 } }),
        parts: [textPart('assistant-text-1', 'Intermediate answer')],
      },
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Follow-up prompt')] },
      {
        info: assistantMessage('assistant-2', { time: { created: 3, completed: 4 } }),
        parts: [textPart('assistant-text-2', 'Final answer')],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.loading-indicator')).toBeNull();
    expect(container?.querySelector('.trailing-assistant-summary-row')).toBeInstanceOf(
      HTMLDivElement
    );
  });

  it('reserves the loading row while visible text is streaming', async () => {
    openSession([{ info: assistantMessage('message-1'), parts: [textPart('text-1', 'Drafting')] }]);
    setState(storePath('streamingPartId', 'text-1'));
    flushSolid();
    setState(storePath('streamingText', 'Drafting'));
    flushSolid();
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(true);
    expect(row?.getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps Thinking hidden after a history merge interrupts unfinished reply text', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
    flushSolid();
    const reply = (text: string): MessageEntry => ({
      info: assistantMessage('message-1', { time: { created: 1 } }),
      parts: [textPart('text-1', text)],
    });
    replaceMessages([reply('')]);
    flushSolid();
    setState(storePath('streamingPartId', 'text-1'));
    setState(storePath('streamingText', 'First paragraph.\n\n'));
    flushSolid();
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();
    const loadingRow = () => container?.querySelector('.interactive-loading-row');
    expect(loadingRow()?.classList).toContain('is-reserved');

    // A history read during a provider stall replaces the live stream with its snapshot.
    setMessagesIncremental([reply('First paragraph.\n\n')], { preserveExtraParts: true });
    flushSolid();
    expect(state.streamingPartId).toBeNull();

    await vi.advanceTimersByTimeAsync(700);
    flushSolid();
    expect(loadingRow()?.classList).toContain('is-reserved');

    // Once the text is complete, a turn that keeps working shows Thinking after the usual grace.
    upsertPart(textPart('text-1', 'First paragraph.'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(600);
    flushSolid();
    expect(loadingRow()?.classList).not.toContain('is-reserved');
  });

  it('immediately hides a visible loading label when final text is committed', async () => {
    openSession([{ info: assistantMessage('message-1'), parts: [] }]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(
      container?.querySelector('.interactive-loading-row')?.classList.contains('is-reserved')
    ).toBe(false);

    upsertPart({ ...textPart('text-1', 'Final answer'), messageID: 'message-1' });
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(true);
    expect(row?.getAttribute('aria-hidden')).toBe('true');
  });

  it('re-shows the loading label when committed commentary remains genuinely busy', async () => {
    openBusySession([
      {
        info: assistantMessage('message-1'),
        parts: [textPart('text-1', 'I will update the recovery path.')],
      },
    ]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList).toContain('is-reserved');

    await vi.advanceTimersByTimeAsync(599);
    flushSolid();
    expect(row?.classList).toContain('is-reserved');

    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(container?.querySelector('.interactive-loading-row')).toBe(row);
    expect(row?.classList).not.toContain('is-reserved');
    expect(row?.getAttribute('aria-hidden')).toBeNull();
  });

  it('does not re-show the loading label when committed commentary settles during grace', async () => {
    openSession([
      {
        info: assistantMessage('message-1'),
        parts: [textPart('text-1', 'The update is complete.')],
      },
    ]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(599);
    flushSolid();

    stopLoading();
    flushSolid();
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();

    expect(container?.querySelector('.loading-indicator')).toBeNull();
  });

  it('hides the loading label when final text streams after a stale running tool', async () => {
    openSession([
      {
        info: assistantMessage('assistant-1', { parentID: 'old-prompt' }),
        parts: [toolPart('tool-1', 'assistant-1')],
      },
      {
        info: assistantMessage('assistant-2', { parentID: 'new-prompt' }),
        parts: [textPart('text-2', 'Final answer')],
      },
    ]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();
    setState(storePath('streamingPartId', 'text-2'));
    flushSolid();
    setState(storePath('streamingText', 'Final answer'));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(true);
    expect(row?.getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps the loading row reserved after final visible text completes while loading settles', async () => {
    openSession([
      { info: assistantMessage('message-1'), parts: [textPart('text-1', 'Final answer')] },
    ]);
    setState(storePath('streamingPartId', 'text-1'));
    flushSolid();
    setState(storePath('streamingText', 'Final answer'));
    flushSolid();
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
    expect(
      container?.querySelector('.interactive-loading-row')?.classList.contains('is-reserved')
    ).toBe(true);

    setState(storePath('streamingPartId', null));
    flushSolid();
    setState(storePath('streamingText', ''));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    vi.advanceTimersByTime(180);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(true);
    expect(row?.getAttribute('aria-hidden')).toBe('true');
  });

  it('shows the loading row for a new prompt after the previous assistant completed', async () => {
    openSession([
      { info: userMessage('user-1'), parts: [] },
      { info: assistantMessage('message-1'), parts: [textPart('text-1', 'Final answer')] },
      { info: userMessage('user-2'), parts: [] },
    ]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(false);
  });

  it('keeps the loading row directly after the last message', async () => {
    openSession([{ info: userMessage('user-1'), parts: [textPart('user-text-1', 'Prompt')] }]);
    startLoading(1);
    flushSolid();
    requestMessageListScrollToBottom('user-1');

    mountList();
    await Promise.resolve();
    flushSolid();

    const messageRow = container?.querySelector('[data-msg-id="user-1"]');
    const loadingRow = container?.querySelector('.interactive-loading-row');
    expect(loadingRow).toBeInstanceOf(HTMLDivElement);
    expect(messageRow?.nextElementSibling).toBe(loadingRow);
  });

  it('keeps stale busy status hidden after the final assistant text completed', async () => {
    openSession([
      { info: assistantMessage('message-1'), parts: [textPart('text-1', 'Final answer')] },
    ]);
    setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(true);
    expect(row?.getAttribute('aria-hidden')).toBe('true');
  });

  it('opens on a tool that is already running without showing the loading row first', async () => {
    openSession([
      {
        info: assistantMessage('message-1'),
        parts: [textPart('text-1', 'I will update the file.'), toolPart('tool-1')],
      },
    ]);
    setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[data-activity-part-id="tool-1"]')).not.toBeNull();
    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(true);
    expect(row?.getAttribute('aria-hidden')).toBe('true');
  });

  it('hides the loading label while an active edit tool is shown inline', async () => {
    const patch = toolPart('patch-active');
    patch.tool = 'apply_patch';
    patch.state = {
      status: 'running',
      input: {
        patchText: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch',
      },
      title: 'Apply patch',
      time: { start: 1 },
    };
    setShowFileDiffs(true);
    flushSolid();
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Apply the change')] },
      {
        info: assistantMessage('message-1', {
          parentID: 'user-1',
          time: { created: 1 },
        }),
        parts: [patch],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList).toContain('is-reserved');
    expect(row?.getAttribute('aria-hidden')).toBe('true');
    expect(container?.querySelector('.loading-verb')?.textContent).not.toBe('Waiting');
  });

  it('keeps the loading label visible with a namespaced running task tool card', async () => {
    const tool = toolPart('tool-active', 'assistant-1', 'call-tool-active');
    tool.tool = 'opencode.task';
    tool.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      time: { start: 1 },
    };
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run tests')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [tool],
      },
    ]);
    setState(storePath('streamingPartId', 'tool-active'));
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.interactive-loading-row')?.classList).not.toContain(
      'is-reserved'
    );

    await vi.advanceTimersByTimeAsync(500);
    flushSolid();

    expect(container?.querySelector('.tool-invocation-task')).not.toBeNull();
    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList).not.toContain('is-reserved');
    expect(row?.getAttribute('aria-hidden')).toBeNull();
  });

  it('hides the loading label once a compact active tool row is visible', async () => {
    const tool = toolPart('tool-active', 'assistant-1', 'call-tool-active');
    tool.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      time: { start: 1 },
    };
    openBusySession([
      { info: userMessage('user-1'), parts: [textPart('prompt-1', 'Run tests')] },
      {
        info: assistantMessage('assistant-1', { parentID: 'user-1' }),
        parts: [tool],
      },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[data-activity-part-id="tool-active"]')).not.toBeNull();
    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList).toContain('is-reserved');
    expect(row?.getAttribute('aria-hidden')).toBe('true');
    expect(container?.querySelector('.loading-verb')?.textContent).not.toBe('Waiting');
  });

  it('re-shows the loading row only after a sustained visible-stream gap', async () => {
    openSession([
      {
        info: assistantMessage('message-1'),
        parts: [textPart('text-1', '[Working directory: /workspace]')],
      },
    ]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);

    setState(storePath('streamingPartId', 'text-1'));
    flushSolid();
    setState(storePath('streamingText', 'Drafting'));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
    expect(
      container?.querySelector('.interactive-loading-row')?.classList.contains('is-reserved')
    ).toBe(true);

    setState(storePath('streamingPartId', null));
    flushSolid();
    setState(storePath('streamingText', ''));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    vi.advanceTimersByTime(599);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
    expect(
      container?.querySelector('.interactive-loading-row')?.classList.contains('is-reserved')
    ).toBe(true);

    vi.advanceTimersByTime(1);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
    expect(
      container?.querySelector('.interactive-loading-row')?.classList.contains('is-reserved')
    ).toBe(false);
  });

  it('does not flash the loading row when the final event arrives during the stream grace period', async () => {
    openSession([
      {
        info: assistantMessage('message-1'),
        parts: [textPart('text-1', '[Working directory: /workspace]')],
      },
    ]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    setState(storePath('streamingPartId', 'text-1'));
    flushSolid();
    setState(storePath('streamingText', 'Final response'));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    setState(storePath('streamingPartId', null));
    flushSolid();
    setState(storePath('streamingText', ''));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    vi.advanceTimersByTime(599);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const row = container?.querySelector('.interactive-loading-row');
    expect(row).toBeInstanceOf(HTMLDivElement);
    expect(row?.classList.contains('is-reserved')).toBe(true);

    stopLoading();
    flushSolid();
    vi.advanceTimersByTime(1);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const settledRow = container?.querySelector('.interactive-loading-row');
    expect(settledRow == null || settledRow.classList.contains('is-reserved')).toBe(true);
  });

  it('keeps the loading row reserved across brief inactive gaps', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);

    stopLoading();
    flushSolid();
    await Promise.resolve();
    flushSolid();
    vi.advanceTimersByTime(599);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
    expect(
      container?.querySelector('.interactive-loading-row')?.classList.contains('is-reserved')
    ).toBe(true);

    startLoading(601);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);
    expect(
      container?.querySelector('.interactive-loading-row')?.classList.contains('is-reserved')
    ).toBe(false);
  });

  it('replaces the loading row immediately when the trailing worked summary settles', async () => {
    openSession([
      {
        info: { ...userMessage('user-1'), time: { created: 1_000 } },
        parts: [textPart('text-user-1', 'Prompt')],
      },
      {
        info: assistantMessage('assistant-1', {
          time: { created: 2_000, completed: 11_000 },
          tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        parts: [textPart('text-assistant-1', 'Interim update')],
      },
    ]);
    startLoading(11_000);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[aria-label="Worked for"]')).toBeNull();

    stopLoading();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('10s ↑ 42 ↓ 7');
    expect(container?.querySelector('.trailing-assistant-summary-row')).toBeInstanceOf(
      HTMLDivElement
    );
    expect(
      container?.querySelector('.trailing-assistant-summary-row .loading-indicator')
    ).toBeNull();
  });

  it('shows the worked summary when a completed response is loaded directly in a fork', async () => {
    setState(storePath('activeSessionId', 'forked-session'));
    flushSolid();
    replaceMessages([
      {
        info: {
          ...userMessage('user-1'),
          sessionID: 'forked-session',
          time: { created: 1_000 },
        },
        parts: [textPart('text-user-1', 'Prompt')],
      },
      {
        info: assistantMessage('assistant-1', {
          sessionID: 'forked-session',
          time: { created: 2_000, completed: 11_000 },
          tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        parts: [textPart('text-assistant-1', 'Final response')],
      },
    ]);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('10s ↑ 42 ↓ 7');
    expect(container?.querySelector('.trailing-assistant-summary-row')).toBeInstanceOf(
      HTMLDivElement
    );
  });

  it.each(['busy', 'retry', 'loading', 'streaming'] as const)(
    'revokes a retained worked summary as soon as %s resumes',
    async (workingState) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      const completedDialog: MessageEntry[] = [
        {
          info: { ...userMessage('user-1'), time: { created: 1_000 } },
          parts: [textPart('text-user-1', 'Prompt')],
        },
        {
          info: assistantMessage('assistant-1', {
            time: { created: 2_000, completed: 11_000 },
            tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
          parts: [textPart('text-assistant-1', 'Final response')],
        },
      ];
      replaceMessages(completedDialog);
      flushSolid();

      mountList();
      await Promise.resolve();
      flushSolid();

      const workedRow = container?.querySelector('.trailing-assistant-summary-row');
      expect(workedRow).toBeInstanceOf(HTMLDivElement);

      (() => {
        if (workingState === 'loading') startLoading(12_000);
        else if (workingState === 'streaming') {
          setState(storePath('streamingPartId', 'text-assistant-1'));
          setState(storePath('streamingText', 'Final response'));
        } else {
          setState(
            storePath(
              'sessionStatus',
              'session-1',
              workingState === 'busy'
                ? { type: 'busy' }
                : { type: 'retry', attempt: 1, message: 'Retrying', next: 20_000 }
            )
          );
        }
      })();
      await Promise.resolve();
      flushSolid();
      vi.advanceTimersByTime(700);
      flushSolid();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('.trailing-assistant-summary-row')).toBeNull();
      expect(container?.querySelector('.assistant-dialog-summary')).toBeNull();

      (() => {
        setState(storePath('streamingPartId', 'text-assistant-1'));
        setState(storePath('streamingText', 'Final response'));
      })();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('.trailing-assistant-summary-row')).toBeNull();
      expect(container?.querySelector('.assistant-dialog-summary')).toBeNull();

      replaceMessages([
        completedDialog[0]!,
        {
          info: assistantMessage('assistant-1', {
            time: { created: 2_000 },
            tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
          parts: [textPart('text-assistant-1', 'Final response')],
        },
      ]);
      flushSolid();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('.trailing-assistant-summary-row')).toBeNull();
      expect(container?.querySelector('.assistant-dialog-summary')).toBeNull();

      (() => {
        setState(storePath('streamingPartId', null));
        setState(storePath('streamingText', ''));
        stopLoading();
        setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
        replaceMessages(completedDialog);
      })();
      await Promise.resolve();
      flushSolid();
      expect(container?.querySelector('.trailing-assistant-summary-row')).not.toBeNull();
      expect(container?.textContent).toContain('10s ↑ 42 ↓ 7');
      expect(container?.querySelector('.loading-indicator')).toBeNull();

      (() => {
        startLoading(13_000);
        replaceMessages([
          ...completedDialog,
          {
            info: { ...userMessage('user-2'), time: { created: 13_000 } },
            parts: [textPart('text-user-2', 'Follow-up prompt')],
          },
        ]);
      })();
      await Promise.resolve();
      flushSolid();

      expect(container?.querySelector('.trailing-assistant-summary-row')).toBeNull();
      expect(container?.querySelector('.loading-indicator')).toBeInstanceOf(HTMLDivElement);
    }
  );

  it.each(['busy', 'retry'] as const)(
    'withholds the completed-turn summary while a nested subagent is %s',
    async (status) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      setSessions([
        session('session-1'),
        session('child-1', { parentID: 'session-1' }),
        session('child-2', { parentID: 'child-1' }),
        session('unrelated'),
      ]);
      flushSolid();
      const completed = assistantMessage('assistant-1', {
        time: { created: 2_000, completed: 11_000 },
        tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      completed.finish = 'stop';
      replaceMessages([
        {
          info: { ...userMessage('user-1'), time: { created: 1_000 } },
          parts: [textPart('text-user-1', 'Run the checks')],
        },
        {
          info: completed,
          parts: [textPart('text-assistant-1', 'Finishing validation with subagents.')],
        },
      ]);
      flushSolid();
      setStateRecord('sessionStatus', {
        'session-1': { type: 'idle' },
        'child-1': { type: 'busy' },
        'child-2':
          status === 'busy'
            ? { type: 'busy' }
            : { type: 'retry', attempt: 1, message: 'Retrying', next: 20_000 },
        unrelated: { type: 'busy' },
      });
      flushSolid();
      mountList();
      await vi.advanceTimersByTimeAsync(700);
      flushSolid();

      const expectPending = () => {
        expect(container?.querySelector('.trailing-assistant-summary-row')).toBeNull();
        expect(container?.querySelector('[aria-label="Worked for"]')).toBeNull();
        expect(container?.querySelector('.loading-indicator')).not.toBeNull();
        expect(container?.textContent).toContain('Finishing validation with subagents.');
      };
      expectPending();
      setState(storePath('sessionStatus', 'child-1', { type: 'idle' }));
      flushSolid();
      await vi.advanceTimersByTimeAsync(700);
      flushSolid();
      expectPending();

      setState(storePath('sessionStatus', 'child-2', { type: 'idle' }));
      flushSolid();
      await vi.advanceTimersByTimeAsync(700);
      flushSolid();
      expect(container?.querySelector('.trailing-assistant-summary-row')).not.toBeNull();
      expect(container?.querySelector('.loading-indicator')).toBeNull();

      // A later child status must also revoke a summary that already took ownership.
      setState(storePath('sessionStatus', 'child-2', { type: 'busy' }));
      flushSolid();
      await vi.advanceTimersByTimeAsync(700);
      flushSolid();
      expectPending();
    }
  );

  it.each(['busy', 'retry', 'loading', 'streaming'] as const)(
    'withholds an explicitly terminal worked summary while %s remains active',
    async (workingState) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      const terminalAssistant = assistantMessage('assistant-1', {
        time: { created: 2_000, completed: 11_000 },
        tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      terminalAssistant.finish = 'stop';
      replaceMessages([
        {
          info: { ...userMessage('user-1'), time: { created: 1_000 } },
          parts: [textPart('text-user-1', 'Prompt')],
        },
        {
          info: terminalAssistant,
          parts: [textPart('text-assistant-1', 'Final response')],
        },
      ]);
      flushSolid();
      if (workingState === 'loading') startLoading(1_000);
      else if (workingState === 'streaming') {
        setState(storePath('streamingPartId', 'text-assistant-1'));
        flushSolid();
        setState(storePath('streamingText', 'Final response'));
        flushSolid();
      } else {
        setState(
          storePath(
            'sessionStatus',
            'session-1',
            workingState === 'busy'
              ? { type: 'busy' }
              : { type: 'retry', attempt: 1, message: 'Retrying', next: 20_000 }
          )
        );
        flushSolid();
      }
      flushSolid();

      mountList();
      await vi.advanceTimersByTimeAsync(700);
      flushSolid();

      expect(container?.querySelector('.trailing-assistant-summary-row')).toBeNull();
      expect(container?.querySelector('.assistant-dialog-summary')).toBeNull();
      if (workingState !== 'streaming')
        expect(container?.querySelector('.loading-indicator')).not.toBeNull();

      (() => {
        stopLoading();
        setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
        setState(storePath('streamingPartId', null));
        setState(storePath('streamingText', ''));
      })();
      await Promise.resolve();
      flushSolid();

      expect(container?.textContent).toContain('10s ↑ 42 ↓ 7');
      expect(container?.querySelector('.trailing-assistant-summary-row')).toBeInstanceOf(
        HTMLDivElement
      );
      expect(container?.querySelector('.loading-indicator')).toBeNull();
    }
  );

  it('shows the background process card through the final-answer and resume handoff', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const interim = assistantMessage('assistant-1', {
      time: { created: 2_000, completed: 11_000 },
    });
    interim.finish = 'stop';
    const entries: MessageEntry[] = [
      {
        info: { ...userMessage('user-1'), time: { created: 1_000 } },
        parts: [textPart('text-user-1', 'Run the tests')],
      },
      { info: interim, parts: [textPart('text-assistant-1', 'Testing is still running.')] },
    ];
    replaceMessages(entries);
    flushSolid();
    setStateRecord('sessionStatus', {
      'session-1': {
        type: 'busy',
        background: true,
        backgroundCommand: 'python3 tools/serve.py 18765',
      },
    });
    flushSolid();
    startLoading(1_000);
    flushSolid();
    mountList();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.background-process')?.textContent).toContain(
      'Background process: python3 tools/serve.py 18765'
    );
    expect(container?.querySelector('[aria-label="Worked for"]')).toBeNull();

    // The new execution can start before its first assistant message is hydrated.
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();
    setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.background-process')?.textContent).toContain(
      'Background process: python3 tools/serve.py 18765'
    );
    expect(container?.querySelector('[aria-label="Worked for"]')).toBeNull();
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();
    replaceMessages([
      ...entries,
      {
        info: assistantMessage('assistant-2', { time: { created: 12_000 } }),
        parts: [],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    vi.advanceTimersByTime(700);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.background-process')).toBeNull();
    expect(container?.querySelector('[aria-label="Worked for"]')).toBeNull();

    const final = assistantMessage('assistant-2', { time: { created: 12_000, completed: 13_000 } });
    final.finish = 'stop';
    (() => {
      replaceMessages([
        ...entries,
        { info: final, parts: [textPart('text-assistant-2', 'All checks pass.')] },
      ]);
      setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
      stopLoading();
    })();
    await Promise.resolve();
    flushSolid();
    vi.advanceTimersByTime(3_000);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.textContent).toContain('12s');
    expect(container?.querySelector('.loading-indicator')).toBeNull();
    expect(container?.querySelectorAll('.assistant-message-flow-item-final')).toHaveLength(1);
    expect(
      container?.querySelector('[data-msg-id="assistant-2"] .assistant-message-flow-item-final')
    ).not.toBeNull();
  });

  it('counts running child sessions when the background wait is a subagent', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    setSessions([
      session('session-1'),
      session('child-1', { parentID: 'session-1', title: 'Directory transfers' }),
      session('child-2', { parentID: 'session-1', title: 'Secret destination binding' }),
    ]);
    flushSolid();
    const interim = assistantMessage('assistant-1', { time: { created: 2_000, completed: 3_000 } });
    interim.finish = 'stop';
    replaceMessages([
      {
        info: { ...userMessage('user-1'), time: { created: 1_000 } },
        parts: [textPart('text-user-1', 'Run the wave')],
      },
      { info: interim, parts: [textPart('text-assistant-1', 'Subagents are running.')] },
    ]);
    const waiting = {
      type: 'busy',
      background: true,
      backgroundCommand: 'Secret destination binding',
      backgroundKind: 'subagent',
      backgroundSessionID: 'child-2',
    } as const;
    setStateRecord('sessionStatus', {
      'session-1': waiting,
      'child-1': { type: 'busy' },
      'child-2': { type: 'busy' },
    });
    flushSolid();
    startLoading(1_000);
    flushSolid();
    mountList();
    await Promise.resolve();
    flushSolid();
    const title = () => container?.querySelector('.background-process .tool-invocation-title');
    expect(title()?.textContent).toBe('Waiting for 2 subagents');
    setStateRecord('sessionStatus', {
      'session-1': waiting,
      'child-1': { type: 'idle' },
      'child-2': { type: 'busy' },
    });
    flushSolid();
    expect(title()?.textContent).toBe('Waiting for subagent');
  });

  it('does not show a trailing worked summary before the final text response', async () => {
    const prompt = {
      info: { ...userMessage('user-1'), time: { created: 1_000 } },
      parts: [{ ...textPart('text-user-1', 'Prompt'), messageID: 'user-1' }],
    };
    const completedTool = toolPart('tool-1', 'assistant-1');
    completedTool.tool = 'todowrite';
    completedTool.state = {
      status: 'completed',
      input: { todos: [{ content: 'Run the checks', status: 'in_progress' }] },
      output: 'Updated todos',
      title: 'Updating todos',
      metadata: {},
      time: { start: 3_000, end: 10_000 },
    };
    const toolStep = {
      info: assistantMessage('assistant-1', {
        time: { created: 2_000, completed: 11_000 },
        tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
      parts: [
        { ...textPart('text-assistant-1', 'Running the checks.'), messageID: 'assistant-1' },
        completedTool,
      ],
    };
    openSession([prompt, toolStep]);
    startLoading(11_000);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    stopLoading();
    flushSolid();
    await Promise.resolve();
    flushSolid();
    vi.advanceTimersByTime(700);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('[aria-label="Worked for"]')).toBeNull();

    replaceMessages([
      prompt,
      toolStep,
      {
        info: assistantMessage('assistant-2', {
          time: { created: 12_000, completed: 13_000 },
          tokens: { input: 8, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        parts: [{ ...textPart('text-assistant-2', 'All checks pass.'), messageID: 'assistant-2' }],
      },
    ]);
    flushSolid();
    setState(storePath('streamingPartId', 'text-assistant-2'));
    flushSolid();
    setState(storePath('streamingText', 'All checks pass.'));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    vi.advanceTimersByTime(700);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('[aria-label="Worked for"]')).toBeNull();

    setState(storePath('streamingPartId', null));
    flushSolid();
    setState(storePath('streamingText', ''));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('12s ↑ 50 ↓ 10');
  });

  it('keeps a rejected permission command visible and summarizes the stopped turn', async () => {
    const rejectedCommand = toolPart('tool-1', 'assistant-1');
    rejectedCommand.tool = 'bash';
    rejectedCommand.state = {
      status: 'error',
      input: { command: 'npm run release' },
      error: 'The user rejected permission to use this specific tool call.',
      time: { start: 3_000, end: 10_000 },
    };
    const interrupted = assistantMessage('assistant-1', {
      time: { created: 2_000, completed: 11_000 },
      tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    interrupted.finish = 'tool-calls';
    openSession([
      {
        info: { ...userMessage('user-1'), time: { created: 1_000 } },
        parts: [textPart('text-user-1', 'Publish the package')],
      },
      { info: interrupted, parts: [rejectedCommand] },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(container?.querySelector('.tool-invocation-title')?.textContent).toBe('npm run release');
    expect(container?.querySelector('.tool-invocation-error-label')?.textContent).toBe('rejected');
    expect(container?.textContent).toContain('Permission rejected 10s ↑ 42 ↓ 7');
  });

  it.each([
    ['bash', 'The user rejected permission to use this specific tool call.', 'Permission rejected'],
    ['question', 'QuestionRejectedError: The user dismissed this question', 'Question skipped'],
  ])('keeps a rejected %s visible without ending a working turn', async (tool, error, label) => {
    const rejectedTool = toolPart('tool-1', 'assistant-1');
    rejectedTool.tool = tool;
    rejectedTool.state = {
      status: 'error',
      input:
        tool === 'bash'
          ? { command: 'npm run release' }
          : { questions: [{ question: 'Which version should be released?' }] },
      error,
      time: { start: 3_000, end: 10_000 },
    };
    const toolStep = assistantMessage('assistant-1', {
      time: { created: 2_000, completed: 11_000 },
      tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    toolStep.finish = 'tool-calls';
    const dialog: MessageEntry[] = [
      {
        info: { ...userMessage('user-1'), time: { created: 1_000 } },
        parts: [textPart('text-user-1', 'Help with the release')],
      },
      { info: toolStep, parts: [rejectedTool] },
    ];
    openSession(dialog);
    // Authoritative busy status must suffice even without local loading state.
    setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
    flushSolid();
    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-dialog-summary')).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(
      container?.querySelector(
        tool === 'bash' ? '.tool-invocation-error-label' : '.question-summary-answer'
      )?.textContent
    ).toBe(tool === 'bash' ? 'rejected' : 'Skipped');

    setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.assistant-dialog-summary')?.textContent).toContain(label);

    setStateRecord('sessionStatus', { 'session-1': { type: 'busy' } });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    vi.advanceTimersByTime(700);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.assistant-dialog-summary')).toBeNull();

    const finalAnswer = assistantMessage('assistant-2', {
      time: { created: 12_000, completed: 13_000 },
      tokens: { input: 8, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    finalAnswer.finish = 'stop';
    (() => {
      replaceMessages([
        ...dialog,
        {
          info: finalAnswer,
          parts: [
            { ...textPart('text-assistant-2', 'No release was needed.'), messageID: 'assistant-2' },
          ],
        },
      ]);
      setStateRecord('sessionStatus', { 'session-1': { type: 'idle' } });
    })();
    await vi.advanceTimersByTimeAsync(300);
    flushSolid();

    expect(container?.querySelectorAll('.assistant-dialog-summary')).toHaveLength(1);
    expect(container?.querySelector('.assistant-dialog-summary')?.textContent).toContain(
      '12s ↑ 50 ↓ 10'
    );
    expect(container?.querySelector('.assistant-dialog-summary')?.textContent).not.toContain(label);
    expect(
      container?.querySelector(
        tool === 'bash' ? '.tool-invocation-error-label' : '.question-summary-answer'
      )?.textContent
    ).toBe(tool === 'bash' ? 'rejected' : 'Skipped');
  });

  it('shows a skipped question as a stopped turn instead of a failure', async () => {
    const skippedQuestion = toolPart('tool-1', 'assistant-1');
    skippedQuestion.tool = 'question';
    skippedQuestion.state = {
      status: 'error',
      input: { questions: [{ question: 'Which identifier should be used?' }] },
      error: 'QuestionRejectedError: The user dismissed this question',
      time: { start: 3_000, end: 10_000 },
    };
    const interrupted = assistantMessage('assistant-1', {
      time: { created: 2_000, completed: 11_000 },
      tokens: { input: 42, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    interrupted.finish = 'tool-calls';
    openSession([
      {
        info: { ...userMessage('user-1'), time: { created: 1_000 } },
        parts: [textPart('text-user-1', 'Help identify this machine')],
      },
      { info: interrupted, parts: [skippedQuestion] },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(container?.querySelector('.question-summary-title')?.textContent).toBe(
      'Question skipped'
    );
    expect(container?.querySelector('.question-summary-answer')?.textContent).toBe('Skipped');
    expect(container?.querySelector('.tool-invocation-error-label')).toBeNull();
    expect(container?.textContent).toContain('Question skipped 10s ↑ 42 ↓ 7');
  });

  it('does not render the loading row in a draft session when stale messages leak in', async () => {
    openSession([
      {
        info: assistantMessage('message-1', { time: { created: 1 } }),
        parts: [textPart('text-1', 'Generating response')],
      },
    ]);
    startLoading(1);
    flushSolid();

    mountList();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeInstanceOf(HTMLDivElement);

    setState(storePath('activeSessionId', null));
    flushSolid();
    replaceMessages([]);
    flushSolid();
    stopLoading();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeNull();

    replaceMessages([
      {
        info: assistantMessage('stale-1', { time: { created: 1 } }),
        parts: [textPart('stale-text-1', 'Leftover from the previous session')],
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.interactive-loading-row')).toBeNull();
  });
});
