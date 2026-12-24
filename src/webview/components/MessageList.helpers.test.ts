import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { replaceMessages, setSessions, setState, skipPlanSession } from '../lib/state';
import type { MessageEntry, Permission, QuestionRequest } from '../types';
import {
  MessageList,
  getActiveTurnMessageId,
  getActiveTurnNavigationMessageId,
  getPromptNumberMap,
} from './MessageList';
import {
  getStandalonePermissionPrompts,
  getStandaloneQuestionPrompts,
  reconcilePendingPermissionSequence,
} from './message-list/pending-prompts';
import { getRenderedMessages } from './message-list/thread-visibility';
import { getUserMessageNavigationPreviews } from './message-list/sticky-preview';
import {
  buildPlanDocumentContent,
  buildPlanImplementationPrompt,
  getLatestPlanImplementationMessageId,
  shouldShowPlanImplementationAction,
} from './message-list/plan-actions';
import * as toolCallMatching from '../lib/tool-call-matching';
import { calculateVirtualRange } from './message-list/virtualization';
import {
  clearSessionMessageWindowState,
  resetSessionMessageWindowForRefetch,
  setSessionHistoryCursor,
  setSessionHistoryPromptCursor,
  setSessionHistoryPrompts,
} from '../lib/message-window';
import { client } from '../lib/client';
import { deferred } from '../test-fixtures';
import { SESSION_RESUME_PROMPT } from '../../shared/session-pauses';
import {
  assistantMessage,
  entry,
  installMessageListTestEnvironment,
  textPart,
  toolPart,
  userMessage,
  setStateRecord,
  session,
  openSession,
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

describe('MessageList prompt numbers', () => {
  beforeEach(() => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('X11; Linux x86_64');
  });

  it('groups automatic completions with tools and restores their details on expansion', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const command = toolPart('command', 'assistant-1');
    command.state = {
      status: 'completed',
      input: { command: 'npm test' },
      output: 'Started in background',
      title: 'npm test',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    const completion = {
      ...textPart(
        'completion',
        '<shell id="sh_1" state="failed" command="npm test">Test failure details</shell>',
        { synthetic: true }
      ),
      messageID: 'automatic',
    };
    replaceMessages([
      { info: userMessage('user-1'), parts: [textPart('prompt', 'Run tests')] },
      { info: assistantMessage('assistant-1'), parts: [command] },
      { info: userMessage('automatic'), parts: [completion] },
    ]);
    flushSolid();
    mountList();
    await Promise.resolve();
    flushSolid();
    const summary = container!.querySelector<HTMLButtonElement>('.assistant-activity-summary')!;
    expect(container!.querySelectorAll('.assistant-activity-summary')).toHaveLength(1);
    expect(summary.textContent).toBe('Explored: 1 command, 1 failed');
    const automatic = () => container!.querySelector('[data-msg-id="automatic"]')!;
    expect(automatic().classList.contains('interactive-item-render-empty')).toBe(true);
    summary.click();
    flushSolid();
    expect(automatic().classList.contains('interactive-item-render-empty')).toBe(false);
    const header = automatic().querySelector<HTMLButtonElement>('.tool-invocation-header')!;
    expect(header.textContent).toContain('Background command failed: npm test');
    header.click();
    flushSolid();
    expect(automatic().textContent).toContain('Test failure details');
    summary.click();
    flushSolid();
    expect(automatic().classList.contains('interactive-item-render-empty')).toBe(true);
    expect(completion.type).toBe('text');
  });

  it('excludes automatic actions from prompt numbers and navigation', () => {
    const messages = [
      { info: userMessage('user-1'), parts: [textPart('first', 'First prompt')] },
      {
        info: userMessage('automatic'),
        parts: [textPart('auto', 'Internal instructions', { synthetic: true })],
      },
      { info: userMessage('user-2'), parts: [textPart('second', 'Second prompt')] },
    ];
    expect([...getPromptNumberMap(messages)]).toEqual([
      ['user-1', 1],
      ['user-2', 1],
    ]);
    expect(getUserMessageNavigationPreviews(messages).map((preview) => preview.id)).toEqual([
      'user-1',
      'user-2',
    ]);
  });

  it('skips agent messages in prompt numbers, navigation and active turn selection', () => {
    const messages: MessageEntry[] = [
      { info: userMessage('user-1'), parts: [textPart('first', 'First prompt')] },
      { info: assistantMessage('answer'), parts: [] },
      {
        info: { ...userMessage('agent'), originSessionID: 'ses_sender', delivery: 'queue' },
        parts: [textPart('incoming', 'Agent update')],
      },
      { info: userMessage('user-2'), parts: [textPart('second', 'Second prompt')] },
    ];
    expect([...getPromptNumberMap(messages)]).toEqual([
      ['user-1', 1],
      ['user-2', 2],
    ]);
    expect(getUserMessageNavigationPreviews(messages).map(({ id }) => id)).toEqual([
      'user-1',
      'user-2',
    ]);
    expect(getActiveTurnMessageId(messages, 2, null, null)).toBe('user-1');
  });

  it('numbers user prompts in transcript order', () => {
    const numbers = getPromptNumberMap([
      { info: userMessage('user-1'), parts: [textPart('first', 'First prompt')] },
      { info: assistantMessage('assistant-1'), parts: [] },
      { info: userMessage('user-2'), parts: [textPart('second', 'Second prompt')] },
    ]);

    expect([...numbers]).toEqual([
      ['user-1', 1],
      ['user-2', 2],
    ]);
  });

  it('does not count generated follow-up actions as user prompts or navigation dots', () => {
    const messages = [
      { info: userMessage('user-1'), parts: [textPart('first', 'Review the parser')] },
      { info: assistantMessage('review'), parts: [textPart('review-text', 'One bug remains')] },
      {
        info: { ...userMessage('followup'), followupTitle: 'Fix reported issue' },
        parts: [textPart('followup-text', 'Fix only the reported parser bug.')],
      },
      { info: assistantMessage('fix'), parts: [] },
      { info: userMessage('user-2'), parts: [textPart('second', 'Explain the fix')] },
    ];
    expect([...getPromptNumberMap(messages)]).toEqual([
      ['user-1', 1],
      ['user-2', 2],
    ]);
    expect(getUserMessageNavigationPreviews(messages).map(({ id }) => id)).toEqual([
      'user-1',
      'user-2',
    ]);
  });

  it('skips compaction, empty, and resume entries without consuming numbers or navigation dots', () => {
    const messages: MessageEntry[] = [
      { info: userMessage('user-1'), parts: [textPart('first', 'First prompt')] },
      {
        info: userMessage('compaction'),
        parts: [
          {
            id: 'compact',
            sessionID: 'session-1',
            messageID: 'compaction',
            type: 'compaction',
            auto: true,
          },
        ],
      },
      { info: userMessage('empty'), parts: [] },
      { info: userMessage('blank'), parts: [textPart('blank-text', '  ')] },
      { info: userMessage('resume'), parts: [textPart('resume-text', SESSION_RESUME_PROMPT)] },
      {
        info: userMessage('image'),
        parts: [
          {
            id: 'image-file',
            sessionID: 'session-1',
            messageID: 'image',
            type: 'file',
            mime: 'image/png',
            url: 'file:///image.png',
          },
        ],
      },
      { info: userMessage('user-2'), parts: [textPart('second', 'Second prompt')] },
    ];

    expect([...getPromptNumberMap(messages)]).toEqual([
      ['user-1', 1],
      ['image', 1],
      ['user-2', 1],
    ]);
    expect(
      getUserMessageNavigationPreviews(messages).map(({ id, index }) => ({ id, index }))
    ).toEqual([
      { id: 'user-1', index: 0 },
      { id: 'image', index: 5 },
      { id: 'user-2', index: 6 },
    ]);
  });

  it('shows prompt counters only while Alt is held', async () => {
    openSession([
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'First prompt')] },
      {
        info: assistantMessage('assistant-1'),
        parts: [textPart('assistant-text-1', 'First response')],
      },
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Second prompt')] },
    ]);

    mountList();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.prompt-number-badge')).toBeNull();
    expect(container?.querySelectorAll('.message-sent-time')).toHaveLength(2);
    expect(
      [...(container?.querySelectorAll('.message-sent-time') ?? [])].every(
        (timestamp) => !timestamp.classList.contains('is-visible')
      )
    ).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    expect(
      [...(container?.querySelectorAll('.message-sent-time') ?? [])].every((timestamp) =>
        timestamp.classList.contains('is-visible')
      )
    ).toBe(true);
    await vi.waitFor(() => {
      expect(
        [...(container?.querySelectorAll('.user-message-card .prompt-number-badge') ?? [])].map(
          (badge) => badge.textContent
        )
      ).toEqual(['1', '2']);
    });
    flushSolid();

    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.prompt-number-badge')).toBeNull();
    expect(
      [...(container?.querySelectorAll('.message-sent-time') ?? [])].every(
        (timestamp) => !timestamp.classList.contains('is-visible')
      )
    ).toBe(true);
  });

  it.each<[string, boolean]>([
    ['Windows NT 10.0; Win64; x64', true],
    ['Macintosh; Intel Mac OS X 10_15_7', false],
    ['X11; Linux x86_64', false],
  ])(
    'shows counters on repeated Alt holds on %s, suppressing the menu only on Windows',
    async (userAgent, suppressAltMenu) => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
      openSession([{ info: userMessage('user-1'), parts: [textPart('prompt', 'First prompt')] }]);
      mountList();
      const composer = document.createElement('textarea');
      container!.append(composer);
      composer.focus();
      flushSolid();
      for (let press = 0; press < 3; press += 1) {
        const down = new KeyboardEvent('keydown', {
          key: 'Alt',
          altKey: true,
          bubbles: true,
          cancelable: true,
        });
        composer.dispatchEvent(down);
        flushSolid();
        expect(down.defaultPrevented).toBe(suppressAltMenu);
        expect(document.activeElement).toBe(composer);
        await vi.waitFor(() => {
          expect(container!.querySelector('.prompt-number-badge')?.textContent).toBe('1');
        });
        flushSolid();
        const up = new KeyboardEvent('keyup', { key: 'Alt', bubbles: true, cancelable: true });
        composer.dispatchEvent(up);
        flushSolid();
        expect(up.defaultPrevented).toBe(suppressAltMenu);
        expect(document.activeElement).toBe(composer);
        expect(container!.querySelector('.prompt-number-badge')).toBeNull();
      }
    }
  );

  it('uses Alt mouse state and clears counters on blur on Windows, leaving Ctrl alone', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0; Win64; x64');
    openSession([{ info: userMessage('user-1'), parts: [textPart('prompt', 'First prompt')] }]);
    mountList();
    const ctrlDown = new KeyboardEvent('keydown', { key: 'Control', cancelable: true });
    window.dispatchEvent(ctrlDown);
    flushSolid();
    expect(ctrlDown.defaultPrevented).toBe(false);
    window.dispatchEvent(new MouseEvent('mousemove', { ctrlKey: true }));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container!.querySelector('.prompt-number-badge')).toBeNull();

    window.dispatchEvent(new MouseEvent('mousemove', { altKey: true }));
    flushSolid();
    await vi.waitFor(() => {
      expect(container!.querySelector('.prompt-number-badge')?.textContent).toBe('1');
    });
    flushSolid();
    const ctrlUp = new KeyboardEvent('keyup', { key: 'Control', altKey: true, cancelable: true });
    window.dispatchEvent(ctrlUp);
    flushSolid();
    expect(ctrlUp.defaultPrevented).toBe(false);
    expect(container!.querySelector('.prompt-number-badge')).not.toBeNull();
    window.dispatchEvent(new MouseEvent('mousemove', { ctrlKey: true }));
    flushSolid();
    expect(container!.querySelector('.prompt-number-badge')).toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    expect(container!.querySelector('.prompt-number-badge')).not.toBeNull();
    window.dispatchEvent(new Event('blur'));
    flushSolid();
    expect(container!.querySelector('.prompt-number-badge')).toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    expect(container!.querySelector('.prompt-number-badge')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
    flushSolid();
    expect(container!.querySelector('.prompt-number-badge')).toBeNull();
  });

  it.each<KeyboardEventInit>([
    { key: 'Control', ctrlKey: true },
    { key: 'AltGraph', ctrlKey: true, altKey: true },
    { key: 'c', ctrlKey: true },
    { key: 'v', ctrlKey: true },
    { key: 'a', ctrlKey: true },
    { key: 'Alt', ctrlKey: true, altKey: true },
    { key: 'Alt', metaKey: true, altKey: true },
    { key: 'Alt', shiftKey: true, altKey: true },
    { key: 'a', altKey: true },
  ])('does not cancel modifier combinations or Ctrl shortcuts on Windows: %j', (init) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0; Win64; x64');
    mountList();
    for (const type of ['keydown', 'keyup']) {
      const event = new KeyboardEvent(type, { ...init, bubbles: true, cancelable: true });
      container!.dispatchEvent(event);
      flushSolid();
      expect(event.defaultPrevented).toBe(false);
    }
  });

  it('cancels Windows bare Alt before host listeners and removes capture listeners on cleanup', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0; Win64; x64');
    openSession([{ info: userMessage('user-1'), parts: [textPart('prompt', 'First prompt')] }]);
    mountList();
    const composer = document.createElement('textarea');
    container!.append(composer);
    composer.focus();
    flushSolid();
    const hostListener = vi.fn((event: KeyboardEvent) => {
      if (!event.defaultPrevented) composer.blur();
    });
    document.addEventListener('keydown', hostListener);
    flushSolid();
    document.addEventListener('keyup', hostListener);
    flushSolid();
    try {
      for (let press = 0; press < 3; press += 1) {
        composer.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Alt',
            altKey: true,
            bubbles: true,
            cancelable: true,
          })
        );
        flushSolid();
        await vi.waitFor(() => {
          expect(container!.querySelector('.prompt-number-badge')?.textContent).toBe('1');
        });
        flushSolid();
        composer.dispatchEvent(
          new KeyboardEvent('keyup', {
            key: 'Alt',
            bubbles: true,
            cancelable: true,
          })
        );
        flushSolid();
        expect(document.activeElement).toBe(composer);
        expect(container!.querySelector('.prompt-number-badge')).toBeNull();
      }
      expect(hostListener).toHaveBeenCalledTimes(6);
      cleanup!();
      flushSolid();
      cleanup = undefined;
      container!.append(composer);
      for (const type of ['keydown', 'keyup']) {
        const event = new KeyboardEvent(type, { key: 'Alt', bubbles: true, cancelable: true });
        composer.dispatchEvent(event);
        flushSolid();
        expect(event.defaultPrevented).toBe(false);
      }
    } finally {
      document.removeEventListener('keydown', hostListener);
      flushSolid();
      document.removeEventListener('keyup', hostListener);
      flushSolid();
    }
  });

  it('excludes cached prompts behind a staged rewind from numbered navigation', () => {
    const history: MessageEntry[] = Array.from({ length: 3 }, (_, index) => [
      {
        info: userMessage(`msg_0${index * 2 + 1}`),
        parts: [textPart(`text-${index}`, `Prompt ${index + 1}`)],
      },
      {
        info: assistantMessage(`msg_0${index * 2 + 2}`, {
          parentID: `msg_0${index * 2 + 1}`,
          time: { created: index * 3 + 2, completed: index * 3 + 3 },
        }),
        parts: [textPart(`answer-${index}`, `Answer ${index + 1}`)],
      },
    ]).flat();
    const labels = () =>
      [...container!.querySelectorAll('.turn-navigation-marker')].map((dot) =>
        dot.getAttribute('aria-label')
      );
    const allLabels = [
      'Go to turn 1: Prompt 1',
      'Go to turn 2: Prompt 2',
      'Go to turn 3: Prompt 3',
    ];
    setState(storePath('activeSessionId', 'session-1'));
    setSessions([session('session-1')]);
    replaceMessages(history);
    setSessionHistoryPrompts('session-1', history);
    flushSolid();
    mountList();
    expect(labels()).toEqual(allLabels);

    setSessions([session('session-1', { revert: { messageID: 'msg_05' } })]);
    flushSolid();
    expect(container?.querySelector('[data-msg-id="msg_05"]')).toBeNull();
    expect(labels()).toEqual(allLabels.slice(0, 2));

    setSessions([session('session-1')]);
    flushSolid();
    expect(labels()).toEqual(allLabels);
  });

  it('stages, clears and commits a rewind between the copied messages of a fork', () => {
    const history = [
      { info: userMessage('msg_0a_9'), parts: [textPart('p9', 'Kept prompt')] },
      { info: assistantMessage('msg_0a_10'), parts: [textPart('p10', 'Kept answer')] },
      { info: userMessage('msg_0a_20'), parts: [textPart('p20', 'Rewound prompt')] },
      { info: assistantMessage('msg_0a_100'), parts: [textPart('p100', 'Rewound answer')] },
      { info: userMessage('msg_0b'), parts: [textPart('p0b', 'Rewound new prompt')] },
    ];
    const shown = () =>
      history
        .map(({ info }) => info.id)
        .filter((id) => container?.querySelector(`[data-msg-id="${id}"]`));
    setState(storePath('activeSessionId', 'session-1'));
    setSessions([session('session-1')]);
    replaceMessages(history);
    flushSolid();
    mountList();
    expect(shown()).toEqual(history.map(({ info }) => info.id));

    const staged = session('session-1', { revert: { messageID: 'msg_0a_20' } });
    setSessions([staged]);
    flushSolid();
    expect(shown()).toEqual(['msg_0a_9', 'msg_0a_10']);

    setSessions([session('session-1')]);
    flushSolid();
    expect(shown()).toEqual(history.map(({ info }) => info.id));

    setSessions([staged]);
    flushSolid();
    replaceMessages(history.slice(0, 2));
    setSessions([session('session-1')]);
    flushSolid();
    expect(shown()).toEqual(['msg_0a_9', 'msg_0a_10']);
  });

  it('shares numbers and one navigation target across consecutive user bubbles', async () => {
    openSession([
      { info: userMessage('user-1'), parts: [textPart('first', 'First prompt')] },
      { info: userMessage('steer-1'), parts: [textPart('steer', 'Also do this')] },
      { info: assistantMessage('assistant-1'), parts: [textPart('answer', 'Response')] },
      { info: userMessage('user-2'), parts: [textPart('second', 'Next prompt')] },
    ]);
    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => {
      const badges = [...container!.querySelectorAll('.user-message-card .prompt-number-badge')];
      expect(badges.map((badge) => badge.textContent)).toEqual(['1', '1.1', '2']);
      expect(badges.map((badge) => !!badge.closest('.user-message-continuation'))).toEqual([
        false,
        true,
        false,
      ]);
    });
    flushSolid();
    expect(
      [...container!.querySelectorAll('.turn-navigation-marker')].map((dot) =>
        dot.getAttribute('aria-label')
      )
    ).toEqual(['Go to turn 1: First prompt', 'Go to turn 2: Next prompt']);
    const firstDot = container!.querySelector<HTMLButtonElement>('.turn-navigation-marker')!;
    firstDot.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    expect(container!.querySelector('[data-msg-id="user-1"]')!.classList).toContain(
      'interactive-item-turn-hovered'
    );
    expect(container!.querySelector('[data-msg-id="steer-1"]')!.classList).toContain(
      'interactive-item-turn-hovered'
    );
    expect(firstDot.classList).toContain('is-hovered');
    container!
      .querySelector('[data-msg-id="user-1"] .user-message-card')!
      .dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(container!.querySelector('[data-msg-id="user-1"]')!.classList).toContain(
      'interactive-item-turn-hovered'
    );
    firstDot.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(container!.querySelector('.interactive-item-turn-hovered')).toBeNull();
    const steer = container!.querySelector('[data-msg-id="steer-1"]')!;
    steer.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    expect(firstDot.classList.contains('is-hovered')).toBe(false);
    steer.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    const response = container!.querySelector('[data-msg-id="assistant-1"] .chat-turn-content')!;
    response.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    expect(firstDot.classList).toContain('is-hovered');
    expect(container!.querySelector('.interactive-item-turn-hovered')).toBeNull();
    response.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(firstDot.classList.contains('is-hovered')).toBe(false);
    const bubble = steer.querySelector('.user-message-card')!;
    bubble.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    expect(firstDot.classList.contains('is-hovered')).toBe(false);
    expect(container!.querySelector('.interactive-item-turn-hovered')).toBeNull();
    bubble.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(firstDot.classList.contains('is-hovered')).toBe(false);
  });

  it('marks steering after assistant activity as gray and read-only, not the next queued turn', () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const user = (id: string, created: number) => ({
      info: { ...userMessage(id), time: { created } },
      parts: [textPart(`${id}-text`, 'Check the duration')],
    });
    replaceMessages([
      user('prompt', 1),
      {
        info: {
          ...assistantMessage('activity', { time: { created: 2, completed: 3 } }),
          finish: 'tool_calls',
        },
        parts: [textPart('activity-text', 'Checking the timer')],
      },
      user('steer', 4),
      {
        info: {
          ...assistantMessage('answer', { time: { created: 5, completed: 6 } }),
          finish: 'stop',
        },
        parts: [textPart('answer-text', 'Done')],
      },
      user('queued-next-turn', 7),
    ]);
    flushSolid();
    mountList();
    const steer = container!.querySelector<HTMLElement>(
      '[data-msg-id="steer"] .user-message-card'
    )!;
    expect(steer.classList).toContain('user-message-steering');
    expect(steer.classList).not.toContain('user-message-card-editable');
    const queued = container!.querySelector<HTMLElement>(
      '[data-msg-id="queued-next-turn"] .user-message-card'
    )!;
    expect(queued.classList).not.toContain('user-message-steering');
    expect(queued.classList).toContain('user-message-card-editable');
  });

  it.each([false, true])(
    'numbers steering within each turn without extra dots, explicit delivery=%s',
    async (explicitDelivery) => {
      setState(storePath('activeSessionId', 'session-1'));
      flushSolid();
      const user = (id: string, created: number, steering = false) => ({
        info: {
          ...userMessage(id),
          time: { created },
          delivery: explicitDelivery && steering ? ('steer' as const) : undefined,
        },
        parts: [textPart(`${id}-text`, id)],
      });
      const assistant = (id: string, created: number, finish: string) => ({
        info: { ...assistantMessage(id, { time: { created, completed: created + 1 } }), finish },
        parts: [textPart(`${id}-text`, 'Working')],
      });
      replaceMessages([
        user('prompt-1', 1),
        assistant('activity-1', 2, 'tool_calls'),
        user('steer-1', 4, true),
        assistant('activity-2', 5, 'tool_calls'),
        user('steer-2', 7, true),
        assistant('answer-1', 8, 'stop'),
        user('prompt-2', 10),
        user('steer-3', 11, true),
        assistant('answer-2', 12, 'stop'),
        user('prompt-3', 14),
      ]);
      flushSolid();
      mountList();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      flushSolid();
      await vi.waitFor(() => {
        expect(
          [...container!.querySelectorAll('.user-message-card .prompt-number-badge')].map(
            (badge) => badge.textContent
          )
        ).toEqual(['1', '1.1', '1.2', '2', '2.1', '3']);
      });
      flushSolid();
      expect(
        [...container!.querySelectorAll('.turn-navigation-marker')].map((dot) =>
          dot.getAttribute('aria-label')
        )
      ).toEqual(['Go to turn 1: prompt-1', 'Go to turn 2: prompt-2', 'Go to turn 3: prompt-3']);
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
      flushSolid();
      expect(container!.querySelector('.prompt-number-badge')).toBeNull();
    }
  );

  it('continues steering ordinals from prefetched history across assistant activity', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    const user = (id: string, created: number) => ({
      info: { ...userMessage(id), time: { created } },
      parts: [textPart(`${id}-text`, id)],
    });
    const activity = (id: string, created: number) => ({
      info: {
        ...assistantMessage(id, { time: { created, completed: created + 1 } }),
        finish: 'tool_calls',
      },
      parts: [],
    });
    setSessionHistoryPrompts('session-1', [
      user('original', 1),
      activity('activity-1', 2),
      user('steer-1', 4),
      activity('activity-2', 5),
    ]);
    flushSolid();
    replaceMessages([
      user('steer-2', 7),
      {
        info: {
          ...assistantMessage('answer', { time: { created: 8, completed: 9 } }),
          finish: 'stop',
        },
        parts: [],
      },
      user('next-turn', 10),
    ]);
    flushSolid();
    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => {
      expect(
        [...container!.querySelectorAll('.user-message-card .prompt-number-badge')].map(
          (badge) => badge.textContent
        )
      ).toEqual(['1.2', '2']);
    });
    flushSolid();
    expect(
      [...container!.querySelectorAll('.turn-navigation-marker')].map((dot) =>
        dot.getAttribute('aria-label')
      )
    ).toEqual(['Go to turn 1: original', 'Go to turn 2: next-turn']);
  });

  it('includes prefetched prompts outside the loaded message window', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPrompts(
      'session-1',
      Array.from({ length: 12 }, (_, index) => [
        {
          info: userMessage(`user-${index + 1}`),
          parts: [textPart(`user-text-${index + 1}`, `Prompt ${index + 1}`)],
        },
        { info: assistantMessage(`assistant-${index + 1}`), parts: [] },
      ]).flat()
    );
    flushSolid();
    replaceMessages([
      { info: userMessage('user-13'), parts: [textPart('user-text-13', 'Prompt 13')] },
      {
        info: assistantMessage('assistant-13'),
        parts: [textPart('assistant-text-13', 'Response 13')],
      },
      { info: userMessage('user-14'), parts: [textPart('user-text-14', 'Prompt 14')] },
    ]);
    flushSolid();

    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => {
      expect(
        [...(container?.querySelectorAll('.user-message-card .prompt-number-badge') ?? [])].map(
          (badge) => badge.textContent
        )
      ).toEqual(['13', '14']);
    });
    flushSolid();
  });

  it('keeps a group open across the prefetched history boundary', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPrompts('session-1', [
      { info: userMessage('user-1'), parts: [textPart('first', 'First prompt')] },
      { info: assistantMessage('assistant-1'), parts: [] },
      { info: userMessage('user-2'), parts: [textPart('second', 'Second prompt')] },
    ]);
    flushSolid();
    replaceMessages([
      { info: userMessage('steer-2'), parts: [textPart('steer', 'Also do this')] },
      { info: assistantMessage('assistant-2'), parts: [] },
      { info: userMessage('user-3'), parts: [textPart('third', 'Third prompt')] },
    ]);
    flushSolid();
    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => {
      expect(
        [...container!.querySelectorAll('.user-message-card .prompt-number-badge')].map(
          (badge) => badge.textContent
        )
      ).toEqual(['2.1', '3']);
    });
    flushSolid();
    expect(
      container!.querySelector('[data-msg-id="steer-2"] .user-message-continuation')
    ).not.toBeNull();
    expect(
      [...container!.querySelectorAll('.turn-navigation-marker')].map((dot) =>
        dot.getAttribute('aria-label')
      )
    ).toEqual([
      'Go to turn 1: First prompt',
      'Go to turn 2: Second prompt',
      'Go to turn 3: Third prompt',
    ]);
  });

  it('loads every older prompt page before showing absolute counters', async () => {
    const promptPage = (start: number, end: number, nextCursor?: string) => {
      // SAFETY: The fixture provides the complete domain shape read by this statement.
      const page = Array.from({ length: end - start + 1 }, (_, index) => {
        const promptNumber = start + index;
        return [
          {
            info: userMessage(`user-${promptNumber}`),
            parts: [textPart(`user-text-${promptNumber}`, `Prompt ${promptNumber}`)],
          },
          { info: assistantMessage(`assistant-${promptNumber}`), parts: [] },
        ];
      }).flat() as Awaited<ReturnType<typeof client.session.messages>>;
      page.nextCursor = nextCursor;
      return page;
    };

    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPromptCursor('session-1', 'cursor-12');
    flushSolid();
    const messagesSpy = vi
      .spyOn(client.session, 'messages')
      .mockResolvedValueOnce(promptPage(7, 12, 'cursor-6'))
      .mockResolvedValueOnce(promptPage(1, 6));
    replaceMessages([
      { info: userMessage('user-13'), parts: [textPart('user-text-13', 'Prompt 13')] },
      {
        info: assistantMessage('assistant-13'),
        parts: [textPart('assistant-text-13', 'Response 13')],
      },
      { info: userMessage('user-14'), parts: [textPart('user-text-14', 'Prompt 14')] },
    ]);
    flushSolid();

    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    expect(container?.querySelector('.prompt-number-badge')).toBeNull();

    await vi.waitFor(() => {
      expect(
        [...(container?.querySelectorAll('.user-message-card .prompt-number-badge') ?? [])].map(
          (badge) => badge.textContent
        )
      ).toEqual(['13', '14']);
    });
    flushSolid();
    expect(messagesSpy).toHaveBeenNthCalledWith(1, 'session-1', {
      limit: 200,
      before: 'cursor-12',
    });
    expect(messagesSpy).toHaveBeenNthCalledWith(2, 'session-1', {
      limit: 200,
      before: 'cursor-6',
    });
  });

  it('keeps prompt labels and targets correct while older prompt pages are pending', async () => {
    const messages = Array.from({ length: 6 }, (_, index) => {
      const number = index + 1;
      return [
        {
          info: userMessage(`user-${number}`),
          parts: [textPart(`text-${number}`, `Prompt ${number}`)],
        },
        { info: assistantMessage(`assistant-${number}`), parts: [] },
      ];
    }).flat();
    const middle = Object.assign(messages.slice(4, 8), { nextCursor: 'oldest' });
    const oldest = Object.assign(messages.slice(0, 4), { nextCursor: undefined });
    type PromptPage = Awaited<ReturnType<typeof client.session.messages>>;
    let resolveMiddle!: (page: PromptPage) => void;
    let resolveOldest!: (page: PromptPage) => void;
    const messagesSpy = vi
      .spyOn(client.session, 'messages')
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveMiddle = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOldest = resolve;
        })
      );
    setState(storePath('activeSessionId', 'session-1'));
    setSessionHistoryCursor('session-1', 'middle');
    setSessionHistoryPromptCursor('session-1', 'middle');
    replaceMessages(messages.slice(8));
    flushSolid();
    mountList();

    const dot = (label: string) =>
      container!.querySelector<HTMLButtonElement>(`.turn-navigation-marker[aria-label="${label}"]`);
    const target = (id: string) =>
      container!.querySelector(`[data-msg-id="${id}"] .turn-navigation-destination`);
    const assertUnnumbered = () => {
      expect(
        container!.querySelector('.turn-navigation-marker[aria-label^="Go to turn "]')
      ).toBeNull();
      expect(container!.querySelector('.prompt-number-badge')).toBeNull();
    };
    assertUnnumbered();
    dot('Go to prompt: Prompt 5')!.click();
    flushSolid();
    expect(target('user-5')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledOnce());
    resolveMiddle(middle);
    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledTimes(2));
    flushSolid();
    expect(dot('Go to prompt: Prompt 3')).not.toBeNull();
    assertUnnumbered();

    resolveOldest(oldest);
    await vi.waitFor(() => {
      flushSolid();
      expect(dot('Go to turn 5: Prompt 5')).not.toBeNull();
      expect(dot('Go to turn 1: Prompt 1')).not.toBeNull();
      expect(
        container!.querySelector('[data-msg-id="user-6"] .prompt-number-badge')?.textContent
      ).toBe('6');
    });
    dot('Go to turn 6: Prompt 6')!.click();
    flushSolid();
    expect(target('user-6')).not.toBeNull();
    expect(container!.querySelector('[aria-label="Go to turn 1: Prompt 5"]')).toBeNull();

    expect(container!.querySelector('[data-msg-id="user-1"]')).toBeNull();
    dot('Go to turn 1: Prompt 1')!.click();
    await vi.waitFor(() => {
      flushSolid();
      expect(target('user-1')).not.toBeNull();
    });

    resetSessionMessageWindowForRefetch('session-1');
    flushSolid();
    assertUnnumbered();
    expect(dot('Go to prompt: Prompt 6')).not.toBeNull();
  });

  it('cancels a pending turn jump on horizontal wheel input', async () => {
    const olderPrompt = {
      info: userMessage('user-1'),
      parts: [textPart('text-1', 'Older prompt')],
    };
    const olderReply = { info: assistantMessage('assistant-1'), parts: [] };
    const page = deferred<Awaited<ReturnType<typeof client.session.messages>>>();
    const messagesSpy = vi.spyOn(client.session, 'messages').mockReturnValue(page.promise);
    setState(storePath('activeSessionId', 'session-1'));
    setSessionHistoryCursor('session-1', 'older');
    setSessionHistoryPromptCursor('session-1', 'older');
    setSessionHistoryPrompts('session-1', [olderPrompt, olderReply]);
    replaceMessages([
      { info: userMessage('user-2'), parts: [textPart('text-2', 'Current prompt')] },
    ]);
    flushSolid();
    const list = mountList();
    const dot = container!.querySelector<HTMLButtonElement>(
      '.turn-navigation-marker[aria-label="Go to prompt: Older prompt"]'
    );
    expect(dot).not.toBeNull();
    dot!.click();
    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledOnce());
    expect(container!.querySelector('[data-msg-id="user-1"]')).toBeNull();
    expect(dot!.classList.contains('is-loading')).toBe(true);

    list.dispatchEvent(new WheelEvent('wheel', { deltaX: 80, bubbles: true }));
    flushSolid();
    expect(dot!.classList.contains('is-loading')).toBe(false);
    page.resolve([olderPrompt, olderReply]);
    await vi.waitFor(() => {
      flushSolid();
      expect(container!.querySelector('[data-msg-id="user-1"]')).not.toBeNull();
    });
    expect(
      container!.querySelector('[data-msg-id="user-1"] .turn-navigation-destination')
    ).toBeNull();
  });

  it('stops loading older prompt pages when Alt is released', async () => {
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const firstPage = [
      {
        info: assistantMessage('assistant-2'),
        parts: [textPart('assistant-text-2', 'No prompt on this page')],
      },
    ] as Awaited<ReturnType<typeof client.session.messages>>;
    firstPage.nextCursor = 'cursor-1';
    let resolveFirstPage!: (page: typeof firstPage) => void;
    const messagesSpy = vi.spyOn(client.session, 'messages').mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirstPage = resolve;
      })
    );
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPromptCursor('session-1', 'cursor-2');
    flushSolid();
    replaceMessages([
      { info: userMessage('user-3'), parts: [textPart('user-text-3', 'Current prompt')] },
    ]);
    flushSolid();

    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledOnce());
    flushSolid();
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
    flushSolid();
    resolveFirstPage(firstPage);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();

    expect(messagesSpy).toHaveBeenCalledOnce();
  });

  it('lets a new Alt hold finish an in-flight prompt page owned by the previous hold', async () => {
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const olderPage = [
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'Older prompt')] },
    ] as Awaited<ReturnType<typeof client.session.messages>>;
    let resolvePage!: (page: typeof olderPage) => void;
    const messagesSpy = vi.spyOn(client.session, 'messages').mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePage = resolve;
      })
    );
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPromptCursor('session-1', 'cursor-older');
    flushSolid();
    replaceMessages([
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Current prompt')] },
    ]);
    flushSolid();

    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledOnce());
    flushSolid();
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
    flushSolid();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    resolvePage(olderPage);
    flushSolid();

    await vi.waitFor(() => {
      expect(
        [...(container?.querySelectorAll('.user-message-card .prompt-number-badge') ?? [])].map(
          (badge) => badge.textContent
        )
      ).toEqual(['1.1']);
    });
    flushSolid();
    expect(messagesSpy).toHaveBeenCalledOnce();
  });

  it('keeps one prompt traversal while Alt is toggled around a stalled page', async () => {
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const olderPage = [
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'Older prompt')] },
    ] as Awaited<ReturnType<typeof client.session.messages>>;
    let resolvePage!: (page: typeof olderPage) => void;
    const messagesSpy = vi.spyOn(client.session, 'messages').mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePage = resolve;
      })
    );
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPromptCursor('session-1', 'cursor-older');
    flushSolid();
    replaceMessages([
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Current prompt')] },
    ]);
    flushSolid();

    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledOnce());
    flushSolid();
    for (let index = 0; index < 100; index += 1) {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
      flushSolid();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      flushSolid();
    }
    resolvePage(olderPage);
    flushSolid();

    await vi.waitFor(() =>
      expect(container?.querySelector('.prompt-number-badge')?.textContent).toBe('1.1')
    );
    flushSolid();
    expect(messagesSpy).toHaveBeenCalledOnce();
  });

  it('keeps partial prompt numbers hidden after a failed page and retries on the next Alt hold', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPromptCursor('session-1', 'cursor-older');
    flushSolid();
    const messagesSpy = vi
      .spyOn(client.session, 'messages')
      .mockRejectedValueOnce(new Error('Prompt history failed'));
    replaceMessages([
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Current prompt')] },
    ]);
    flushSolid();

    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledTimes(1));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.prompt-number-badge')).toBeNull();

    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const olderPage = [
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'Older prompt')] },
    ] as Awaited<ReturnType<typeof client.session.messages>>;
    messagesSpy.mockResolvedValueOnce(olderPage);
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
    flushSolid();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();

    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledTimes(2));
    flushSolid();
    await vi.waitFor(() => {
      expect(
        [...(container?.querySelectorAll('.user-message-card .prompt-number-badge') ?? [])].map(
          (badge) => badge.textContent
        )
      ).toEqual(['1.1']);
    });
    flushSolid();
  });

  it('reloads absolute prompt numbers after the active session window is reset', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPrompts('session-1', [
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'Older prompt 1')] },
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Older prompt 2')] },
    ]);
    flushSolid();
    replaceMessages([
      { info: userMessage('user-3'), parts: [textPart('user-text-3', 'Current prompt')] },
    ]);
    flushSolid();
    mountList();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => {
      expect(container?.querySelector('.prompt-number-badge')?.textContent).toBe('1.2');
    });
    flushSolid();
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
    flushSolid();

    resetSessionMessageWindowForRefetch('session-1');
    flushSolid();
    clearSessionMessageWindowState('session-1');
    flushSolid();
    setSessionHistoryPromptCursor('session-1', 'cursor-reloaded');
    flushSolid();
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const reloadedPage = [
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'Older prompt 1')] },
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Older prompt 2')] },
    ] as Awaited<ReturnType<typeof client.session.messages>>;
    const messagesSpy = vi.spyOn(client.session, 'messages').mockResolvedValue(reloadedPage);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    expect(container?.querySelector('.prompt-number-badge')).toBeNull();
    await vi.waitFor(() => {
      expect(messagesSpy).toHaveBeenCalledWith('session-1', {
        limit: 200,
        before: 'cursor-reloaded',
      });
      expect(container?.querySelector('.prompt-number-badge')?.textContent).toBe('1.2');
    });
    flushSolid();
  });

  it('keeps prompt numbers hidden while a reset window is awaiting its replacement fetch', async () => {
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPrompts('session-1', [
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'Older prompt 1')] },
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Older prompt 2')] },
    ]);
    flushSolid();
    replaceMessages([
      { info: userMessage('user-3'), parts: [textPart('user-text-3', 'Current prompt')] },
    ]);
    flushSolid();
    mountList();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => {
      expect(container?.querySelector('.prompt-number-badge')?.textContent).toBe('1.2');
    });
    flushSolid();

    resetSessionMessageWindowForRefetch('session-1');
    flushSolid();
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();

    expect(container?.querySelector('.prompt-number-badge')).toBeNull();
  });

  it('does not wait for an obsolete prompt-number load after a window reset', async () => {
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const stalePage = [] as Awaited<ReturnType<typeof client.session.messages>>;
    let releaseStalePage: ((page: typeof stalePage) => void) | undefined;
    const pendingStalePage = new Promise<typeof stalePage>((resolve) => {
      releaseStalePage = resolve;
    });
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const currentPage = [
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'Older prompt')] },
    ] as Awaited<ReturnType<typeof client.session.messages>>;
    const messagesSpy = vi.spyOn(client.session, 'messages').mockImplementation((_id, options) => {
      if (options?.before === 'cursor-stale') return pendingStalePage;
      if (options?.before === 'cursor-current') return Promise.resolve(currentPage);
      throw new Error(`Unexpected cursor ${options?.before}`);
    });
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPromptCursor('session-1', 'cursor-stale');
    flushSolid();
    replaceMessages([
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Current prompt')] },
    ]);
    flushSolid();
    mountList();

    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      flushSolid();
      await vi.waitFor(() => {
        expect(messagesSpy).toHaveBeenCalledWith('session-1', {
          limit: 200,
          before: 'cursor-stale',
        });
      });
      flushSolid();
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
      flushSolid();

      resetSessionMessageWindowForRefetch('session-1');
      flushSolid();
      setSessionHistoryPromptCursor('session-1', 'cursor-current');
      flushSolid();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      flushSolid();

      await vi.waitFor(() => {
        expect(messagesSpy).toHaveBeenCalledWith('session-1', {
          limit: 200,
          before: 'cursor-current',
        });
      });
      flushSolid();
    } finally {
      releaseStalePage?.(stalePage);
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
    }
  });

  it('stops prompt pagination when new chat detaches the active session', async () => {
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const firstPage = [
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'Older prompt')] },
    ] as Awaited<ReturnType<typeof client.session.messages>>;
    firstPage.nextCursor = 'cursor-even-older';
    let releaseFirstPage: ((page: typeof firstPage) => void) | undefined;
    const messagesSpy = vi.spyOn(client.session, 'messages').mockImplementation(
      () =>
        new Promise<typeof firstPage>((resolve) => {
          releaseFirstPage = resolve;
        })
    );
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setSessionHistoryPromptCursor('session-1', 'cursor-older');
    flushSolid();
    replaceMessages([
      { info: userMessage('user-2'), parts: [textPart('user-text-2', 'Current prompt')] },
    ]);
    flushSolid();
    mountList();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => expect(messagesSpy).toHaveBeenCalledTimes(1));
    flushSolid();
    setState(storePath('activeSessionId', null));
    flushSolid();
    replaceMessages([]);
    flushSolid();
    releaseFirstPage?.(firstPage);
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(messagesSpy).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('.prompt-number-badge')).toBeNull();
  });

  it('hides prompt counters when the window loses focus', async () => {
    openSession([
      { info: userMessage('user-1'), parts: [textPart('user-text-1', 'First prompt')] },
    ]);

    mountList();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    await vi.waitFor(() => {
      expect(container?.querySelector('.prompt-number-badge')?.textContent).toBe('1');
    });
    flushSolid();

    window.dispatchEvent(new Event('blur'));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(container?.querySelector('.prompt-number-badge')).toBeNull();
  });
});

describe('buildPlanImplementationPrompt', () => {
  it('uses a stable handoff prompt without copying visible plan text', () => {
    expect(
      buildPlanImplementationPrompt([
        textPart('ignored', 'draft', { ignored: true }),
        textPart('plan-1', '1. Update the API route.'),
        textPart('plan-2', '2. Add the missing UI state.'),
      ])
    ).toBe(
      'Implement the plan from your last response in the current workspace. Make the code changes instead of revising the plan.'
    );
  });

  it('uses the same stable handoff prompt when the plan has no visible text', () => {
    expect(
      buildPlanImplementationPrompt([textPart('synthetic', 'placeholder', { synthetic: true })])
    ).toBe(
      'Implement the plan from your last response in the current workspace. Make the code changes instead of revising the plan.'
    );
  });
});

describe('buildPlanDocumentContent', () => {
  it('joins non-synthetic text parts into markdown content', () => {
    expect(
      buildPlanDocumentContent([
        textPart('text-1', '# Plan'),
        textPart('text-2', '1. First'),
        textPart('text-3', 'ignore me', { synthetic: true }),
      ])
    ).toBe('# Plan\n\n1. First');
  });

  it('returns an empty string when no real text parts exist', () => {
    expect(
      buildPlanDocumentContent([textPart('synthetic', 'placeholder', { synthetic: true })])
    ).toBe('');
  });
});

describe('getActiveTurnMessageId', () => {
  const messages: MessageEntry[] = [
    { info: userMessage('user-1'), parts: [] },
    { info: assistantMessage('assistant-1'), parts: [] },
    { info: userMessage('user-2'), parts: [] },
    { info: assistantMessage('assistant-2'), parts: [] },
  ];

  it('uses the first visible user bubble instead of the previous sticky turn', () => {
    expect(getActiveTurnMessageId(messages, 2, 'user-1', 'user-1')).toBe('user-2');
  });

  it('uses the sticky turn when the first visible bubble is an assistant response', () => {
    expect(getActiveTurnMessageId(messages, 3, 'user-2', 'user-1')).toBe('user-2');
  });

  it('finds the preceding turn when no sticky preview is available', () => {
    expect(getActiveTurnMessageId(messages, 3, null, 'user-1')).toBe('user-2');
  });

  it('uses the sticky turn while visible geometry is unavailable', () => {
    expect(getActiveTurnMessageId(messages, null, 'user-2', 'user-1')).toBe('user-2');
  });
});

describe('getActiveTurnNavigationMessageId', () => {
  const turns = ['user-1', 'user-2', 'user-3', 'user-4'].map((id, index) => ({
    id,
    index: index * 2,
    text: `Prompt ${index + 1}`,
    attachmentCount: 0,
    imageCount: 0,
  }));

  it('keeps the clicked turn active while earlier turns remain visible', () => {
    expect(getActiveTurnNavigationMessageId(turns, 'user-1', 'user-3')).toBe('user-3');
    expect(getActiveTurnNavigationMessageId(turns, 'user-2', 'user-3')).toBe('user-3');
  });

  it('advances past the clicked turn while scrolling down', () => {
    expect(getActiveTurnNavigationMessageId(turns, 'user-4', 'user-3')).toBe('user-4');
  });
});

describe('getLatestPlanImplementationMessageId', () => {
  it('returns the last plan response when it is the latest message', () => {
    expect(
      getLatestPlanImplementationMessageId([
        entry(userMessage('user-1')),
        entry(assistantMessage('assistant-1', { agent: 'plan' })),
      ])
    ).toBe('assistant-1');
  });

  it('returns null when a user prompt appears after the plan response', () => {
    expect(
      getLatestPlanImplementationMessageId([
        entry(userMessage('user-1')),
        entry(assistantMessage('assistant-1', { agent: 'plan' })),
        entry(userMessage('user-2')),
      ])
    ).toBeNull();
  });

  it('returns null when the latest assistant response is not a plan response', () => {
    expect(
      getLatestPlanImplementationMessageId([
        entry(userMessage('user-1')),
        entry(assistantMessage('assistant-1', { agent: 'plan' })),
        entry(assistantMessage('assistant-2', { agent: 'build' })),
      ])
    ).toBeNull();
  });

  it('ignores the currently selected plan agent for older non-plan responses', () => {
    setStateRecord('sessionSelectedAgents', { 'session-1': 'plan' });
    flushSolid();

    expect(
      getLatestPlanImplementationMessageId([
        entry(userMessage('user-1')),
        entry(assistantMessage('assistant-1')),
      ])
    ).toBeNull();
  });
});

describe('shouldShowPlanImplementationAction', () => {
  it('hides the action for aborted plan responses', () => {
    const message = assistantMessage('assistant-1', {
      agent: 'plan',
      error: { name: 'aborted', data: { message: 'Aborted' } },
    });

    expect(
      shouldShowPlanImplementationAction({
        hasBuildAgent: true,
        info: message,
        latestPlanImplementationMessageId: 'assistant-1',
      })
    ).toBe(false);
  });

  it('hides the action after the plan session is skipped', () => {
    const message = assistantMessage('assistant-1', { agent: 'plan' });
    setStateRecord('skippedPlanSessions', {});
    flushSolid();
    setSessions([session('session-1', { time: { created: 100, updated: 200 } })]);
    flushSolid();
    skipPlanSession('session-1', 200);
    flushSolid();

    expect(
      shouldShowPlanImplementationAction({
        hasBuildAgent: true,
        info: message,
        latestPlanImplementationMessageId: 'assistant-1',
      })
    ).toBe(false);
  });

  it('shows the action for the latest unskipped plan response', () => {
    const message = assistantMessage('assistant-1', { agent: 'plan' });
    setStateRecord('skippedPlanSessions', {});
    flushSolid();
    setSessions([session('session-1', { time: { created: 100, updated: 200 } })]);
    flushSolid();

    expect(
      shouldShowPlanImplementationAction({
        hasBuildAgent: true,
        info: message,
        latestPlanImplementationMessageId: 'assistant-1',
      })
    ).toBe(true);
  });
});

describe('standalone action prompts', () => {
  /** Builds root `session-1` and its child `child-1` as fresh records for each test. */
  const rootAndChildSessions = () => [
    session('session-1', {
      directory: '/',
      title: 'Session 1',
      time: { created: 0, updated: 10 },
    }),
    session('child-1', {
      directory: '/',
      title: 'Child 1',
      parentID: 'session-1',
      time: { created: 0, updated: 20 },
    }),
  ];

  it('matches every pending tool while activating only the front permission', () => {
    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        messageID: 'message-1',
        callID: 'call-1',
        title: 'Allow first command',
        metadata: {},
        time: { created: 1 },
      },
      {
        id: 'perm-2',
        type: 'bash',
        sessionID: 'session-1',
        messageID: 'message-1',
        callID: 'call-2',
        title: 'Allow second command',
        metadata: {},
        time: { created: 2 },
      },
    ];

    const lookup = toolCallMatching.buildPermissionRequestLookup(
      permissions,
      'session-1',
      1,
      2,
      'perm-1'
    );

    expect(lookup.get('session-1\u0000message-1\u0000call-1')).toMatchObject({
      permission: { id: 'perm-1' },
      isActive: true,
      isPrimaryOwner: true,
    });
    expect(lookup.get('session-1\u0000message-1\u0000call-2')).toMatchObject({
      permission: { id: 'perm-2' },
      isActive: false,
      isPrimaryOwner: true,
    });
  });

  it('sequences distinct permissions and skips requests resolved before their turn', () => {
    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        messageID: '',
        title: 'Allow first command',
        metadata: {},
        time: { created: 1 },
      },
      {
        id: 'perm-2',
        type: 'edit',
        sessionID: 'session-1',
        messageID: '',
        title: 'Allow edit',
        metadata: {},
        time: { created: 2 },
      },
      {
        id: 'perm-3',
        type: 'websearch',
        sessionID: 'session-1',
        messageID: '',
        title: 'Allow search',
        metadata: {},
        time: { created: 3 },
      },
    ];

    let sequence = reconcilePendingPermissionSequence(undefined, permissions, 'session-1');
    expect(sequence).toMatchObject({
      activePermission: expect.objectContaining({ id: 'perm-1' }),
      position: 1,
      total: 3,
    });

    sequence = reconcilePendingPermissionSequence(
      sequence,
      [permissions[0]!, permissions[1]!],
      'session-1'
    );
    expect(sequence).toMatchObject({
      activePermission: expect.objectContaining({ id: 'perm-1' }),
      position: 1,
      total: 2,
    });

    sequence = reconcilePendingPermissionSequence(sequence, [permissions[1]!], 'session-1');
    expect(sequence).toMatchObject({
      activePermission: expect.objectContaining({ id: 'perm-2' }),
      position: 2,
      total: 2,
    });
  });

  it('keeps unmatched permissions visible as standalone prompts', () => {
    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        messageID: '',
        title: 'Allow bash',
        metadata: {},
        time: { created: 1 },
      },
    ];

    expect(getStandalonePermissionPrompts([], permissions, 'session-1')).toEqual(permissions);
  });

  it('keeps one standalone permission prompt for duplicate requests', () => {
    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'external_directory',
        sessionID: 'session-1',
        messageID: '',
        title: 'external_directory /tmp/*',
        metadata: { filepath: '/tmp/file-a', parentDir: '/tmp' },
        time: { created: 1 },
        duplicateIDs: ['perm-1', 'perm-2'],
      },
    ];

    expect(getStandalonePermissionPrompts([], permissions, 'session-1')).toEqual(permissions);
  });

  it('does not duplicate permissions already linked to a tool call', () => {
    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        messageID: 'message-1',
        callID: 'call-1',
        title: 'Allow bash',
        metadata: {},
        time: { created: 1 },
      },
    ];

    expect(
      getStandalonePermissionPrompts(
        [{ info: assistantMessage('message-1'), parts: [toolPart('tool-1')] }],
        permissions,
        'session-1'
      )
    ).toEqual([]);
  });

  it('keeps linked permissions visible when their tool row is hidden in chat', () => {
    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        messageID: 'message-1',
        callID: 'call-1',
        title: 'Allow bash',
        metadata: {},
        time: { created: 1 },
      },
    ];

    expect(
      getStandalonePermissionPrompts(
        [
          {
            info: assistantMessage('message-1'),
            parts: [
              {
                id: 'tool-1',
                sessionID: 'session-1',
                messageID: 'message-1',
                type: 'tool',
                callID: 'call-1',
                tool: 'custom',
                state: {
                  status: 'running',
                  title: 'Updating plan',
                  input: {},
                  time: { start: 1 },
                },
              },
            ],
          },
        ],
        permissions,
        'session-1'
      )
    ).toEqual(permissions);
  });

  it('keeps linked permissions visible when virtualization hides their tool row', () => {
    const messages = Array.from({ length: 60 }, (_, index) => {
      const messageId = `assistant-${index}`;
      return {
        info: assistantMessage(messageId),
        parts:
          index === 0
            ? [toolPart('tool-1', messageId, 'call-1')]
            : [textPart(`text-${index}`, `Response ${index}`)],
      };
    });

    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        messageID: 'assistant-0',
        callID: 'call-1',
        title: 'Allow bash',
        metadata: {},
        time: { created: 1 },
      },
    ];

    const visibleRange = calculateVirtualRange({
      itemIds: messages.map((message) => message.info.id),
      measuredHeights: new Map(),
      scrollTop: 7_000,
      viewportHeight: 600,
      defaultItemHeight: 120,
      overscan: 0,
    });

    expect(visibleRange.start).toBeGreaterThan(0);
    expect(
      getStandalonePermissionPrompts(
        messages.slice(visibleRange.start, visibleRange.end),
        permissions,
        'session-1'
      )
    ).toEqual(permissions);
  });

  it('keeps linked permissions visible when their tool row is inside a pinned virtual gap', () => {
    const messages = Array.from({ length: 60 }, (_, index) => {
      const messageId = `assistant-${index}`;
      return {
        info: assistantMessage(messageId),
        parts:
          index === 20
            ? [toolPart('tool-1', messageId, 'call-1')]
            : [textPart(`text-${index}`, `Response ${index}`)],
      };
    });
    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        messageID: 'assistant-20',
        callID: 'call-1',
        title: 'Allow bash',
        metadata: {},
        time: { created: 1 },
      },
    ];
    const renderedMessages = getRenderedMessages(
      messages,
      {
        start: 0,
        end: 50,
        pinnedGapStart: 10,
        pinnedGapEnd: 40,
      },
      true
    );

    expect(getStandalonePermissionPrompts(renderedMessages, permissions, 'session-1')).toEqual(
      permissions
    );
  });

  it('keeps unmatched questions visible as standalone prompts', () => {
    const questions: QuestionRequest[] = [
      {
        id: 'question-1',
        sessionID: 'session-1',
        questions: [{ question: 'Choose one', header: 'Question', options: [] }],
      },
    ];

    expect(getStandaloneQuestionPrompts([], questions, 'session-1')).toEqual(questions);
  });

  it('does not duplicate questions already linked to a tool call', () => {
    const questions: QuestionRequest[] = [
      {
        id: 'question-1',
        sessionID: 'session-1',
        questions: [{ question: 'Choose one', header: 'Question', options: [] }],
        tool: { messageID: 'message-1', callID: 'call-1' },
      },
    ];

    expect(
      getStandaloneQuestionPrompts(
        [{ info: assistantMessage('message-1'), parts: [toolPart('tool-1')] }],
        questions,
        'session-1'
      )
    ).toEqual([]);
  });

  it('keeps linked questions visible when their tool row is hidden in chat', () => {
    const questions: QuestionRequest[] = [
      {
        id: 'question-1',
        sessionID: 'session-1',
        questions: [{ question: 'Choose one', header: 'Question', options: [] }],
        tool: { messageID: 'message-1', callID: 'call-1' },
      },
    ];

    expect(
      getStandaloneQuestionPrompts(
        [
          {
            info: assistantMessage('message-1'),
            parts: [
              {
                id: 'tool-1',
                sessionID: 'session-1',
                messageID: 'message-1',
                type: 'tool',
                callID: 'call-1',
                tool: 'TodoWrite',
                state: {
                  status: 'running',
                  input: {},
                  time: { start: 1 },
                },
              },
            ],
          },
        ],
        questions,
        'session-1'
      )
    ).toEqual(questions);
  });

  it('keeps child-session permissions visible for the active root session', () => {
    setSessions(rootAndChildSessions());
    flushSolid();

    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'child-1',
        messageID: '',
        title: 'Allow bash',
        metadata: {},
        time: { created: 1 },
      },
    ];

    expect(getStandalonePermissionPrompts([], permissions, 'session-1')).toEqual(permissions);
  });

  it('keeps unresolved-session permissions visible from the active session', () => {
    setSessions([
      session('session-1', {
        directory: '/',
        title: 'Session 1',
        time: { created: 0, updated: 10 },
      }),
    ]);
    flushSolid();

    const permissions: Permission[] = [
      {
        id: 'perm-unresolved-child',
        type: 'bash',
        sessionID: 'child-unknown',
        messageID: '',
        title: 'Allow bash',
        metadata: {},
        time: { created: 1 },
      },
    ];

    expect(
      reconcilePendingPermissionSequence(undefined, permissions, 'session-1').activePermission
    ).toEqual(permissions[0]);
    expect(getStandalonePermissionPrompts([], permissions, 'session-1')).toEqual(permissions);
  });

  it('keeps child-session questions visible for the active root session', () => {
    setSessions(rootAndChildSessions());
    flushSolid();

    const questions: QuestionRequest[] = [
      {
        id: 'question-1',
        sessionID: 'child-1',
        questions: [{ question: 'Choose one', header: 'Question', options: [] }],
      },
    ];

    expect(getStandaloneQuestionPrompts([], questions, 'session-1')).toEqual(questions);
  });

  it('keeps root-session permissions visible while viewing a child session', () => {
    setSessions(rootAndChildSessions());
    flushSolid();

    const permissions: Permission[] = [
      {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        messageID: '',
        title: 'Allow bash',
        metadata: {},
        time: { created: 1 },
      },
    ];

    expect(getStandalonePermissionPrompts([], permissions, 'child-1')).toEqual(permissions);
  });

  it('keeps root-session questions visible while viewing a child session', () => {
    setSessions(rootAndChildSessions());
    flushSolid();

    const questions: QuestionRequest[] = [
      {
        id: 'question-1',
        sessionID: 'session-1',
        questions: [{ question: 'Choose one', header: 'Question', options: [] }],
      },
    ];

    expect(getStandaloneQuestionPrompts([], questions, 'child-1')).toEqual(questions);
  });
});
