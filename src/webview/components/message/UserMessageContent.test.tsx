import { flush as flushSolid, createMemo, createRoot, createStore } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { installHighlightWorker } from '../../lib/highlight-worker.test-support';
import { render } from '@solidjs/web';
import { messageTextIcon, navArrowLeftIcon, navArrowRightIcon } from '../../lib/ui-icons';
import { toCssUrl } from '../UiIcon';
import { StickyUserMessagePreviewCard } from '../message-list/MessageListChrome';
import type { AgentPart, FilePart, Part, TextPart } from '../../types';
import { resetDefaultAppState, setState as setAppState, state } from '../../lib/state';
import {
  UserMessageContent,
  UserMessagePreviewContent,
  formatUserMessageMarkupSize,
  getUserMessageMarkupSuffix,
  getUserMessagePreviewText,
  hasUserMessageEditableContent,
  getUserMessageEditText,
  getUserMessageEditContext,
} from './UserMessageContent';
import { parseUserMessageContent } from '../../lib/user-message-content';
import { fixture } from '../../test-fixtures';
import type { UnknownRecord } from '../../../shared/type-utils';
import { clearDirectSessionReturn, getDirectSessionReturnId } from '../../lib/session-navigation';
import { formatSkillAttachment } from '../../lib/skill-reference';
import { formatDatabaseAttachmentReference } from '../../../shared/database-context';
import { formatInlineProblem, problemReferenceMarker } from '../../lib/editor-problems';
import { pastedTextDataUrl } from '../../../shared/pasted-text';
import { createChatAnnotation } from '../../../shared/chat-annotation';
import { createFollowupAttachment } from '../../../shared/followup-attachment';
import { citationPathChecks } from '../../lib/citation-path-checks';
import { isAssistantActivityPart } from '../../lib/assistant-activity';
import { client } from '../../lib/client';
import * as feedback from '../chat/SessionActionFeedback';
import type { SessionLookup } from '../../../shared/protocol';

const selectSessionMock = vi.hoisted(() => vi.fn());
const retryMessageMock = vi.hoisted(() => vi.fn());

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise user-message actions through the useOpenCode module. */
vi.mock('../../hooks/useOpenCode', () => ({
  retryMessage: retryMessageMock,
  selectSession: selectSessionMock,
  recheckSessionStatus: vi.fn(),
}));

// Lookups and highlighting settle on microtasks and zero-delay timers; poll faster than the
// 50 ms default with the same timeout.
function waitFor<T>(callback: () => T | Promise<T>) {
  return vi.waitFor(callback, { interval: 2 });
}

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;
beforeAll(installHighlightWorker);
let originalResizeObserver: typeof globalThis.ResizeObserver | undefined;

function textPart(id: string, text: string): TextPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'text',
    text,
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

function pdfFilePart(id: string, filename: string): FilePart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime: 'application/pdf',
    filename,
    url: `https://example.test/${id}`,
  };
}

function agentPart(id: string, name: string, marker = `@${name}`): AgentPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'agent',
    name,
    source: { value: marker, start: 0, end: marker.length },
  };
}

function renderUserContent(parts: Part[]) {
  cleanup = render(() => UserMessageContent({ parts }), container!);
}

describe('shared prompt parsing lifetime', () => {
  it('keeps a cached parse reactive after its first row owner is disposed', () => {
    const [store, setStore] = createStore({ parts: [textPart('prompt', 'before')] });
    const first = createRoot((dispose) => ({
      dispose,
      parsed: createMemo(() => parseUserMessageContent(store.parts)),
    }));
    flushSolid();
    const original = first.parsed();
    expect(original.messageTexts).toEqual(['before']);
    first.dispose();
    flushSolid();

    const second = createRoot((dispose) => ({
      dispose,
      parsed: createMemo(() => parseUserMessageContent(store.parts)),
    }));
    flushSolid();
    try {
      expect(second.parsed()).toBe(original);
      setStore(storePath('parts', 0, 'text', 'after'));
      flushSolid();
      expect(second.parsed().messageTexts).toEqual(['after']);
      expect(second.parsed()).not.toBe(original);
      setStore(storePath('parts', (parts) => [...parts, textPart('next', 'next prompt')]));
      flushSolid();
      expect(second.parsed().messageTexts).toEqual(['after', 'next prompt']);
    } finally {
      second.dispose();
      flushSolid();
    }
  });
});

describe('native subagent results', () => {
  it.each(['completed', 'error', 'cancelled'] as const)(
    'projects a %s result once without changing native identities or exposing an editable prompt',
    (resultState) => {
      const part: TextPart = {
        ...textPart(
          'native-result',
          '<subagent sessionID="wrong-child">\nAudit result\n</subagent>'
        ),
        synthetic: true,
        subagentResult: {
          sessionID: 'native-child',
          state: resultState,
          description: 'Audit auth',
          agent: 'general',
        },
      };
      const parsed = parseUserMessageContent([part]);
      expect(parsed.messageTexts).toEqual([]);
      expect(parsed.attachments).toEqual([]);
      expect(parsed.automaticParts).toHaveLength(1);
      expect(parsed.automaticParts[0]).toMatchObject({
        id: part.id,
        messageID: part.messageID,
        sessionID: part.sessionID,
        tool: 'automatic_action',
        state: {
          status: resultState === 'completed' ? 'completed' : 'error',
          metadata: { sessionID: 'native-child' },
        },
      });
      const action = parsed.automaticParts[0]!;
      expect(isAssistantActivityPart(action)).toBe(true);
      if (action.state.status === 'completed') expect(action.state.output).toBe('Audit result');
      expect(getUserMessagePreviewText([part])).toBe('(no content)');
      expect(hasUserMessageEditableContent([part])).toBe(false);
    }
  );

  it.each([
    '<subagent sessionID="fake">Result</subagent>',
    '<background-result kind="subagent" sessionID="fake">\nResult\n</background-result>',
  ])('does not treat user-written subagent markup as a native result: %s', (text) => {
    const parsed = parseUserMessageContent([textPart('user-text', text)]);
    expect(parsed.automaticParts).toEqual([]);
    expect(parsed.messageTexts).toHaveLength(1);
  });

  it.each(['completed', 'error', 'cancelled'] as const)(
    'strips the v2.4 wrapper from a %s native result without trusting its attribution',
    (resultState) => {
      const part: TextPart = {
        ...textPart(
          'native-result-v2.4',
          '<background-result kind="subagent" sessionID="wrong-child">\nAudit result\n</background-result>'
        ),
        synthetic: true,
        subagentResult: {
          sessionID: 'native-child',
          state: resultState,
          description: 'Audit auth',
        },
      };
      const parsed = parseUserMessageContent([part]);
      expect(parsed.messageTexts).toEqual([]);
      expect(parsed.automaticParts).toHaveLength(1);
      const action = parsed.automaticParts[0]!;
      expect(action).toMatchObject({
        id: part.id,
        messageID: part.messageID,
        sessionID: part.sessionID,
        state: { metadata: { sessionID: 'native-child' } },
      });
      if (action.state.status === 'completed') expect(action.state.output).toBe('Audit result');
      else if (action.state.status === 'error')
        expect(action.state.error).toBe(
          resultState === 'cancelled' ? 'Aborted: Audit result' : 'Audit result'
        );
      else throw new Error('Expected a settled native result');
      expect(hasUserMessageEditableContent([part])).toBe(false);
    }
  );
});

it.each([
  ['completed', 'Background command finished'],
  ['failed', 'Background command failed'],
  ['error', 'Background command failed'],
  ['cancelled', 'Background command cancelled'],
])('preserves a v2.4 %s background shell notice', (noticeState, title) => {
  const part = {
    ...textPart(
      'native-shell-result',
      `<background-result kind="shell" id="sh_one" state="${noticeState}" command="npm test > results.txt">\nTest output\n</background-result>`
    ),
    synthetic: true,
  };
  const parsed = parseUserMessageContent([part]);
  expect(parsed.messageTexts).toEqual([]);
  expect(parsed.automaticActions).toEqual([title]);
  expect(parsed.automaticParts).toHaveLength(1);
  const action = parsed.automaticParts[0]!;
  expect(action).toMatchObject({
    id: part.id,
    messageID: part.messageID,
    sessionID: part.sessionID,
    state: { input: { command: 'npm test > results.txt', state: noticeState } },
  });
  if (action.state.status === 'completed') expect(action.state.output).toBe('Test output');
  else if (action.state.status === 'error') expect(action.state.error).toBe('Test output');
  else throw new Error('Expected a settled shell notice');
  expect(hasUserMessageEditableContent([part])).toBe(false);
});

it('renders independent problem links with file and line labels and restores them for editing', () => {
  const send = installSendToExtension();
  const references = [
    {
      id: 'first',
      diagnostic: {
        path: '/repo/a.ts',
        line: 3,
        column: 7,
        severity: 'error' as const,
        message: 'First error',
      },
    },
    {
      id: 'second',
      diagnostic: {
        path: '/repo/b.ts',
        line: 9,
        severity: 'warning' as const,
        message: 'Second warning',
      },
    },
  ];
  const text = `Explain ${references.map(problemReferenceMarker).join(' and ')}`;
  const parts = [
    textPart('prompt', text),
    ...references.map((reference) => textPart(reference.id, formatInlineProblem(reference))),
  ];
  renderUserContent(parts);
  flushSolid();
  const chips = container!.querySelectorAll<HTMLButtonElement>(
    '.user-message-text-scroll .inline-chip'
  );
  expect(chips).toHaveLength(2);
  expect(chips[0]?.querySelector('.inline-chip-label')?.textContent).toBe('a.ts');
  expect(chips[0]?.querySelector('.inline-chip-detail')?.textContent).toBe('L3:7');
  expect(chips[1]?.querySelector('.inline-chip-label')?.textContent).toBe('b.ts');
  expect(container?.textContent).not.toContain('First error');
  expect(container?.textContent).not.toContain('Problem first');
  expect(getUserMessageEditContext(parts).inlineProblems).toEqual(references);
  expect(getUserMessageEditText(parts)).toBe(text);
  expect(getUserMessagePreviewText(parts)).toBe('Explain a.ts L3:7 and b.ts L9');
  chips[0]!.click();
  flushSolid();
  expect(send).toHaveBeenCalledWith({
    type: 'vscode/open',
    payload: { path: '/repo/a.ts', line: 3, kind: 'file' },
  });
});

it('renders an All snapshot as one inline Problems count chip', () => {
  const send = installSendToExtension();
  const error = { path: '/repo/a.ts', line: 1, severity: 'error' as const, message: 'First error' };
  const warning = {
    path: '/repo/b.ts',
    line: 2,
    severity: 'warning' as const,
    message: 'Second warning',
  };
  const reference = { id: 'all', diagnostic: error, group: [error, warning] };
  const parts = [
    textPart('prompt', `Explain ${problemReferenceMarker(reference)}`),
    textPart('all', formatInlineProblem(reference)),
  ];
  renderUserContent(parts);
  flushSolid();
  const chips = container!.querySelectorAll<HTMLButtonElement>(
    '.user-message-text-scroll .inline-chip'
  );
  expect(chips).toHaveLength(1);
  expect(chips[0]?.querySelector('.inline-chip-label')?.textContent).toBe('Problems');
  expect(chips[0]?.querySelector('.inline-chip-detail')?.textContent).toBe('2');
  expect(getUserMessageEditContext(parts).inlineProblems).toEqual([reference]);
  chips[0]!.click();
  flushSolid();
  expect(send).toHaveBeenCalledWith({
    type: 'vscode/open-text',
    payload: {
      title: 'Problems 2',
      language: 'plaintext',
      content: expect.stringContaining('Second warning'),
    },
  });
});

it.each(['separate', 'combined', 'combined-crlf'])(
  'renders %s problems as a count chip without leaking details into visible or editable prompt text',
  (layout) => {
    const warn = vi.spyOn(console, 'warn');
    const send = installSendToExtension();
    const details =
      '[VS Code problems for playwright.config.ts: 1 errors, 0 warnings]\nCannot find module @playwright/test';
    const parts =
      layout === 'separate'
        ? [textPart('prompt', 'Explain this problem'), textPart('problems', details)]
        : [
            textPart(
              'prompt',
              ['Explain this problem', details]
                .join('\n')
                .replaceAll('\n', layout === 'combined-crlf' ? '\r\n' : '\n')
            ),
          ];
    flushSolid();
    renderUserContent(parts);
    flushSolid();
    const chip = container?.querySelector<HTMLButtonElement>('.message-attachment-chip');
    expect(chip?.querySelector('.chip-label')?.textContent).toBe('Problems');
    expect(chip?.querySelector('.chip-detail')?.textContent).toBe('1');
    expect(chip?.textContent).not.toContain('·');
    expect(container?.textContent).toContain('Explain this problem');
    expect(container?.textContent).not.toContain('Cannot find module');
    expect(container?.textContent).not.toContain('[VS Code problems');
    expect(getUserMessageEditText(parts)).toBe('Explain this problem');
    expect(getUserMessageEditContext(parts).issues).toMatchObject({ count: 1, text: details });
    chip?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: {
        content: details,
        title: 'Problems 1',
        language: 'plaintext',
      },
    });
    expect(getUserMessagePreviewText([textPart('problems-only', details)])).toBe('Problems 1');
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('[STRICT_READ_UNTRACKED]'));
  }
);

it('keeps context after combined diagnostics as separate attachments', () => {
  const details =
    '[VS Code problems for app.ts: 0 errors, 2 warnings]\nEditor diagnostics are context, not a request to fix unrelated issues.\nWARNING app.ts:1:1-1:2\nFirst warning\n\nWARNING app.ts:2:1-2:2\nSecond warning';
  const parts = [
    textPart(
      'prompt',
      `Explain this\n[Active file: app.ts]\n${details}\n[Attached file: notes.txt]`
    ),
  ];
  renderUserContent(parts);
  flushSolid();
  expect(container!.querySelectorAll('.message-attachment-chip')).toHaveLength(3);
  expect(container!.querySelector('.user-message-text-scroll')?.textContent).toBe('Explain this');
  expect(getUserMessageEditContext(parts).issues).toMatchObject({ count: 2, text: details });
  expect(getUserMessageEditContext(parts).files.map((file) => file.path)).toEqual([
    'app.ts',
    'notes.txt',
  ]);
});

it('leaves diagnostic examples inside code fences visible', () => {
  const text =
    'Example:\n```text\n[VS Code problems for app.ts: 1 errors, 0 warnings]\nERROR app.ts:1\nMissing name\n```';
  const parts = [textPart('prompt', text)];
  expect(getUserMessageEditText(parts)).toBe(text);
  expect(getUserMessageEditContext(parts).issues).toBeUndefined();
});

it.each(['separate', 'combined'])(
  'renders %s explicit Problems references inline and restores their captured context for editing',
  (layout) => {
    const details = '[Attached diagnostics: 1 of 1]\nERROR app.ts:3 - Missing declaration';
    const parts =
      layout === 'separate'
        ? [textPart('prompt', 'Explain [Problems] please'), textPart('problems', details)]
        : [textPart('prompt', `Explain [Problems] please\n${details}`)];
    renderUserContent(parts);
    flushSolid();
    const chip = container?.querySelector('.user-message-text-scroll .inline-chip');
    expect(chip?.querySelector('.inline-chip-label')?.textContent).toBe('Problems');
    expect(chip?.querySelector('.inline-chip-detail')?.textContent).toBe('1');
    expect(container?.querySelector('.message-attachment-chip')).toBeNull();
    expect(container?.textContent).not.toContain('[Problems]');
    expect(container?.textContent).not.toContain('Missing declaration');
    expect(getUserMessageEditText(parts)).toBe('Explain [Problems] please');
    expect(getUserMessageEditContext(parts).issues).toMatchObject({
      count: 1,
      text: details,
      inline: true,
    });
  }
);

it('renders saved table attachments with their table identity and keeps the snapshot openable', () => {
  const send = installSendToExtension();
  const path = '/snapshots/users-context.json';
  renderUserContent([
    textPart(
      'table',
      formatDatabaseAttachmentReference(path, {
        name: 'users',
        dataSource: 'Demo SQLite',
        scope: 'selected-rows',
        rowCount: 2,
        selectedRowCount: 2,
        truncated: false,
        pendingChanges: false,
        cellEditing: false,
      })
    ),
  ]);
  flushSolid();
  const chip = container?.querySelector<HTMLButtonElement>('.message-attachment-chip');
  expect(chip?.textContent).toContain('users');
  expect(chip?.textContent).toContain('2 rows');
  expect(container?.textContent).not.toContain('context.json');
  expect(chip?.querySelector('[data-chip-icon="table"]')).not.toBeNull();
  chip?.click();
  flushSolid();
  expect(send).toHaveBeenCalledWith({
    type: 'vscode/open',
    payload: { path, line: undefined, kind: 'file' },
  });
});

function installSendToExtension() {
  const send = vi.fn();
  // SAFETY: The fixture provides the unknown fields read by this statement.
  fixture<UnknownRecord>(window).__sendToExtension = send;
  flushSolid();
  return send;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class ResizeObserver implements globalThis.ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  resetDefaultAppState();
  flushSolid();
  clearDirectSessionReturn();
  flushSolid();
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  vi.restoreAllMocks();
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
  selectSessionMock.mockReset();
  retryMessageMock.mockReset();
  setAppState(storePath('sessions', []));
  flushSolid();
  setAppState(storePath('allAgents', []));
  flushSolid();
  resetDefaultAppState();
  flushSolid();
  // SAFETY: The fixture provides the unknown fields read by this statement.
  delete fixture<UnknownRecord>(window).__sendToExtension;
});

describe('UserMessageContent', () => {
  it.each([false, true])('renders sent follow-up chips with deferred content: %s', (deferred) => {
    const action = { title: 'Fix `parse()`', prompt: 'Fix the empty-token bug.' };
    const file = createFollowupAttachment(action);
    renderUserContent([
      textPart('prompt', `Commit, then @${file.relativePath}`),
      {
        id: 'followup-1',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'file',
        mime: 'text/plain',
        filename: file.relativePath,
        url: deferred
          ? 'varro-content:/session/session-1/message/message-1/part/followup-1'
          : pastedTextDataUrl(file.pastedText!),
        followup: deferred ? action : undefined,
      },
    ]);
    flushSolid();
    const chip = container!.querySelector<HTMLElement>('.inline-chip');
    expect(chip?.textContent).toBe('Fix parse()');
    expect(chip?.getAttribute('title')).toBe(action.prompt);
    expect(chip?.querySelector('[data-chip-icon="followup"]')).not.toBeNull();
  });

  it.each([false, true])(
    'renders annotation comments and the message-text icon with deferred content: %s',
    async (deferred) => {
      vi.useFakeTimers();
      try {
        const send = installSendToExtension();
        const file = createChatAnnotation('Selected passage', 'Please check this assumption');
        const part: FilePart = {
          id: 'annotation-1',
          sessionID: 'session-1',
          messageID: 'message-1',
          type: 'file',
          mime: 'text/plain',
          filename: file.relativePath,
          url: deferred
            ? 'varro-content:/session/session-1/message/message-1/part/annotation-1'
            : pastedTextDataUrl(file.pastedText!),
          annotation: deferred
            ? { selectedText: 'Selected passage', note: 'Please check this assumption' }
            : undefined,
        };
        flushSolid();
        renderUserContent([
          textPart('prompt', `Review @${file.relativePath}`),
          part,
          { ...part, id: 'duplicate' },
        ]);
        flushSolid();
        const chips = container!.querySelectorAll<HTMLElement>('.inline-chip');
        expect(chips).toHaveLength(1);
        const chip = chips[0]!;
        expect(chip.textContent).toBe('Please check this assumption');
        expect(chip.hasAttribute('title')).toBe(false);
        expect(
          chip
            .querySelector<HTMLElement>('[data-chip-icon="message-text"]')
            ?.style.getPropertyValue('--ui-icon-mask')
        ).toBe(toCssUrl(messageTextIcon));
        chip.dispatchEvent(new MouseEvent('mouseenter'));
        flushSolid();
        await vi.advanceTimersByTimeAsync(400);
        flushSolid();
        expect(document.querySelector('.chat-annotation-tooltip-note')?.textContent).toBe(
          'Please check this assumption'
        );
        expect(document.querySelector('.chat-annotation-tooltip-quote')?.textContent).toBe(
          'Selected passage'
        );
        expect(send).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each(['In CI', '**In CI**'])(
    'renders pasted text once inline after %s and opens its content',
    (prefix) => {
      const send = installSendToExtension();
      const filename = 'pasted-text-a530137f.txt';
      const content = 'Long pasted content\n'.repeat(100);
      const file: FilePart = {
        id: 'paste',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'file',
        mime: 'text/plain',
        filename,
        url: pastedTextDataUrl(content),
      };
      flushSolid();
      const parts: Part[] = [
        textPart('prompt', `${prefix} @${filename}`),
        file,
        { ...file, id: 'duplicate' },
        textPart('attachment', `[Attached file: ${filename}]`),
      ];
      renderUserContent(parts);
      flushSolid();
      const chips = container!.querySelectorAll<HTMLElement>('.inline-chip');
      expect(chips).toHaveLength(1);
      expect(chips[0]!.textContent).toBe(filename);
      expect(container!.querySelector('.message-attachments')).toBeNull();
      chips[0]!.click();
      flushSolid();
      expect(send).toHaveBeenCalledWith({
        type: 'vscode/open-text',
        payload: { content, title: filename, language: 'plaintext' },
      });
      expect(getUserMessageEditContext(parts).files).toHaveLength(1);
      expect(getUserMessageEditContext(parts).files[0]!.pastedText).toBe(content);
    }
  );

  it.each([true, false, 'base64'])(
    'consumes pasted file clicks when content is available: %s',
    (available) => {
      const send = installSendToExtension();
      const filename = 'pasted-text.txt';
      const file: FilePart = {
        id: 'paste',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'file',
        mime: 'text/plain',
        filename,
        url:
          available === 'base64'
            ? 'data:text/plain;base64,Y29udGVudA=='
            : available
              ? pastedTextDataUrl('content')
              : 'file:///missing/pasted-text.txt',
      };
      flushSolid();
      renderUserContent([textPart('prompt', `@${filename}`), file]);
      flushSolid();
      const onMessageClick = vi.fn();
      container!.addEventListener('click', onMessageClick);
      flushSolid();
      container!.querySelector<HTMLElement>('.inline-chip')!.click();
      flushSolid();

      expect(onMessageClick).not.toHaveBeenCalled();
      if (available) {
        expect(send).toHaveBeenCalledWith({
          type: 'vscode/open-text',
          payload: { content: 'content', title: filename, language: 'plaintext' },
        });
      } else {
        expect(send).not.toHaveBeenCalled();
      }
    }
  );

  it('shows duplicate unreferenced pasted files as a single attachment', () => {
    const file: FilePart = {
      id: 'paste',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'file',
      mime: 'text/plain',
      filename: 'pasted-text.txt',
      url: pastedTextDataUrl('content'),
    };
    flushSolid();
    renderUserContent([textPart('prompt', 'Review this'), file, { ...file, id: 'duplicate' }]);
    flushSolid();
    expect(container!.querySelectorAll('.message-attachment-chip')).toHaveLength(1);
  });

  it.each(['separate', 'joined', 'joined-crlf', 'explicit'])(
    'renders %s plan attachments above the prompt and restores them for editing',
    (layout) => {
      const send = installSendToExtension();
      const path = '/Users/andrew/.opencode/plan/project-adoption.md';
      const prompt = 'Use the project name in commits and docs.';
      const parts =
        layout === 'separate'
          ? [textPart('prompt', prompt), textPart('attachment', path)]
          : [
              textPart(
                'prompt',
                layout === 'explicit'
                  ? `${prompt}\n[Attached file: ${path}]`
                  : `${prompt}\n${path}\n`.replaceAll(
                      '\n',
                      layout === 'joined-crlf' ? '\r\n' : '\n'
                    )
              ),
            ];
      flushSolid();
      renderUserContent(parts);
      flushSolid();

      const chip = container?.querySelector<HTMLButtonElement>(
        '.message-attachments-leading .message-attachment-chip'
      );
      expect(chip?.querySelector('.chip-label')?.textContent).toBe('project-adoption.md');
      expect(container?.querySelector('.user-message-text-scroll')?.textContent).toBe(prompt);
      expect(getUserMessageEditText(parts)).toBe(prompt);
      expect(getUserMessageEditContext(parts).files).toMatchObject([{ path, type: 'file' }]);
      chip?.click();
      flushSolid();
      expect(send).toHaveBeenCalledWith({
        type: 'vscode/open',
        payload: { path, line: undefined, kind: 'file' },
      });
    }
  );

  it.each([
    'Read /Users/andrew/plan.md',
    'Example:\n```text\n/Users/andrew/plan.md\n```',
    'Example:\n```text\n/Users/andrew/plan.md',
    'Use this route:\n/service/v2/resources',
    'See this link:\nhttps://example.test/plan.md',
    'Keep this path in the explanation:\n/Users/andrew/plan.md\nIt is an example.',
  ])('keeps path-like prose and code as prompt text: %s', (prompt) => {
    const parts = [textPart('prompt', prompt)];
    expect(getUserMessageEditText(parts)).toBe(prompt);
    expect(getUserMessageEditContext(parts).files).toEqual([]);
  });

  it.each(['separate', 'joined', 'joined-crlf'])(
    'renders %s skill chips inline without duplicating them alongside file attachments',
    (layout) => {
      const parts = [
        textPart('prompt', 'Use $[browser-bridge] and $[unslop].'),
        textPart('skill-1', formatSkillAttachment('browser-bridge')),
        textPart('skill-2', formatSkillAttachment('unslop')),
        textPart('file', '[Attached file: README.md]'),
      ];
      const persistedParts =
        layout === 'separate'
          ? parts
          : [
              textPart(
                'joined',
                parts
                  .map((part) => part.text)
                  .join('\n')
                  .replaceAll('\n', layout === 'joined-crlf' ? '\r\n' : '\n')
              ),
            ];
      flushSolid();
      renderUserContent(persistedParts);
      flushSolid();
      const attachments = container?.querySelector('.message-attachments-leading');
      const text = container?.querySelector('.user-message-text');
      expect(attachments?.textContent).not.toContain('browser-bridge');
      expect(attachments?.textContent).not.toContain('unslop');
      expect(attachments?.textContent).toContain('README.md');
      expect(attachments?.querySelectorAll('.message-attachment-chip')).toHaveLength(1);
      expect(
        Array.from(text?.querySelectorAll('.inline-chip') ?? []).map((chip) => chip.textContent)
      ).toEqual(['browser-bridge', 'unslop']);
      expect(text?.textContent).toBe('Use browser-bridge and unslop.');
      expect(container?.textContent).not.toContain('Use the skill tool');
      expect(getUserMessageEditText(persistedParts)).toBe('Use $[browser-bridge] and $[unslop].');
      expect(getUserMessagePreviewText(persistedParts)).not.toContain('Use the skill tool');
      expect(getUserMessageEditContext(persistedParts).files).toHaveLength(1);
      expect(attachments?.compareDocumentPosition(text!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  );

  it.each(['/goal Wait for 1 minute', '/goal **Wait** for 1 minute'])(
    'formats the leading goal command like the composer: %s',
    (prompt) => {
      const parts = [textPart('prompt', prompt)];
      renderUserContent(parts);
      flushSolid();
      const commands = container?.querySelectorAll('.user-message-command');
      expect(Array.from(commands ?? []).map((command) => command.textContent)).toEqual(['/goal']);
      expect(container?.querySelector('.inline-chip')).toBeNull();
      expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(
        '/goal Wait for 1 minute'
      );
      expect(getUserMessageEditText(parts)).toBe(prompt);
      expect(getUserMessagePreviewText(parts)).toBe(prompt);
      expect(container?.querySelector('.message-attachments')).toBeNull();
    }
  );

  it.each([
    'Discuss /goal Wait for 1 minute',
    '/goals Wait for 1 minute',
    '/goal.md',
    '`/goal Wait for 1 minute`',
    '```text\n/goal Wait for 1 minute\n```',
  ])('does not format goal-like prose or code as a command: %s', (prompt) => {
    renderUserContent([textPart('prompt', prompt)]);
    flushSolid();
    expect(container?.querySelector('.user-message-command')).toBeNull();
  });

  it('keeps goal-like paths in a Markdown objective as text', () => {
    renderUserContent([textPart('prompt', '/goal **Read** /goals and /goal.md')]);
    flushSolid();
    expect(container?.querySelectorAll('.user-message-command')).toHaveLength(1);
    expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(
      '/goal Read /goals and /goal.md'
    );
  });

  it('shows an inline skill without an attachment row', () => {
    renderUserContent([
      textPart('prompt', 'What machines can you see using $[control]'),
      textPart('skill', formatSkillAttachment('control')),
    ]);
    flushSolid();
    expect(container?.querySelector('.message-attachments')).toBeNull();
    expect(container?.querySelectorAll('.inline-chip')).toHaveLength(1);
    expect(container?.querySelector('.inline-chip')?.textContent).toBe('control');
  });

  it('keeps skills without inline references in the attachment row', () => {
    renderUserContent([
      textPart('prompt', 'What machines can you see using $[control]'),
      textPart('inline-skill', formatSkillAttachment('control')),
      textPart('attached-skill', formatSkillAttachment('unslop')),
    ]);
    flushSolid();
    const attachments = container?.querySelector('.message-attachments-leading');
    expect(attachments?.querySelectorAll('.message-attachment-chip')).toHaveLength(1);
    expect(attachments?.querySelector('.message-attachment-chip .chip-label')?.textContent).toBe(
      'unslop'
    );
    expect(attachments?.textContent).not.toContain('control');
    expect(container?.querySelectorAll('.inline-chip')).toHaveLength(1);
    expect(container?.querySelector('.inline-chip')?.textContent).toBe('control');
  });

  it.each(['separate', 'joined'])(
    'moves %s leading skills into attachments without changing the edit draft',
    (layout) => {
      const prompt = '$[control] $[unslop]\nWhat machines can you see';
      const parts = [
        textPart('prompt', prompt),
        textPart('skill-1', formatSkillAttachment('control')),
        textPart('skill-2', formatSkillAttachment('unslop')),
      ];
      const persistedParts =
        layout === 'separate'
          ? parts
          : [textPart('joined', parts.map((part) => part.text).join('\n'))];
      renderUserContent(persistedParts);
      flushSolid();
      expect(container?.querySelector('.user-message-text-scroll')?.textContent).toBe(
        'What machines can you see'
      );
      expect(container?.querySelectorAll('.inline-chip')).toHaveLength(0);
      expect(
        Array.from(
          container?.querySelectorAll(
            '.message-attachments-leading .message-attachment-chip .chip-label'
          ) ?? []
        ).map((label) => label.textContent)
      ).toEqual(['control', 'unslop']);
      expect(getUserMessageEditText(persistedParts)).toBe(prompt);
      expect(getUserMessagePreviewText(persistedParts)).toBe('What machines can you see');
    }
  );

  it('shows a skill-only prefix as an attachment without an empty prompt bubble', () => {
    const parts = [
      textPart('prompt', '$[control] '),
      textPart('skill', formatSkillAttachment('control')),
    ];
    renderUserContent(parts);
    flushSolid();
    expect(container?.querySelector('.user-message-text-scroll')).toBeNull();
    expect(container?.querySelector('.message-attachment-chip .chip-label')?.textContent).toBe(
      'control'
    );
    expect(container?.querySelector('.user-message-empty')).toBeNull();
    expect(getUserMessageEditText(parts)).toBe('$[control] ');
    expect(getUserMessagePreviewText(parts)).toBe('control');
  });

  it.each([
    '$[control] What machines can you see',
    '```text\n$[control] What machines can you see\n```',
  ])('preserves unbacked and fenced skill prefixes: %s', (prompt) => {
    renderUserContent([textPart('prompt', prompt)]);
    flushSolid();
    expect(container?.querySelector('.user-message-text-scroll')?.textContent).toContain(
      '$[control]'
    );
    expect(container?.querySelector('.message-attachments')).toBeNull();
  });

  it('keeps fenced and incomplete skill attachment examples as prompt text', () => {
    const prompt = `Example:\n\`\`\`text\n${formatSkillAttachment('control')}\n\`\`\`\n[Attached skill: $[unslop]]\nNot a generated skill request.`;
    const parts = [textPart('prompt', prompt)];
    expect(parseUserMessageContent(parts).attachments).toEqual([]);
    expect(getUserMessageEditText(parts)).toBe(prompt);
  });

  it('renders each text part as its own paragraph in the scroll container', () => {
    renderUserContent([textPart('text-1', 'Line 1'), textPart('text-2', 'Line 2')]);
    flushSolid();

    const scrollContainer = container?.querySelector('.user-message-text-scroll');
    expect(scrollContainer).toBeInstanceOf(HTMLDivElement);
    expect(scrollContainer?.querySelectorAll('.user-message-text')).toHaveLength(2);
    expect(scrollContainer?.querySelectorAll('.user-message-text')[0]?.textContent?.trim()).toBe(
      'Line 1'
    );
    expect(scrollContainer?.querySelectorAll('.user-message-text')[1]?.textContent?.trim()).toBe(
      'Line 2'
    );
    expect(container?.querySelector('.message-attachments')).toBeNull();
    expect(container?.querySelector('.user-message-empty')).toBeNull();
  });

  it('shows the empty placeholder for prompts without renderable content', () => {
    renderUserContent([textPart('text-1', '[Working directory: /repo]'), textPart('text-2', '')]);
    flushSolid();

    expect(container?.querySelector('.user-message-empty')?.textContent).toBe('(no content)');
    expect(container?.querySelector('.user-message-text-scroll')).toBeNull();
    expect(container?.querySelector('.message-attachments')).toBeNull();
  });

  it('renders fenced code with its language and leaves fenced URLs unlinkified', () => {
    renderUserContent([textPart('text-1', '```text\nhttps://example.test/docs\n```')]);
    flushSolid();

    expect(container?.querySelector('.user-message-code-block .code-block-lang')?.textContent).toBe(
      'text'
    );
    expect(container?.querySelector('.user-message-code-block code')?.textContent).toBe(
      'https://example.test/docs\n'
    );
    expect(container?.querySelector('a.external-link')).toBeNull();
  });

  it('upgrades user code in place after the worker responds', async () => {
    renderUserContent([textPart('text-1', '```ts\nconst userValue = 17;\n```')]);
    flushSolid();
    const block = container?.querySelector('.user-message-code-block');
    const code = block?.querySelector('code');
    expect(code?.textContent).toBe('const userValue = 17;\n');
    await waitFor(() => expect(code?.querySelector('.hljs-keyword')?.textContent).toBe('const'));
    flushSolid();
    expect(container?.querySelector('.user-message-code-block')).toBe(block);
    expect(code?.textContent).toBe('const userValue = 17;\n');
  });

  it('renders unsaved editor text as an attachment and opens its captured content', () => {
    const send = installSendToExtension();
    renderUserContent([
      textPart('text-prompt', 'Fix the session state.'),
      textPart(
        'text-unsaved-selection',
        [
          '[Unsaved selection from Untitled-1 lines 1-3; truncated]',
          '```markdown',
          '# Reproduction',
          'Click New Chat.',
          'Return to the session.',
          '```',
        ].join('\n')
      ),
    ]);
    flushSolid();

    expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(
      'Fix the session state.'
    );
    expect(container?.querySelector('.user-message-code-block')).toBeNull();
    expect(container?.textContent).not.toContain('[Unsaved selection from');

    const chip = container?.querySelector<HTMLButtonElement>(
      '.message-attachment-chip.message-attachment-chip-clickable'
    );
    expect(chip?.textContent).toContain('Untitled-1');
    expect(chip?.textContent).toContain('L1-3; truncated');

    chip?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: {
        content: '# Reproduction\nClick New Chat.\nReturn to the session.',
        title: 'Untitled-1 unsaved selection',
        language: 'markdown',
      },
    });
  });

  it('keeps selected Markdown with nested fences out of the bubble and opens the full attachment', () => {
    const send = installSendToExtension();
    const content =
      'Please share the repository paths:\n```text\nDockerfile\nsrc/\n```\nWe need:\n- Pinned versions.';
    renderUserContent([
      textPart('prompt', "Shorten, as it's duplication"),
      textPart(
        'selection',
        `[Unsaved selection from LOADTESTS.md lines 25-41]\n\`\`\`\`markdown\n${content}\n\`\`\`\``
      ),
    ]);
    flushSolid();

    expect(container?.querySelectorAll('.user-message-text')).toHaveLength(1);
    expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(
      "Shorten, as it's duplication"
    );
    expect(container?.textContent).not.toContain('We need:');
    expect(container?.querySelector('.user-message-code-block')).toBeNull();
    const chip = container?.querySelector<HTMLButtonElement>(
      '.message-attachment-chip.message-attachment-chip-clickable'
    );
    expect(chip?.textContent).toContain('LOADTESTS.md');
    expect(chip?.textContent).toContain('L25-41');
    chip?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: { content, title: 'LOADTESTS.md unsaved selection', language: 'markdown' },
    });
  });

  it('renders Markdown while preserving attachment chips outside code', () => {
    renderUserContent([
      textPart(
        'text-1',
        [
          '# Review',
          '',
          '- Use **@README.md** with *care*',
          '- Keep `@README.md` literal in code',
          '',
          '> Confirm the result',
        ].join('\n')
      ),
      textPart('text-2', 'README.md'),
    ]);
    flushSolid();

    const markdown = container?.querySelector('.user-message-markdown');
    expect(markdown?.querySelector('h1')?.textContent).toBe('Review');
    expect(markdown?.querySelectorAll('li')).toHaveLength(2);
    expect(markdown?.querySelector('strong .inline-chip')?.textContent).toBe('README.md');
    expect(markdown?.querySelector('em')?.textContent).toBe('care');
    expect(markdown?.querySelector('code')?.textContent).toBe('@README.md');
    expect(markdown?.querySelectorAll('.inline-chip')).toHaveLength(1);
    expect(markdown?.querySelector('blockquote')?.textContent?.trim()).toBe('Confirm the result');
  });

  it('renders task-list checkboxes in user prompts', () => {
    renderUserContent([textPart('text-1', '- [x] Do this\n- [ ] Do that')]);
    flushSolid();

    const markdown = container?.querySelector('.user-message-markdown');
    expect(markdown?.querySelectorAll('.markdown-task-checkbox')).toHaveLength(2);
    expect(markdown?.querySelector('.markdown-task-checkbox-checked')).toBeInstanceOf(
      HTMLSpanElement
    );
    expect(markdown?.querySelector('.markdown-task-checkbox-unchecked')).toBeInstanceOf(
      HTMLSpanElement
    );
  });

  it('renders bold file links in quoted user messages', () => {
    vi.spyOn(citationPathChecks, 'peek').mockReturnValue('/repo/tmp/onboard/index.html');
    const label = 'Onboarding review and interactive preview';
    renderUserContent([textPart('text-1', `> Created [**${label}**](tmp/onboard/index.html).`)]);
    flushSolid();

    const quote = container?.querySelector('.user-message-markdown blockquote');
    expect(quote?.textContent?.trim()).toBe(`Created ${label}.`);
    expect(quote?.querySelector('a.file-path-link strong')?.textContent).toBe(label);
  });

  it('renders Markdown links through the external-link bridge', () => {
    const send = installSendToExtension();
    renderUserContent([textPart('text-1', 'Read the [documentation](https://example.test/docs).')]);
    flushSolid();

    const link = container?.querySelector<HTMLAnchorElement>('a.external-link');
    expect(link?.textContent).toContain('documentation');
    expect(link?.getAttribute('href')).toBe('https://example.test/docs');

    link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-external',
      payload: { url: 'https://example.test/docs' },
    });
  });

  it('trims blank lines around prose between fenced code blocks', () => {
    renderUserContent([
      textPart(
        'text-1',
        ['```', 'something', '```', '', 'Another text', '', '```', 'something else', '```'].join(
          '\n'
        )
      ),
    ]);
    flushSolid();

    const scrollContainer = container?.querySelector('.user-message-text-scroll');
    expect(scrollContainer?.querySelectorAll('.interactive-result-code-block')).toHaveLength(2);
    expect(scrollContainer?.querySelector('.user-message-text')?.textContent).toBe('Another text');
  });

  it('compacts standalone SVG markup into a chip that opens in an editor', () => {
    const send = installSendToExtension();
    const svg = '<svg viewBox="0 0 10 10">\n  <path d="M0 0h10v10z" />\n</svg>';
    renderUserContent([textPart('text-svg', svg)]);
    flushSolid();

    const chip = container?.querySelector<HTMLButtonElement>('.user-message-format-chip');
    expect(chip?.textContent).toBe('SVG59 B');
    expect(chip?.getAttribute('data-copy-marker')).toBe(svg);
    expect(chip?.getAttribute('title')).toBe('Open SVG content - 59 B');
    expect(container?.querySelector('.user-message-text')?.textContent).not.toContain('<svg');

    chip?.click();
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

  it('keeps leading prose while compacting a trailing XML document into a chip', () => {
    const prompt = [
      'In input, change the agent chip icon to',
      '',
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<svg width="16px" height="16px" viewBox="0 0 24 24">',
      '  <rect x="2" y="21" width="7" height="5" />',
      '</svg>',
    ].join('\n');
    renderUserContent([textPart('text-prose-svg', prompt)]);
    flushSolid();

    const messageText = container?.querySelectorAll('.user-message-text');
    expect(messageText).toHaveLength(2);
    expect(messageText?.[0]?.textContent?.trim()).toBe('In input, change the agent chip icon to');
    expect(messageText?.[1]?.textContent).toBe('SVG143 B');
    expect(messageText?.[1]?.classList).toContain('user-message-format-chip-row');
    expect(
      container?.querySelector('.user-message-format-chip')?.getAttribute('data-copy-marker')
    ).toBe(prompt.slice(prompt.indexOf('<?xml')));
    expect(container?.textContent).not.toContain('<rect');
  });

  it('leaves malformed markup as plain message text', () => {
    const malformed = '<svg><path></svg>';
    renderUserContent([textPart('text-malformed-svg', malformed)]);
    flushSolid();

    expect(container?.querySelector('.user-message-format-chip')).toBeNull();
    expect(container?.querySelector('.user-message-text')?.textContent).toBe(malformed);
  });

  it('renders attachment-only prompts as a standalone attachment strip', () => {
    renderUserContent([textPart('text-1', '[Active file: src/shared/extension-message.ts]')]);
    flushSolid();

    const attachments = container?.querySelector('.message-attachments');
    expect(attachments).toBeInstanceOf(HTMLDivElement);
    expect(attachments?.classList.contains('message-attachments-standalone')).toBe(true);
    expect(attachments?.textContent).toContain('extension-message.ts');
    expect(container?.querySelector('.user-message-text-scroll')).toBeNull();
  });

  it('observes the new attachment rail width when prompt text arrives', () => {
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe');
    const unobserve = vi.spyOn(ResizeObserver.prototype, 'unobserve');
    const [store, setStore] = createStore({
      parts: [textPart('context', '[Active file: app.ts]')],
    });
    cleanup = render(() => <UserMessageContent parts={store.parts} />, container!);
    flushSolid();

    const rail = container!.querySelector('.message-attachments-standalone')!;
    const parent = rail.parentElement;
    expect(observe).toHaveBeenCalledWith(parent);

    setStore(storePath('parts', (parts) => [...parts, textPart('prompt', 'Explain this')]));
    flushSolid();

    expect(container!.querySelector('.message-attachments-leading')).toBe(rail);
    expect(unobserve).toHaveBeenCalledWith(parent);
    expect(observe).toHaveBeenCalledWith(rail);
  });

  it('orders attachments above image tiles and keeps tile clicks out of the message card', () => {
    renderUserContent([
      textPart('text-1', '[Active file: src/shared/extension-message.ts]'),
      pdfFilePart('file-1', 'spec.pdf'),
      textPart('text-2', 'Please review this.'),
      imageFilePart('image-1', 'diagram.png'),
    ]);
    flushSolid();

    const rendered = container?.querySelector('.rendered-markdown');
    expect(rendered?.classList.contains('user-message-content-has-image')).toBe(true);
    const children = Array.from(rendered?.children ?? []);
    expect(children[0]?.classList.contains('user-message-leading-content')).toBe(true);
    const leadingChildren = Array.from(children[0]?.children ?? []);
    expect(leadingChildren[0]?.classList.contains('message-attachments')).toBe(true);
    expect(leadingChildren[0]?.classList.contains('message-attachments-leading')).toBe(true);
    expect(leadingChildren[0]?.textContent).toContain('extension-message.ts');
    expect(leadingChildren[0]?.textContent).toContain('spec.pdf');
    expect(leadingChildren[0]?.querySelectorAll('.message-attachment-chip')).toHaveLength(2);
    expect(
      leadingChildren[0]?.querySelectorAll('.message-attachment-chip .file-type-icon')
    ).toHaveLength(2);
    expect(leadingChildren[1]?.classList.contains('user-message-image-tiles-shell')).toBe(true);
    expect(
      leadingChildren[1]?.querySelector('[role="group"][aria-label="Attached images"]')
    ).not.toBeNull();
    expect(leadingChildren[1]?.querySelector('img')?.getAttribute('alt')).toBe('diagram.png');
    expect(children[1]?.classList.contains('user-message-image-text-bubble')).toBe(true);
    expect(children[1]?.querySelector('.user-message-text-scroll')?.textContent).toContain(
      'Please review this.'
    );
    expect(rendered?.querySelector('.chat-image-figure')).toBeNull();

    const bubbledClick = vi.fn();
    container?.addEventListener('click', bubbledClick);
    flushSolid();
    leadingChildren[1]?.querySelector<HTMLButtonElement>('.user-message-image-tile')?.click();
    flushSolid();
    expect(bubbledClick).not.toHaveBeenCalled();
    expect(
      document.body.querySelector<HTMLImageElement>('.chat-image-preview-img')?.getAttribute('src')
    ).toBe('https://example.test/image-1.png');
  });

  it('collapses excess attachments into a popup', () => {
    renderUserContent([
      textPart('text-1', 'one.ts'),
      textPart('text-2', 'two.ts'),
      textPart('text-3', 'three.ts'),
      textPart('text-4', 'four.ts'),
    ]);
    flushSolid();

    const trigger = container?.querySelector<HTMLButtonElement>(
      '.message-attachment-overflow-trigger'
    );
    expect(trigger?.textContent).toBe('+1');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(container?.querySelector('.message-attachment-overflow-menu')).toBeNull();
    const rail = container?.querySelector('.message-file-attachments');
    const railChildCount = rail?.childElementCount;

    trigger?.click();
    flushSolid();

    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(container?.querySelector('.message-attachment-overflow-menu')).toBeNull();
    expect(rail?.childElementCount).toBe(railChildCount);
    const popup = document.body.querySelector('.message-attachment-overflow-menu');
    expect(popup?.getAttribute('aria-label')).toBe('Remaining attachments');
    expect(popup?.textContent).toContain('four.ts');

    const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    window.dispatchEvent(escape);
    flushSolid();
    expect(escape.defaultPrevented).toBe(true);
    expect(document.body.querySelector('.message-attachment-overflow-menu')).toBeNull();
  });

  it('expands a standalone terminal selection into an editor-backed terminal preview', () => {
    const send = installSendToExtension();
    renderUserContent([
      textPart(
        'text-terminal-selection',
        '[Selection from terminal zsh]\n```text\nnpm test\nfailed output\n```'
      ),
    ]);
    flushSolid();

    const terminalBlock = container?.querySelector('.user-message-terminal-code-block');
    expect(terminalBlock).toBeInstanceOf(HTMLDivElement);
    expect(
      terminalBlock?.querySelector('.code-block-header .user-message-terminal-header-icon')
    ).toBeInstanceOf(HTMLImageElement);
    expect(terminalBlock?.querySelector('.code-block-lang')?.textContent).toBe('zsh');
    expect(terminalBlock?.querySelector('.code-block-detail')?.textContent).toBe('2 lines');
    expect(terminalBlock?.querySelector('code')?.textContent).toBe('npm test\nfailed output');
    expect(container?.querySelector('.message-attachment-chip')).toBeNull();
    expect(container?.querySelector('.user-message-text-scroll')).toBeNull();

    const preview = container?.querySelector<HTMLElement>('.user-message-terminal-preview');
    expect(preview?.getAttribute('role')).toBe('button');
    expect(preview?.getAttribute('tabindex')).toBe('0');
    const bubbledClick = vi.fn();
    container?.addEventListener('click', bubbledClick);
    flushSolid();

    terminalBlock?.querySelector<HTMLElement>('.code-block-header')?.click();
    flushSolid();
    expect(send).not.toHaveBeenCalled();
    expect(bubbledClick).toHaveBeenCalledTimes(1);

    terminalBlock?.querySelector<HTMLElement>('pre.code-block')?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: {
        content: 'npm test\nfailed output',
        title: 'zsh terminal selection',
        language: 'shellscript',
      },
    });
  });

  it('expands a terminal selection below other attachments when there is no message or image', () => {
    renderUserContent([
      textPart('text-file', 'package.json'),
      textPart(
        'text-terminal-selection',
        '[Selection from terminal zsh]\n```text\nnpm test\nfailed output\n```'
      ),
    ]);
    flushSolid();

    const attachments = container?.querySelector('.message-attachments');
    expect(attachments?.classList).toContain('message-attachments-leading');
    expect(attachments?.querySelectorAll('.message-attachment-chip')).toHaveLength(1);
    expect(attachments?.textContent).toContain('package.json');
    expect(attachments?.textContent).not.toContain('zsh');
    expect(container?.querySelector('.user-message-terminal-code-block')).toBeInstanceOf(
      HTMLDivElement
    );
  });

  it('keeps a terminal compact when an image is attached', () => {
    renderUserContent([
      textPart(
        'text-terminal-selection',
        '[Selection from terminal zsh]\n```text\nnpm test\nfailed output\n```'
      ),
      imageFilePart('image-1', 'diagram.png'),
    ]);
    flushSolid();

    expect(container?.querySelector('.user-message-terminal-code-block')).toBeNull();
    expect(container?.querySelector('.message-attachment-chip')?.textContent).toContain('zsh');
    expect(container?.querySelector('.chat-image-figure')).toBeInstanceOf(HTMLElement);
  });

  it('opens a mixed terminal selection chip as shellscript text', () => {
    const send = installSendToExtension();
    renderUserContent([
      textPart(
        'text-1',
        'Why does this fail?\n[Selection from terminal zsh]\n```text\nnpm test\nfailed output\n```'
      ),
    ]);
    flushSolid();

    const strip = container?.querySelector('.message-attachments');
    expect(strip?.classList.contains('message-attachments-leading')).toBe(true);
    const chip = container?.querySelector<HTMLButtonElement>(
      '.message-attachment-chip.message-attachment-chip-clickable'
    );
    expect(chip).toBeInstanceOf(HTMLButtonElement);
    expect(chip?.getAttribute('title')).toBe('Terminal: zsh');
    expect(chip?.textContent).toContain('zsh');
    expect(chip?.querySelector('.chip-detail')?.textContent).toBe('2 lines');
    expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(
      'Why does this fail?'
    );

    chip?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: {
        content: 'npm test\nfailed output',
        title: 'zsh terminal selection',
        language: 'shellscript',
      },
    });
  });

  it('renders the pasted terminal marker inline with the message text', () => {
    const send = installSendToExtension();
    renderUserContent([
      textPart('text-prompt', '[Terminal selection] seems to be slower than usual'),
      textPart(
        'text-selection',
        '[Selection from terminal zsh]\n```text\nnpm test\nfailed output\n```'
      ),
    ]);
    flushSolid();

    const text = container?.querySelector('.user-message-text');
    const chip = text?.querySelector<HTMLButtonElement>('.inline-chip');
    expect(chip?.textContent).toBe('zsh2 lines');
    expect(chip?.querySelector('[data-chip-icon="terminal"]')).not.toBeNull();
    expect(text?.textContent).toContain('seems to be slower than usual');
    expect(text?.textContent).not.toContain('[Terminal selection]');
    expect(container?.querySelector('.message-attachment-chip')).toBeNull();
    chip?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-text',
      payload: {
        content: 'npm test\nfailed output',
        title: 'zsh terminal selection',
        language: 'shellscript',
      },
    });
  });

  it('renders a terminal selection without text as a non-clickable chip', () => {
    const send = installSendToExtension();
    renderUserContent([textPart('text-1', '[Selection from terminal zsh]')]);
    flushSolid();

    const chip = container?.querySelector('.message-attachment-chip');
    expect(chip).toBeInstanceOf(HTMLSpanElement);
    expect(chip?.classList.contains('message-attachment-chip-clickable')).toBe(false);
    expect(chip?.getAttribute('title')).toBe('Terminal: zsh');
    expect(chip?.textContent).toContain('terminal');
    expect(container?.querySelector('.user-message-terminal-code-block')).toBeNull();

    chip?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    expect(send).not.toHaveBeenCalled();
  });

  it('resolves attachment opens against the workspace with selection lines and directory kind', () => {
    const send = installSendToExtension();
    setAppState(
      storePath('editorContext', { ...state.editorContext, workspacePath: '/workspace' })
    );
    flushSolid();
    renderUserContent([
      textPart('text-1', 'Review these\n[Selection from src/main.ts lines 2-4]'),
      textPart('text-2', 'assets/'),
    ]);
    flushSolid();

    const chips = container?.querySelectorAll<HTMLButtonElement>(
      '.message-attachment-chip-clickable'
    );
    expect(chips).toHaveLength(2);

    const selectionChip = Array.from(chips ?? []).find(
      (chip) => chip.getAttribute('title') === 'src/main.ts:2-4'
    );
    expect(selectionChip?.textContent).toContain('main.ts');
    expect(selectionChip?.querySelector('.file-type-icon')).toBeInstanceOf(HTMLImageElement);
    expect(selectionChip?.querySelector('.chip-detail')?.textContent).toBe('L2-4');
    selectionChip?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open',
      payload: { path: '/workspace/src/main.ts', line: 2, kind: 'file' },
    });

    const folderChip = Array.from(chips ?? []).find(
      (chip) => chip.getAttribute('title') === 'assets/'
    );
    expect(folderChip?.textContent).toContain('assets');
    expect(folderChip?.querySelector('.file-type-icon')).toBeNull();
    expect(folderChip?.querySelector('[data-chip-icon="folder"]')).not.toBeNull();
    folderChip?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open',
      payload: { path: '/workspace/assets', line: undefined, kind: 'directory' },
    });
  });

  it('renders inline file mention chips inside the text and keeps unrelated attachments in the strip', () => {
    renderUserContent([
      textPart('text-1', 'Test @README.md'),
      textPart('text-2', 'README.md'),
      textPart('text-3', 'preview.html'),
    ]);
    flushSolid();

    const messageText = container?.querySelector('.user-message-text');
    expect(messageText?.textContent?.trim()).toBe('Test README.md');
    expect(messageText?.querySelectorAll('.inline-chip')).toHaveLength(1);
    expect(messageText?.querySelector('.inline-chip .file-type-icon')).toBeInstanceOf(
      HTMLImageElement
    );
    expect(messageText?.querySelector('.inline-chip')?.getAttribute('data-copy-marker')).toBe(
      '@README.md'
    );

    const strip = container?.querySelector('.message-attachments');
    expect(strip).toBeInstanceOf(HTMLDivElement);
    expect(strip?.textContent).toContain('preview.html');
    expect(strip?.textContent).not.toContain('README.md');
  });

  it('renders inline image placeholder chips and opens the matching preview', () => {
    renderUserContent([
      textPart('text-1', 'Compare [Image 1] with [Image 2]'),
      imageFilePart('image-1', 'Image 1'),
      imageFilePart('image-2', 'Image 2'),
    ]);
    flushSolid();

    const messageText = container?.querySelector('.user-message-text');
    expect(messageText?.textContent?.trim()).toBe('Compare Image 1 with Image 2');
    const imageChips = Array.from(
      messageText?.querySelectorAll<HTMLButtonElement>('.inline-chip-clickable') ?? []
    );
    expect(imageChips.map((chip) => chip.textContent?.trim())).toEqual(['Image 1', 'Image 2']);
    expect(imageChips.every((chip) => !chip.hasAttribute('title'))).toBe(true);

    imageChips[1]?.click();
    flushSolid();

    const overlayImage = document.body.querySelector<HTMLImageElement>('.chat-image-preview-img');
    expect(overlayImage?.getAttribute('src')).toBe('https://example.test/image-2.png');
    expect(document.body.querySelector('.chat-image-preview-caption')?.textContent).toContain(
      'Image 2'
    );
    expect(container?.querySelectorAll('.user-message-image-tile')).toHaveLength(2);
  });

  it('maps the legacy [Image] marker to the first image pill', () => {
    renderUserContent([textPart('text-1', 'Review [Image]'), imageFilePart('image-1', 'Image 1')]);
    flushSolid();

    const imageChip = container?.querySelector('.user-message-text .inline-chip');
    expect(imageChip?.textContent?.trim()).toBe('Image 1');
    expect(imageChip?.getAttribute('data-copy-marker')).toBe('[Image]');
  });

  it('renders a single image as a plain figure and closes its preview with Escape', () => {
    renderUserContent([imageFilePart('image-1', 'diagram.png')]);
    flushSolid();

    expect(container?.querySelector('.message-image-carousel')).toBeNull();
    const trigger = container?.querySelector<HTMLButtonElement>('.chat-image-preview-trigger');
    expect(trigger?.getAttribute('aria-label')).toBe('Open image preview: diagram.png');

    trigger?.click();
    flushSolid();

    expect(document.body.querySelector('.chat-image-preview-overlay')).toBeInstanceOf(
      HTMLDivElement
    );
    expect(document.body.classList.contains('chat-image-preview-open')).toBe(true);
    expect(
      document.body.querySelector<HTMLImageElement>('.chat-image-preview-img')?.getAttribute('src')
    ).toBe('https://example.test/image-1.png');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSolid();

    expect(document.body.querySelector('.chat-image-preview-overlay')).toBeNull();
    expect(document.body.classList.contains('chat-image-preview-open')).toBe(false);
  });

  it('steps the image carousel with its navigation controls', () => {
    renderUserContent([imageFilePart('image-1', 'Image 1'), imageFilePart('image-2', 'Image 2')]);
    flushSolid();

    const carousel = container?.querySelector('.message-image-carousel');
    expect(carousel).toBeInstanceOf(HTMLDivElement);
    const caption = carousel?.querySelector('.message-image-carousel-caption-row');
    expect(caption?.textContent).toContain('1 / 2');
    expect(caption?.textContent).toContain('Image 1');
    expect(carousel?.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.test/image-1.png'
    );

    const navButtons = carousel?.querySelectorAll<HTMLButtonElement>('.message-image-carousel-nav');
    expect(
      [...(navButtons || [])].map((button) =>
        button.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      )
    ).toEqual([toCssUrl(navArrowLeftIcon), toCssUrl(navArrowRightIcon)]);
    navButtons?.[1]?.click();
    flushSolid();

    expect(caption?.textContent).toContain('2 / 2');
    expect(caption?.textContent).toContain('Image 2');
    expect(caption?.textContent).toContain('image/png');
    expect(carousel?.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.test/image-2.png'
    );

    navButtons?.[0]?.click();
    flushSolid();

    expect(caption?.textContent).toContain('1 / 2');
  });

  it.each([
    'a.session-reference-link',
    '.session-reference-link .link-leading-label',
    '.session-reference-link .session-reference-icon',
  ])('selects a known session when clicking %s in a normal user message', (target) => {
    const send = installSendToExtension();
    setAppState(storePath('activeSessionId', 'ses_origin123'));
    flushSolid();
    setAppState(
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
    flushSolid();
    renderUserContent([
      textPart('text-1', 'Session session:ses_found123 and session:ses_missing456'),
    ]);
    flushSolid();

    const link = container?.querySelector<HTMLAnchorElement>('a.session-reference-link');
    expect(link?.textContent).toBe('Permission request states');
    expect(link?.getAttribute('href')).toBe('#session/ses_found123');
    expect(link?.getAttribute('data-copy-marker')).toBe('session:ses_found123');
    expect(link?.getAttribute('data-session-id')).toBe('ses_found123');
    expect(link?.querySelector('.session-reference-icon')).not.toBeNull();
    expect(JSON.parse(link?.getAttribute('data-vscode-context') ?? '{}')).toEqual({
      preventDefaultContextMenuItems: true,
      varroLinkText: 'Permission request states',
      webviewSection: 'varroLink',
    });
    expect(container?.textContent).toContain('session:ses_missing456');

    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    const element = container!.querySelector(target);
    expect(element).not.toBeNull();
    element!.dispatchEvent(click);
    flushSolid();
    expect(click.defaultPrevented).toBe(true);
    expect(selectSessionMock).toHaveBeenCalledExactlyOnceWith('ses_found123', {
      directory: '/repo',
    });
    expect(getDirectSessionReturnId('ses_found123')).toBe('ses_origin123');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps sticky session-link clicks owned by message navigation with loading=%s',
    (loading) => {
      const send = installSendToExtension();
      const onClick = vi.fn();
      setAppState(storePath('activeSessionId', 'ses_origin123'));
      flushSolid();
      setAppState(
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
      flushSolid();
      const preview = {
        id: 'msg-1',
        index: 3,
        text: 'Review session:ses_found123',
        attachmentCount: 0,
        imageCount: 0,
      };
      cleanup = render(
        () => (
          <StickyUserMessagePreviewCard
            preview={preview}
            parts={[textPart('text-1', preview.text)]}
            loading={loading}
            onClick={onClick}
          />
        ),
        container!
      );
      flushSolid();

      for (const selector of ['.link-leading-label', '.session-reference-icon']) {
        onClick.mockClear();
        const target = container!.querySelector(`.session-reference-link ${selector}`);
        expect(target).not.toBeNull();
        const click = new MouseEvent('click', { bubbles: true, cancelable: true });
        target!.dispatchEvent(click);
        flushSolid();
        expect(click.defaultPrevented).toBe(true);
        if (loading) expect(onClick).not.toHaveBeenCalled();
        else expect(onClick).toHaveBeenCalledExactlyOnceWith(preview);
        expect(selectSessionMock).not.toHaveBeenCalled();
        expect(getDirectSessionReturnId('ses_found123')).toBeNull();
        expect(send).not.toHaveBeenCalled();
      }
    }
  );

  describe('cross-project session references in plain user messages', () => {
    const external: SessionLookup = {
      id: 'ses_external123',
      title: 'Review release',
      directory: '/projects/other',
      external: true,
    };
    let lookupScope = 0;

    function installSessionLookups() {
      const lookup = vi
        .spyOn(client.varro.session, 'reference')
        .mockImplementation(async (id: string) => {
          if (id === external.id) return external;
          throw new Error(`Unknown session ${id}`);
        });
      const open = vi.spyOn(client.varro.session, 'openReference').mockResolvedValue();
      const warn = vi.spyOn(feedback, 'showSessionActionFeedback').mockImplementation(() => {});
      // A unique server URL gives each test a fresh lookup cache scope.
      lookupScope += 1;
      setAppState(
        storePath('serverStatus', {
          state: 'running',
          url: `http://localhost/user-message-references-${lookupScope}`,
        })
      );
      setAppState(storePath('activeSessionId', 'ses_origin123'));
      return { lookup, open, warn };
    }

    async function waitForExternalLink(): Promise<HTMLAnchorElement> {
      await waitFor(() =>
        expect(container?.querySelector('a.session-reference-link')?.textContent).toBe(
          'Review release · other'
        )
      );
      return container!.querySelector<HTMLAnchorElement>('a.session-reference-link')!;
    }

    it.each([
      ['bare', 'Check ses_external123 too', 'ses_external123'],
      ['prefixed', 'Check session:ses_external123 too', 'session:ses_external123'],
    ])(
      'resolves a %s ID without assistant rendering and labels its project',
      async (_kind, text, marker) => {
        const send = installSendToExtension();
        const { lookup, open } = installSessionLookups();
        flushSolid();
        renderUserContent([textPart('text-1', text)]);
        flushSolid();

        // Plain prose path, not the Markdown renderer used by assistant messages.
        expect(container?.querySelector('.user-message-markdown')).toBeNull();
        const link = await waitForExternalLink();
        flushSolid();
        expect(lookup).toHaveBeenCalledExactlyOnceWith('ses_external123');
        expect(link.closest('p.user-message-text')).not.toBeNull();
        flushSolid();
        expect(link.getAttribute('href')).toBe('#session/ses_external123');
        expect(link.getAttribute('data-copy-marker')).toBe(marker);
        expect(link.dataset.sessionId).toBe('ses_external123');
        expect(link.dataset.sessionDirectory).toBe('/projects/other');
        expect(link.dataset.sessionExternal).toBe('true');
        expect(link.getAttribute('title')).toBe('Open project folder /projects/other');
        expect(link.querySelector('.session-reference-folder')?.textContent).toBe(' · other');
        expect(JSON.parse(link.getAttribute('data-vscode-context') ?? '{}')).toMatchObject({
          varroLinkText: 'Review release · other',
        });
        expect(container?.querySelector('.user-message-text')?.textContent).toBe(
          'Check Review release · other too'
        );
        expect(open).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
    );

    it.each([
      'a.session-reference-link',
      '.session-reference-link .link-leading-label',
      '.session-reference-link .session-reference-icon',
      '.session-reference-link .session-reference-folder',
    ])('opens the project window when clicking %s', async (target) => {
      const send = installSendToExtension();
      const { open, warn } = installSessionLookups();
      flushSolid();
      renderUserContent([textPart('text-1', 'Check session:ses_external123 too')]);
      flushSolid();
      await waitForExternalLink();
      flushSolid();

      const element = container!.querySelector(target);
      expect(element).not.toBeNull();
      const click = new MouseEvent('click', { bubbles: true, cancelable: true });
      element!.dispatchEvent(click);
      flushSolid();

      expect(click.defaultPrevented).toBe(true);
      expect(open).toHaveBeenCalledExactlyOnceWith('ses_external123');
      expect(selectSessionMock).not.toHaveBeenCalled();
      expect(getDirectSessionReturnId('ses_external123')).toBeNull();
      expect(state.activeSessionId).toBe('ses_origin123');
      expect(send).not.toHaveBeenCalled();
      await Promise.resolve();
      flushSolid();
      expect(warn).not.toHaveBeenCalled();
    });

    it('updates mounted links when the referenced project joins or leaves the workspace', async () => {
      const { lookup, open } = installSessionLookups();
      flushSolid();
      lookup
        .mockResolvedValueOnce(external)
        .mockResolvedValueOnce({ ...external, external: false });
      setAppState(storePath('editorContext', 'workspacePath', '/repo'));
      flushSolid();
      const currentFolder = { name: 'repo', path: '/repo' };
      setAppState(storePath('editorContext', 'workspaceFolders', [currentFolder]));
      flushSolid();
      renderUserContent([textPart('text-1', 'Check ses_external123 too')]);
      flushSolid();
      await waitForExternalLink();
      flushSolid();

      setAppState(
        storePath('editorContext', 'workspaceFolders', [
          currentFolder,
          { name: 'other project', path: external.directory },
        ])
      );
      flushSolid();
      const link = () => container?.querySelector<HTMLAnchorElement>('a.session-reference-link');
      await waitFor(() => expect(link()?.title).toBe(`Open session ${external.id}`));
      flushSolid();
      link()?.click();
      flushSolid();
      expect(selectSessionMock).toHaveBeenCalledExactlyOnceWith(external.id, {
        directory: external.directory,
      });
      expect(open).not.toHaveBeenCalled();

      setAppState(storePath('editorContext', 'workspaceFolders', [currentFolder]));
      flushSolid();
      await waitForExternalLink();
      flushSolid();
      link()?.click();
      flushSolid();
      expect(open).toHaveBeenCalledExactlyOnceWith(external.id);
      expect(lookup).toHaveBeenCalledTimes(3);
    });

    it('keeps unknown IDs as plain text beside a resolved reference', async () => {
      const { lookup } = installSessionLookups();
      flushSolid();
      renderUserContent([
        textPart('text-1', 'Open ses_external123 first'),
        textPart('text-2', 'Skip session:ses_missing456 later'),
      ]);
      flushSolid();
      await waitForExternalLink();
      flushSolid();
      await waitFor(() => expect(lookup).toHaveBeenCalledWith('ses_missing456'));
      flushSolid();
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The lookup settles at a fast poll; let a deferred link render a frame before asserting.
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      flushSolid();

      expect(container?.querySelectorAll('a.session-reference-link')).toHaveLength(1);
      expect(container?.querySelectorAll('.user-message-text')[1]?.textContent).toBe(
        'Skip session:ses_missing456 later'
      );
      expect(container?.querySelector('[data-session-id="ses_missing456"]')).toBeNull();
    });

    it('warns without falling back to local selection when the project window cannot open', async () => {
      const { open, warn } = installSessionLookups();
      flushSolid();
      open.mockRejectedValue(new Error('No project window'));
      renderUserContent([textPart('text-1', 'Check ses_external123 too')]);
      flushSolid();
      const link = await waitForExternalLink();
      flushSolid();

      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      flushSolid();

      await waitFor(() =>
        expect(warn).toHaveBeenCalledExactlyOnceWith('Could not open the project window', 'warning')
      );
      // The warning can appear at the first fast poll; give a deferred fallback one frame to run.
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      flushSolid();
      expect(open).toHaveBeenCalledExactlyOnceWith('ses_external123');
      expect(selectSessionMock).not.toHaveBeenCalled();
      expect(getDirectSessionReturnId('ses_external123')).toBeNull();
      expect(state.activeSessionId).toBe('ses_origin123');
    });
  });

  it.each(['https://example.test/docs', 'http://localhost:3000', 'http://app.above-all.test/x'])(
    'renders %s as an external link and opens it through the bridge',
    (url) => {
      const send = installSendToExtension();
      renderUserContent([textPart('text-1', `See ${url}.`)]);
      flushSolid();

      const links = container?.querySelectorAll<HTMLAnchorElement>('a.external-link');
      expect(links).toHaveLength(1);
      const link = links?.[0];
      expect(link?.getAttribute('href')).toBe(url);
      expect(JSON.parse(link?.getAttribute('data-vscode-context') ?? '{}')).toEqual({
        preventDefaultContextMenuItems: true,
        varroLinkText: url,
        webviewSection: 'varroExternalLink',
        varroLinkUrl: url,
      });
      expect(link?.getAttribute('data-external')).toBe('true');
      expect(link?.firstElementChild?.classList).toContain('link-leading-content');
      expect(container?.querySelector('.user-message-text')?.textContent).toContain(`See ${url}.`);

      link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      flushSolid();
      expect(send).toHaveBeenCalledWith({
        type: 'vscode/open-external',
        payload: { url },
      });
    }
  );

  it.each(['src/', 'file:///repo/src/'])(
    'offers complete label Copy and Copy path for a user-message folder link to %s',
    (href) => {
      vi.spyOn(citationPathChecks, 'peek').mockReturnValue('/repo/src');
      setAppState(
        storePath('editorContext', {
          workspacePath: '/repo',
          activeFile: null,
          selection: null,
          diagnostics: [],
        })
      );
      flushSolid();
      renderUserContent([textPart('text-1', `[Project folder](${href})`)]);
      flushSolid();
      const link = container!.querySelector('a.file-path-link');
      expect(link?.textContent).toBe('Project folder');
      expect(JSON.parse(link?.getAttribute('data-vscode-context') ?? '{}')).toEqual({
        preventDefaultContextMenuItems: true,
        varroLinkText: 'Project folder',
        webviewSection: 'varroFileLink',
        varroFilePath: '/repo/src',
      });
    }
  );

  it('keeps one-line prose ending in a URL as message text', () => {
    renderUserContent([textPart('text-1', 'Test message https://iconoir.com')]);
    flushSolid();

    expect(container?.querySelector('.message-attachments')).toBeNull();
    expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(
      'Test message https://iconoir.com'
    );
    expect(
      container?.querySelector<HTMLAnchorElement>('a.external-link')?.getAttribute('href')
    ).toBe('https://iconoir.com');
  });

  it.each(['http://ingest.above-all.test/', 'https://example.test/docs'])(
    'does not forward handled user-message link clicks on %s to the VS Code webview host',
    (url) => {
      const send = installSendToExtension();
      renderUserContent([textPart('text-1', `See ${url}.`)]);
      flushSolid();
      const hostLinkHandler = vi.fn();
      window.addEventListener('click', hostLinkHandler);
      flushSolid();
      try {
        const linkLabel = container!.querySelector('.external-link .link-leading-label');
        expect(linkLabel).not.toBeNull();
        const event = new MouseEvent('click', { bubbles: true, cancelable: true });
        linkLabel!.dispatchEvent(event);
        flushSolid();

        expect(event.defaultPrevented).toBe(true);
        expect(send).toHaveBeenCalledExactlyOnceWith({
          type: 'vscode/open-external',
          payload: { url },
        });
        expect(hostLinkHandler).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('click', hostLinkHandler);
        flushSolid();
      }
    }
  );

  it('keeps prose ending in a Git remote as linked message text', () => {
    const send = installSendToExtension();
    const prompt =
      'All JS should be strongly typed similar as in git@github.com:koltyakov/browser-bridge.git';
    renderUserContent([textPart('text-1', prompt)]);
    flushSolid();

    expect(container?.querySelector('.message-attachments')).toBeNull();
    expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(prompt);
    const link = container?.querySelector<HTMLAnchorElement>('a.external-link');
    expect(link?.textContent).toBe('git@github.com:koltyakov/browser-bridge.git');
    expect(link?.querySelector('.material-chip-icon')).toBeInstanceOf(HTMLImageElement);

    link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-external',
      payload: { url: 'https://github.com/koltyakov/browser-bridge' },
    });
  });

  it.each([
    'When calling the vision subagent, include',
    'Call the vision subagent to inspect this image before responding. Include',
  ])('hides delegated vision routing context while keeping chips: %s', (instruction) => {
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

    renderUserContent([
      textPart('text-1', "What's on this image? [Image 1] @vision"),
      agentPart('agent-1', 'vision'),
      textPart(
        'text-2',
        '[Image for @vision: /tmp/varro-drops/drop-1/1786723794731-image-1]\n' +
          `${instruction} {file:/tmp/varro-drops/drop-1/1786723794731-image-1} in its task prompt.`
      ),
      image,
    ]);
    flushSolid();

    expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(
      "What's on this image? Image 1 Vision"
    );
    expect(container?.querySelectorAll('.user-message-text .inline-chip')).toHaveLength(2);
    expect(container?.querySelector('.user-message-text .material-chip-icon')).toBeInstanceOf(
      HTMLImageElement
    );
    expect(container?.textContent).not.toContain(instruction);
    expect(container?.querySelector('.user-message-image-tile img')).toBeInstanceOf(
      HTMLImageElement
    );
  });

  it('renders agent parts as leading chips when not mentioned in the text', () => {
    renderUserContent([textPart('text-1', 'Run the review'), agentPart('agent-1', 'vision')]);
    flushSolid();

    const strip = container?.querySelector('.message-attachments');
    expect(strip?.classList.contains('message-attachments-leading')).toBe(true);
    const chip = strip?.querySelector('.message-attachment-chip');
    expect(chip?.textContent).toContain('Vision');
    expect(chip?.classList.contains('agent-attachment-chip')).toBe(true);
    expect(chip?.getAttribute('title')).toBe('Agent: Vision');
    expect(chip?.getAttribute('data-copy-marker')).toBe('@vision');
    expect(chip?.querySelector('.material-chip-icon')).toBeInstanceOf(HTMLImageElement);
    expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(
      'Run the review'
    );
  });

  it.each(['\n', '\n\n', ' '])(
    'hides vision routing joined to the original prompt with %j',
    (separator) => {
      const prompt = "What's on the image?";
      const imagePath = '/var/folders/90/varro-drops/drop-1/Image_1';
      const context = `[Image for @vision: ${imagePath}]\nCall the vision subagent to inspect this image before responding. Include {file:${imagePath}} in its task prompt.`;
      const image = imageFilePart('image-1', 'Image 1');
      const parts = [textPart('joined', `${prompt}${separator}${context}`), image];
      renderUserContent(parts);
      flushSolid();

      expect(container?.querySelector('.user-message-text')?.textContent?.trim()).toBe(prompt);
      expect(getUserMessageEditText(parts)).toBe(prompt);
      expect(getUserMessagePreviewText(parts)).toBe(prompt);
      expect(container?.textContent).not.toContain(imagePath);
      expect(container?.textContent).not.toContain('Call the vision subagent');
      expect(container?.querySelector('.user-message-image-tile img')).toBeInstanceOf(
        HTMLImageElement
      );
      expect(getUserMessageEditContext(parts).images).toHaveLength(1);
    }
  );

  it('hides multiple joined legacy and current vision blocks without dropping surrounding prose', () => {
    const firstPath = 'C:/Temp/varro-drops/Image 1.png';
    const secondPath = '/var/folders/90/varro-drops/Image 2.png';
    const text = [
      'Compare the images.',
      `[Image for @vision: ${firstPath}]`,
      `When calling the vision subagent, include {file:${firstPath}} in its task prompt.`,
      'Also read their text.',
      `[Image for @vision: ${secondPath}]`,
      `Call the vision subagent to inspect this image before responding. Include {file:${secondPath}} in its task prompt.`,
      'Explain the difference.',
    ].join('\r\n');
    const parts = [
      textPart('joined', text),
      imageFilePart('first', 'Image 1'),
      imageFilePart('second', 'Image 2'),
    ];
    expect(getUserMessageEditText(parts)).toBe(
      'Compare the images.\nAlso read their text.\nExplain the difference.'
    );
    expect(parseUserMessageContent(parts).fileParts).toHaveLength(2);
    expect(getUserMessageEditContext(parts).images).toHaveLength(2);
  });

  it.each(['fenced', 'incomplete', 'different instruction'] as const)(
    'preserves user-authored vision-routing examples: %s',
    (example) => {
      const header = '[Image for @vision: /tmp/image.png]';
      const instruction =
        'Call the vision subagent to inspect this image before responding. Include {file:/tmp/image.png} in its task prompt.';
      const prompt =
        example === 'fenced'
          ? `Example:\n\`\`\`text\n${header}\n${instruction}\n\`\`\``
          : example === 'incomplete'
            ? `Example:\n${header}`
            : `Example:\n${header}\nDo not use this as generated context.`;
      expect(getUserMessageEditText([textPart('example', prompt)])).toBe(prompt);
    }
  );

  it('renders textual agent mentions from known agents as inline chips', () => {
    setAppState(
      storePath('allAgents', [
        {
          name: 'vision',
          mode: 'subagent',
          permission: [],
        },
      ])
    );
    flushSolid();
    renderUserContent([textPart('text-1', "What's on the image? @vision")]);
    flushSolid();

    const chip = container?.querySelector('.user-message-text .inline-chip');
    expect(chip?.textContent).toBe('Vision');
    expect(chip?.getAttribute('data-copy-marker')).toBe('@vision');
    expect(container?.querySelector('.message-attachments')).toBeNull();
  });

  it('toggles the overflow fade as the prompt text scrolls', () => {
    renderUserContent([textPart('text-1', 'A long prompt')]);
    flushSolid();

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

    scrollContainer!.scrollTop = 140;
    scrollContainer!.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(scrollContainer?.classList.contains('has-more-below')).toBe(false);
  });

  it('copies selection text restoring inline attachment markers', () => {
    renderUserContent([
      textPart('text-1', 'Check @handlers.js and @README.md today'),
      textPart('text-2', 'handlers.js'),
      textPart('text-3', 'README.md'),
    ]);
    flushSolid();

    const messageCard = container?.querySelector<HTMLElement>('.rendered-markdown');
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

    expect(setData).toHaveBeenCalledWith('text/plain', 'Check @handlers.js and @README.md today');
  });

  it('copies a formatted goal command as the original slash command', () => {
    renderUserContent([textPart('prompt', '/goal Wait for 1 minute')]);
    flushSolid();
    const message = container?.querySelector<HTMLElement>('.rendered-markdown');
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(message!);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const setData = vi.fn();
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { setData } });
    message?.dispatchEvent(event);
    flushSolid();
    expect(setData).toHaveBeenCalledWith('text/plain', '/goal Wait for 1 minute');
  });
});

describe('UserMessagePreviewContent', () => {
  it('formats the goal command like the composer in the sticky preview', () => {
    cleanup = render(
      () => (
        <UserMessagePreviewContent
          parts={[textPart('prompt', '/goal Wait for 1 minute')]}
          fallback="Fallback"
        />
      ),
      container!
    );
    flushSolid();
    expect(container?.querySelector('.user-message-command')?.textContent).toBe('/goal');
    expect(container?.querySelector('.inline-chip')).toBeNull();
    expect(container?.textContent).toBe('/goal Wait for 1 minute');
  });

  it('renders the first meaningful text with inline chips', () => {
    cleanup = render(
      () =>
        UserMessagePreviewContent({
          parts: [
            textPart('text-1', '[Working directory: /repo]'),
            textPart('text-2', 'Check @README.md'),
            textPart('text-3', 'README.md'),
          ],
          fallback: 'Fallback',
        }),
      container!
    );
    flushSolid();

    const messageText = container?.querySelector('.user-message-text');
    expect(messageText?.textContent?.trim()).toBe('Check README.md');
    expect(messageText?.querySelectorAll('.inline-chip')).toHaveLength(1);
    expect(messageText).toBeInstanceOf(HTMLParagraphElement);
    expect(container?.querySelector('.user-message-markdown')).toBeNull();
  });

  it('keeps Markdown source inline so sticky sizing stays compact', () => {
    cleanup = render(
      () =>
        UserMessagePreviewContent({
          parts: [textPart('text-1', '**Review** this prompt')],
          fallback: 'Fallback',
        }),
      container!
    );
    flushSolid();

    const messageText = container?.querySelector('.user-message-text');
    expect(messageText).toBeInstanceOf(HTMLParagraphElement);
    expect(messageText?.textContent).toBe('**Review** this prompt');
    expect(messageText?.querySelector('strong')).toBeNull();
  });

  it('falls back to the provided label when no message text exists', () => {
    cleanup = render(
      () =>
        UserMessagePreviewContent({
          parts: [imageFilePart('image-1', 'shot.png')],
          fallback: 'Attachments only',
        }),
      container!
    );
    flushSolid();

    expect(container?.textContent).toBe('Attachments only');
    expect(container?.querySelector('.user-message-text')).toBeNull();
  });
});

describe('getUserMessageMarkupSuffix', () => {
  it('splits prefix prose from a trailing markup document', () => {
    const prompt = [
      'In input, change the agent chip icon to',
      '',
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<svg width="16px" height="16px" viewBox="0 0 24 24">',
      '  <rect x="2" y="21" width="7" height="5" />',
      '</svg>',
    ].join('\n');

    const suffix = getUserMessageMarkupSuffix(prompt);
    expect(suffix?.prefix).toBe('In input, change the agent chip icon to');
    expect(suffix?.content.startsWith('<?xml')).toBe(true);
    flushSolid();
    expect(suffix?.format).toEqual({ kind: 'svg', byteSize: 143 });
  });

  it('returns null for plain prose', () => {
    expect(getUserMessageMarkupSuffix('Just prose with no markup')).toBeNull();
  });
});

describe('formatUserMessageMarkupSize', () => {
  it.each([
    [500, '500 B'],
    [1023, '1023 B'],
    [1024, '1 KB'],
    [1536, '1.5 KB'],
    [20480, '20 KB'],
  ])('formats %d bytes as %s', (byteSize, expected) => {
    expect(formatUserMessageMarkupSize(byteSize)).toBe(expected);
  });
});

describe('hasUserMessageEditableContent', () => {
  it('requires prompt text or re-addable context', () => {
    expect(hasUserMessageEditableContent([textPart('text-1', 'fix the test')])).toBe(true);
    expect(hasUserMessageEditableContent([textPart('text-1', '[Working directory: /repo]')])).toBe(
      false
    );
    expect(hasUserMessageEditableContent([])).toBe(false);
    expect(hasUserMessageEditableContent([imageFilePart('image-1', 'shot.png')])).toBe(true);
    expect(
      hasUserMessageEditableContent([
        textPart('text-1', '[Selection from terminal zsh]\n```text\nnpm test\n```'),
      ])
    ).toBe(true);
  });
});

describe('getUserMessagePreviewText', () => {
  it('falls back to folder, agent, and empty-content labels', () => {
    expect(getUserMessagePreviewText([textPart('text-1', 'assets/')])).toBe('Folder: assets');
    expect(getUserMessagePreviewText([agentPart('agent-1', 'vision')])).toBe('Agent: Vision');
    expect(getUserMessagePreviewText([])).toBe('(no content)');
  });
});
