import { flush as flushSolid, createSignal } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { getAssistantActivityPartKey } from '../../lib/assistant-activity';
import {
  resetDefaultAppState,
  setGroupActiveEdits,
  setIsLoading,
  setShowFileDiffs,
} from '../../lib/state';
import { resetToolCallExpansionState } from '../../lib/tool-call-expansion-state';
import { getInlinePreviewLayoutSignatures } from '../message-list/row-layout';
import { STEP_FILES_TOOL } from '../../lib/tool-normalization';
import {
  flashIcon,
  multiplePagesEmptyIcon,
  pageIcon,
  searchIcon,
  terminalIcon,
  triangleIcon,
  wrenchIcon,
} from '../../lib/ui-icons';
import type { AssistantMessage, Part, ReasoningPart, TextPart, ToolPart } from '../../types';
import { toCssUrl } from '../UiIcon';
import {
  AssistantMessageContent,
  deduplicateFileEdits,
  getFileEditStackRenderKey,
} from './AssistantMessageContent';
import { fixture } from '../../test-fixtures';

type MockMarkdownRendererProps = {
  content: string;
  sessionID?: string;
  directory?: string;
  cacheByContent?: boolean;
};

type MockMessagePartProps = {
  part: Part;
  messageInfo?: AssistantMessage;
  streamedText?: string | null;
  compactFileChanges?: boolean;
};

const markdownRendererMock = vi.hoisted(() =>
  vi.fn((props: MockMarkdownRendererProps) => (
    <div
      class="markdown-renderer-mock"
      data-cache-by-content={props.cacheByContent ? 'true' : 'false'}
    >
      {props.content}
    </div>
  ))
);

const messagePartMock = vi.hoisted(() =>
  vi.fn((props: MockMessagePartProps) => (
    <div
      class="message-part-mock"
      data-part-id={props.part.id}
      data-part-type={props.part.type}
      data-compact-file-changes={props.compactFileChanges ? 'true' : undefined}
    >
      {props.streamedText ??
        (props.part.type === 'text' || props.part.type === 'reasoning'
          ? props.part.text
          : props.part.type)}
    </div>
  ))
);

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise assistant-content integration with child render modules. */
vi.mock('../MarkdownRenderer', () => ({
  MarkdownRenderer: (props: MockMarkdownRendererProps) => markdownRendererMock(props),
}));

vi.mock('../MessagePart', () => ({
  MessagePart: (props: MockMessagePartProps) => messagePartMock(props),
}));

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

type AssistantMessageContentProps = Parameters<typeof AssistantMessageContent>[0];

function createAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  const base: AssistantMessage = {
    id: 'assistant-1',
    sessionID: 'session-1',
    role: 'assistant',
    time: { created: 0, completed: 1 },
    parentID: 'user-1',
    modelID: 'model-1',
    providerID: 'provider-1',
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

  return {
    ...base,
    ...overrides,
    time: overrides.time ?? base.time,
    path: overrides.path ?? base.path,
    tokens: overrides.tokens ?? base.tokens,
  };
}

function textPart(id: string, text: string): TextPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'text',
    text,
  };
}

function completedToolState(
  input: ToolPart['state']['input'],
  title: string
): Extract<ToolPart['state'], { status: 'completed' }> {
  return {
    status: 'completed',
    input,
    output: 'ok',
    title,
    metadata: {},
    time: { start: 0, end: 1 },
  };
}

function fileEditPart(id: string, path: string): ToolPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'tool',
    callID: `call-${id}`,
    tool: 'write',
    state: completedToolState({ path }, `updated ${path}`),
  };
}

function previewFileEditPart(id: string, path: string): ToolPart {
  return {
    ...fileEditPart(id, path),
    state: completedToolState(
      {
        filePath: path,
        oldString: `const ${id} = 1;`,
        newString: `const ${id} = 2;`,
      },
      `updated ${path}`
    ),
  };
}

function toolPart(id: string, tool: string, input: ToolPart['state']['input'] = {}): ToolPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'tool',
    callID: `call-${id}`,
    tool,
    state: completedToolState(input, tool),
  };
}

function reasoningPart(id: string): ReasoningPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'reasoning',
    text: 'Reasoning detail',
    time: { start: 0, end: 1 },
  };
}

function renderAssistantMessageContent(props: Partial<AssistantMessageContentProps> = {}) {
  const merged: AssistantMessageContentProps = {
    info: createAssistantMessage(),
    parts: [],
    errorMessage: null,
    onRetry: undefined,
    highlightFinalAnswer: false,
    highlightPlanningAnswer: false,
    suppressHighlightedCardMetaParts: false,
    textForPart: (part) => (part.type === 'text' || part.type === 'reasoning' ? part.text : null),
    ...props,
  };

  cleanup = render(() => AssistantMessageContent(merged), container!);
  return merged;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  resetDefaultAppState();
  flushSolid();
  resetToolCallExpansionState();
  flushSolid();
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container?.remove();
  flushSolid();
  container = null;
  document.body.classList.remove('chat-read-mode-open');
  flushSolid();
  markdownRendererMock.mockClear();
  messagePartMock.mockClear();
  resetToolCallExpansionState();
  flushSolid();
  resetDefaultAppState();
  flushSolid();
  vi.unstubAllGlobals();
});

function createManyTextParts(count: number): Part[] {
  return Array.from({ length: count }, (_, index) =>
    textPart(`text-${index + 1}`, `Paragraph ${index + 1}`)
  );
}

function pressShift() {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
}

function releaseShift() {
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' }));
}

function pressAlt() {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
}

function releaseAlt() {
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
  flushSolid();
}

describe('deduplicateFileEdits', () => {
  it('keeps only the last file edit in each consecutive duplicate run', () => {
    const initial = textPart('text-1', 'Status update');
    const duplicateA = fileEditPart('edit-1', 'src/app.ts');
    const duplicateB = fileEditPart('edit-2', 'src/app.ts');
    const separated = textPart('text-2', 'Separator');
    const laterDuplicate = fileEditPart('edit-3', 'src/app.ts');

    expect(
      deduplicateFileEdits([initial, duplicateA, duplicateB, separated, laterDuplicate]).map(
        (part) => part.id
      )
    ).toEqual(['text-1', 'edit-2', 'text-2', 'edit-3']);
  });
});

describe('AssistantMessageContent', () => {
  it('updates consecutive activity in place without flashing and preserves expansion', async () => {
    const initialParts: Part[] = [
      reasoningPart('reasoning-1'),
      toolPart('read-1', 'read', { filePath: 'src/a.ts' }),
      toolPart('read-2', 'read', { filePath: 'src/b.ts' }),
      toolPart('grep-1', 'grep', { pattern: 'activity' }),
    ];
    const [parts, setParts] = createSignal(initialParts);

    cleanup = render(
      () => (
        <AssistantMessageContent
          info={createAssistantMessage({ time: { created: 0 } })}
          parts={parts()}
          textForPart={(part) =>
            part.type === 'text' || part.type === 'reasoning' ? part.text : null
          }
        />
      ),
      container!
    );
    flushSolid();

    const summary = () =>
      container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');
    const initialSummary = summary();
    expect(summary()?.textContent).toContain('Explored: 2 files, 1 thought, 1 search');
    expect(summary()?.getAttribute('aria-expanded')).toBe('false');
    expect(container?.querySelector('.assistant-activity-details')).toBeNull();

    summary()?.click();
    flushSolid();

    expect(summary()?.getAttribute('aria-expanded')).toBe('true');
    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(4);

    const runningCommand = toolPart('bash-1', 'bash', { command: 'npm test' });
    runningCommand.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      time: { start: 1 },
    };
    setParts((current) => [...current, runningCommand]);
    flushSolid();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    flushSolid();

    expect(summary()).toBe(initialSummary);
    expect(summary()?.textContent).toContain('Explored: 2 files, 1 thought, 1 search');
    expect(summary()?.textContent).not.toContain('command');
    expect(summary()?.getAttribute('aria-expanded')).toBe('true');
    expect(summary()?.classList).not.toContain('assistant-activity-summary-settling');
    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(4);
    expect(container?.querySelector('.assistant-active-activity-tray')).not.toBeNull();
    expect(
      container
        ?.querySelector('[data-activity-part-id="bash-1"]')
        ?.closest('.assistant-activity-details')
    ).toBeNull();
    flushSolid();

    setParts((current) => [
      ...current.slice(0, -1),
      {
        ...runningCommand,
        state: completedToolState({ command: 'npm test' }, 'passed'),
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(summary()?.textContent).toContain('Explored: 2 files, 1 thought, 1 search, 1 command');
    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(5);
  });

  it('activates Explored on mousedown without toggling again on click', () => {
    renderAssistantMessageContent({ parts: [toolPart('read-1', 'read')] });
    flushSolid();
    const summary = container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');

    summary?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    flushSolid();
    expect(summary?.getAttribute('aria-expanded')).toBe('true');

    summary?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    flushSolid();
    expect(summary?.getAttribute('aria-expanded')).toBe('true');

    summary?.click();
    flushSolid();
    expect(summary?.getAttribute('aria-expanded')).toBe('false');
  });

  it('marks a visible Explored summary as an unbordered flow boundary', () => {
    renderAssistantMessageContent({ parts: [toolPart('read-1', 'read')] });
    flushSolid();

    const item = container?.querySelector('.assistant-message-flow-item');
    expect(item?.classList).toContain('assistant-flow-block-starts-summary');
    expect(item?.classList).not.toContain('assistant-flow-block-starts-bordered');
  });

  it('switches from a text page to stacked pages as the file count grows', () => {
    const [parts, setParts] = createSignal([toolPart('read-1', 'read')]);
    cleanup = render(
      () => (
        <AssistantMessageContent
          info={createAssistantMessage()}
          parts={parts()}
          textForPart={() => null}
        />
      ),
      container!
    );
    flushSolid();

    const fileIcon = () =>
      document
        .querySelector<HTMLElement>(
          '.assistant-activity-summary-measure [data-kind="files"] .ui-icon'
        )
        ?.style.getPropertyValue('--ui-icon-mask');
    expect(fileIcon()).toBe(toCssUrl(pageIcon));

    setParts((current) => [...current, toolPart('read-2', 'read')]);
    flushSolid();
    expect(fileIcon()).toBe(toCssUrl(multiplePagesEmptyIcon));
  });

  it('uses a delta for other changes in the compact summary', () => {
    const part = toolPart('changes', STEP_FILES_TOOL);
    part.state = {
      ...completedToolState({}, ''),
      metadata: { stepFiles: { otherCount: 3 } },
    };
    renderAssistantMessageContent({ parts: [part] });
    flushSolid();

    expect(container?.textContent).toContain('Explored: 3 other changes');
    const icon = document.querySelector<HTMLElement>(
      '.assistant-activity-summary-measure [data-kind="changes"] .ui-icon'
    );
    expect(icon?.style.getPropertyValue('--ui-icon-mask')).toBe(toCssUrl(triangleIcon));
  });

  it('replaces activity words with icons from right to left as space narrows', () => {
    let resize: ResizeObserverCallback | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    renderAssistantMessageContent({
      parts: [
        toolPart('read-1', 'read'),
        reasoningPart('reasoning-1'),
        toolPart('grep-1', 'grep'),
        toolPart('bash-1', 'bash'),
        toolPart('action-1', 'automatic_action'),
        toolPart('tool-1', 'custom_tool'),
      ],
    });
    flushSolid();

    const host = container?.querySelector<HTMLElement>('.assistant-activity-group');
    const resizeTarget = container?.querySelector<HTMLElement>('.assistant-message-flow');
    const measurement = document.querySelector<HTMLElement>('.assistant-activity-summary-measure');
    const nouns = measurement?.querySelectorAll<HTMLElement>('.assistant-activity-summary-noun');
    const icons = measurement?.querySelectorAll<HTMLElement>('.assistant-activity-kind-icon');
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 206 });
    if (measurement) {
      measurement.getBoundingClientRect = () => fixture<DOMRect>({ width: 300 });
    }
    nouns?.forEach((noun) => {
      // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
      noun.getBoundingClientRect = () => ({ width: 35 }) as DOMRect;
    });
    icons?.forEach((icon) => {
      // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
      icon.getBoundingClientRect = () => ({ width: 10 }) as DOMRect;
    });

    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    resize?.([fixture<ResizeObserverEntry>({ target: resizeTarget })], {} as ResizeObserver);
    flushSolid();

    const summary = container?.querySelector('.assistant-activity-summary-text');
    const fullLabel = 'Explored: 1 file, 1 thought, 1 search, 1 command, 1 action, 1 tool call';
    expect(summary?.getAttribute('aria-label')).toBe(fullLabel);
    expect(
      [...(summary?.querySelectorAll('.assistant-activity-kind-icon') || [])].map((icon) =>
        icon.getAttribute('data-kind')
      )
    ).toEqual(['searches', 'commands', 'actions', 'tools']);
    expect(
      [...(summary?.querySelectorAll('.assistant-activity-kind-icon') || [])].map((icon) =>
        icon.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      )
    ).toEqual([searchIcon, terminalIcon, flashIcon, wrenchIcon].map(toCssUrl));

    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 340 });
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    resize?.([fixture<ResizeObserverEntry>({ target: resizeTarget })], {} as ResizeObserver);
    flushSolid();

    expect(summary?.querySelector('.assistant-activity-kind-icon')).toBeNull();
    expect(summary?.textContent).toBe(fullLabel);
  });

  it('keeps inline file edits outside the compact activity disclosure while streaming', () => {
    setShowFileDiffs(true);
    flushSolid();
    const edit = fileEditPart('edit-inline', 'src/app.ts');
    edit.state = completedToolState(
      {
        filePath: 'src/app.ts',
        oldString: 'const value = 1;',
        newString: 'const value = 2;',
      },
      'Edited src/app.ts'
    );

    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [edit],
    });
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(container?.querySelector('.assistant-file-edit-stack')).not.toBeNull();
    expect(container?.querySelector('[data-part-id="edit-inline"]')).not.toBeNull();
  });

  it('keeps file edit cards outside the compact activity disclosure while streaming', () => {
    setShowFileDiffs(false);
    flushSolid();
    const edit = fileEditPart('edit-inline', 'src/app.ts');
    edit.state = completedToolState(
      {
        filePath: 'src/app.ts',
        oldString: 'const value = 1;',
        newString: 'const value = 2;',
      },
      'Edited src/app.ts'
    );

    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [edit],
    });
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(container?.querySelector('.assistant-file-edit-stack')).not.toBeNull();
    expect(container?.querySelector('[data-part-id="edit-inline"]')).not.toBeNull();
  });

  it('moves completed inline file edits into compact history', () => {
    setShowFileDiffs(true);
    flushSolid();
    const edit = previewFileEditPart('edit-history', 'src/history.ts');

    renderAssistantMessageContent({ parts: [edit] });
    flushSolid();

    const summary = container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');
    expect(summary?.textContent).toContain('Explored: 1 edit');
    expect(container?.querySelector('[data-part-id="edit-history"]')).toBeNull();

    summary?.click();
    flushSolid();

    expect(
      container
        ?.querySelector('[data-part-id="edit-history"]')
        ?.getAttribute('data-compact-file-changes')
    ).toBe('true');
  });

  it('keeps unparsed edit tools out of the activity summary when inline previews are enabled', () => {
    setShowFileDiffs(true);
    flushSolid();

    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [toolPart('edit-pending', 'apply_patch'), toolPart('read-1', 'read')],
    });
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file'
    );
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).not.toContain(
      'edit'
    );
    expect(container?.querySelector('[data-part-id="edit-pending"]')).not.toBeNull();
  });

  it('groups file edits when inline previews are disabled', () => {
    setShowFileDiffs(false);
    flushSolid();
    const edit = fileEditPart('edit-compact', 'src/app.ts');

    renderAssistantMessageContent({ parts: [edit] });
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 edit'
    );
    expect(container?.querySelector('[data-part-id="edit-compact"]')).toBeNull();
  });

  it('shows a single failure count in the visible, measured and accessible summary', () => {
    const failed = toolPart('read-failed', 'read', { filePath: 'src/failing.ts' });
    failed.state = {
      status: 'error',
      input: { filePath: 'src/failing.ts' },
      error: 'Read failed',
      time: { start: 0, end: 1 },
    };

    const command = toolPart('bash-failed', 'bash');
    command.state = { ...failed.state, input: { command: 'npm test' }, error: 'Exit code 1' };
    renderAssistantMessageContent({ parts: [toolPart('read-1', 'read'), failed, command] });
    flushSolid();

    const summary = container?.querySelector('.assistant-activity-summary-text');
    const label = 'Explored: 1 file, 2 failed';
    expect(summary?.textContent).toBe(label);
    expect(summary?.getAttribute('aria-label')).toBe(label);
    expect(document.querySelector('.assistant-activity-summary-measure')?.textContent).toBe(label);
  });

  it('hides aborted apply_patch calls without parseable file changes', () => {
    const aborted = toolPart('patch-aborted', 'apply_patch', { patchText: '*** Begin Patch' });
    aborted.state = {
      status: 'error',
      input: { patchText: '*** Begin Patch' },
      error: 'Tool execution aborted',
      time: { start: 0, end: 1 },
    };

    renderAssistantMessageContent({ parts: [reasoningPart('reasoning-1'), aborted] });
    flushSolid();

    const summary = container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');
    expect(summary?.textContent).toBe('Explored: 1 thought');
    summary?.click();
    flushSolid();

    expect(container?.querySelector('[data-part-id="reasoning-1"]')).not.toBeNull();
    expect(container?.querySelector('[data-part-id="patch-aborted"]')).toBeNull();
  });

  it('keeps active activity visible until it moves into Explored', async () => {
    const running = toolPart('grep-running', 'grep', { pattern: 'activity' });
    running.state = {
      status: 'running',
      input: { pattern: 'activity' },
      title: 'Search',
      time: { start: 0 },
    };

    const [parts, setParts] = createSignal<Part[]>([running]);
    cleanup = render(
      () => (
        <AssistantMessageContent
          info={createAssistantMessage({ time: { created: 0 } })}
          parts={parts()}
          textForPart={(part) =>
            part.type === 'text' || part.type === 'reasoning' ? part.text : null
          }
        />
      ),
      container!
    );
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
    expect(container?.querySelector('[data-part-id="grep-running"]')).not.toBeNull();

    setParts([
      {
        ...running,
        state: completedToolState({ pattern: 'activity' }, 'Found matches'),
      },
    ]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toBe(
      'Explored: 1 search'
    );
    expect(container?.querySelector('[data-part-id="grep-running"]')).toBeNull();
    expect(container?.querySelector('.assistant-activity-group-settling')).not.toBeNull();
  });

  it('keeps a titled active patch outside Explored without active lifecycle keys', () => {
    const thought = reasoningPart('reasoning-before-patch');
    const search = toolPart('search-before-patch', 'grep', { pattern: 'contextFile' });
    const patch = toolPart('patch-running', 'tool', { patchText: '*** Begin Patch' });
    patch.state = {
      status: 'running',
      input: { patchText: '*** Begin Patch' },
      title: 'apply_patch',
      time: { start: 2 },
    };
    const groupedPatch: ToolPart = {
      ...patch,
      state: { ...patch.state, title: 'tool' },
    };
    const group = {
      key: 'activity-group-before-patch',
      ownerMessageId: thought.messageID,
      ownerPartId: thought.id,
      parts: [thought, search, groupedPatch],
    };

    renderAssistantMessageContent({
      parts: [thought, search, patch],
      compactActivityGroups: [group],
      visibleActiveActivityPartKeys: new Set(),
      groupedActiveActivityPartKeys: new Set([getAssistantActivityPartKey(patch)]),
    });
    flushSolid();

    const summary = container?.querySelector<HTMLButtonElement>('.assistant-activity-summary');
    expect(summary?.textContent).toContain('Explored: 1 thought, 1 search');
    summary?.click();
    flushSolid();

    const renderedPatch = container?.querySelector('[data-part-id="patch-running"]');
    expect(renderedPatch).not.toBeNull();
    expect(renderedPatch?.closest('.assistant-activity-details')).toBeNull();
    flushSolid();
  });

  it('does not replay the group settle after the tray already shows Explored', () => {
    const command = toolPart('command-handoff', 'bash', { command: 'npm test' });
    const partKey = getAssistantActivityPartKey(command);
    const group = {
      key: 'activity-group-handoff',
      ownerMessageId: command.messageID,
      ownerPartId: command.id,
      parts: [command],
    };
    const [retainedKeys, setRetainedKeys] = createSignal<ReadonlySet<string>>(new Set([partKey]));
    const [exitingKeys, setExitingKeys] = createSignal<ReadonlySet<string>>(new Set<string>());
    const claimedKeys = new Set<string>();

    cleanup = render(
      () => (
        <AssistantMessageContent
          info={createAssistantMessage({ time: { created: 0 } })}
          parts={[command]}
          textForPart={(part) =>
            part.type === 'text' || part.type === 'reasoning' ? part.text : null
          }
          compactActivityGroups={[group]}
          retainedActivityPartKeys={retainedKeys()}
          exitingActivityPartKeys={exitingKeys()}
          claimItemReveal={(_messageId, renderKey) => {
            if (claimedKeys.has(renderKey)) return false;
            claimedKeys.add(renderKey);
            return true;
          }}
        />
      ),
      container!
    );
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary-placeholder')?.textContent).toBe(
      'Exploring'
    );

    setExitingKeys(new Set([partKey]));
    flushSolid();
    setRetainedKeys(new Set<string>());
    flushSolid();

    expect(container?.querySelector('.assistant-active-activity-summary')?.textContent).toContain(
      'Explored: 1 command'
    );

    setExitingKeys(new Set<string>());
    flushSolid();

    expect(container?.querySelector('.assistant-active-activity-tray')).toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 command'
    );
    expect(container?.querySelector('.assistant-activity-group-settling')).toBeNull();
  });

  it('does not move an existing Explored group when another activity joins it', () => {
    const first = toolPart('read-existing', 'read', { filePath: 'src/existing.ts' });
    const second = toolPart('grep-appended', 'grep', { pattern: 'existing' });
    const [parts, setParts] = createSignal<Part[]>([first]);
    const claimedKeys = new Set<string>();
    const renderContent = () => (
      <AssistantMessageContent
        info={createAssistantMessage({ time: { created: 0 } })}
        parts={parts()}
        textForPart={(part) =>
          part.type === 'text' || part.type === 'reasoning' ? part.text : null
        }
        claimItemReveal={(_messageId, renderKey) => {
          if (claimedKeys.has(renderKey)) return false;
          claimedKeys.add(renderKey);
          return true;
        }}
      />
    );

    cleanup = render(renderContent, container!);
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file'
    );
    expect(claimedKeys).toContain('activity-group:read-existing');

    cleanup();
    flushSolid();
    setParts([first, second]);
    flushSolid();
    cleanup = render(renderContent, container!);
    flushSolid();

    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 file, 1 search'
    );
    expect(container?.querySelector('.assistant-activity-group-settling')).toBeNull();
  });

  it('shows grouped edits across files as one tool row with the file count and line totals', () => {
    const header = () =>
      container?.querySelector('.assistant-active-edit-summary')?.textContent ?? null;
    const rows = () =>
      container?.querySelectorAll('.assistant-active-activity-tray .chat-tool-invocation-part');
    const runningSearch = toolPart('search-running', 'grep', { pattern: 'activity' });
    runningSearch.state = {
      status: 'running',
      input: { pattern: 'activity' },
      title: 'Search',
      time: { start: 0 },
    };
    const runningEdit = (id: string, path: string) => {
      const input = { filePath: path, oldString: 'a', newString: 'b' };
      const part = toolPart(id, 'edit', input);
      part.state = { status: 'running', input, title: 'edit', time: { start: 0 } };
      return part;
    };
    const patchText = [
      '*** Begin Patch',
      ...['a', 'b', 'c'].flatMap((name) => [
        `*** Update File: src/${name}.ts`,
        '@@',
        '-const label = "Todo";',
        '+const label = "ToDo";',
        '+export default label;',
      ]),
      '*** End Patch',
    ].join('\n');
    const completedPatch = toolPart('patch-done', 'apply_patch', { patchText });
    const info = createAssistantMessage({ time: { created: 0 } });
    setGroupActiveEdits(true);
    flushSolid();

    // One file needs only its own line.
    renderAssistantMessageContent({ info, parts: [runningEdit('edit-a', 'src/a.ts')] });
    flushSolid();
    expect(header()).toBeNull();

    cleanup?.();
    flushSolid();
    renderAssistantMessageContent({
      info,
      parts: ['a', 'b', 'c', 'd'].map((name) => runningEdit(`edit-${name}`, `src/${name}.ts`)),
    });
    flushSolid();
    expect(header()).toBe('Editing4 files');
    // The file rows stay mounted behind the summary for tray measurement, but the summary row is
    // the only one in flow, so the block keeps a standard tool row's height.
    expect(container?.querySelectorAll('.assistant-active-activity-item')).toHaveLength(4);
    expect(
      container?.querySelector('.assistant-active-edit-summary + .assistant-active-activity-items')
    ).not.toBeNull();
    expect(rows()?.[0]?.classList.contains('assistant-active-edit-summary')).toBe(true);
    expect(
      container
        ?.querySelector('.assistant-active-activity-items')
        ?.getAttribute('data-max-visible-items')
    ).toBe('1');

    // Other tools keep their own row.
    cleanup?.();
    flushSolid();
    renderAssistantMessageContent({
      info,
      parts: [runningSearch, runningEdit('edit-e', 'src/e.ts'), runningEdit('edit-f', 'src/f.ts')],
    });
    flushSolid();
    expect(header()).toBeNull();

    // GPT sends one patch for many files: the block states the count and the lines it changed.
    cleanup?.();
    flushSolid();
    renderAssistantMessageContent({
      info,
      parts: [completedPatch],
      retainedActivityPartKeys: new Set([getAssistantActivityPartKey(completedPatch)]),
    });
    flushSolid();
    expect(header()).toBe('Edited3 files+6-3');
    expect(container?.querySelectorAll('.assistant-active-activity-item')).toHaveLength(1);

    setGroupActiveEdits(false);
    flushSolid();
    expect(header()).toBeNull();
  });

  it('keeps active and briefly completed tools together in one bounded tray', () => {
    const runningSearch = toolPart('search-running', 'grep', { pattern: 'activity' });
    runningSearch.state = {
      status: 'running',
      input: { pattern: 'activity' },
      title: 'Search',
      time: { start: 0 },
    };
    const completedRead = toolPart('read-completed', 'read', { filePath: 'src/app.ts' });
    const runningCommand = toolPart('command-running', 'bash', { command: 'npm test' });
    runningCommand.state = {
      status: 'running',
      input: { command: 'npm test' },
      title: 'npm test',
      time: { start: 0 },
    };

    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [runningSearch, completedRead, runningCommand],
      retainedActivityPartKeys: new Set([getAssistantActivityPartKey(completedRead)]),
    });
    flushSolid();

    expect(container?.querySelectorAll('.assistant-active-activity-tray')).toHaveLength(1);
    expect(container?.querySelectorAll('.assistant-active-activity-items')).toHaveLength(1);
    expect(
      container
        ?.querySelector('.assistant-active-activity-items')
        ?.getAttribute('data-max-visible-items')
    ).toBe('1');
    expect(container?.querySelectorAll('.assistant-active-activity-item')).toHaveLength(3);
    expect(
      container?.querySelector('[data-activity-part-id="read-completed"].is-completed')
    ).not.toBeNull();
    expect(container?.querySelector('.assistant-activity-summary')).toBeNull();
  });

  it.each(['pending', 'running', 'completed'] as const)(
    'shows a %s tool preview without an entrance animation',
    (status) => {
      const tool = toolPart('tool-preview', 'grep', { pattern: 'activity' });
      if (status === 'pending') {
        tool.state = { status, input: { pattern: 'activity' }, raw: '' };
      } else if (status === 'running') {
        tool.state = { status, input: { pattern: 'activity' }, time: { start: 0 } };
      }
      const claimItemReveal = vi.fn(() => true);
      renderAssistantMessageContent({
        info: createAssistantMessage({ time: { created: 0 } }),
        parts: [tool],
        retainedActivityPartKeys:
          status === 'completed' ? new Set([getAssistantActivityPartKey(tool)]) : undefined,
        claimItemReveal,
      });
      flushSolid();

      const item = container?.querySelector('[data-activity-part-id="tool-preview"]');
      expect(item).not.toBeNull();
      expect(item?.classList).not.toContain('is-entering');
      expect(item?.classList).not.toContain('is-exiting');
      expect(claimItemReveal).toHaveBeenCalledWith('assistant-1', 'active-activity:tool-preview');
    }
  );

  it('shows active reasoning without an entrance animation', () => {
    const reasoning: ReasoningPart = {
      id: 'reasoning-preview',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'reasoning',
      text: 'Inspecting activity',
      time: { start: 0 },
    };
    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [reasoning],
    });
    flushSolid();

    const item = container?.querySelector('[data-activity-part-id="reasoning-preview"]');
    expect(item).not.toBeNull();
    expect(item?.classList).not.toContain('is-entering');
  });

  it('preserves a single active item viewport position through unrelated mutations', async () => {
    const running = toolPart('nested-scroll', 'grep', { pattern: 'activity' });
    running.state = {
      status: 'running',
      input: { pattern: 'activity' },
      time: { start: 0 },
    };
    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [running],
    });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    const viewport = container?.querySelector<HTMLElement>('.assistant-active-activity-items');
    if (!viewport) throw new Error('Missing active activity viewport');
    viewport.scrollTop = 80;
    viewport.firstElementChild!.classList.add('nested-scroll-regression');
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(viewport.scrollTop).toBe(80);
  });

  it('does not split completed activity summaries around a running tool', () => {
    const running = toolPart('running-middle', 'grep', { pattern: 'activity' });
    running.state = {
      status: 'running',
      input: { pattern: 'activity' },
      time: { start: 0 },
    };
    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [toolPart('before-running', 'grep'), running, toolPart('after-running', 'grep')],
    });
    flushSolid();
    expect(container?.querySelectorAll('.assistant-activity-summary')).toHaveLength(1);
    expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 2 searches'
    );
    expect(container?.querySelector('[data-activity-part-id="running-middle"]')).not.toBeNull();
  });

  it('does not height-animate active activity outside the virtualized viewport', () => {
    const running = toolPart('search-offscreen', 'grep', { pattern: 'activity' });
    running.state = {
      status: 'running',
      input: { pattern: 'activity' },
      title: 'Search',
      time: { start: 0 },
    };
    const partKey = getAssistantActivityPartKey(running);
    const claimItemReveal = vi.fn(() => true);

    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [running],
      outerListVirtualized: true,
      nearViewport: false,
      visibleActiveActivityPartKeys: new Set([partKey]),
      claimItemReveal,
    });
    flushSolid();

    const item = container?.querySelector('[data-activity-part-id="search-offscreen"]');
    expect(item).not.toBeNull();
    expect(item?.classList).not.toContain('is-entering');
    expect(claimItemReveal).toHaveBeenCalledWith('assistant-1', 'active-activity:search-offscreen');
  });

  it('does not height-animate exiting activity outside the virtualized viewport', () => {
    const command = toolPart('command-offscreen-exit', 'bash', { command: 'npm test' });

    renderAssistantMessageContent({
      parts: [command],
      outerListVirtualized: true,
      nearViewport: false,
      exitingActivityPartKeys: new Set([getAssistantActivityPartKey(command)]),
    });
    flushSolid();

    const item = container?.querySelector('[data-activity-part-id="command-offscreen-exit"]');
    expect(item).not.toBeNull();
    expect(item?.classList).not.toContain('is-exiting');
  });

  it('renders the first exiting tool behind its new Explored row', () => {
    const command = toolPart('command-exiting', 'bash', { command: 'npm test' });

    renderAssistantMessageContent({
      parts: [command],
      exitingActivityPartKeys: new Set([getAssistantActivityPartKey(command)]),
    });
    flushSolid();

    const tray = container?.querySelector('.assistant-active-activity-tray');
    expect(tray?.classList).toContain('has-active-summary');
    expect(tray?.querySelector('.assistant-activity-summary')?.textContent).toContain(
      'Explored: 1 command'
    );
    expect(
      tray?.querySelector('[data-activity-part-id="command-exiting"].is-exiting')
    ).not.toBeNull();
  });

  it('keeps questions outside compact activity groups before and while pending', () => {
    const question = toolPart('question-1', 'question');
    const [questionActive, setQuestionActive] = createSignal(false);

    renderAssistantMessageContent({
      parts: [toolPart('read-1', 'read'), question, toolPart('grep-1', 'grep')],
      questionRequestForTool: (part) =>
        questionActive() && part.id === question.id
          ? {
              id: 'question-request-1',
              sessionID: 'session-1',
              questions: [],
              tool: { messageID: 'assistant-1', callID: question.callID },
            }
          : null,
    });
    flushSolid();

    expect(container?.querySelectorAll('.assistant-activity-group')).toHaveLength(2);
    expect(
      container?.querySelector('[data-assistant-render-key="part:question-1"]')
    ).not.toBeNull();

    setQuestionActive(true);
    flushSolid();

    expect(container?.querySelectorAll('.assistant-activity-group')).toHaveLength(2);
    expect(
      container?.querySelector('[data-assistant-render-key="part:question-1"]')
    ).not.toBeNull();
  });

  it('keeps delegated agent tasks outside compact activity groups', () => {
    renderAssistantMessageContent({
      parts: [toolPart('read-1', 'read'), toolPart('task-1', 'task'), toolPart('grep-1', 'grep')],
    });
    flushSolid();

    expect(container?.querySelectorAll('.assistant-activity-group')).toHaveLength(2);
    expect(container?.querySelector('[data-assistant-render-key="part:task-1"]')).not.toBeNull();
  });

  it('shows mounted parts immediately, then reveals newly streamed parts once', () => {
    const info = createAssistantMessage({ time: { created: 0 } });
    const initialPart = textPart('text-1', 'Streaming');
    const [parts, setParts] = createSignal<Part[]>([initialPart]);

    cleanup = render(
      () => (
        <AssistantMessageContent
          info={info}
          parts={parts()}
          textForPart={(part) =>
            part.type === 'text' || part.type === 'reasoning' ? part.text : null
          }
        />
      ),
      container!
    );
    flushSolid();

    expect(
      container?.querySelector('[data-assistant-render-key="part:text-1"]')?.classList
    ).not.toContain('assistant-message-flow-item-streamed');

    setParts([{ ...initialPart, text: 'Streaming update' }]);
    flushSolid();

    expect(
      container?.querySelector('[data-assistant-render-key="part:text-1"]')?.classList
    ).not.toContain('assistant-message-flow-item-streamed');

    setParts((current) => [...current, textPart('text-2', 'Next block')]);
    flushSolid();

    expect(
      container?.querySelector('[data-assistant-render-key="part:text-2"]')?.classList
    ).toContain('assistant-message-flow-item-streamed');
  });

  it('disposes a streamed item entrance when Solid removes the item', async () => {
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {
          disconnect();
        }
      }
    );
    const info = createAssistantMessage({ time: { created: 0 } });
    const initialPart = textPart('text-1', 'Streaming');
    const streamedPart = textPart('text-2', 'Temporary block');
    const [parts, setParts] = createSignal<Part[]>([initialPart]);

    cleanup = render(
      () => (
        <AssistantMessageContent
          info={info}
          parts={parts()}
          textForPart={(part) =>
            part.type === 'text' || part.type === 'reasoning' ? part.text : null
          }
        />
      ),
      container!
    );
    flushSolid();

    setParts([initialPart, streamedPart]);
    flushSolid();
    await Promise.resolve();
    flushSolid();
    const element = container?.querySelector<HTMLElement>(
      '[data-assistant-render-key="part:text-2"]'
    );
    expect(element?.classList).toContain('measured-entrance-active');

    setParts([initialPart]);
    flushSolid();

    expect(disconnect).toHaveBeenCalledOnce();
    expect(element?.classList).not.toContain('measured-entrance-active');
    expect(element?.style.getPropertyValue('--streamed-assistant-item-height')).toBe('');
  });

  it('does not reveal parts when mounting completed history', () => {
    renderAssistantMessageContent({ parts: [textPart('text-1', 'Completed')] });
    flushSolid();

    expect(container?.querySelector('.assistant-message-flow-item-streamed')).toBeNull();
  });

  it.each([undefined, new Set<string>()])(
    'does not replay settled tool history with visible membership %s',
    (visibleActiveActivityPartKeys) => {
      renderAssistantMessageContent({
        parts: [toolPart('command-history', 'bash', { command: 'npm test' })],
        visibleActiveActivityPartKeys,
      });
      flushSolid();

      expect(container?.querySelector('.assistant-activity-summary')?.textContent).toContain(
        'Explored: 1 command'
      );
      expect(container?.querySelector('.assistant-active-activity-item')).toBeNull();
      expect(container?.querySelector('.assistant-active-activity-tray')).toBeNull();
      expect(container?.querySelector('.assistant-message-flow-item-streamed')).toBeNull();
    }
  );

  it('does not replay reveals when remounted with a shared claim function', () => {
    const info = createAssistantMessage({ time: { created: 0 } });
    const claimedKeys = new Map<string, Set<string>>();
    const claimItemReveal = (messageId: string, renderKey: string) => {
      let keys = claimedKeys.get(messageId);
      if (!keys) {
        keys = new Set();
        claimedKeys.set(messageId, keys);
      }
      if (keys.has(renderKey)) return false;
      keys.add(renderKey);
      return true;
    };
    const renderStreamingPart = () =>
      render(
        () => (
          <AssistantMessageContent
            info={info}
            parts={[textPart('text-1', 'Streaming')]}
            textForPart={(part) =>
              part.type === 'text' || part.type === 'reasoning' ? part.text : null
            }
            claimItemReveal={claimItemReveal}
            allowInitialItemReveal
          />
        ),
        container!
      );

    cleanup = renderStreamingPart();
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-streamed')).not.toBeNull();

    cleanup?.();
    flushSolid();
    container!.innerHTML = '';

    cleanup = renderStreamingPart();
    flushSolid();
    expect(container?.querySelector('.assistant-message-flow-item-streamed')).toBeNull();
  });

  it('does not re-animate a file-edit stack when another edit is appended', async () => {
    setShowFileDiffs(true);
    flushSolid();
    const info = createAssistantMessage({ time: { created: 0 } });
    const [parts, setParts] = createSignal<Part[]>([fileEditPart('edit-1', 'src/a.ts')]);
    const stackSelector = '[data-assistant-render-key^="file-edit-stack:"]';

    cleanup = render(
      () => (
        <AssistantMessageContent
          info={info}
          parts={parts()}
          allowInitialItemReveal
          textForPart={(part) =>
            part.type === 'text' || part.type === 'reasoning' ? part.text : null
          }
        />
      ),
      container!
    );
    flushSolid();

    expect(container?.querySelector(stackSelector)?.classList).toContain(
      'assistant-message-flow-item-streamed'
    );

    await Promise.resolve();
    flushSolid();
    const stack = container!.querySelector(stackSelector)!;
    expect(stack.classList).toContain('measured-entrance-active');
    const animationEnd = new Event('animationend');
    Object.defineProperty(animationEnd, 'animationName', { value: 'streamed-assistant-item-in' });
    stack.dispatchEvent(animationEnd);
    flushSolid();
    expect(stack.classList).not.toContain('measured-entrance-active');

    setParts((current) => [...current, fileEditPart('edit-2', 'src/b.ts')]);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.querySelector(stackSelector)).toBe(stack);
    expect(container?.querySelector(stackSelector)?.classList).not.toContain(
      'measured-entrance-active'
    );
    expect(container?.querySelectorAll('.message-part-mock')).toHaveLength(2);
    expect(container?.querySelector<HTMLElement>('[data-part-id="edit-2"]')).not.toBeNull();
  });

  it.each([false, true])(
    'does not replay a painted patch when file metadata arrives (initial reveal: %s)',
    async (allowInitialItemReveal) => {
      const completed = previewFileEditPart('edit-1', 'PDPCOL3.md');
      const running: ToolPart = {
        ...completed,
        tool: 'patch',
        state: { status: 'running', input: {}, title: 'Editing', time: { start: 0 } },
      };
      const [parts, setParts] = createSignal<Part[]>([running]);
      cleanup = render(
        () => (
          <AssistantMessageContent
            info={createAssistantMessage({ time: { created: 0 } })}
            parts={parts()}
            allowInitialItemReveal={allowInitialItemReveal}
            textForPart={() => null}
          />
        ),
        container!
      );
      flushSolid();
      expect(container!.querySelector('[data-assistant-render-key="part:edit-1"]')).not.toBeNull();

      setParts([{ ...completed, tool: 'patch' }]);
      flushSolid();
      await Promise.resolve();
      flushSolid();
      const stack = container!.querySelector(
        '[data-assistant-render-key="file-edit-stack:edit-1"]'
      );
      expect(stack).not.toBeNull();
      expect(stack!.classList).not.toContain('assistant-message-flow-item-streamed');
      expect(stack!.classList).not.toContain('measured-entrance-active');
    }
  );

  it('retains file-edit children across completion, replacement, and stack splits', () => {
    setShowFileDiffs(true);
    flushSolid();
    const first = { ...previewFileEditPart('edit-1', 'src/a.ts'), tool: 'edit' };
    const second = { ...previewFileEditPart('edit-2', 'src/b.ts'), tool: 'edit' };
    const [parts, setParts] = createSignal<Part[]>([first]);
    cleanup = render(
      () => (
        <AssistantMessageContent
          info={createAssistantMessage({ time: { created: 0 } })}
          parts={parts()}
          textForPart={(part) => (part.type === 'tool' ? part.state.status : null)}
        />
      ),
      container!
    );
    flushSolid();
    const stack = container!.querySelector('.assistant-file-edit-stack');
    const firstNode = container!.querySelector('[data-part-id="edit-1"]');
    const running: ToolPart = {
      ...second,
      state: { status: 'running', input: { filePath: 'src/b.ts' }, time: { start: 2 } },
    };
    setParts([first, running]);
    flushSolid();
    expect(container!.querySelector('.assistant-file-edit-stack')).toBe(stack);
    expect(container!.querySelector('[data-part-id="edit-1"]')).toBe(firstNode);
    const secondNode = container!.querySelector('[data-part-id="edit-2"]');
    setParts([{ ...first }, second]);
    flushSolid();
    expect(firstNode?.isConnected).toBe(true);
    expect(container!.querySelector('[data-part-id="edit-1"]')).toBe(firstNode);
    expect(container!.querySelector('[data-part-id="edit-2"]')).toBe(secondNode);
    expect(secondNode?.textContent).toBe('completed');

    setParts([first, textPart('separator', 'Between edits'), second]);
    flushSolid();
    expect(container!.querySelectorAll('.assistant-file-edit-stack')).toHaveLength(2);
    expect(container!.querySelector('[data-part-id="edit-1"]')).toBe(firstNode);
    expect(container!.querySelectorAll('[data-part-id="edit-2"]')).toHaveLength(1);
    setParts([first, second]);
    flushSolid();
    expect(container!.querySelectorAll('.assistant-file-edit-stack')).toHaveLength(1);
    expect(container!.querySelector('[data-part-id="edit-1"]')).toBe(firstNode);
    expect(container!.querySelectorAll('[data-part-id="edit-2"]')).toHaveLength(1);
    expect(container!.querySelector('[data-part-id="separator"]')).toBeNull();
  });

  it('filters highlighted-card meta text and opens read mode only while Alt is pressed', async () => {
    const filteredPart = textPart('text-1', 'Visible before text rewrite');
    const finalPart = textPart(
      'text-2',
      [
        'Final answer for read mode.',
        'This line makes the answer long enough to expose the read mode affordance.',
        'Another line keeps the final text clearly above the threshold.',
        'Only the final answer should appear in the overlay.',
        'Earlier meta text should stay filtered out.',
        'The overlay should close with Escape.',
        'The body class also needs to be toggled while open.',
        'This final sentence keeps the text comfortably beyond the cutoff.',
      ].join('\n')
    );

    renderAssistantMessageContent({
      parts: [filteredPart, finalPart],
      highlightFinalAnswer: true,
      suppressHighlightedCardMetaParts: true,
      textForPart: (part) => {
        if (part.id === filteredPart.id) return '[Working directory: /workspace]';
        return part.type === 'text' ? part.text : null;
      },
    });
    flushSolid();

    expect(container?.querySelectorAll('.message-part-mock')).toHaveLength(1);
    expect(container?.querySelector('[data-part-id="text-1"]')).toBeNull();

    expect(container?.querySelector('.assistant-read-mode-toggle')).toBeNull();

    pressShift();
    flushSolid();
    expect(container?.querySelector('.assistant-read-mode-toggle')).toBeNull();
    releaseShift();

    pressAlt();
    flushSolid();

    const toggle = container?.querySelector('.assistant-read-mode-toggle');
    expect(toggle).toBeInstanceOf(HTMLButtonElement);

    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    (toggle as HTMLButtonElement).click();
    flushSolid();

    await vi.waitFor(() => {
      expect(document.querySelector('.assistant-read-overlay')).toBeInstanceOf(HTMLDivElement);
    });
    flushSolid();

    expect(container?.querySelector('.assistant-read-overlay')).toBeNull();
    expect(markdownRendererMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionID: 'session-1',
        directory: '/workspace',
      })
    );
    expect(document.body.classList.contains('chat-read-mode-open')).toBe(true);
    expect(document.querySelector('.assistant-read-mode-content')?.textContent).toContain(
      'Final answer for read mode.'
    );
    expect(document.querySelector('.assistant-read-mode-content')?.textContent).not.toContain(
      '[Working directory: /workspace]'
    );

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSolid();

    await vi.waitFor(() => {
      expect(document.querySelector('.assistant-read-overlay')).toBeNull();
    });
    flushSolid();

    expect(document.body.classList.contains('chat-read-mode-open')).toBe(false);

    releaseAlt();
    expect(container?.querySelector('.assistant-read-mode-toggle')).toBeNull();
  });

  it.each(['Escape', 'Exit button'])(
    'does not look like an Alt tap to VS Code after opening read mode and closes with %s',
    async (how) => {
      renderAssistantMessageContent({
        parts: [textPart('text-1', 'A long final answer for read mode.\n'.repeat(12))],
        highlightFinalAnswer: true,
      });
      flushSolid();
      // VS Code focuses its menu bar when Alt is released and was the last key pressed.
      let lastPressed = '';
      let altTaps = 0;
      const handleKeydown = (event: KeyboardEvent) => (lastPressed = event.key);
      const handleKeyup = (event: KeyboardEvent) => {
        if (event.key === 'Alt' && lastPressed === 'Alt') altTaps++;
      };
      window.addEventListener('keydown', handleKeydown);
      window.addEventListener('keyup', handleKeyup);

      try {
        pressAlt();
        flushSolid();
        container?.querySelector<HTMLButtonElement>('.assistant-read-mode-toggle')!.click();
        flushSolid();
        const overlay = () => document.querySelector('.assistant-read-overlay');
        await vi.waitFor(() => expect(overlay()).not.toBeNull());

        releaseAlt();
        flushSolid();
        expect(altTaps).toBe(0);
        expect(container?.querySelector('.assistant-read-mode-toggle')).toBeNull();
        expect(overlay()).not.toBeNull();

        if (how === 'Escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        else document.querySelector<HTMLButtonElement>('.assistant-read-mode-close')!.click();
        flushSolid();
        await vi.waitFor(() => expect(overlay()).toBeNull());

        // A later Alt tap still belongs to VS Code.
        pressAlt();
        releaseAlt();
        expect(altTaps).toBe(1);
      } finally {
        window.removeEventListener('keydown', handleKeydown);
        window.removeEventListener('keyup', handleKeyup);
      }
    }
  );

  it('groups consecutive file edits into a single stack container', () => {
    setShowFileDiffs(true);
    flushSolid();
    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [fileEditPart('edit-1', 'src/one.ts'), fileEditPart('edit-2', 'src/two.ts')],
    });
    flushSolid();

    const stack = container?.querySelector('.assistant-file-edit-stack');

    expect(stack).toBeInstanceOf(HTMLDivElement);
    expect(stack?.querySelectorAll('.message-part-mock')).toHaveLength(2);
    expect(stack?.querySelector('.assistant-file-edit-pager')).toBeNull();
    const renderItem = container?.querySelector('[data-assistant-render-key]');
    expect(renderItem?.classList).toContain('assistant-flow-block-starts-bordered');
    expect(renderItem?.classList).toContain('assistant-flow-block-ends-bordered');
    expect(container?.querySelectorAll('[data-assistant-render-key]')).toHaveLength(1);
  });

  it.each([
    {
      inlineChanges: false,
      detailsShown: false,
      summaryCount: 1,
      pagerCount: 0,
      detailCount: 0,
      renderedPartCount: 2,
    },
    {
      inlineChanges: false,
      detailsShown: true,
      summaryCount: 1,
      pagerCount: 0,
      detailCount: 1,
      renderedPartCount: 3,
    },
    {
      inlineChanges: true,
      detailsShown: false,
      summaryCount: 1,
      pagerCount: 0,
      detailCount: 0,
      renderedPartCount: 2,
    },
    {
      inlineChanges: true,
      detailsShown: true,
      summaryCount: 1,
      pagerCount: 0,
      detailCount: 1,
      renderedPartCount: 3,
    },
  ])('renders inline=$inlineChanges details=$detailsShown', (expected) => {
    setShowFileDiffs(expected.inlineChanges);
    flushSolid();
    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [
        toolPart('read-1', 'read'),
        previewFileEditPart('edit-1', 'src/one.ts'),
        previewFileEditPart('edit-2', 'src/two.ts'),
      ],
    });
    flushSolid();

    if (expected.detailsShown) {
      container?.querySelector<HTMLButtonElement>('.assistant-activity-summary')?.click();
      flushSolid();
    }
    flushSolid();

    expect(container?.querySelectorAll('.assistant-activity-summary')).toHaveLength(
      expected.summaryCount
    );
    expect(container?.querySelectorAll('.assistant-file-edit-pager-dot')).toHaveLength(
      expected.pagerCount
    );
    expect(container?.querySelectorAll('.assistant-activity-detail')).toHaveLength(
      expected.detailCount
    );
    expect(container?.querySelectorAll('.message-part-mock')).toHaveLength(
      expected.renderedPartCount
    );
  });

  it('keeps every inline edit rendered in compact output', () => {
    setShowFileDiffs(true);
    flushSolid();
    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts: [
        previewFileEditPart('edit-1', 'src/one.ts'),
        previewFileEditPart('edit-2', 'src/two.ts'),
      ],
    });
    flushSolid();

    expect(container?.querySelector('.assistant-file-edit-pager')).toBeNull();
    expect(container?.querySelectorAll('.message-part-mock')).toHaveLength(2);
  });

  it.each(['subagent', 'question'] as const)(
    'renders every inline edit for %s output',
    (variant) => {
      setShowFileDiffs(true);
      flushSolid();
      const parts = [
        previewFileEditPart('edit-1', 'src/one.ts'),
        previewFileEditPart('edit-2', 'src/two.ts'),
      ];

      renderAssistantMessageContent({
        info: createAssistantMessage(variant === 'subagent' ? { mode: 'subagent' } : {}),
        parts,
        questionRequestForTool:
          variant === 'question'
            ? (part) => ({
                id: `question-${part.id}`,
                sessionID: 'session-1',
                questions: [],
                tool: { messageID: part.messageID, callID: part.callID },
              })
            : undefined,
      });
      flushSolid();

      expect(container?.querySelector('.assistant-file-edit-pager')).toBeNull();
      expect(container?.querySelectorAll('.message-part-mock')).toHaveLength(2);
    }
  );

  it('renders all compact inline edit tool calls without a pager', () => {
    setShowFileDiffs(true);
    flushSolid();
    const multiFilePart: ToolPart = {
      ...fileEditPart('edit-multi', 'src/one.ts'),
      tool: 'apply_patch',
      state: {
        ...completedToolState({}, 'Edited 2 files'),
        metadata: {
          files: [
            {
              type: 'update',
              relativePath: 'src/one.ts',
              before: 'one',
              after: 'one updated',
            },
            {
              type: 'update',
              relativePath: 'src/two.ts',
              before: 'two',
              after: 'two updated',
            },
          ],
        },
      },
    };
    const finalPart: ToolPart = {
      ...fileEditPart('edit-final', 'src/three.ts'),
      state: completedToolState(
        {
          filePath: 'src/three.ts',
          oldString: 'three',
          newString: 'three updated',
        },
        'Edited src/three.ts'
      ),
    };
    const parts = [multiFilePart, finalPart];

    renderAssistantMessageContent({
      info: createAssistantMessage({ time: { created: 0 } }),
      parts,
    });
    flushSolid();

    expect(container?.querySelector('.assistant-file-edit-pager')).toBeNull();
    expect(
      [...(container?.querySelectorAll<HTMLElement>('.message-part-mock') || [])].map(
        (element) => element.dataset.partId
      )
    ).toEqual(['edit-multi', 'edit-final']);
  });

  it('does not classify compact reads and searches containing edit words as file edits', () => {
    const readPart: ToolPart = {
      ...fileEditPart('read-edit-path', 'src/webview/lib/message-edit-state.ts'),
      tool: 'read',
      state: completedToolState(
        { filePath: 'src/webview/lib/message-edit-state.ts' },
        'src/webview/lib/message-edit-state.ts'
      ),
    };
    const grepPart: ToolPart = {
      ...fileEditPart('grep-edit-title', 'src/webview/components'),
      tool: 'grep',
      state: completedToolState(
        { path: 'src/webview/components', pattern: 'Editing message|editing-message' },
        'Editing message|editing-message'
      ),
    };

    renderAssistantMessageContent({ parts: [readPart, grepPart] });
    flushSolid();

    expect(container?.querySelector('.assistant-file-edit-stack')).toBeNull();
    expect(container?.querySelectorAll('.assistant-activity-group')).toHaveLength(1);
    expect(container?.querySelectorAll('[data-assistant-render-key]')).toHaveLength(1);
  });

  it('invalidates preview layout independently of file stack identity', () => {
    const compactPart = fileEditPart('edit-1', 'src/one.ts');
    const previewPart: ToolPart = {
      ...fileEditPart('edit-2', 'src/two.ts'),
      tool: 'edit',
      state: completedToolState(
        {
          filePath: 'src/two.ts',
          oldString: 'const value = 1;',
          newString: 'const value = 2;',
        },
        'Edited src/two.ts'
      ),
    };

    expect(getFileEditStackRenderKey([compactPart, previewPart])).toBe(
      getFileEditStackRenderKey([compactPart])
    );
    const messages = [{ info: { id: 'assistant-1' }, parts: [previewPart] }];
    expect(getInlinePreviewLayoutSignatures(messages, true)).not.toEqual(
      getInlinePreviewLayoutSignatures(messages, false)
    );
    const updated = {
      ...previewPart,
      state: completedToolState(
        { filePath: 'src/two.ts', oldString: 'before', newString: 'after\nmore lines' },
        'Edited'
      ),
    };
    expect(getFileEditStackRenderKey([updated])).toBe(getFileEditStackRenderKey([previewPart]));
    expect(
      getInlinePreviewLayoutSignatures([{ ...messages[0]!, parts: [updated] }], true)
    ).not.toEqual(getInlinePreviewLayoutSignatures(messages, true));
  });

  it('renders retry actions for assistant errors and disables them while loading', () => {
    const onRetry = vi.fn();
    setIsLoading(true);
    flushSolid();

    renderAssistantMessageContent({
      errorMessage: 'Request failed',
      onRetry,
    });
    flushSolid();

    const button = container?.querySelector<HTMLButtonElement>(
      '.assistant-message-flow-item-error-action'
    );

    expect(container?.textContent).toContain('Request failed');
    expect(button).toBeInstanceOf(HTMLButtonElement);
    expect(button?.disabled).toBe(true);

    button?.click();
    flushSolid();

    expect(onRetry).not.toHaveBeenCalled();

    setIsLoading(false);
    flushSolid();
    expect(button?.disabled).toBe(false);
    button?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps the active last assistant message fully rendered even when it has many parts', () => {
    renderAssistantMessageContent({
      parts: createManyTextParts(45),
      isLastAssistant: true,
    });
    flushSolid();

    expect(container?.querySelectorAll('[data-assistant-render-key]')).toHaveLength(45);
  });

  it('keeps completed responses fully rendered after they stop being last', () => {
    renderAssistantMessageContent({
      parts: createManyTextParts(45),
      isLastAssistant: false,
    });
    flushSolid();

    expect(container?.querySelectorAll('[data-assistant-render-key]')).toHaveLength(45);
  });

  it('keeps assistant parts fully rendered when the outer message list is virtualized', () => {
    renderAssistantMessageContent({
      parts: createManyTextParts(45),
      isLastAssistant: false,
      outerListVirtualized: true,
    });
    flushSolid();

    expect(container?.querySelectorAll('[data-assistant-render-key]')).toHaveLength(45);
  });
});
