import { flush as flushSolid, createSignal } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { FilePart, MessageEntry, Part, Session, TextPart, ToolPart } from '../types';
import { client } from '../lib/client';
import { citationPathChecks } from '../lib/citation-path-checks';
import { installHighlightWorker } from '../lib/highlight-worker.test-support';
import { editingMessage, resetMessageEditState } from '../lib/message-edit-state';
import { markSessionReferenceDeleted } from '../lib/session-reference-lookups';
import {
  providerConnectionRequest,
  providerRequiresReconnection,
  resolveProviderAuthFailure,
  resetProviderConnectionState,
} from '../lib/provider-connection-state';
import {
  resetDefaultAppState,
  setShowModels,
  setState as setAppState,
  showModels,
} from '../lib/state';
import {
  Message,
  getAssistantContainerVariant,
  getUserMessageEditContext,
  getUserMessageEditText,
  getUserMessageMarkupFormat,
  getUserMessagePreviewText,
  parseUserMessageContent,
  stripCompactionBoundaryMarkdown,
} from './Message';
import { resetToolCallExpansionState } from './ToolCall';
import { fixture } from '../test-fixtures';
import type { UnknownRecord } from '../../shared/type-utils';
import { projectV2Message } from '../../extension/opencode/v2/projection';
import { formatSkillAttachment } from '../../shared/skill-reference';
import { combineFollowupActions } from '../../shared/followups';
import { buildPlanImplementationPrompt } from './message-list/plan-actions';
import { buildStopProcessPrompt } from '../lib/background-process-action';
import { xmarkCircleSolidIcon } from '../lib/ui-icons';

const retryMessageMock = vi.hoisted(() => vi.fn());
const selectSessionMock = vi.hoisted(() => vi.fn());

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise Message actions through the useOpenCode module boundary. */
vi.mock('../hooks/useOpenCode', () => ({
  retryMessage: retryMessageMock,
  selectSession: selectSessionMock,
}));

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;
let originalResizeObserver: typeof globalThis.ResizeObserver | undefined;
let resizeObserverObserveMock: (target: Element, options?: ResizeObserverOptions) => void;
let resizeObserverDisconnectMock: () => void;

function applyState(setter: Parameters<typeof setAppState>[0]) {
  setAppState(setter);
  flushSolid();
}

function mount(view: Parameters<typeof render>[0]) {
  cleanup = render(view, container!);
  flushSolid();
}

beforeEach(() => {
  installHighlightWorker();
  flushSolid();
  container = document.createElement('div');
  document.body.appendChild(container);
  originalResizeObserver = globalThis.ResizeObserver;
  resizeObserverObserveMock = vi.fn();
  resizeObserverDisconnectMock = vi.fn();
  globalThis.ResizeObserver = class ResizeObserver implements globalThis.ResizeObserver {
    observe(target: Element, options?: ResizeObserverOptions) {
      resizeObserverObserveMock(target, options);
    }
    unobserve(_target: Element) {}
    disconnect() {
      resizeObserverDisconnectMock();
    }
  };
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container?.remove();
  flushSolid();
  container = null;
  if (originalResizeObserver) globalThis.ResizeObserver = originalResizeObserver;
  else Reflect.deleteProperty(globalThis, 'ResizeObserver');
  flushSolid();
  document.body.classList.remove('chat-image-preview-open');
  flushSolid();
  retryMessageMock.mockReset();
  selectSessionMock.mockReset();
  resetProviderConnectionState();
  flushSolid();
  setShowModels(false);
  flushSolid();
  // Tests set messages, session status and the active session directly; reset all of it so each
  // test starts from defaults regardless of order.
  resetDefaultAppState();
  flushSolid();
  resetToolCallExpansionState();
  flushSolid();
  // SAFETY: The fixture provides the unknown fields read by this statement.
  delete window.__sendToExtension;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function textPart(id: string, text: string): TextPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'text',
    text,
  };
}

it('renders a native goal kickoff as a visible prompt instead of collapsed automatic activity', () => {
  const message = fixture<MessageEntry>(
    projectV2Message(
      {
        id: 'msg_goal',
        type: 'synthetic',
        description: 'Goal: Wait for 1 minute',
        metadata: { source: 'goal' },
        text: '<untrusted_objective>\nWait for 1 minute\n</untrusted_objective>',
        time: { created: 1 },
      },
      'session-1'
    )
  );
  mount(() => Message(message));
  expect(container?.textContent).toContain('/goal Wait for 1 minute');
  expect(container?.querySelector('.user-message-command')?.textContent).toBe('/goal');
  expect(container?.querySelector('.chat-tool-invocation-part')).toBeNull();
  expect(getUserMessagePreviewText(message.parts)).toBe('/goal Wait for 1 minute');
});

function reasoningPart(id: string, text: string, completed = false): Part {
  const time: Extract<Part, { type: 'reasoning' }>['time'] = { start: 0 };
  if (completed) time.end = 1;
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'reasoning',
    text,
    time,
  };
}

function pressAlt() {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
}

function releaseAlt() {
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
  flushSolid();
}

function compactionPart(id: string, options?: { auto?: boolean; overflow?: boolean }): Part {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'compaction',
    auto: options?.auto ?? false,
    overflow: options?.overflow,
  };
}

describe('V2 generated transcript rendering', () => {
  it.each([
    ['Review this code', 'Review this code', ['review']],
    ['$[review] Review this code', 'Review this code', ['review']],
    ['$[review] $[unslop]\nReview this code', 'Review this code', ['review', 'unslop']],
    ['Check <untrusted_objective> literally', 'Check <untrusted_objective> literally', ['review']],
  ] as const)('keeps the native skill prompt bubble for %s', (text, visibleText, skills) => {
    const projected = fixture<MessageEntry>(
      projectV2Message(
        {
          id: 'msg_skill_prompt',
          type: 'user',
          text,
          metadata: { source: 'skill' },
          skills: skills.map((id) => ({ id, name: id, text: 'Private skill instructions' })),
          time: { created: 1_000 },
        },
        'session-1'
      )
    );
    mount(() => Message(projected));
    const bubble = container?.querySelector('.user-message-card');
    expect(bubble).not.toBeNull();
    expect(bubble?.querySelector('.user-message-text-scroll')?.textContent).toBe(visibleText);
    expect(
      [...(container?.querySelectorAll('.message-attachment-chip .chip-label') ?? [])].map(
        (label) => label.textContent
      )
    ).toEqual(skills);
    expect(container?.textContent).not.toContain('Private skill instructions');
    expect(getUserMessageEditText(projected.parts)).toBe(text);
    expect(getUserMessagePreviewText(projected.parts)).toBe(visibleText);
  });

  it.each(['separate', 'joined'] as const)(
    'keeps the prompt bubble with %s legacy skill attachments and synthetic instructions',
    (layout) => {
      const prompt = '$[review] $[unslop]\nReview this code';
      const attached = [formatSkillAttachment('review'), formatSkillAttachment('unslop')];
      const parts: Part[] = [
        ...(layout === 'joined'
          ? [textPart('prompt', [prompt, ...attached].join('\n'))]
          : [
              textPart('prompt', prompt),
              ...attached.map((text, index) => ({
                ...textPart(`skill-${index}`, text),
                synthetic: true,
              })),
            ]),
        {
          ...textPart(
            'skill-instructions',
            'The user explicitly invoked the review skill. Private skill instructions'
          ),
          synthetic: true,
        },
      ];
      mount(() => Message({ info: userMessage('msg_legacy_skill_prompt'), parts }));
      const bubble = container?.querySelector('.user-message-card');
      expect(bubble).not.toBeNull();
      expect(bubble?.querySelector('.user-message-text-scroll')?.textContent).toBe(
        'Review this code'
      );
      expect(container?.querySelectorAll('.message-attachment-chip')).toHaveLength(2);
      const activity = container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');
      expect(activity).not.toBeNull();
      activity?.click();
      flushSolid();
      expect(container?.querySelector('.user-message-card')).toBe(bubble);
      expect(bubble?.textContent).toContain('Review this code');
      expect(container?.textContent).toContain('Added skill instructions');
      expect(container?.textContent).not.toContain('Private skill instructions');
      expect(getUserMessageEditText(parts)).toBe(prompt);
      expect(getUserMessagePreviewText(parts)).toBe('Review this code');
    }
  );

  it('keeps an isolated automatic compaction out of the transcript', () => {
    const projected = projectV2Message(
      {
        id: 'msg_compaction',
        type: 'compaction',
        time: { created: 1_000 },
        status: 'completed',
        reason: 'auto',
        summary: '## Objective\n\nGenerated context',
      },
      'session-1'
    );
    mount(() => Message(fixture<MessageEntry>(projected)));
    expect(container?.querySelector('.user-message-card')).toBeNull();
    expect(container?.querySelector('.message-compaction-divider')).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(container?.textContent).toBe('');
  });

  it.each([
    {
      id: 'msg_skill',
      type: 'skill',
      time: { created: 1_000 },
      skill: 'review',
      name: 'Review',
      text: 'Internal instructions',
    },
    {
      id: 'msg_shell',
      type: 'shell',
      time: { created: 1_000, completed: 2_000 },
      shellID: 'shell_one',
      command: 'pwd',
      status: 'exited',
    },
  ] as const)('renders $type records as tool activity without a user card', (record) => {
    const projected = projectV2Message(record, 'session-1');
    mount(() => Message(fixture<MessageEntry>(projected)));
    expect(container?.querySelector('.user-message-card')).toBeNull();
    const activity = container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');
    expect(activity?.textContent).toContain(record.type === 'skill' ? '1 skill' : '1 command');
    activity?.click();
    flushSolid();
    expect(container?.querySelector('.chat-tool-invocation-part')).not.toBeNull();
    expect(container?.textContent).not.toContain('Internal instructions');
  });
});

function userMessage(id: string) {
  return {
    id,
    sessionID: 'session-1',
    role: 'user' as const,
    time: { created: 0 },
    agent: 'chat',
    model: { providerID: 'provider-1', modelID: 'model-1' },
  };
}

function assistantMessage(id: string) {
  return {
    id,
    sessionID: 'session-1',
    role: 'assistant' as const,
    time: { created: 0, completed: 1 },
    parentID: 'parent-1',
    providerID: 'provider-1',
    modelID: 'model-1',
    mode: 'default',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  };
}

function assistantSummaryMessage(id: string) {
  return {
    ...assistantMessage(id),
    summary: true,
  };
}

function imageFilePart(id: string, filename: string): FilePart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime: 'image/png',
    filename,
    url: `https://example.test/${id}.png`,
  };
}

function filePart(id: string, filename: string, mime = 'application/pdf'): FilePart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime,
    filename,
    url: `https://example.test/${id}`,
  };
}

function toolPart(id: string, state: ToolPart['state']): ToolPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'browser-bridge_browser_page',
    state,
  };
}

function completedToolState(
  input: ToolPart['state']['input'],
  output: string,
  title = ''
): Extract<ToolPart['state'], { status: 'completed' }> {
  return {
    status: 'completed',
    input,
    output,
    title,
    metadata: {},
    time: { start: 0, end: 1 },
  };
}

describe('getAssistantContainerVariant', () => {
  const readTool = (id: string, filePath: string) =>
    toolPart(id, completedToolState({ filePath }, 'Done', 'Read'));

  const cases = [
    [
      'renders intermediate text updates inline when mixed with structured parts',
      true,
      [reasoningPart('reason-1', 'Inspecting'), textPart('text-1', 'Fixing it now.')],
      false,
      'plain',
    ],
    [
      'renders intermediate text-only updates inline by default',
      false,
      [textPart('text-1', 'Updating the carousel layout.')],
      false,
      'plain',
    ],
    [
      'renders final answers plain when reasoning precedes the final text',
      true,
      [reasoningPart('reason-1', 'Inspecting'), textPart('text-1', 'Final answer.')],
      true,
      'plain',
    ],
    [
      'renders text-only and planning final answers plain',
      false,
      [textPart('text-1', 'Plan summary.')],
      true,
      'plain',
    ],
    [
      'renders mixed structured and final text messages plain',
      true,
      [
        reasoningPart('reason-1', 'Inspecting'),
        textPart('text-1', 'Status update.'),
        textPart('text-2', 'Final answer.'),
      ],
      true,
      'plain',
    ],
    [
      'renders highlighted text with a visible tool call flat during live updates',
      true,
      [
        textPart('text-1', 'Let me explore the codebase and research in parallel.'),
        toolPart('tool-1', completedToolState({ prompt: 'Inspect the repo' }, 'Done', 'Explore')),
      ],
      true,
      'plain',
    ],
    [
      'does not wrap highlighted structured-only turns in an assistant card',
      true,
      [readTool('tool-1', 'a.ts'), readTool('tool-2', 'b.ts')],
      true,
      'plain',
    ],
    [
      'renders a highlighted turn with one non-edit tool bare',
      true,
      [readTool('tool-1', 'a.ts')],
      true,
      'bare',
    ],
    [
      'keeps a highlighted turn with one file edit plain',
      true,
      [
        {
          ...toolPart(
            'tool-1',
            completedToolState({ filePath: 'a.ts', oldString: 'a', newString: 'b' }, 'Done')
          ),
          tool: 'edit',
        },
      ],
      true,
      'plain',
    ],
    ['renders no container for a highlighted turn without layout parts', false, [], true, false],
  ] satisfies Array<
    [
      title: string,
      structured: boolean,
      parts: Part[],
      highlight: boolean,
      expected: 'bare' | 'plain' | false,
    ]
  >;

  for (const [title, structured, parts, highlight, expected] of cases) {
    it(title, () => {
      expect(
        getAssistantContainerVariant({
          isUser: false,
          isSubagent: false,
          hasStructuredAssistantParts: structured,
          layoutParts: parts,
          highlightFinalAnswer: highlight,
          hasError: false,
        })
      ).toBe(expected);
    });
  }

  it('renders errored assistant turns plain even without a final answer', () => {
    expect(
      getAssistantContainerVariant({
        isUser: false,
        isSubagent: false,
        hasStructuredAssistantParts: true,
        layoutParts: [reasoningPart('reason-1', 'Inspecting')],
        highlightFinalAnswer: false,
        hasError: true,
      })
    ).toBe('plain');
  });
});

describe('stripCompactionBoundaryMarkdown', () => {
  it('removes leading and trailing hr markers used by compacted sessions', () => {
    expect(stripCompactionBoundaryMarkdown('---\n\nPlan summary\n\n---')).toBe('Plan summary');
  });

  it('removes other markdown thematic-break variants at the boundaries', () => {
    expect(stripCompactionBoundaryMarkdown('* * *\n\nPlan summary\n\n_ _ _')).toBe('Plan summary');
  });

  it('keeps interior hr markers intact', () => {
    expect(stripCompactionBoundaryMarkdown('Intro\n\n---\n\nDetails')).toBe(
      'Intro\n\n---\n\nDetails'
    );
  });
});

describe('Message user prompt rendering', () => {
  it('links a delivered sender, keeps its message read-only and retains the workspace on deletion', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(
      storePath('sessions', [
        fixture<Session>({
          id: 'ses_source',
          directory: '/repo/varro-remote',
          title: 'Offline changes',
        }),
      ])
    );
    const text = 'Check offline changes.\n\nOne\nTwo\nFinal instruction';
    mount(() =>
      Message({
        info: { ...userMessage('message-1'), originSessionID: 'ses_source' },
        parts: [textPart('part', text)],
      })
    );
    const card = container!.querySelector<HTMLElement>('.cross-session-message')!;
    expect(card.classList).not.toContain('user-message-card-editable');
    expect(card.textContent).not.toContain('Final instruction');
    const sender = card.querySelector<HTMLButtonElement>('.session-sender-link')!;
    expect(sender.textContent).toContain('varro-remote');
    expect(sender.getAttribute('aria-label')).toContain('Offline changes');
    sender.click();
    flushSolid();
    expect(selectSessionMock).toHaveBeenCalledWith('ses_source', {
      directory: '/repo/varro-remote',
    });
    const toggle = card.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    expect(card.querySelector('.tool-copy-button')).toBeNull();
    toggle.click();
    flushSolid();
    expect(card.textContent).toContain('Final instruction');
    expect(card.querySelector('.tool-copy-button')).toBeNull();
    toggle.click();
    flushSolid();
    expect(card.textContent).not.toContain('Final instruction');
    expect(editingMessage()).toBeNull();
    markSessionReferenceDeleted('ses_source');
    applyState(storePath('sessions', []));
    expect(card.querySelector('.session-sender-link')).toBeNull();
    expect(card.textContent).toContain('varro-remote · Deleted session');
  });

  it('keeps unknown and deleted senders distinct without a broken link', () => {
    mount(() =>
      Message({
        info: { ...userMessage('message-1'), originSessionID: 'ses_unknown' },
        parts: [textPart('part', 'Check offline changes.')],
      })
    );
    const card = container!.querySelector<HTMLElement>('.cross-session-message')!;
    expect(card.textContent).toContain('From another session');
    expect(card.querySelector('button')).toBeNull();
    markSessionReferenceDeleted('ses_unknown');
    flushSolid();
    expect(card.textContent).toContain('From a deleted session');
    expect(card.textContent).toContain('Check offline changes.');
  });

  it.each([42, undefined])(
    'renders a stop request as a compact non-editable action, PID=%s',
    (pid) => {
      const text = buildStopProcessPrompt({
        id: 'shell-1',
        status: 'running',
        command: 'npm test',
        cwd: '/repo',
        pid,
        time: { started: 1 },
      });
      const parts = [textPart('stop-text', text)];
      mount(() =>
        Message({
          info: userMessage('message-1'),
          parts,
          promptNumber: 2,
          showSentTimestamp: true,
        })
      );
      const action = container?.querySelector<HTMLElement>('.stop-process-action');
      expect(action?.textContent?.trim()).toBe(`Stop process ${pid ?? 'shell-1'}`);
      expect(action?.classList).toContain('user-message-card-wrapperless');
      expect(action?.classList).not.toContain('user-message-card-editable');
      expect(
        action?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toContain(xmarkCircleSolidIcon);
      expect(container?.querySelector('.user-message-text-scroll')).toBeNull();
      expect(container?.querySelector('.prompt-number-badge')).toBeNull();
      expect(container?.querySelector('.message-sent-time')).toBeNull();
      expect(parts[0]?.text).toBe(text);
    }
  );

  it('does not compact stop requests containing attachments or custom text', () => {
    const text = buildStopProcessPrompt({
      id: 'shell-1',
      status: 'running',
      command: 'npm test',
      cwd: '/repo',
      pid: 42,
      time: { started: 1 },
    });
    mount(() => [
      Message({
        info: userMessage('message-1'),
        parts: [textPart('text-1', text), filePart('file-1', 'index.html')],
      }),
      Message({
        info: userMessage('message-2'),
        parts: [textPart('text-2', `${text}\nAlso run the build.`)],
      }),
    ]);
    expect(container?.querySelector('.stop-process-action')).toBeNull();
    expect(container?.textContent).toContain('index.html');
    expect(container?.textContent).toContain('Also run the build.');
  });

  it('renders the plan implementation prompt as a compact, non-editable action', () => {
    const parts = [textPart('text-1', buildPlanImplementationPrompt([]))];
    mount(() =>
      Message({
        info: { ...userMessage('message-1'), agent: 'build' },
        parts,
        promptNumber: 2,
        showSentTimestamp: true,
      })
    );

    const action = container?.querySelector<HTMLElement>('.plan-implementation-action');
    expect(action?.textContent?.trim()).toBe('Implement the plan');
    expect(action?.classList).toContain('user-message-card-wrapperless');
    expect(action?.classList).not.toContain('user-message-card-editable');
    expect(container?.querySelector('.user-message-text-scroll')).toBeNull();
    expect(container?.querySelector('.prompt-number-badge')).toBeNull();
    expect(container?.querySelector('.message-sent-time')).toBeNull();
    expect(parts[0]?.text).toBe(buildPlanImplementationPrompt([]));
  });

  it('renders an attributed follow-up as a compact action without exposing its prompt as user text', () => {
    const parts = [
      textPart(
        'followup-text',
        'Investigate the reported parser failures without unrelated edits.'
      ),
    ];
    mount(() =>
      Message({
        info: { ...userMessage('followup'), followupTitle: 'Inspect parser failures' },
        parts,
        promptNumber: 2,
        showSentTimestamp: true,
      })
    );
    const action = container?.querySelector<HTMLElement>('.followup-action');
    expect(action?.textContent?.trim()).toBe('Inspect parser failures');
    expect(action?.querySelector('.ui-icon')).not.toBeNull();
    expect(action?.classList).toContain('user-message-card-wrapperless');
    expect(action?.classList).not.toContain('user-message-card-editable');
    expect(container?.querySelector('.user-message-text-scroll')).toBeNull();
    expect(container?.querySelector('.prompt-number-badge')).toBeNull();
    expect(container?.querySelector('.message-sent-time')).toBeNull();
    expect(container?.textContent).not.toContain(parts[0]!.text);
    expect(parts[0]!.text).toContain('Investigate the reported parser failures');
    const toggle = action!.querySelector<HTMLButtonElement>('button.followup-action-label')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    flushSolid();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(action?.querySelector('.followup-action-prompt')?.textContent).toBe(parts[0]!.text);
    expect(editingMessage()).toBeNull();
    toggle.click();
    flushSolid();
    expect(action?.textContent).toBe('Inspect parser failures');
  });

  it('lists combined follow-ups in order and copies the original request without collapsing', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const combined = combineFollowupActions([
      { title: 'Inspect', prompt: 'Inspect `parser.ts`.\n\nReport any issues.' },
      { title: 'Test', prompt: 'Run the focused tests.' },
      { title: 'Review', prompt: 'Review the final diff.' },
    ]);
    mount(() =>
      Message({
        info: { ...userMessage('combined'), followupTitle: combined.title },
        parts: [textPart('combined-text', combined.prompt)],
      })
    );
    const toggle = container!.querySelector<HTMLButtonElement>('.followup-action-label')!;
    expect(toggle.textContent).toBe('All follow-ups');
    toggle.click();
    flushSolid();
    expect(toggle.textContent).toBe('All 3 follow-ups');
    const details = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(Array.from(details.querySelectorAll('ol li'), (li) => li.textContent)).toEqual([
      'Inspect parser.ts.\n\nReport any issues.',
      'Run the focused tests.',
      'Review the final diff.',
    ]);
    expect(details.querySelector('code')?.textContent).toBe('parser.ts');
    container!.querySelector<HTMLButtonElement>('.followup-action .tool-copy-button')!.click();
    flushSolid();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(combined.prompt);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click();
    flushSolid();
    expect(container!.textContent).toBe('All follow-ups');
  });

  it('keeps manually typed follow-up text and attachments visible as normal user content', () => {
    mount(() => [
      Message({
        info: userMessage('typed'),
        parts: [textPart('typed-text', 'Investigate the parser failures.')],
      }),
      Message({
        info: { ...userMessage('attached'), followupTitle: 'Inspect parser failures' },
        parts: [
          textPart('attached-text', 'Investigate the parser failures.'),
          filePart('attached-file', 'report.pdf'),
        ],
      }),
    ]);
    expect(container?.querySelector('.followup-action')).toBeNull();
    expect(container?.textContent).toContain('Investigate the parser failures.');
    expect(container?.textContent).toContain('report.pdf');
  });

  it('does not hide attachments or custom implementation requests', () => {
    mount(() => [
      Message({
        info: { ...userMessage('message-1'), agent: 'build' },
        parts: [
          textPart('text-1', buildPlanImplementationPrompt([])),
          filePart('file-1', 'plan.pdf'),
        ],
      }),
      Message({
        info: { ...userMessage('message-2'), agent: 'build' },
        parts: [textPart('text-2', 'Implement the plan with my changes')],
      }),
    ]);

    expect(container?.querySelector('.plan-implementation-action')).toBeNull();
    expect(container?.textContent).toContain('plan.pdf');
    expect(container?.textContent).toContain('Implement the plan with my changes');
  });

  it('keeps short multi-part prompts together without expansion controls', () => {
    mount(() =>
      Message({
        info: userMessage('message-1'),
        parts: [textPart('text-1', 'Line 1'), textPart('text-2', 'Line 2')],
      })
    );

    const scrollContainer = container?.querySelector('.user-message-text-scroll');
    expect(scrollContainer).toBeInstanceOf(HTMLDivElement);
    expect(scrollContainer?.querySelectorAll('.user-message-text')).toHaveLength(2);
    expect(container?.querySelector('.prompt-actions')).toBeNull();
  });

  it('shows the plan agent above planning prompts only', () => {
    mount(() => [
      Message({
        info: { ...userMessage('message-plan'), agent: 'plan' },
        parts: [
          textPart('text-plan', 'Draft an implementation plan'),
          filePart('file-1', 'one.pdf'),
          filePart('file-2', 'two.pdf'),
          filePart('file-3', 'three.pdf'),
          filePart('file-4', 'four.pdf'),
        ],
      }),
      Message({
        info: userMessage('message-chat'),
        parts: [textPart('text-chat', 'Implement the change')],
      }),
    ]);

    const cards = container?.querySelectorAll('.user-message-card');
    const planRail = cards?.[0]?.querySelector(
      '.message-file-attachments.message-attachments-leading'
    );
    const planChip = planRail?.querySelector('.message-attachment-chip');
    expect(planChip?.textContent).toContain('Plan');
    expect(planChip?.getAttribute('title')).toBe('Agent: Plan');
    expect(planChip?.classList).toContain('chat-attachment-chip');
    expect(planRail).toBe(cards?.[0]?.querySelector('.rendered-markdown')?.firstElementChild);
    expect(
      Array.from(planRail?.querySelectorAll('.message-attachment-visible > *') ?? []).map((item) =>
        item.textContent?.trim()
      )
    ).toEqual(['Plan', 'one.pdf', 'two.pdf']);
    expect(planRail?.querySelector('.message-attachment-overflow-trigger')?.textContent).toBe('+2');
    expect(cards?.[1]?.querySelector('.message-attachment-chip')).toBeNull();
  });

  it('remembers prompt expansion across remounts and clears the controls when the text fits', () => {
    const view = () =>
      Message({
        info: userMessage('message-1'),
        parts: [textPart('text-1', 'A long prompt')],
      });
    mount(view);

    const scrollContainer = container?.querySelector<HTMLElement>('.user-message-text-scroll');
    expect(scrollContainer).not.toBeNull();
    Object.defineProperties(scrollContainer!, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: 240 },
    });

    scrollContainer!.scrollTop = 0;
    scrollContainer!.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(scrollContainer?.classList.contains('has-more-below')).toBe(true);
    const toggle = () => container!.querySelector<HTMLButtonElement>('.prompt-toggle');
    expect(toggle()?.textContent).toContain('Show more');
    toggle()!.click();
    flushSolid();
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    cleanup?.();
    flushSolid();
    mount(view);
    expect(toggle()?.textContent).toContain('Show less');
    toggle()!.click();
    flushSolid();
    container!.querySelector('.user-message-text-scroll')!.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(toggle()).toBeNull();
  });

  it('renders fenced user prompt text as a clipped code block with an overflow fade', async () => {
    mount(() =>
      Message({
        info: userMessage('message-1'),
        parts: [
          textPart(
            'text-1',
            'Before\n```ts\nconst value = 1;\nconst next = value + 1;\n```\nAfter'
          ),
        ],
      })
    );

    expect(container?.querySelectorAll('.user-message-text')).toHaveLength(2);
    expect(container?.querySelectorAll('.user-message-text')[0]?.textContent).toBe('Before');
    expect(container?.querySelectorAll('.user-message-text')[1]?.textContent).toBe('After');
    expect(container?.querySelector('.user-message-code-block')).toBeInstanceOf(HTMLDivElement);
    expect(container?.querySelector('.user-message-code-block .code-block-lang')?.textContent).toBe(
      'ts'
    );
    expect(container?.querySelector('.user-message-code-block code')?.textContent).toBe(
      'const value = 1;\nconst next = value + 1;\n'
    );
    expect(container?.querySelector('.user-message-code-block code.hljs')).toBeInstanceOf(
      HTMLElement
    );
    const scrollContainer = container?.querySelector<HTMLElement>('.user-message-text-scroll');
    const codeBlock = container?.querySelector<HTMLElement>('.user-message-code-block pre');
    Object.defineProperties(codeBlock!, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: 240 },
    });
    scrollContainer?.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(codeBlock?.classList.contains('is-truncated')).toBe(true);

    await vi.waitFor(() => {
      expect(container?.querySelector('.user-message-code-block .hljs-keyword')?.textContent).toBe(
        'const'
      );
    });
    flushSolid();
  });

  it('compacts standalone SVG prompt markup into a chip that opens in an editor', () => {
    const svg = '<svg viewBox="0 0 10 10">\n  <path d="M0 0h10v10z" />\n</svg>';
    const send = vi.fn();
    // SAFETY: The fixture provides the unknown fields read by this statement.
    fixture<UnknownRecord>(window).__sendToExtension = send;
    mount(() =>
      Message({
        info: userMessage('message-svg'),
        parts: [textPart('text-svg', svg)],
      })
    );

    const chip = container?.querySelector('.user-message-format-chip');
    expect(chip?.textContent).toBe('SVG59 B');
    expect(chip?.getAttribute('data-copy-marker')).toBe(svg);
    expect(container?.querySelector('.user-message-text')?.textContent).not.toContain('<svg');

    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    (chip as HTMLButtonElement | null)?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: {
        content: svg,
        title: 'SVG user message',
        language: 'xml',
      },
    });
  });

  it('preserves prompt prose while compacting a trailing XML document', () => {
    const prompt = [
      'In input, change the agent chip icon to',
      '',
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<svg width="16px" height="16px" viewBox="0 0 24 24">',
      '  <rect x="2" y="21" width="7" height="5" />',
      '</svg>',
    ].join('\n');
    mount(() =>
      Message({
        info: userMessage('message-prose-svg'),
        parts: [textPart('text-prose-svg', prompt)],
      })
    );

    const messageText = container?.querySelectorAll('.user-message-text');
    expect(messageText).toHaveLength(2);
    expect(messageText?.[0]?.textContent).toBe('In input, change the agent chip icon to');
    expect(messageText?.[1]?.textContent).toBe('SVG143 B');
    expect(
      container?.querySelector('.user-message-format-chip')?.getAttribute('data-copy-marker')
    ).toBe(prompt.slice(prompt.indexOf('<?xml')));
    expect(container?.textContent).not.toContain('<rect');
  });

  it('leaves malformed markup as user prompt text', () => {
    const malformed = '<svg><path></svg>';
    mount(() =>
      Message({
        info: userMessage('message-malformed-svg'),
        parts: [textPart('text-malformed-svg', malformed)],
      })
    );

    expect(container?.querySelector('.user-message-format-chip')).toBeNull();
    expect(container?.querySelector('.user-message-text')?.textContent).toBe(malformed);
  });

  it('does not render an attachments separator for attachment-only user prompts', () => {
    mount(() =>
      Message({
        info: userMessage('message-1'),
        parts: [textPart('text-1', '[Active file: src/shared/extension-message.ts]')],
      })
    );

    const attachments = container?.querySelector('.message-attachments');

    expect(attachments).toBeInstanceOf(HTMLDivElement);
    expect(attachments?.classList.contains('message-attachments-standalone')).toBe(true);
    expect(container?.querySelector('.user-message-card')?.classList).toContain(
      'user-message-card-wrapperless'
    );
  });

  it.each(['', 'Review '])(
    'renders pasted file chips with prose %j using the appropriate bubble',
    (prefix) => {
      const filename = 'pasted-text-18b4d50a.txt';
      mount(() =>
        Message({
          info: userMessage('message-pasted-file'),
          parts: [
            textPart('prompt', `${prefix}@${filename}`),
            {
              ...filePart('paste', filename),
              mime: 'text/plain',
              url: 'data:text/plain;base64,Y29udGVudA==',
            },
            {
              id: 'agent',
              sessionID: 'session-1',
              messageID: 'message-pasted-file',
              type: 'agent',
              name: 'build',
            },
          ],
        })
      );

      expect(container?.querySelector('.user-message-text .inline-chip')?.textContent).toBe(
        filename
      );
      expect(
        container
          ?.querySelector('.user-message-card')
          ?.classList.contains('user-message-card-wrapperless')
      ).toBe(!prefix);
    }
  );

  it('renders sent attachments and image tiles above the user text', () => {
    mount(() =>
      Message({
        info: userMessage('message-1'),
        parts: [
          textPart('text-1', '[Active file: src/shared/extension-message.ts]'),
          filePart('file-1', 'spec.pdf'),
          textPart('text-2', 'Please review this.'),
          imageFilePart('image-1', 'diagram.png'),
        ],
      })
    );

    const rendered = container?.querySelector('.rendered-markdown');
    const children = Array.from(rendered?.children ?? []);

    expect(children[0]?.classList.contains('user-message-leading-content')).toBe(true);
    const leadingChildren = Array.from(children[0]?.children ?? []);
    expect(leadingChildren[0]?.classList.contains('message-attachments')).toBe(true);
    expect(leadingChildren[0]?.textContent).toContain('extension-message.ts');
    expect(leadingChildren[0]?.textContent).toContain('spec.pdf');
    expect(leadingChildren[0]?.querySelectorAll('.message-attachment-chip')).toHaveLength(2);
    expect(leadingChildren[1]?.classList.contains('user-message-image-tiles-shell')).toBe(true);
    expect(leadingChildren[1]?.querySelector('.user-message-image-tiles')).not.toBeNull();
    expect(leadingChildren[1]?.querySelector('img')?.getAttribute('alt')).toBe('diagram.png');
    expect(children[1]?.classList.contains('user-message-image-text-bubble')).toBe(true);
    expect(children[1]?.textContent).toContain('Please review this.');
  });

  it('keeps the user bubble when prose ends in a Git remote before an attachment', () => {
    mount(() =>
      Message({
        info: userMessage('message-git-remote'),
        parts: [
          textPart(
            'text-prompt',
            'All JS should be strongly typed similar as in git@github.com:koltyakov/browser-bridge.git'
          ),
          textPart('text-file', '[Attached file: app.js]'),
        ],
      })
    );

    const card = container?.querySelector('.user-message-card');
    expect(card?.classList).not.toContain('user-message-card-wrapperless');
    expect(card?.querySelector('.user-message-text')?.textContent).toContain(
      'All JS should be strongly typed similar as in git@github.com:koltyakov/browser-bridge.git'
    );
    expect(card?.querySelectorAll('.message-attachment-chip')).toHaveLength(1);
    expect(card?.querySelector('.message-attachment-chip')?.textContent).toContain('app.js');
  });

  it('expands a terminal-only message with its terminal name and line count', () => {
    const send = vi.fn();
    // SAFETY: The fixture provides the unknown fields read by this statement.
    fixture<UnknownRecord>(window).__sendToExtension = send;
    mount(() =>
      Message({
        info: userMessage('message-terminal-selection'),
        parts: [
          textPart(
            'text-terminal-selection',
            '[Selection from terminal zsh]\n```text\nnpm test\nfailed output\n```'
          ),
        ],
      })
    );

    const terminalBlock = container?.querySelector('.user-message-terminal-code-block');
    expect(terminalBlock).toBeInstanceOf(HTMLDivElement);
    expect(terminalBlock?.querySelector('.code-block-lang')?.textContent).toBe('zsh');
    expect(terminalBlock?.querySelector('.code-block-detail')?.textContent).toBe('2 lines');
    expect(terminalBlock?.querySelector('code')?.textContent).toBe('npm test\nfailed output');
    expect(container?.querySelector('.message-attachment-chip')).toBeNull();
    expect(container?.querySelector('.user-message-card')?.classList).toContain(
      'user-message-card-wrapperless'
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('renders inline file mentions as chips inside the user bubble text', () => {
    mount(() =>
      Message({
        info: userMessage('message-inline-file'),
        parts: [
          textPart('text-1', 'Test @README.md and @preview.html'),
          textPart('text-2', 'README.md'),
          textPart('text-3', 'preview.html'),
        ],
      })
    );

    const messageText = container?.querySelector('.user-message-text');

    expect(messageText?.textContent).toContain('Test README.md and preview.html');
    expect(messageText?.querySelectorAll('.inline-chip')).toHaveLength(2);
    expect(messageText?.querySelectorAll('.inline-chip-clickable')).toHaveLength(2);
    expect(container?.querySelector('.message-attachments')).toBeNull();
    expect(container?.querySelector('.user-message-card')?.classList).not.toContain(
      'user-message-card-wrapperless'
    );
  });

  it('renders a sole inline attachment without a user bubble', () => {
    mount(() =>
      Message({
        info: userMessage('message-single-inline-file'),
        parts: [textPart('text-1', '@README.md'), textPart('text-2', 'README.md')],
      })
    );

    expect(container?.querySelector('.user-message-text')?.textContent).toBe('README.md');
    expect(container?.querySelectorAll('.user-message-text .inline-chip')).toHaveLength(1);
    expect(container?.querySelector('.message-attachments')).toBeNull();
    expect(container?.querySelector('.user-message-card')?.classList).toContain(
      'user-message-card-wrapperless'
    );
  });

  it('links workspace session IDs in user messages and leaves unknown IDs unchanged', () => {
    applyState(
      storePath('sessions', [
        {
          id: 'ses_found123',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Permission request states',
          version: '1',
          time: { created: 0, updated: 0 },
        },
      ])
    );
    mount(() =>
      Message({
        info: userMessage('message-session-reference'),
        parts: [textPart('text-1', 'Session session:ses_found123 and session:ses_missing456')],
      })
    );

    const link = container?.querySelector<HTMLAnchorElement>('a.session-reference-link');
    expect(link?.textContent).toBe('Permission request states');
    expect(link?.getAttribute('href')).toBe('#session/ses_found123');
    expect(link?.dataset.copyMarker).toBe('session:ses_found123');
    expect(link?.querySelector('.session-reference-icon')).not.toBeNull();
    expect(link?.querySelector('.link-leading-content')?.textContent).toBe('Permission');
    expect(container?.textContent).toContain('session:ses_missing456');

    link?.click();
    flushSolid();
    expect(selectSessionMock).toHaveBeenCalledWith('ses_found123', { directory: '/repo' });
  });

  it('renders HTTP and HTTPS URLs as icon-prefixed external links in user messages', () => {
    const send = vi.fn();
    // SAFETY: The fixture provides the unknown fields read by this statement.
    fixture<UnknownRecord>(window).__sendToExtension = send;
    mount(() =>
      Message({
        info: userMessage('message-external-link'),
        parts: [
          textPart('text-1', 'See https://example.test/docs?q=(one), and http://localhost:3000.'),
        ],
      })
    );

    const link = container?.querySelector<HTMLAnchorElement>('a.external-link');
    expect(link?.getAttribute('href')).toBe('https://example.test/docs?q=(one)');
    expect(link?.getAttribute('data-external')).toBe('true');
    expect(link?.firstElementChild?.classList).toContain('link-leading-content');
    expect(link?.firstElementChild?.firstElementChild?.classList).toContain('external-link-icon');
    expect(link?.querySelector('.external-link-icon')).toBeInstanceOf(HTMLImageElement);
    expect(container?.querySelectorAll('a.external-link')).toHaveLength(2);
    expect(container?.querySelector('.user-message-text')?.textContent).toContain(
      '(one), and http://localhost:3000.'
    );

    link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-external',
      payload: { url: 'https://example.test/docs?q=(one)' },
    });
    const httpLink = container?.querySelector<HTMLAnchorElement>('a[href="http://localhost:3000"]');
    expect(httpLink?.querySelector('.external-link-icon')).toBeInstanceOf(HTMLImageElement);
    httpLink?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(send).toHaveBeenLastCalledWith({
      type: 'vscode/open-external',
      payload: { url: 'http://localhost:3000' },
    });
  });

  it('keeps one-line prose ending in a URL as message text', () => {
    mount(() =>
      Message({
        info: userMessage('message-trailing-external-link'),
        parts: [textPart('text-1', 'Test message https://iconoir.com')],
      })
    );

    expect(container?.querySelector('.message-attachments')).toBeNull();
    expect(container?.querySelector('.user-message-text')?.textContent).toBe(
      'Test message https://iconoir.com'
    );
    const links = container?.querySelectorAll<HTMLAnchorElement>('a.external-link');
    expect(links).toHaveLength(1);
    expect(links?.[0]?.getAttribute('href')).toBe('https://iconoir.com');
  });

  it('does not linkify URLs inside user message code fences', () => {
    mount(() =>
      Message({
        info: userMessage('message-code-link'),
        parts: [textPart('text-1', '```text\nhttps://example.test/docs\n```')],
      })
    );

    expect(container?.querySelector('.user-message-code-block code')?.textContent).toBe(
      'https://example.test/docs\n'
    );
    expect(container?.querySelector('a.external-link')).toBeNull();
  });

  it('renders inline image placeholders as chips inside the user bubble text', () => {
    mount(() =>
      Message({
        info: userMessage('message-inline-image'),
        parts: [
          textPart('text-1', 'Test @e2e/tests/review.spec.ts and this @preview.html [Image 2]'),
          textPart('text-2', 'e2e/tests/review.spec.ts'),
          textPart('text-3', 'preview.html'),
          imageFilePart('image-1', 'Image 1'),
          imageFilePart('image-2', 'Image 2'),
        ],
      })
    );

    const messageText = container?.querySelector('.user-message-text');
    const inlineChips = messageText?.querySelectorAll('.inline-chip');

    expect(messageText?.textContent).toContain('Test review.spec.ts and this preview.html Image 2');
    expect(inlineChips).toHaveLength(3);
    expect(messageText?.querySelectorAll('.inline-chip-clickable')).toHaveLength(3);
    expect(Array.from(inlineChips ?? []).map((chip) => chip.textContent?.trim())).toContain(
      'Image 2'
    );
    expect(container?.querySelectorAll('.user-message-image-tile')).toHaveLength(2);
    expect(container?.querySelector('.user-message-image-tile img')?.getAttribute('alt')).toBe(
      'Image 1'
    );
  });

  it.each([
    'When calling the vision subagent, include',
    'Call the vision subagent to inspect this image before responding. Include',
  ])('renders delegated vision chips without exposing routing context: %s', (instruction) => {
    const image = imageFilePart('image-1', '1786723794731-image-1');
    image.source = {
      text: {
        value: '{file:/tmp/varro-drops/drop-1/1786723794731-image-1}',
        start: 102,
        end: 162,
      },
      type: 'file',
      path: '/tmp/varro-drops/drop-1/1786723794731-image-1',
    };

    mount(() =>
      Message({
        info: userMessage('message-delegated-vision'),
        parts: [
          textPart('text-1', "What's on this image? [Image 1] @vision"),
          {
            id: 'agent-1',
            sessionID: 'session-1',
            messageID: 'message-1',
            type: 'agent',
            name: 'vision',
            source: { value: '@vision', start: 32, end: 39 },
          },
          textPart(
            'text-2',
            '[Image for @vision: /tmp/varro-drops/drop-1/1786723794731-image-1]\n' +
              `${instruction} {file:/tmp/varro-drops/drop-1/1786723794731-image-1} in its task prompt.`
          ),
          image,
        ],
      })
    );

    expect(container?.querySelector('.user-message-text')?.textContent).toBe(
      "What's on this image? Image 1 Vision"
    );
    expect(container?.querySelectorAll('.user-message-text .inline-chip')).toHaveLength(2);
    expect(container?.textContent).not.toContain(instruction);
    expect(container?.querySelector('.user-message-image-tile img')).toBeInstanceOf(
      HTMLImageElement
    );
  });

  it('renders known textual agent mentions as chips when no agent part is returned', () => {
    applyState(
      storePath('allAgents', [
        {
          name: 'vision',
          mode: 'subagent',
          permission: [],
        },
      ])
    );
    mount(() =>
      Message({
        info: userMessage('message-textual-agent'),
        parts: [textPart('text-1', "What's on the image? @vision")],
      })
    );

    const chip = container?.querySelector('.user-message-text .inline-chip');
    expect(chip?.textContent).toBe('Vision');
    expect(chip?.getAttribute('data-copy-marker')).toBe('@vision');
  });

  it('renders the legacy Image placeholder as the Image 1 pill', () => {
    mount(() =>
      Message({
        info: userMessage('message-legacy-inline-image'),
        parts: [textPart('text-1', 'Review [Image]'), imageFilePart('image-1', 'Image 1')],
      })
    );

    const imageChip = container?.querySelector('.user-message-text .inline-chip');
    expect(imageChip?.textContent?.trim()).toBe('Image 1');
    expect(imageChip?.getAttribute('data-copy-marker')).toBe('[Image]');
  });

  it('renders OpenCode CLI image source markers as numbered pills', () => {
    const firstImage = imageFilePart('image-1', 'clipboard');
    firstImage.source = {
      text: { value: '[Image 1]', start: 0, end: 9 },
      type: 'file',
      path: 'clipboard',
    };
    const secondImage = imageFilePart('image-2', 'clipboard');
    secondImage.source = {
      text: { value: '[Image 2]', start: 10, end: 19 },
      type: 'file',
      path: 'clipboard',
    };

    mount(() =>
      Message({
        info: userMessage('message-cli-inline-images'),
        parts: [textPart('text-1', '[Image 1] [Image 2] Review these'), firstImage, secondImage],
      })
    );

    const imageChips = container?.querySelectorAll('.user-message-text .inline-chip');
    expect(Array.from(imageChips ?? []).map((chip) => chip.textContent?.trim())).toEqual([
      'Image 1',
      'Image 2',
    ]);
  });

  it('opens the matching image preview from an inline image chip and syncs the carousel', () => {
    mount(() =>
      Message({
        info: userMessage('message-inline-image-preview'),
        parts: [
          textPart('text-1', 'Test @e2e/tests/review.spec.ts and this @preview.html [Image 2]'),
          textPart('text-2', 'e2e/tests/review.spec.ts'),
          textPart('text-3', 'preview.html'),
          imageFilePart('image-1', 'Image 1'),
          imageFilePart('image-2', 'Image 2'),
        ],
      })
    );

    const imageChip = Array.from(
      container?.querySelectorAll<HTMLButtonElement>('.user-message-text .inline-chip-clickable') ??
        []
    ).find((chip) => chip.textContent?.includes('Image 2'));

    expect(imageChip).toBeInstanceOf(HTMLButtonElement);

    imageChip?.click();
    flushSolid();

    const overlayImage = document.body.querySelector<HTMLImageElement>('.chat-image-preview-img');
    const overlayCaption = document.body.querySelector('.chat-image-preview-caption');
    expect(overlayImage?.getAttribute('src')).toBe('https://example.test/image-2.png');
    expect(overlayCaption?.textContent).toContain('Image 2');
    expect(container?.querySelectorAll('.user-message-image-tile')).toHaveLength(2);
  });

  it('keeps unrelated context attachments in the leading attachment strip', () => {
    mount(() =>
      Message({
        info: userMessage('message-inline-file-with-extra-context'),
        parts: [
          textPart('text-1', 'Test @README.md'),
          textPart('text-2', 'README.md'),
          textPart('text-3', 'preview.html'),
        ],
      })
    );

    const inlineChips = container?.querySelectorAll('.user-message-text .inline-chip');
    const attachmentStrip = container?.querySelector('.message-attachments');

    expect(inlineChips).toHaveLength(1);
    expect(attachmentStrip).toBeInstanceOf(HTMLDivElement);
    expect(attachmentStrip?.textContent).toContain('preview.html');
    expect(attachmentStrip?.textContent).not.toContain('README.md');
  });

  it('renders trailing slash-style inline file mentions without duplicating the attachment strip', () => {
    mount(() =>
      Message({
        info: userMessage('message-inline-file-trailing-path'),
        parts: [
          textPart('text-1', 'test @e2e/tests/review.spec.ts'),
          textPart('text-2', 'e2e/tests/review.spec.ts'),
        ],
      })
    );

    const messageText = container?.querySelector('.user-message-text');

    expect(messageText?.textContent).toContain('test review.spec.ts');
    expect(messageText?.querySelectorAll('.inline-chip')).toHaveLength(1);
    expect(container?.querySelector('.message-attachments')).toBeNull();
  });
});

describe('Message tool call expansion', () => {
  it('preserves expanded tool calls across assistant message updates', () => {
    const [parts, setParts] = createSignal<Part[]>([
      toolPart(
        'tool-1',
        completedToolState(
          { action: 'text', textBudget: 5000 },
          'Page text: 2908 chars.',
          'browser_page'
        )
      ),
    ]);

    mount(() =>
      Message({
        info: assistantMessage('message-1'),
        parts: parts(),
      })
    );

    container?.querySelector<HTMLButtonElement>('.assistant-activity-summary')?.click();
    flushSolid();
    container?.querySelector<HTMLButtonElement>('.tool-invocation-header')?.click();
    flushSolid();
    expect(container?.querySelector('.tool-invocation-detail')).not.toBeNull();

    setParts([
      toolPart(
        'tool-1',
        completedToolState(
          { action: 'text', budgetPreset: 'normal', textBudget: 5000 },
          'Page text: 2908 chars.',
          'browser_page'
        )
      ),
      textPart('text-1', 'The current page is cursor.com.'),
    ]);
    flushSolid();

    expect(container?.querySelector('.tool-invocation-detail')).not.toBeNull();
  });
});

describe('getUserMessagePreviewText', () => {
  it('classifies complete XML and SVG documents without matching surrounding prose', () => {
    expect(getUserMessageMarkupFormat('<?xml version="1.0"?>\n<feed><item /></feed>')).toEqual({
      kind: 'xml',
      byteSize: 43,
    });
    expect(getUserMessageMarkupFormat('<svg xmlns="http://www.w3.org/2000/svg"></svg>')).toEqual({
      kind: 'svg',
      byteSize: 46,
    });
    expect(getUserMessageMarkupFormat('Render <svg></svg> here')).toBeNull();
  });

  it('ignores working-directory boilerplate and keeps the first meaningful text', () => {
    expect(
      getUserMessagePreviewText([
        textPart('text-1', '[Working directory: /repo]'),
        textPart('text-2', 'Why it fails and how to fix?'),
      ])
    ).toBe('Why it fails and how to fix?');
  });

  it('collapses fenced code and multiline text into a compact single line', () => {
    expect(
      getUserMessagePreviewText([textPart('text-1', 'Before\n```ts\nconst value = 1;\n```\nAfter')])
    ).toBe('Before ```ts const value = 1; ``` After');
  });

  it('falls back to attachment labels when the prompt only includes file context', () => {
    expect(
      getUserMessagePreviewText([
        textPart('text-1', '[Active file: src/webview/components/Chat.tsx]'),
      ])
    ).toBe('File: Chat.tsx');
  });

  it('includes the line count when terminal context is the only prompt content', () => {
    expect(
      getUserMessagePreviewText([
        textPart(
          'text-1',
          '[Selection from terminal zsh]\n```text\nnpm run test:e2e\n3 failed\n```'
        ),
      ])
    ).toBe('Terminal: zsh (2 lines)');
  });

  it('falls back to file attachments when no text or attachment refs exist', () => {
    expect(getUserMessagePreviewText([imageFilePart('file-1', 'diagram.png')])).toBe(
      'Attachment: diagram.png'
    );
  });
});

describe('parseUserMessageContent', () => {
  it.each([
    '@agentclientprotocol/claude-agent-acp',
    '@src/index.ts',
    'Yes\\',
    'Yes',
    'Continue where you left off. Do not repeat completed work.',
    'Check ~/.varro',
    'Check ~/.varro/',
    'Check src/index.ts',
    'Check src/',
    'Check src\\index.ts',
    'Check\t~/.varro',
    'Check ./README.md',
    'Check ../README.md',
  ])('keeps ordinary prompt text %j out of file attachments', (text) => {
    const parsed = parseUserMessageContent([textPart('text-1', text)]);

    expect(parsed.messageTexts).toEqual([text]);
    expect(parsed.attachments).toEqual([]);
    expect(getUserMessagePreviewText([textPart('text-1', text)])).toBe(
      text.replace(/\s+/g, ' ').trim()
    );
    flushSolid();
    expect(getUserMessageEditText([textPart('text-1', text)])).toBe(text);
    expect(getUserMessageEditContext([textPart('text-1', text)]).files).toEqual([]);

    mount(() =>
      Message({ info: userMessage('message-plain-text'), parts: [textPart('text-1', text)] })
    );

    expect(container?.querySelector('.message-attachments')).toBeNull();
    expect(container?.querySelector('.user-message-text')?.textContent).toBe(text);
  });

  it.each([
    'src/',
    'src/index.ts',
    'src\\components\\',
    'C:\\repo\\',
    '~/.varro',
    '~/.varro/',
    '~/My Documents/report.pdf',
    './My Documents/report.pdf',
    '../My Documents/report.pdf',
    '[Attached file: Yes\\]',
    '[Attached file: My Documents/report.pdf]',
  ])('preserves directory paths and explicit attachments %j', (text) => {
    const parsed = parseUserMessageContent([textPart('text-1', text)]);

    expect(parsed.messageTexts).toEqual([]);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.type).toBe('file-reference');
  });

  it('treats absolute paths with spaces as attachments', () => {
    const parsed = parseUserMessageContent([
      textPart('text-1', '/Users/andrew/Downloads/report final 5397.pdf'),
    ]);

    expect(parsed.messageTexts).toEqual([]);
    expect(parsed.attachments).toEqual([
      {
        type: 'file-reference',
        path: '/Users/andrew/Downloads/report final 5397.pdf',
        isDirectory: false,
      },
    ]);
  });

  for (const [title, text] of [
    ['keeps slash-containing prose as text when whitespace touches the slash', 'Use /help'],
    [
      'keeps route-like slash-prefixed prose as text',
      '/service/v2/resources should paginate results.',
    ],
    ['keeps standalone extensionless slash-prefixed routes as text', '/service/v2/resources'],
    [
      'keeps test output dividers and source locations as text',
      [
        'FAIL src/extension/open-code-process.test.ts > OpenCodeProcess',
        'src/extension/open-code-process.test.ts:585:58',
        '--------------------[1/3]--------------------',
      ].join('\n'),
    ],
    [
      'keeps file-like lines in audit output as text',
      [
        'NPM audit report results:',
        '{',
        '  "@eslint/config-array": {',
        '    "via": [',
        '      "minimatch"',
        '    ],',
        '    "nodes": [',
        '      "node_modules/@eslint/config-array"',
        '    ]',
        '  }',
        '}',
      ].join('\n'),
    ],
    ['keeps relative folder lines in mixed text', 'See that\n\nsrc/'],
  ] satisfies Array<[title: string, text: string]>) {
    it(title, () => {
      const parsed = parseUserMessageContent([textPart('text-1', text)]);

      expect(parsed.messageTexts).toEqual([text]);
      expect(parsed.attachments).toEqual([]);
    });
  }

  it('rejects quoted dependency paths as standalone attachments', () => {
    const lines = [
      '"@eslint/config-array": {',
      '"@typescript-eslint/type-utils",',
      '"node_modules/@typescript-eslint/parser"',
      'typescript-eslint>minimatch',
    ];
    const parsed = parseUserMessageContent(
      lines.map((line, index) => textPart(`text-${index}`, line))
    );

    expect(parsed.messageTexts).toEqual(lines);
    expect(parsed.attachments).toEqual([]);
  });

  it('renders legacy trailing absolute file references as attachment chips', () => {
    mount(() =>
      Message({
        info: userMessage('message-inline-attachment'),
        parts: [
          textPart(
            'text-inline-attachment',
            'Test\n\n/Users/andrew/Downloads/ПД Оккервиль ЛСТ Квартплата 5397.pdf'
          ),
        ],
      })
    );

    expect(container?.querySelector('.message-attachments-leading .chip-label')?.textContent).toBe(
      'ПД Оккервиль ЛСТ Квартплата 5397.pdf'
    );
    expect(container?.querySelector('.user-message-text')?.textContent).toBe('Test');
  });

  it('extracts explicit attached files from merged user text', () => {
    const parsed = parseUserMessageContent([
      textPart('text-1', 'Summarize this document\n[Attached file: /repo/spec.pdf]'),
    ]);

    expect(parsed.messageTexts).toEqual(['Summarize this document']);
    expect(parsed.attachments).toEqual([
      { type: 'file-reference', path: '/repo/spec.pdf', isDirectory: false },
    ]);

    mount(() =>
      Message({
        info: userMessage('message-attached-pdf-fallback'),
        parts: [
          textPart('text-attached-pdf', 'Summarize this document\n[Attached file: /repo/spec.pdf]'),
        ],
      })
    );

    expect(container?.querySelector('.message-attachments')?.textContent).toContain('spec.pdf');
    expect(container?.querySelector('.user-message-text')?.textContent).toBe(
      'Summarize this document'
    );
    expect(container?.textContent).not.toContain('[Attached file:');
  });

  it('keeps inline mentions in message text while hiding duplicated attachment refs', () => {
    const parsed = parseUserMessageContent([
      textPart('text-1', 'Test @README.md and @preview.html'),
      textPart('text-2', 'README.md'),
      textPart('text-3', 'preview.html'),
    ]);

    expect(parsed.messageTexts).toEqual(['Test @README.md and @preview.html']);
    expect(parsed.attachments).toEqual([
      {
        type: 'file-reference',
        path: 'README.md',
        isDirectory: false,
      },
      {
        type: 'file-reference',
        path: 'preview.html',
        isDirectory: false,
      },
    ]);
  });

  it('keeps prose text when it ends with a slash-style inline file mention', () => {
    const parsed = parseUserMessageContent([
      textPart('text-1', 'test @e2e/tests/review.spec.ts'),
      textPart('text-2', 'e2e/tests/review.spec.ts'),
    ]);

    expect(parsed.messageTexts).toEqual(['test @e2e/tests/review.spec.ts']);
    expect(parsed.attachments).toEqual([
      {
        type: 'file-reference',
        path: 'e2e/tests/review.spec.ts',
        isDirectory: false,
      },
    ]);
  });
});

describe('Message user rendering', () => {
  it('reveals a system-formatted time without mounting new layout content', () => {
    vi.useFakeTimers();
    const now = new Date();
    const created = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 45);
    const [showSentTimestamp, setShowSentTimestamp] = createSignal(false);
    const onUserMessageHoverChange = vi.fn();
    mount(() =>
      Message({
        info: { ...userMessage('message-timestamp-today'), time: { created: created.getTime() } },
        parts: [textPart('text-timestamp-today', 'Timestamped prompt')],
        get showSentTimestamp() {
          return showSentTimestamp();
        },
        onUserMessageHoverChange,
      })
    );

    const timestamp = container?.querySelector<HTMLTimeElement>('.message-sent-time');
    expect(timestamp?.classList.contains('is-visible')).toBe(false);
    expect(timestamp?.textContent).toBe(
      new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(created)
    );
    expect(timestamp?.dateTime).toBe(created.toISOString());

    setShowSentTimestamp(true);
    flushSolid();

    expect(container?.querySelector('.message-sent-time')).toBe(timestamp);
    expect(timestamp?.classList.contains('is-visible')).toBe(true);

    setShowSentTimestamp(false);
    flushSolid();
    const card = container?.querySelector('.user-message-card');
    card?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    vi.advanceTimersByTime(150);
    flushSolid();
    card?.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    vi.advanceTimersByTime(150);
    flushSolid();
    expect(onUserMessageHoverChange).not.toHaveBeenCalled();
    expect(timestamp?.classList.contains('is-visible')).toBe(false);

    card?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    expect(onUserMessageHoverChange).not.toHaveBeenCalled();
    expect(timestamp?.classList.contains('is-visible')).toBe(false);
    vi.advanceTimersByTime(299);
    flushSolid();
    expect(onUserMessageHoverChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    flushSolid();
    expect(onUserMessageHoverChange).toHaveBeenLastCalledWith('message-timestamp-today', true);
    expect(timestamp?.classList.contains('is-visible')).toBe(true);
    expect(timestamp?.classList.contains('is-transition-active')).toBe(true);
    card?.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(onUserMessageHoverChange).toHaveBeenLastCalledWith('message-timestamp-today', false);
    expect(timestamp?.classList.contains('is-visible')).toBe(false);
    expect(timestamp?.classList.contains('is-transition-active')).toBe(true);
    vi.advanceTimersByTime(160);
    flushSolid();
    expect(timestamp?.classList.contains('is-transition-active')).toBe(false);
  });

  it('shows the relative age for messages sent before today', () => {
    const now = new Date();
    const created = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 13, 45);
    mount(() =>
      Message({
        info: { ...userMessage('message-timestamp-older'), time: { created: created.getTime() } },
        parts: [textPart('text-timestamp-older', 'Older prompt')],
        showSentTimestamp: true,
      })
    );

    expect(container?.querySelector('.message-sent-time')?.textContent).toBe('2 days ago');
  });

  it('reveals the timestamp on the last message in a consecutive user series', () => {
    vi.useFakeTimers();
    const onUserMessageHoverChange = vi.fn();
    mount(() =>
      Message({
        info: userMessage('message-series-first'),
        parts: [textPart('text-series-first', 'First queued prompt')],
        userMessageSeriesEndId: 'message-series-last',
        onUserMessageHoverChange,
      })
    );

    container?.querySelector('.user-message-card')?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    vi.advanceTimersByTime(300);
    flushSolid();

    expect(onUserMessageHoverChange).toHaveBeenLastCalledWith('message-series-last', true);
    expect(container?.querySelector('.message-sent-time')?.classList.contains('is-visible')).toBe(
      false
    );
  });

  it('does not render empty user message shells with no meaningful content', () => {
    mount(() =>
      Message({
        info: userMessage('message-empty-user'),
        parts: [
          {
            id: 'text-empty-user',
            sessionID: 'session-1',
            messageID: 'message-empty-user',
            type: 'text',
            text: '[Working directory: /repo]',
          },
        ],
      })
    );

    expect(container?.textContent).toBe('');
    expect(container?.querySelector('.user-message-empty')).toBeNull();
  });

  it('renders one responsive-chat notice for an omitted change set', () => {
    mount(() =>
      Message({
        info: {
          ...userMessage('message-large-change-set'),
          summary: { diffs: [], diffsOmitted: true, diffsTruncated: true },
        },
        parts: [textPart('text-large-change-set', 'Update the infrastructure')],
      })
    );

    const notice = container?.querySelector('.change-set-omission');
    expect(notice?.textContent).toContain('Large change set condensed');
    expect(notice?.textContent).toContain(
      'File-by-file events were omitted to keep this chat responsive.'
    );
    expect(notice?.textContent).not.toContain('+0');
    expect(notice?.textContent).not.toContain('-0');
  });

  it('copies inline attachment mentions using their original marker text without preview controls', () => {
    mount(() =>
      Message({
        info: userMessage('message-copy-inline-attachment'),
        parts: [
          textPart(
            'text-copy-inline-attachment',
            "Check @broserbridge/bbx and @handlers.js if it's aligned @README.md - don't do anything this is template test"
          ),
          textPart('attachment-broserbridge', 'broserbridge/bbx'),
          textPart('attachment-handlers', 'handlers.js'),
          textPart('attachment-readme', 'README.md'),
        ],
      })
    );

    const messageCard = container?.querySelector<HTMLElement>('.rendered-markdown');
    const preview = messageCard!.querySelector<HTMLElement>('.user-message-text-scroll')!;
    Object.defineProperties(preview, {
      clientHeight: { value: 100 },
      scrollHeight: { value: 240 },
    });
    preview.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(messageCard?.querySelector('.prompt-actions')).not.toBeNull();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(messageCard!);
    selection?.removeAllRanges();
    flushSolid();
    selection?.addRange(range);
    flushSolid();

    const setData = vi.fn();
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { setData },
    });

    messageCard?.dispatchEvent(event);
    flushSolid();

    expect(setData).toHaveBeenCalledWith(
      'text/plain',
      "Check @broserbridge/bbx and @handlers.js if it's aligned @README.md - don't do anything this is template test"
    );
  });
});

describe('getUserMessageEditText', () => {
  it('keeps prompt text while skipping context and standalone attachment parts', () => {
    const editText = getUserMessageEditText([
      textPart('text-1', 'fix the failing test'),
      textPart('text-2', '[Working directory: /repo]'),
      textPart('text-3', '[Active file: src/index.ts]'),
      textPart('text-4', '[Selection from src/index.ts lines 1-3]'),
      textPart('text-5', 'src/utils/helper.ts'),
      textPart('text-6', 'package-lock.json'),
      textPart('text-7', '.gitignore'),
      textPart('text-8', '.gitattributes'),
      textPart('text-9', 'LICENSE'),
    ]);

    expect(editText).toBe('fix the failing test');
  });

  it('skips terminal selection blocks and non-text parts', () => {
    const editText = getUserMessageEditText([
      textPart('text-1', '[Selection from terminal zsh]\n```text\nnpm test\n```'),
      imageFilePart('file-1', 'screenshot.png'),
      textPart('text-2', 'why does this fail?'),
    ]);

    expect(editText).toBe('why does this fail?');
  });
});

describe('getUserMessageEditContext', () => {
  it('restores added files, terminal selections, and images', () => {
    const context = getUserMessageEditContext([
      textPart('text-1', 'src/app.ts'),
      textPart('text-2', '[Selection from src/main.ts lines 2-4]'),
      textPart('text-3', '[Selection from terminal zsh]\n```text\nnpm test\n```'),
      {
        id: 'file-image-1',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'file',
        mime: 'image/png',
        filename: 'screenshot.png',
        url: 'blob:image-1',
      },
    ]);

    expect(context).toEqual({
      files: [
        { path: 'src/app.ts', relativePath: 'src/app.ts', type: 'file', lineRanges: undefined },
        {
          path: 'src/main.ts',
          relativePath: 'src/main.ts',
          type: 'file',
          lineRanges: [{ startLine: 2, endLine: 4 }],
        },
      ],
      images: [
        {
          id: 'file-image-1',
          url: 'blob:image-1',
          mime: 'image/png',
          filename: 'screenshot.png',
          size: 0,
        },
      ],
      terminalSelection: { terminalName: 'zsh', text: 'npm test' },
    });
  });

  it('deduplicates files when reconstructing edited message context', () => {
    const context = getUserMessageEditContext([
      textPart('text-1', 'src/app.ts'),
      textPart('text-2', 'src/app.ts'),
      textPart('text-3', '[Selection from src/main.ts lines 2-4]'),
      textPart('text-4', '[Selection from src/main.ts lines 6-8]'),
    ]);

    expect(context.files).toEqual([
      { path: 'src/app.ts', relativePath: 'src/app.ts', type: 'file', lineRanges: undefined },
      {
        path: 'src/main.ts',
        relativePath: 'src/main.ts',
        type: 'file',
        lineRanges: [
          { startLine: 2, endLine: 4 },
          { startLine: 6, endLine: 8 },
        ],
      },
    ]);
  });
});

describe('Message user editing', () => {
  function renderEditableUserMessage(messageId = 'message-edit', agent = 'chat') {
    setAppState(storePath('activeSessionId', 'session-1'));
    cleanup = render(
      () =>
        Message({
          info: { ...userMessage(messageId), agent },
          parts: [
            {
              id: 'text-edit',
              sessionID: 'session-1',
              messageID: messageId,
              type: 'text',
              text: 'original prompt',
            },
            {
              id: 'text-edit-cwd',
              sessionID: 'session-1',
              messageID: messageId,
              type: 'text',
              text: '[Working directory: /repo]',
            },
          ],
        }),
      container!
    );
  }

  afterEach(() => {
    applyState(storePath('activeSessionId', null));
    applyState(storePath('sessions', []));
    applyState(storePath('sessionStatus', {}));
    resetMessageEditState();
    flushSolid();
  });

  it('labels automatic continuation prompts and prevents editing them as user messages', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    const text =
      'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.';
    const parts: Part[] = [{ ...textPart('continuation', text), synthetic: true }];
    mount(() => Message({ info: userMessage('continuation'), parts }));

    const notice = container?.querySelector<HTMLElement>('.assistant-activity-summary');
    expect(notice?.textContent).toContain('1 action');
    expect(container?.textContent).not.toContain(text);
    expect(container?.querySelector('.user-message-card')).toBeNull();
    expect(container?.querySelector('.user-message-card-editable')).toBeNull();
    notice?.click();
    flushSolid();
    expect(container?.textContent).toContain('Continued after context compaction');
    container?.querySelector<HTMLButtonElement>('.tool-invocation-header')?.click();
    flushSolid();
    expect(container?.textContent).toContain(text);
    expect(editingMessage()).toBeNull();
    expect(getUserMessagePreviewText(parts)).toBe('(no content)');
  });

  it('summarizes automatic context outside a mixed user prompt and excludes it from editing', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    const parts: Part[] = [
      textPart('prompt', 'Test message'),
      {
        ...textPart(
          'read',
          'Called the Read tool with the following input: {"filePath":"/repo/package.json"}'
        ),
        synthetic: true,
      },
      {
        ...textPart(
          'file-content',
          '<path>/repo/package.json</path>\n<type>file</type>\n<content>private file contents</content>'
        ),
        synthetic: true,
      },
      {
        ...textPart(
          'skill',
          'The user explicitly invoked the unslop skill. Use the corresponding skill tool to handle this request.'
        ),
        synthetic: true,
      },
    ];
    mount(() => Message({ info: userMessage('mixed'), parts }));
    expect(container?.querySelector('.user-message-card')?.textContent).toBe('Test message');
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      '3 actions'
    );
    container?.querySelector<HTMLButtonElement>('.assistant-activity-summary')?.click();
    flushSolid();
    expect(container?.textContent).toContain('Added file context');
    expect(container?.textContent).toContain('Added skill instructions');
    expect(container?.textContent).not.toContain('private file contents');
    expect(getUserMessageEditText(parts)).toBe('Test message');
    expect(getUserMessagePreviewText(parts)).toBe('Test message');
  });

  it.each([
    [
      'Summarize the task tool output above and continue with your task.',
      'Continued after subagent task',
    ],
    [
      'The previous response was interrupted. Continue from where you left off without repeating completed content.',
      'Resumed after interruption',
    ],
    [
      'Instructions from: /repo/AGENTS.md\nVery long repository instructions',
      'Loaded agent instructions',
    ],
    [
      '<shell id="sh_1" state="completed" command="npm test">\nLong test output\n</shell>',
      'Background command finished',
    ],
    [
      '<shell command="npm test > results.txt" state="failed">Long test output</shell>',
      'Background command failed: npm test > results.txt',
      '1 failed',
    ],
    [
      '<shell command="npm test" state="cancelled">Long test output</shell>',
      'Background command cancelled: npm test',
    ],
    [
      "<shell command='npm test' state='cancelled'>Long test output</shell>",
      'Background command cancelled: npm test',
    ],
    [
      '<shell command="npm test" state="error">Long test output</shell>',
      'Background command failed: npm test',
      '1 failed',
    ],
    [
      '<background-result kind="shell" command="npm test" state="failed">Long test output</background-result>',
      'Background command failed: npm test',
      '1 failed',
    ],
    [
      '<background-result kind="shell" command="npm test" state="error">Long test output</background-result>',
      'Background command failed: npm test',
      '1 failed',
    ],
    ['The following tool was executed by the user', 'Ran a shell command'],
    [
      'The plan at /repo/plan.md has been approved, you can now edit files. Execute the plan',
      'Started approved plan',
    ],
    [
      '<system-reminder>\nYour operational mode has changed from plan to build.\nLong internal instructions\n</system-reminder>',
      'Switched to build mode',
    ],
    [
      '<system-reminder>\nPlan mode is active.\nLong internal instructions\n</system-reminder>',
      'Entered plan mode',
    ],
    ['Reading MCP resource: example (resource://example)', 'Added MCP resource context'],
    ['Unknown internal instruction with a long private payload', 'Added automatic context'],
  ])('shows a short action for automatic prompt %s', (text, label, count = '1 action') => {
    mount(() =>
      Message({
        info: userMessage('automatic'),
        parts: [{ ...textPart('auto', text), synthetic: true }],
      })
    );
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toBe(
      `Explored: ${count}`
    );
    expect(container?.querySelector('.user-message-card')).toBeNull();
    expect(container?.textContent).not.toContain(text);
    container?.querySelector<HTMLButtonElement>('.assistant-activity-summary')?.click();
    flushSolid();
    expect(container?.querySelector('.tool-invocation-header')?.textContent).toContain(label);
    container?.querySelector<HTMLButtonElement>('.tool-invocation-header')?.click();
    flushSolid();
    expect(container?.querySelector('.tool-invocation-detail')?.textContent).toContain(
      text.startsWith('<shell ') || text.startsWith('<background-result ')
        ? 'Long test output'
        : text
    );
    flushSolid();
  });

  it('hides generic session instruction updates', () => {
    const text =
      '<system-reminder>\nSession instructions changed.\nLong internal instructions\n</system-reminder>';
    mount(() =>
      Message({
        info: userMessage('session-instructions'),
        parts: [{ ...textPart('auto', text), synthetic: true }],
      })
    );

    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(container?.querySelector('.chat-turn')).toBeNull();
    expect(container?.textContent).not.toContain(text);
  });

  it('keeps a user-authored continuation prompt editable even with synthetic context', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    const text =
      'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.';
    mount(() =>
      Message({
        info: userMessage('typed-continuation'),
        parts: [
          textPart('typed', text),
          {
            id: 'context',
            sessionID: 'session-1',
            messageID: 'typed-continuation',
            type: 'text',
            text: '[Working directory: /repo]',
            synthetic: true,
          },
        ],
      })
    );

    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(container?.querySelector('.user-message-card-editable')).not.toBeNull();
  });

  it.each(['chat', 'plan'])(
    'starts a composer edit with the original %s agent and text',
    (agent) => {
      renderEditableUserMessage('message-edit', agent);
      flushSolid();

      window.getSelection()?.removeAllRanges();
      flushSolid();
      const card = container?.querySelector<HTMLElement>('.user-message-card');
      expect(card?.classList.contains('user-message-card-editable')).toBe(true);
      expect(card?.hasAttribute('title')).toBe(false);

      card?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      flushSolid();

      expect(editingMessage()).toEqual({
        messageId: 'message-edit',
        sessionId: 'session-1',
        text: 'original prompt',
        context: { files: [], images: [], terminalSelection: null },
        model: { providerID: 'provider-1', modelID: 'model-1' },
        agent,
      });
      expect(card?.classList.contains('user-message-card-editable')).toBe(false);
      expect(container?.textContent).toContain('original prompt');
    }
  );

  it.each([false, true])(
    'renders delivered steering as read-only with attachments=%s',
    (withImage) => {
      const onTurnHoverChange = vi.fn();
      applyState(storePath('activeSessionId', 'session-1'));
      applyState(storePath('sessionStatus', {}));
      const parts: Part[] = [textPart('steer-text', 'Change direction')];
      if (withImage)
        parts.push({
          id: 'steer-image',
          sessionID: 'session-1',
          messageID: 'steer',
          type: 'file',
          mime: 'image/png',
          url: 'data:image/png;base64,test',
        });
      mount(() =>
        Message({ info: userMessage('steer'), parts, steering: true, onTurnHoverChange })
      );
      const card = container!.querySelector<HTMLElement>('.user-message-card')!;
      expect(card.classList).toContain('user-message-steering');
      expect(card.classList).not.toContain('user-message-card-editable');
      expect(card.hasAttribute('title')).toBe(false);
      card.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      expect(onTurnHoverChange).not.toHaveBeenCalled();
      card.click();
      flushSolid();
      expect(editingMessage()).toBeNull();
      if (withImage) expect(card.querySelector('.user-message-image-text-bubble')).not.toBeNull();
    }
  );

  it('opens mixed-message image previews without starting a message edit', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    mount(() =>
      Message({
        info: userMessage('message-mixed-image'),
        parts: [
          textPart('text-mixed-image', 'Prompt with image'),
          imageFilePart('file-mixed-image', 'preview.png'),
        ],
      })
    );

    const card = container?.querySelector('.user-message-card');
    const imageTile = container?.querySelector<HTMLButtonElement>('.user-message-image-tile');
    expect(card?.classList.contains('user-message-card-editable')).toBe(true);

    imageTile?.click();
    flushSolid();

    const overlay = document.body.querySelector<HTMLElement>('.chat-image-preview-overlay');
    expect(overlay).not.toBeNull();
    expect(editingMessage()).toBeNull();
    expect(card?.classList.contains('user-message-card-editable')).toBe(true);

    overlay?.click();
    flushSolid();

    expect(document.body.querySelector('.chat-image-preview-overlay')).toBeNull();
    expect(editingMessage()).toBeNull();
    expect(card?.classList.contains('user-message-card-editable')).toBe(true);
  });

  it('opens a user message as Markdown on Alt-click without editing it', () => {
    const send = vi.fn();
    fixture<UnknownRecord>(window).__sendToExtension = send;
    applyState(
      storePath('sessions', [
        fixture<Session>({
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Replace edit header icon',
          version: '1',
          time: { created: 0, updated: 0 },
        }),
      ])
    );
    applyState(storePath('activeSessionId', 'session-1'));
    mount(() =>
      Message({
        info: userMessage('message-edit'),
        parts: [textPart('text-edit', 'original prompt')],
        promptNumber: 3,
      })
    );

    window.getSelection()?.removeAllRanges();
    flushSolid();
    const card = container?.querySelector<HTMLElement>('.user-message-card');
    expect(card?.querySelector('.prompt-number-badge')?.textContent).toBe('3');

    card?.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
    flushSolid();

    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: {
        content: 'original prompt',
        title: 'Replace edit header icon [3]',
        language: 'markdown',
      },
    });
    expect(editingMessage()).toBeNull();
  });

  it('starts a composer edit for image-only user messages', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    mount(() =>
      Message({
        info: userMessage('message-image-only'),
        parts: [imageFilePart('file-image-1', 'screenshot.png')],
      })
    );

    window.getSelection()?.removeAllRanges();
    flushSolid();
    const card = container?.querySelector<HTMLElement>('.user-message-card');
    expect(card?.classList.contains('user-message-card-editable')).toBe(true);
    expect(card?.classList.contains('user-message-card-wrapperless')).toBe(true);

    card?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(editingMessage()).toEqual({
      messageId: 'message-image-only',
      sessionId: 'session-1',
      text: '',
      context: {
        files: [],
        images: [
          {
            id: 'file-image-1',
            url: 'https://example.test/file-image-1.png',
            mime: 'image/png',
            filename: 'screenshot.png',
            size: 0,
          },
        ],
        terminalSelection: null,
      },
      model: { providerID: 'provider-1', modelID: 'model-1' },
      agent: 'chat',
    });
  });

  it('edits from a terminal header and opens terminal content from its body', () => {
    const send = vi.fn();
    fixture<UnknownRecord>(window).__sendToExtension = send;
    applyState(storePath('activeSessionId', 'session-1'));
    mount(() =>
      Message({
        info: userMessage('message-terminal-edit'),
        parts: [
          textPart(
            'text-terminal-edit',
            '[Selection from terminal zsh]\n```text\nnpm test\nfailed output\n```'
          ),
        ],
      })
    );

    window.getSelection()?.removeAllRanges();
    flushSolid();
    container?.querySelector<HTMLElement>('pre.code-block')?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: {
        content: 'npm test\nfailed output',
        title: 'zsh terminal selection',
        language: 'shellscript',
      },
    });
    expect(editingMessage()).toBeNull();

    container?.querySelector<HTMLElement>('.code-block-header')?.click();
    flushSolid();
    expect(editingMessage()).toMatchObject({
      messageId: 'message-terminal-edit',
      sessionId: 'session-1',
      context: {
        terminalSelection: { terminalName: 'zsh', text: 'npm test\nfailed output' },
      },
    });
  });

  it('does not offer editing when the message belongs to another session', () => {
    applyState(storePath('activeSessionId', 'session-2'));
    mount(() =>
      Message({
        info: userMessage('message-other-session'),
        parts: [
          {
            id: 'text-other-session',
            sessionID: 'session-1',
            messageID: 'message-other-session',
            type: 'text',
            text: 'original prompt',
          },
        ],
      })
    );

    const card = container?.querySelector<HTMLElement>('.user-message-card');
    expect(card?.classList.contains('user-message-card-editable')).toBe(false);

    card?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    expect(editingMessage()).toBeNull();
  });

  it('does not offer editing while the active session is working', () => {
    applyState(storePath('sessionStatus', { 'session-1': { type: 'busy' } }));
    renderEditableUserMessage();
    flushSolid();

    const card = container?.querySelector<HTMLElement>('.user-message-card');
    expect(card?.classList.contains('user-message-card-editable')).toBe(false);

    card?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    expect(editingMessage()).toBeNull();
  });

  it('does not offer editing in a managed sub-agent session', () => {
    applyState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          parentID: 'parent',
          title: 'Child session',
          version: '1',
          time: { created: 0, updated: 1 },
        },
      ])
    );
    renderEditableUserMessage();
    flushSolid();

    const card = container?.querySelector<HTMLElement>('.user-message-card');
    expect(card?.classList.contains('user-message-card-editable')).toBe(false);

    card?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    expect(editingMessage()).toBeNull();
  });
});

describe('Message streamed assistant text rendering', () => {
  it('keeps a linked pending question visible outside the active activity tray', () => {
    const questionTool: ToolPart = {
      ...toolPart('question-tool', {
        status: 'running',
        input: { questions: [] },
        time: { start: 1 },
      }),
      tool: 'question',
    };

    mount(() =>
      Message({
        info: { ...assistantMessage('message-1'), time: { created: 0 } },
        parts: [questionTool],
        visibleActiveActivityPartKeys: new Set(),
        questionRequestForTool: (part) =>
          part.id === questionTool.id
            ? {
                id: 'question-request',
                sessionID: 'session-1',
                questions: [
                  {
                    question: 'Which option?',
                    header: 'Choose',
                    options: [{ label: 'One', description: 'First option' }],
                  },
                ],
                tool: { messageID: questionTool.messageID, callID: questionTool.callID },
              }
            : null,
      })
    );

    expect(container?.querySelector('.question-prompt-card')).toBeInstanceOf(HTMLDivElement);
  });

  it('renders streamed assistant markdown formatting immediately', () => {
    mount(() =>
      Message({
        info: { ...assistantMessage('message-stream-1'), time: { created: 0 } },
        parts: [textPart('text-1', 'Loading...')],
        streamingPartId: 'text-1',
        streamingText:
          '## Accessibility\n\n| # | Issue |\n| --- | --- |\n| A1 | Live region |\n\n- Fix announcer',
      })
    );

    expect(container?.querySelector('h2')?.textContent).toBe('Accessibility');
    expect(container?.querySelector('table')).toBeInstanceOf(HTMLTableElement);
    expect(container?.querySelector('ul li')?.textContent).toContain('Fix announcer');
  });

  it('renders streamed fenced code blocks through the markdown renderer', () => {
    mount(() =>
      Message({
        info: { ...assistantMessage('message-stream-2'), time: { created: 0 } },
        parts: [textPart('text-1', 'Loading...')],
        streamingPartId: 'text-1',
        streamingText: 'Before\n\n```ts\nconst value = 1;\n```\n\nAfter',
      })
    );

    expect(container?.querySelector('.interactive-result-code-block')).toBeInstanceOf(
      HTMLDivElement
    );
    expect(
      container?.querySelector('.interactive-result-code-block .code-block-lang')?.textContent
    ).toBe('ts');
    expect(container?.querySelector('.interactive-result-code-block code')?.textContent).toBe(
      'const value = 1;'
    );
    expect(container?.textContent).toContain('Before');
    expect(container?.textContent).toContain('After');
  });

  it('renders streamed reasoning updates without mutating the stored part text', () => {
    mount(() =>
      Message({
        info: { ...assistantMessage('message-stream-reasoning'), time: { created: 0 } },
        parts: [reasoningPart('reason-1', 'Planning')],
        streamingPartId: 'reason-1',
        streamingText: '**Plan**\n\nInspect logs',
      })
    );

    expect(container?.querySelector('.thinking-label-text')?.textContent).toContain('Plan');
    container?.querySelector<HTMLButtonElement>('.thinking-header')?.click();
    flushSolid();
    expect(container?.querySelector('.thinking-text')?.textContent).toContain('Inspect logs');
  });

  it('does not mark streamed assistant text as a final answer before completion highlighting', () => {
    mount(() =>
      Message({
        info: { ...assistantMessage('message-stream-3'), time: { created: 0 } },
        parts: [reasoningPart('reason-1', 'Inspecting'), textPart('text-1', 'Loading...')],
        streamingPartId: 'text-1',
        streamingText: 'Implemented the fix.',
        highlightFinalAnswer: false,
      })
    );

    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();
  });

  it('marks completed text from the streaming buffer as the final answer', () => {
    mount(() =>
      Message({
        info: assistantMessage('message-stream-final'),
        parts: [textPart('text-1', '')],
        streamingPartId: 'text-1',
        streamingText: 'Implemented the fix.',
        highlightFinalAnswer: true,
      })
    );

    const finalItem = container?.querySelector('.assistant-message-flow-item-final');
    expect(finalItem).toBeInstanceOf(HTMLDivElement);
    expect(finalItem?.textContent).toContain('Implemented the fix.');
  });

  it('hides compaction boundary hr markers from rendered streamed text', () => {
    mount(() =>
      Message({
        info: { ...assistantMessage('message-stream-4'), time: { created: 0 } },
        parts: [compactionPart('compaction-1', { auto: true }), textPart('text-1', 'Loading...')],
        streamingPartId: 'text-1',
        streamingText: '---\n\nCompacted session summary.\n\n---',
      })
    );

    expect(container?.textContent).toContain('Compacted session summary.');
    expect(container?.querySelectorAll('hr')).toHaveLength(0);
  });

  it('keeps a completed compact summary streaming buffer in pending Markdown mode', async () => {
    citationPathChecks.clear();
    vi.spyOn(citationPathChecks, 'check').mockResolvedValue(
      '/repo/src/webview/components/MarkdownRenderer.tsx'
    );
    const [streamingText, setStreamingText] = createSignal(
      'Files: `src/webview/components/MarkdownRenderer'
    );
    mount(() =>
      Message({
        info: assistantSummaryMessage('message-stream-pending-summary'),
        parts: [textPart('text-1', '')],
        streamingPartId: 'text-1',
        get streamingText() {
          return streamingText();
        },
      })
    );

    const indicator = container?.querySelector('.streaming-markdown-indicator');
    expect(indicator?.getAttribute('aria-label')).toBe('Streaming content');
    expect(indicator?.children).toHaveLength(3);
    expect(container?.textContent).not.toContain('MarkdownRenderer');
    expect(container?.querySelector('a.file-path-link')).toBeNull();

    setStreamingText('Files: `src/webview/components/MarkdownRenderer.tsx`');
    flushSolid();
    await vi.waitFor(() => {
      expect(container?.querySelector('.streaming-markdown-pending')).toBeNull();
      expect(container?.querySelector('a.file-path-link')?.textContent).toBe(
        'src/webview/components/MarkdownRenderer.tsx'
      );
    });
    flushSolid();
  });

  it('preserves a compact stream boundary that completes a bare URL', () => {
    mount(() =>
      Message({
        info: { ...assistantSummaryMessage('message-stream-url-summary'), time: { created: 0 } },
        parts: [textPart('text-1', '')],
        streamingPartId: 'text-1',
        streamingText: 'Docs: https://example.test/summary ',
      })
    );

    expect(container?.querySelector('.streaming-markdown-pending')).toBeNull();
    expect(
      container?.querySelector<HTMLAnchorElement>('a[href="https://example.test/summary"]')
    ).not.toBeNull();
  });

  it('hides compaction boundary hr markers for assistant summary messages', () => {
    mount(() =>
      Message({
        info: assistantSummaryMessage('message-stream-5'),
        parts: [textPart('text-1', '---\n\nGoal\n\n- Fix issue\n\n---')],
      })
    );

    expect(container?.textContent).toContain('Goal');
    expect(container?.querySelectorAll('hr')).toHaveLength(0);
  });
});

describe('Message assistant final answer rendering', () => {
  it('observes only the compact message flow for normal-sized assistant turns', async () => {
    const host = document.createElement('div');
    host.className = 'interactive-list';
    host.appendChild(container!);
    document.body.appendChild(host);

    mount(() =>
      Message({
        info: assistantMessage('message-normal-observers'),
        parts: [
          reasoningPart('reason-1', 'Inspecting', true),
          textPart('text-1', 'Status update.'),
          textPart('text-2', 'Final answer.'),
        ],
        highlightFinalAnswer: true,
      })
    );

    await Promise.resolve();
    flushSolid();

    expect(resizeObserverObserveMock).toHaveBeenCalledTimes(1);
    expect(resizeObserverObserveMock).toHaveBeenCalledWith(
      container?.querySelector('.assistant-message-flow'),
      undefined
    );

    host.remove();
    flushSolid();
  });

  it('shows the read mode toggle for large final answers only while Alt is pressed', () => {
    mount(() =>
      Message({
        info: assistantMessage('message-read-large'),
        parts: [
          reasoningPart('reason-1', 'Inspecting'),
          textPart('text-1', 'Status update.'),
          textPart(
            'text-2',
            [
              'Implemented the final fix across the highlighted layout and kept the intermediate updates separate.',
              'The final answer now has enough detail to warrant read mode.',
              'It includes multiple lines of explanation so longer responses stay comfortable to read.',
              'This also gives the toggle a clear threshold-based behavior.',
              'Users will no longer see the expand affordance for very short replies.',
              'Only responses with enough content should show the button.',
              'That keeps the card cleaner for compact confirmations.',
              'This paragraph pushes the response over the large-response threshold.',
            ].join('\n\n')
          ),
        ],
        highlightFinalAnswer: true,
      })
    );

    expect(container?.querySelector('.assistant-read-mode-toggle')).toBeNull();

    pressAlt();
    flushSolid();

    const toggle = container?.querySelector<HTMLButtonElement>('.assistant-read-mode-toggle');
    expect(toggle).toBeInstanceOf(HTMLButtonElement);

    releaseAlt();
    expect(container?.querySelector('.assistant-read-mode-toggle')).toBeNull();
  });

  it('hides the read mode toggle for short final answers', () => {
    const [answer, setAnswer] = createSignal('Final answer for reading.');
    mount(() =>
      Message({
        info: assistantMessage('message-read-short'),
        get parts() {
          return [
            reasoningPart('reason-1', 'Inspecting'),
            textPart('text-1', 'Status update.'),
            textPart('text-2', answer()),
          ];
        },
        highlightFinalAnswer: true,
      })
    );

    pressAlt();
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-final')?.textContent).toContain(
      'Final answer for reading.'
    );
    expect(container?.querySelector('.assistant-read-mode-toggle')).toBeNull();

    // With Alt still held, only the length of the answer keeps the toggle away.
    setAnswer('Final answer for reading. '.repeat(40));
    flushSolid();
    expect(container?.querySelector('.assistant-read-mode-toggle')).not.toBeNull();
    releaseAlt();
  });

  it('opens the final answer in read mode and closes with Escape', () => {
    mount(() =>
      Message({
        info: assistantMessage('message-read-1'),
        parts: [
          reasoningPart('reason-1', 'Inspecting'),
          textPart('text-1', 'Status update.'),
          textPart(
            'text-2',
            [
              'Final answer for reading.',
              'This version is intentionally long enough to trigger the read mode affordance.',
              'It spans several paragraphs so the expanded reading surface is useful.',
              'That keeps the test aligned with the production behavior for large responses.',
              'The extra lines ensure the threshold is crossed without depending on exact markdown rendering.',
              'Read mode should open from the final answer only.',
              'Earlier status updates must stay out of the overlay.',
              'Escape should still close the overlay cleanly.',
            ].join('\n\n')
          ),
        ],
        highlightFinalAnswer: true,
      })
    );

    pressAlt();
    flushSolid();

    const toggle = container?.querySelector<HTMLButtonElement>('.assistant-read-mode-toggle');
    expect(toggle).toBeInstanceOf(HTMLButtonElement);

    toggle?.click();
    flushSolid();

    const overlay = document.querySelector('.assistant-read-overlay');
    const overlayContent = document.querySelector('.assistant-read-mode-content');

    expect(overlay).toBeInstanceOf(HTMLDivElement);
    expect(container?.contains(overlay!)).toBe(false);
    expect(document.body.classList.contains('chat-read-mode-open')).toBe(true);
    expect(overlayContent?.textContent).toContain('Final answer for reading.');
    expect(overlayContent?.textContent).not.toContain('Status update.');
    expect(overlayContent?.textContent).not.toContain('Thinking');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSolid();

    expect(document.querySelector('.assistant-read-overlay')).toBeNull();
    expect(document.body.classList.contains('chat-read-mode-open')).toBe(false);
  });

  it('marks the final text update inside a mixed assistant turn as a dedicated final answer block', () => {
    mount(() =>
      Message({
        info: assistantMessage('message-2'),
        parts: [
          reasoningPart('reason-1', 'Inspecting'),
          textPart('text-1', 'Status update.'),
          textPart('text-2', 'Final answer.'),
        ],
        highlightFinalAnswer: true,
      })
    );

    const plainContainer = container?.querySelector('.assistant-turn-content-plain');
    const finalItem = container?.querySelector('.assistant-message-flow-item-final');

    expect(plainContainer).toBeInstanceOf(HTMLDivElement);
    expect(finalItem).toBeInstanceOf(HTMLDivElement);
    expect(finalItem?.textContent).toContain('Final answer.');
  });

  it('scales the final mark pulse duration with the rail height', async () => {
    const [info, setInfo] = createSignal({
      ...assistantMessage('message-final-pulse'),
      time: { created: 0 },
    });
    const [highlightFinalAnswer, setHighlightFinalAnswer] = createSignal(false);

    mount(() =>
      Message({
        get info() {
          return info();
        },
        parts: [textPart('text-final-pulse', 'Final answer.')],
        get highlightFinalAnswer() {
          return highlightFinalAnswer();
        },
      })
    );

    expect(container?.querySelector('.assistant-final-mark-pulse')).toBeNull();

    const getBoundingClientRect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const height = this.classList.contains('assistant-message-flow-item-final') ? 400 : 0;
        return DOMRect.fromRect({ height });
      });
    setInfo(assistantMessage('message-final-pulse'));
    flushSolid();
    setHighlightFinalAnswer(true);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    getBoundingClientRect.mockRestore();

    const pulse = container?.querySelector<HTMLElement>('.assistant-final-mark-pulse');
    expect(pulse).toBeInstanceOf(HTMLDivElement);
    expect(pulse?.style.getPropertyValue('--assistant-final-mark-pulse-duration')).toBe('2400ms');
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeInstanceOf(
      HTMLDivElement
    );

    const animationEnd = new Event('animationend', { bubbles: true });
    Object.defineProperty(animationEnd, 'animationName', { value: 'assistant-final-mark-pulse' });
    container?.querySelector('.assistant-message-flow-item-final')?.dispatchEvent(animationEnd);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-final-mark-pulse')).toBeNull();
    expect(pulse?.style.getPropertyValue('--assistant-final-mark-pulse-duration')).toBe('');
  });

  it('does not pulse an existing final response when a follow-up changes its highlight', () => {
    const [info, setInfo] = createSignal({
      ...assistantMessage('message-final-follow-up'),
      time: { created: 0 },
    });
    const [highlightFinalAnswer, setHighlightFinalAnswer] = createSignal(false);

    mount(() =>
      Message({
        get info() {
          return info();
        },
        parts: [textPart('text-final-follow-up', 'Existing final answer.')],
        get highlightFinalAnswer() {
          return highlightFinalAnswer();
        },
      })
    );

    setInfo(assistantMessage('message-final-follow-up'));
    flushSolid();
    setHighlightFinalAnswer(true);
    flushSolid();
    expect(container?.querySelector('.assistant-final-mark-pulse')).toBeInstanceOf(HTMLDivElement);

    setHighlightFinalAnswer(false);
    flushSolid();
    setHighlightFinalAnswer(true);
    flushSolid();

    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeInstanceOf(
      HTMLDivElement
    );
    expect(container?.querySelector('.assistant-final-mark-pulse')).toBeNull();
  });

  it('does not replay the final mark pulse for an already completed response', () => {
    mount(() =>
      Message({
        info: assistantMessage('message-final-restored'),
        parts: [textPart('text-final-restored', 'Restored final answer.')],
        highlightFinalAnswer: true,
      })
    );

    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeInstanceOf(
      HTMLDivElement
    );
    expect(container?.querySelector('.assistant-final-mark-pulse')).toBeNull();
  });

  it('does not mark text as a dedicated final answer block when a visible tool call follows it', () => {
    mount(() =>
      Message({
        info: assistantMessage('message-tool-after-text'),
        parts: [
          textPart('text-1', 'Selected excerpt'),
          toolPart('tool-1', {
            status: 'completed',
            input: { command: 'pwd' },
            output: '/workspace',
            title: 'Inspect cwd',
            time: { start: 1, end: 2 },
            metadata: {},
          }),
        ],
        highlightFinalAnswer: true,
      })
    );

    expect(container?.querySelector('.assistant-turn-content-plain')).toBeInstanceOf(
      HTMLDivElement
    );
    expect(container?.querySelector('.assistant-turn-content-highlighted')).toBeNull();
    expect(container?.querySelector('.assistant-message-flow-item-final')).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')).toBeInstanceOf(
      HTMLButtonElement
    );
  });

  it('does not fetch or render a changed-files summary after the last reply', async () => {
    const diff = vi
      .spyOn(client.session, 'diff')
      .mockResolvedValue([
        { file: 'src/app.ts', before: '', after: '', additions: 71, deletions: 80 },
      ]);

    mount(() =>
      Message({
        info: assistantMessage('message-with-diff'),
        parts: [textPart('text-1', 'Hello')],
        isLastAssistant: true,
        highlightFinalAnswer: true,
      })
    );
    await Promise.resolve();
    flushSolid();

    expect(diff).not.toHaveBeenCalled();
    expect(container?.textContent).not.toContain('file changed');
  });

  it('renders thinking outside highlighted planning cards and hides workspace text', () => {
    mount(() =>
      Message({
        info: assistantMessage('message-3'),
        parts: [
          reasoningPart('reason-1', 'Inspecting'),
          textPart('text-1', '[Working directory: /workspace]'),
          textPart('text-2', 'Dummy Plan\n\n- First step'),
        ],
        highlightFinalAnswer: true,
        highlightPlanningAnswer: true,
      })
    );

    const plainContainer = container?.querySelector('.assistant-turn-content-plain');
    const thinkingItem = container?.querySelector('.assistant-active-activity-tray');
    const finalItem = container?.querySelector('.assistant-message-flow-item-final-planning');

    expect(plainContainer).toBeInstanceOf(HTMLDivElement);
    expect(container?.querySelector('.thinking-label-text')?.textContent).toBe('Inspecting');
    expect(container?.textContent).not.toContain('[Working directory: /workspace]');
    expect(container?.textContent).toContain('Dummy Plan');
    expect(finalItem).toBeInstanceOf(HTMLDivElement);
    expect(thinkingItem).toBeInstanceOf(HTMLDivElement);
    expect(thinkingItem).not.toBe(finalItem);
    expect(container?.querySelector('.assistant-turn-content-highlighted')).toBeNull();
    expect(container?.querySelector('.assistant-turn-content-planning')).toBeNull();
  });

  it('renders thinking outside highlighted result cards and hides workspace text', () => {
    mount(() =>
      Message({
        info: assistantMessage('message-4'),
        parts: [
          reasoningPart('reason-1', 'Inspecting'),
          textPart('text-1', '[Working directory: /workspace]'),
          textPart('text-2', 'Implemented the fix.'),
        ],
        highlightFinalAnswer: true,
      })
    );

    const plainContainer = container?.querySelector('.assistant-turn-content-plain');
    const thinkingItem = container?.querySelector('.assistant-active-activity-tray');
    const finalItem = container?.querySelector('.assistant-message-flow-item-final');

    expect(plainContainer).toBeInstanceOf(HTMLDivElement);
    expect(container?.querySelector('.thinking-label-text')?.textContent).toBe('Inspecting');
    expect(container?.textContent).not.toContain('[Working directory: /workspace]');
    expect(container?.textContent).toContain('Implemented the fix.');
    expect(finalItem).toBeInstanceOf(HTMLDivElement);
    expect(thinkingItem).toBeInstanceOf(HTMLDivElement);
    expect(thinkingItem).not.toBe(finalItem);
  });

  it('renders carousel navigation inside the image block footer row', () => {
    mount(() =>
      Message({
        info: userMessage('message-5'),
        parts: [imageFilePart('image-1', 'Image 1'), imageFilePart('image-2', 'Image 2')],
      })
    );

    const figure = container?.querySelector('.message-image-carousel-figure');
    const captionRow = container?.querySelector('.message-image-carousel-caption-row');
    const controls = container?.querySelector('.message-image-carousel-controls');

    expect(figure).toBeInstanceOf(HTMLElement);
    expect(captionRow).toBeInstanceOf(HTMLElement);
    expect(controls).toBeInstanceOf(HTMLElement);
    expect(figure?.contains(captionRow!)).toBe(true);
    expect(captionRow?.contains(controls!)).toBe(true);
    expect(captionRow?.textContent).toContain('1 / 2');
    expect(captionRow?.textContent).toContain('Image 1');
    expect(container?.querySelector('.message-image-carousel-footer')).toBeNull();
  });

  it('opens a larger preview for a single image and closes with Escape', () => {
    mount(() =>
      Message({
        info: userMessage('message-image-preview-1'),
        parts: [imageFilePart('image-1', 'diagram.png')],
      })
    );

    const trigger = container?.querySelector<HTMLButtonElement>('.chat-image-preview-trigger');
    const card = container?.querySelector('.user-message-card');
    expect(trigger).toBeInstanceOf(HTMLButtonElement);
    expect(trigger?.hasAttribute('title')).toBe(false);
    expect(card?.hasAttribute('title')).toBe(false);

    trigger?.click();
    flushSolid();

    const overlay = document.body.querySelector('.chat-image-preview-overlay');
    const overlayImage = document.body.querySelector<HTMLImageElement>('.chat-image-preview-img');

    expect(overlay).toBeInstanceOf(HTMLDivElement);
    expect(document.body.classList.contains('chat-image-preview-open')).toBe(true);
    expect(overlayImage?.getAttribute('src')).toBe('https://example.test/image-1.png');
    expect(document.body.querySelector('.chat-image-preview-caption')?.textContent).toContain(
      'diagram.png'
    );

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSolid();

    expect(document.body.querySelector('.chat-image-preview-overlay')).toBeNull();
    expect(document.body.classList.contains('chat-image-preview-open')).toBe(false);
  });

  it('opens the current carousel image in the larger preview', () => {
    mount(() =>
      Message({
        info: userMessage('message-image-preview-2'),
        parts: [imageFilePart('image-1', 'Image 1'), imageFilePart('image-2', 'Image 2')],
      })
    );

    const nextButton = container?.querySelectorAll<HTMLButtonElement>(
      '.message-image-carousel-nav'
    )[1];
    expect(nextButton).toBeInstanceOf(HTMLButtonElement);

    nextButton?.click();
    flushSolid();

    const trigger = container?.querySelector<HTMLButtonElement>(
      '.message-image-carousel-preview-trigger'
    );
    expect(trigger?.hasAttribute('title')).toBe(false);
    trigger?.click();
    flushSolid();

    const overlayImage = document.body.querySelector<HTMLImageElement>('.chat-image-preview-img');
    const overlayCaption = document.body.querySelector('.chat-image-preview-caption');

    expect(overlayImage?.getAttribute('src')).toBe('https://example.test/image-2.png');
    expect(overlayCaption?.textContent).toContain('Image 2');
    expect(overlayCaption?.textContent).toContain('image/png');
  });

  it('navigates between attached images from the larger preview', () => {
    mount(() =>
      Message({
        info: userMessage('message-image-preview-3'),
        parts: [imageFilePart('image-1', 'Image 1'), imageFilePart('image-2', 'Image 2')],
      })
    );

    const trigger = container?.querySelector<HTMLButtonElement>(
      '.message-image-carousel-preview-trigger'
    );
    trigger?.click();
    flushSolid();

    const nextOverlayButton =
      document.body.querySelectorAll<HTMLButtonElement>('.chat-image-preview-nav')[1];
    expect(nextOverlayButton).toBeInstanceOf(HTMLButtonElement);

    nextOverlayButton?.click();
    flushSolid();

    let overlayImage = document.body.querySelector<HTMLImageElement>('.chat-image-preview-img');
    let overlayCaption = document.body.querySelector('.chat-image-preview-caption');

    expect(overlayImage?.getAttribute('src')).toBe('https://example.test/image-2.png');
    expect(overlayCaption?.textContent).toContain('2 / 2');
    expect(overlayCaption?.textContent).toContain('Image 2');
    expect(container?.querySelector('.message-image-carousel-caption-row')?.textContent).toContain(
      '2 / 2'
    );

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    flushSolid();

    overlayImage = document.body.querySelector<HTMLImageElement>('.chat-image-preview-img');
    overlayCaption = document.body.querySelector('.chat-image-preview-caption');

    expect(overlayImage?.getAttribute('src')).toBe('https://example.test/image-1.png');
    expect(overlayCaption?.textContent).toContain('1 / 2');
    expect(overlayCaption?.textContent).toContain('Image 1');
  });

  it('renders assistant message errors as an inline error block', () => {
    mount(() =>
      Message({
        info: {
          ...assistantMessage('message-3'),
          error: {
            name: 'server_error',
            data: { message: 'An error occurred while processing your request.' },
          },
        },
        parts: [reasoningPart('reason-1', 'Inspecting')],
      })
    );

    const errorText = container?.querySelector('.assistant-message-flow-item-error');

    expect(errorText).toBeInstanceOf(HTMLDivElement);
    expect(errorText?.textContent).toContain('An error occurred while processing your request.');
  });

  it('keeps the provider explanation in the expanded error details', () => {
    mount(() =>
      Message({
        info: {
          ...assistantMessage('message-3'),
          error: {
            name: 'APIError',
            data: { message: 'Not Found', statusCode: 404, isRetryable: true },
          },
        },
        parts: [reasoningPart('reason-1', 'Inspecting')],
      })
    );

    const errorText = container?.querySelector('.assistant-message-flow-item-error');

    const header = errorText?.querySelector<HTMLButtonElement>(
      '.assistant-message-flow-item-notice-header'
    );
    expect(header?.textContent).toBe('Not Found');
    expect(errorText?.textContent).not.toContain('The provider-1 provider');
    header?.click();
    flushSolid();
    expect(
      errorText?.querySelector('.assistant-message-flow-item-error-details')?.textContent
    ).toContain(
      'The provider-1 provider returned "Not Found". The model or API endpoint may be unavailable.'
    );
  });

  it('reveals the original provider error from a details toggle', () => {
    mount(() =>
      Message({
        info: {
          ...assistantMessage('message-3'),
          error: {
            name: 'APIError',
            data: {
              message: 'Not Found',
              statusCode: 404,
              isRetryable: true,
              responseBody: '',
              responseHeaders: { server: 'cloudflare', 'cf-ray': 'a3558afbee816c31-DFW' },
              metadata: { url: 'https://api.openai.com/v1/responses' },
            },
          },
        },
        parts: [reasoningPart('reason-1', 'Inspecting')],
      })
    );

    const detailsToggle = container?.querySelector<HTMLButtonElement>(
      '.assistant-message-flow-item-error-details-toggle'
    );
    expect(detailsToggle).toBeInstanceOf(HTMLButtonElement);
    expect(detailsToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(detailsToggle?.querySelector('.assistant-message-flow-item-error-icon')).not.toBeNull();
    expect(container?.querySelector('.assistant-message-flow-item-error-details')).toBeNull();

    detailsToggle?.click();
    flushSolid();

    const details = container?.querySelector('.assistant-message-flow-item-error-details');
    expect(details?.textContent).toContain('provider-1 / model-1');
    expect(details?.textContent).toContain('APIError (HTTP 404)');
    expect(details?.textContent).toContain('https://api.openai.com/v1/responses');
    expect(details?.textContent).toContain('Not Found');
    expect(details?.textContent).toContain('(empty response body)');
    expect(details?.textContent).toContain('cf-ray: a3558afbee816c31-DFW');
    expect(detailsToggle?.getAttribute('aria-expanded')).toBe('true');
    const detailsId = detailsToggle?.getAttribute('aria-controls');
    expect(detailsId).toBeTruthy();
    expect(details?.id).toBe(detailsId);
    detailsToggle?.click();
    flushSolid();
    expect(detailsToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container?.querySelector('.assistant-message-flow-item-error-details')).toBeNull();
  });

  it('keeps provider error details open when the message remounts', () => {
    const info = {
      ...assistantMessage('message-3'),
      error: {
        name: 'APIError' as const,
        data: { message: 'Not Found', statusCode: 404, isRetryable: true },
      },
    };
    mount(() => Message({ info, parts: [] }));
    container
      ?.querySelector<HTMLButtonElement>('.assistant-message-flow-item-error-details-toggle')
      ?.click();
    flushSolid();
    cleanup!();
    flushSolid();

    mount(() => Message({ info, parts: [] }));

    expect(
      container
        ?.querySelector('.assistant-message-flow-item-error-details-toggle')
        ?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(container?.querySelector('.assistant-message-flow-item-error-details')).not.toBeNull();
  });

  it('renders a historical failure as a neutral notice after a later successful response', () => {
    mount(() =>
      Message({
        info: {
          ...assistantMessage('message-3'),
          error: {
            name: 'server_error',
            data: { message: 'OpenCode failed before a response was recorded.' },
          },
        },
        parts: [],
        retryState: 'resolved',
      })
    );
    const notice = container?.querySelector('.assistant-message-flow-item-error-notice');
    expect(notice?.textContent).toBe('Provider reconnected.');
    expect(notice?.querySelector('.assistant-message-flow-item-error-details-toggle')).toBeNull();
    expect(notice?.querySelector('.assistant-message-flow-item-error-action')).toBeNull();
  });

  it('renders a retry action for the latest assistant error and retries that turn', async () => {
    const { setState } = await import('../lib/state');
    flushSolid();
    const user = userMessage('message-2');
    const assistant = {
      ...assistantMessage('message-3'),
      parentID: 'message-2',
      error: {
        name: 'server_error',
        data: { message: 'An error occurred while processing your request.' },
      },
    };

    setState(
      storePath('messages', [
        {
          info: user,
          parts: [textPart('text-user-1', 'Try again')],
        },
        {
          info: assistant,
          parts: [reasoningPart('reason-1', 'Inspecting')],
        },
      ])
    );
    flushSolid();

    mount(() =>
      Message({
        info: assistant,
        parts: [reasoningPart('reason-1', 'Inspecting')],
        isLastAssistant: true,
      })
    );

    const retryButton = container?.querySelector<HTMLButtonElement>(
      '.assistant-message-flow-item-error-action'
    );

    expect(retryButton).toBeInstanceOf(HTMLButtonElement);
    expect(retryButton?.textContent).toContain('Retry');

    retryButton?.click();
    flushSolid();

    expect(retryMessageMock).toHaveBeenCalledWith('message-3', 'session-1');
  });

  it('offers no retry for a safeguard refusal', () => {
    mount(() =>
      Message({
        info: {
          ...assistantMessage('message-3'),
          error: {
            name: 'provider.unknown',
            data: {
              message:
                "API Error: Opus 5.6's safeguards flagged this message (https://www.anthropic.com/legal/aup).",
            },
          },
        },
        parts: [],
        isLastAssistant: true,
      })
    );

    const error = container?.querySelector('.assistant-message-flow-item-error');
    expect(error?.textContent).toContain('safeguards flagged this message');
    expect(
      error?.querySelector('.assistant-message-flow-item-error-details-toggle')
    ).not.toBeNull();
    expect(error?.querySelector('.assistant-message-flow-item-error-action')).toBeNull();
  });

  it('shows a live countdown on the latest provider retry button', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    flushSolid();
    const { setState } = await import('../lib/state');
    flushSolid();
    const info = {
      ...assistantMessage('retry-countdown'),
      error: {
        name: 'APIError' as const,
        data: { message: 'Not Found', statusCode: 404, isRetryable: true },
      },
    };
    try {
      setState(
        storePath('sessionStatus', 'session-1', {
          type: 'retry',
          attempt: 1,
          message: 'Not Found',
          next: 5000,
        })
      );
      flushSolid();
      mount(() => Message({ info, parts: [], isLastAssistant: true }));
      const button = container?.querySelector<HTMLButtonElement>(
        '.assistant-message-flow-item-error-action'
      );
      expect(button?.textContent).toContain('(5s)');
      expect(button?.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(2000);
      flushSolid();
      expect(button?.textContent).toContain('(3s)');
      setState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
      flushSolid();
      expect(button?.textContent).toBe('Retry');
      expect(button?.disabled).toBe(false);
    } finally {
      cleanup?.();
      flushSolid();
      cleanup = undefined;
      setState(storePath('sessionStatus', {}));
      flushSolid();
      vi.useRealTimers();
    }
  });

  it('hides the latest usage-limit error card while the usage-limit banner is active', async () => {
    const { setState, setSessionUsageLimit } = await import('../lib/state');
    flushSolid();
    const { parseUsageLimitNotice } = await import('../lib/usage-limit');
    flushSolid();
    const assistant = {
      ...assistantMessage('message-3'),
      error: {
        name: 'server_error',
        data: {
          message:
            "You've hit your 5-hour limit · resets 5:50pm (America/Chicago) Resets at 12/9/2026, 5:50:00 PM CST.",
        },
      },
    };

    setState(
      storePath('sessions', [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'session-1',
          version: '1',
          time: { created: 0, updated: 0 },
        },
      ])
    );
    flushSolid();
    setState(
      storePath('messages', [{ info: assistant, parts: [reasoningPart('reason-1', 'Inspecting')] }])
    );
    flushSolid();
    setSessionUsageLimit(
      'session-1',
      parseUsageLimitNotice('429 usage limit reached. retry in 45s attempt #2')!
    );
    flushSolid();

    try {
      const [covered, setCovered] = createSignal(true);
      mount(() =>
        Message({
          info: assistant,
          parts: [reasoningPart('reason-1', 'Inspecting')],
          isLastAssistant: true,
          get coveredByQuotaReset() {
            return covered();
          },
        })
      );

      expect(container?.querySelector('.assistant-message-flow-item-error')).toBeNull();

      setCovered(false);
      flushSolid();

      const errorBlock = container?.querySelector('.assistant-message-flow-item-error');
      const errorButton = errorBlock?.querySelector<HTMLButtonElement>('button');
      expect(errorButton?.textContent).toBe('5-hour limit reached');
      errorButton?.click();
      flushSolid();
      expect(errorBlock?.textContent).toContain('Resets at 12/9/2026, 5:50:00 PM CST.');
      expect(errorBlock?.textContent).not.toContain("You've hit");
    } finally {
      setSessionUsageLimit('session-1', null);
      flushSolid();
      setState(storePath('sessions', []));
      flushSolid();
      setState(storePath('messages', []));
      flushSolid();
    }
  });

  it('explains a logged-out provider and runs re-authentication', async () => {
    const { setState } = await import('../lib/state');
    flushSolid();
    const [isLastAssistant, setIsLastAssistant] = createSignal(true);
    const assistant = {
      ...assistantMessage('message-3'),
      error: {
        name: 'ProviderAuthError',
        data: {
          providerID: 'github-copilot',
          message: 'Token refresh failed: 401',
        },
      },
    };

    setState(
      storePath('messages', [
        {
          info: assistant,
          parts: [reasoningPart('reason-1', 'Inspecting')],
        },
      ])
    );
    flushSolid();

    mount(() =>
      Message({
        info: assistant,
        parts: [reasoningPart('reason-1', 'Inspecting')],
        get isLastAssistant() {
          return isLastAssistant();
        },
      })
    );

    const errorBlock = container?.querySelector('.assistant-message-flow-item-error');
    const reauthenticateButton = container?.querySelector<HTMLButtonElement>(
      '.assistant-message-flow-item-error-action'
    );

    expect(errorBlock?.textContent).toContain(
      'You are signed out of this provider. Re-authenticate to continue.'
    );
    expect(errorBlock?.textContent).not.toContain('Token refresh failed: 401');
    expect(reauthenticateButton).toBeInstanceOf(HTMLButtonElement);
    expect(reauthenticateButton?.textContent).toContain('Re-authenticate');
    expect(
      reauthenticateButton?.querySelector('.assistant-message-flow-item-error-action-label')
        ?.textContent
    ).toBe('Re-authenticate');
    expect(reauthenticateButton?.closest('.assistant-message-flow-item-error-card')).toBeNull();
    flushSolid();

    reauthenticateButton?.click();
    flushSolid();

    expect(providerConnectionRequest()?.providerID).toBe('github-copilot');
    expect(providerRequiresReconnection('github-copilot')).toBe(true);
    expect(showModels()).toBe(false);
    expect(retryMessageMock).not.toHaveBeenCalled();

    resolveProviderAuthFailure('github-copilot');
    flushSolid();

    expect(errorBlock?.textContent).toContain('Provider reconnected.');
    expect(errorBlock?.classList.contains('assistant-message-flow-item-error-notice')).toBe(true);
    expect(
      errorBlock?.querySelector('.assistant-message-flow-item-error-details-toggle')
    ).toBeNull();
    expect(errorBlock?.querySelector('.assistant-message-flow-item-error-action')).toBeNull();
    expect(retryMessageMock).not.toHaveBeenCalled();

    setIsLastAssistant(false);
    flushSolid();
    expect(errorBlock?.textContent).toBe('Provider reconnected.');
    expect(errorBlock?.querySelector('.assistant-message-flow-item-error-action')).toBeNull();
    setIsLastAssistant(true);
    flushSolid();

    const { markProviderAuthFailure } = await import('../lib/provider-connection-state');
    flushSolid();
    markProviderAuthFailure('github-copilot', 'message-4', assistant.time.created + 1);
    flushSolid();

    expect(errorBlock?.textContent).toContain(
      'You are signed out of this provider. Re-authenticate to continue.'
    );
    expect(errorBlock?.classList.contains('assistant-message-flow-item-error-notice')).toBe(false);
    expect(
      errorBlock?.querySelector('.assistant-message-flow-item-error-details-toggle')
    ).not.toBeNull();
    expect(
      container?.querySelector('.assistant-message-flow-item-error-action')?.textContent
    ).toContain('Re-authenticate');
  });

  it('hides re-authentication when a different provider is selected', () => {
    const info = {
      ...assistantMessage('auth-provider-switch'),
      providerID: 'openai',
      error: {
        name: 'ProviderAuthError' as const,
        data: { providerID: 'openai', message: 'Token refresh failed: 401' },
      },
    };
    try {
      applyState(storePath('selectedModel', { providerID: 'openai', modelID: 'gpt-6' }));
      mount(() => Message({ info, parts: [], isLastAssistant: true }));
      expect(
        container?.querySelector('.assistant-message-flow-item-error-action')?.textContent
      ).toBe('Re-authenticate');
      applyState(storePath('selectedModel', { providerID: 'anthropic', modelID: 'claude' }));
      expect(container?.querySelector('.assistant-message-flow-item-error-action')).toBeNull();
      expect(container?.querySelector('.assistant-message-flow-item-error')).not.toBeNull();
      applyState(storePath('selectedModel', { providerID: 'openai', modelID: 'gpt-6' }));
      expect(
        container?.querySelector('.assistant-message-flow-item-error-action')?.textContent
      ).toBe('Re-authenticate');
    } finally {
      applyState(storePath('selectedModel', null));
    }
  });

  it('preserves resolved authentication when history replaces the error with a generic failure', () => {
    const [info, setInfo] = createSignal({
      ...assistantMessage('resolved-auth'),
      error: {
        name: 'ProviderAuthError',
        data: { message: 'Token refresh failed: 401' },
      },
    });
    mount(() =>
      Message({
        get info() {
          return info();
        },
        parts: [],
        retryState: 'resolved',
      })
    );
    resolveProviderAuthFailure(info().providerID);
    flushSolid();
    setInfo({
      ...info(),
      error: {
        name: 'UnknownError',
        data: { message: 'OpenCode failed before a response was recorded.' },
      },
    });
    flushSolid();
    const notice = container?.querySelector('.assistant-message-flow-item-error-notice');
    expect(notice?.textContent).toBe('Provider reconnected.');
    expect(notice?.querySelector('.assistant-message-flow-item-error-details-toggle')).toBeNull();
    expect(notice?.querySelector('.assistant-message-flow-item-error-action')).toBeNull();
  });

  it('shows provider credential validation details instead of a signed-out message', () => {
    const errorMessage = 'Bearer token is not region-scoped for this endpoint';
    const assistant = {
      ...assistantMessage('message-3'),
      providerID: 'amazon-bedrock',
      error: {
        name: 'ProviderAuthError' as const,
        data: {
          providerID: 'amazon-bedrock',
          message: errorMessage,
        },
      },
    };

    mount(() =>
      Message({
        info: assistant,
        parts: [reasoningPart('reason-1', 'Inspecting')],
        isLastAssistant: true,
      })
    );

    const errorBlock = container?.querySelector('.assistant-message-flow-item-error');
    const retryButton = container?.querySelector<HTMLButtonElement>(
      '.assistant-message-flow-item-error-action'
    );

    expect(errorBlock?.textContent).toContain(errorMessage);
    expect(errorBlock?.textContent).not.toContain('You are signed out');
    expect(retryButton?.textContent).toContain('Retry');
    expect(providerRequiresReconnection('amazon-bedrock')).toBe(false);

    retryButton?.click();
    flushSolid();

    expect(retryMessageMock).toHaveBeenCalledWith('message-3', 'session-1');
    expect(providerConnectionRequest()).toBeNull();
  });

  it('shows friendly label for MessageOutputLengthError (no data.message)', () => {
    mount(() =>
      Message({
        info: {
          ...assistantMessage('message-3'),
          error: { name: 'MessageOutputLengthError' },
        },
        parts: [reasoningPart('reason-1', 'Inspecting')],
      })
    );

    const errorText = container?.querySelector('.assistant-message-flow-item-error');
    expect(errorText?.textContent).toContain('Output length exceeded');
  });

  it('does not render a retry action for aborted assistant errors', async () => {
    const { setState } = await import('../lib/state');
    flushSolid();
    const assistant = {
      ...assistantMessage('message-3'),
      error: {
        name: 'aborted',
        data: { message: 'Aborted' },
      },
    };

    setState(
      storePath('messages', [
        {
          info: assistant,
          parts: [reasoningPart('reason-1', 'Inspecting')],
        },
      ])
    );
    flushSolid();

    mount(() => Message({ info: assistant, parts: [reasoningPart('reason-1', 'Inspecting')] }));

    const errorBlock = container?.querySelector('.assistant-message-flow-item-error');
    const retryButton = container?.querySelector('.assistant-message-flow-item-error-action');

    expect(errorBlock).toBeNull();
    expect(retryButton).toBeNull();
    expect(retryMessageMock).not.toHaveBeenCalled();
  });
});
