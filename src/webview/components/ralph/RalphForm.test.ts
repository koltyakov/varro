import { flush as flushSolid } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { RalphForm, shouldDeletePreviousBlankSession } from './RalphForm';
import { ralphStore } from '../../lib/stores/ralph-store';
import { ralphRunner } from './ralph-runner';
import type { Agent, MessageEntry, Provider } from '../../types';
import type { EditorContext } from '../../../shared/protocol';
import type { RalphSelectedModel } from '../../../shared/ralph';

const openCodeMocks = vi.hoisted(() => ({
  deleteSession: vi.fn(),
  deleteSessionImmediately: vi.fn(),
  selectSession: vi.fn(),
}));

type RalphFormStateMock = {
  activeSessionId: string | null;
  selectedModel: RalphSelectedModel | null;
  selectedAgent: string | null;
  providers: Provider[];
  providerDefaults: Record<string, string>;
  pinnedModels: string[];
  allAgents: Agent[];
  messages: MessageEntry[];
  queuedMessages: Array<{ sessionId: string }>;
  sessionStatus: Record<string, { type?: string }>;
  desktopSessionPaneSide: 'left' | 'right';
  editorContext: Pick<EditorContext, 'workspacePath' | 'activeFile'>;
};

const stateMock = vi.hoisted((): RalphFormStateMock => ({
  activeSessionId: null,
  selectedModel: null,
  selectedAgent: null,
  providers: [],
  providerDefaults: {},
  pinnedModels: [],
  allAgents: [],
  messages: [],
  queuedMessages: [],
  sessionStatus: {},
  desktopSessionPaneSide: 'left',
  editorContext: {
    workspacePath: null,
    activeFile: null,
  },
}));

const clientMocks = vi.hoisted(() => ({
  create: vi.fn(),
  sendAsync: vi.fn(),
  pickWorkspaceFile: vi.fn(),
  readWorkspaceFile: vi.fn(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise RalphForm integration across client, state, and runner modules. */
vi.mock('../../lib/client', () => ({
  client: {
    session: {
      create: clientMocks.create,
      sendAsync: clientMocks.sendAsync,
    },
    varro: {
      pickWorkspaceFile: clientMocks.pickWorkspaceFile,
      readWorkspaceFile: clientMocks.readWorkspaceFile,
    },
  },
}));

vi.mock('../../lib/state', () => ({
  desktopSessionPaneSide: () => stateMock.desktopSessionPaneSide,
  getModelDisplayName: vi.fn(
    (_providerID: string, _modelID: string, fallbackName: string) => fallbackName
  ),
  getStoredVariantForModel: vi.fn(() => undefined),
  getProviderLimit: vi.fn(() => null),
  getVisibleProviders: vi.fn((providers: Provider[]) => providers),
  isModelPinned: vi.fn(() => false),
  isSessionAwaitingInput: vi.fn(() => false),
  setModelPinned: vi.fn(),
  setShowModels: vi.fn(),
  state: stateMock,
}));

vi.mock('../../hooks/useOpenCode', () => ({
  refreshProviderLimit: vi.fn(async () => {}),
  deleteSession: openCodeMocks.deleteSession,
  deleteSessionImmediately: openCodeMocks.deleteSessionImmediately,
  selectSession: openCodeMocks.selectSession,
}));

vi.mock('../../hooks/permission-rules', () => ({
  getSessionPermissionRulesForMode: vi.fn(() => []),
}));

vi.mock('./ralph-runner', () => ({
  ralphRunner: {
    start: vi.fn(),
  },
}));

vi.mock('../../../shared/ralph-prompts', () => ({
  buildAnchorMessage: vi.fn(() => 'anchor'),
  getDefaultPromptTemplate: vi.fn(() => 'template'),
}));

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

function mountView(view: Parameters<typeof render>[0]) {
  cleanup = render(view, container!);
  flushSolid();
}

async function flushMicrotasks(count = 4) {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

/**
 * `vi.waitFor` with a 1 ms poll instead of idling 50 ms per retry. The default poll advanced fake
 * clocks by 50 ms before each check, so under fake timers the clock still moves 50 ms past the point
 * where the condition held. Under real timers the next animation frame runs, or with `quiet` the
 * full 50 ms poll window passes, for absence, count and identity checks that a defect acting a
 * frame or a few timer ticks later must still fail. The condition is then checked again.
 */
async function waitFor<T>(
  callback: () => T | Promise<T>,
  options: { timeout?: number; quiet?: boolean } = {}
) {
  await vi.waitFor(callback, { timeout: options.timeout, interval: 1 });
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(50);
  else
    await new Promise<void>((resolve) => {
      // jsdom's frame timer can stall after a fake-timer test; never wait more than two frames.
      setTimeout(resolve, options.quiet ? 50 : 34);
      if (!options.quiet && !vi.isMockFunction(requestAnimationFrame))
        requestAnimationFrame(() => resolve());
    });
  flushSolid();
  return callback();
}

beforeEach(() => {
  vi.mocked(ralphRunner.start).mockReset();
  clientMocks.create.mockReset();
  clientMocks.sendAsync.mockReset();
  clientMocks.pickWorkspaceFile.mockReset();
  clientMocks.readWorkspaceFile.mockReset();
  openCodeMocks.deleteSession.mockReset();
  openCodeMocks.deleteSessionImmediately.mockReset();
  openCodeMocks.selectSession.mockReset();
  stateMock.activeSessionId = null;
  stateMock.selectedModel = null;
  stateMock.selectedAgent = null;
  stateMock.providers = [];
  stateMock.providerDefaults = {};
  stateMock.pinnedModels = [];
  stateMock.allAgents = [];
  stateMock.messages = [];
  stateMock.queuedMessages = [];
  stateMock.sessionStatus = {};
  stateMock.desktopSessionPaneSide = 'left';
  stateMock.editorContext.workspacePath = null;
  stateMock.editorContext.activeFile = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  ralphStore.setShowRalphForm(true);
  flushSolid();
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  ralphStore.setShowRalphForm(false);
  flushSolid();
  container?.remove();
  flushSolid();
  container = null;
  window.localStorage.clear();
  flushSolid();
});

describe('RalphForm', () => {
  it('is a labelled modal and moves focus to its first control', async () => {
    mountView(() => RalphForm());
    await flushMicrotasks();
    flushSolid();

    const dialog = document.body.querySelector<HTMLElement>('.ralph-form-card');
    const title = document.body.querySelector<HTMLElement>('.ralph-form-title');
    const closeButton = document.body.querySelector<HTMLButtonElement>('.ralph-form-close');

    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(title?.id).not.toBe('');
    expect(dialog?.getAttribute('aria-labelledby')).toBe(title?.id);
    expect(document.activeElement).toBe(closeButton);
  });

  it('keeps Tab inside the modal and restores focus when it closes', async () => {
    container!.tabIndex = -1;
    container!.focus();
    flushSolid();
    mountView(() => RalphForm());
    await flushMicrotasks();
    flushSolid();

    const dialog = document.body.querySelector<HTMLElement>('.ralph-form-card');
    const closeButton = document.body.querySelector<HTMLButtonElement>('.ralph-form-close');
    const startButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Start loop');
    expect(dialog).toBeInstanceOf(HTMLElement);
    expect(startButton).toBeInstanceOf(HTMLButtonElement);

    startButton?.focus();
    flushSolid();
    startButton?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    );
    flushSolid();

    expect(document.activeElement).toBe(closeButton);

    closeButton?.click();
    flushSolid();

    expect(document.body.querySelector('.ralph-form-overlay')).toBeNull();
    expect(document.activeElement).toBe(container);
  });

  it('makes the session UI inert until the modal closes', () => {
    container!.className = 'interactive-session';
    mountView(() => RalphForm());

    expect(container?.hasAttribute('inert')).toBe(true);

    document.body.querySelector<HTMLButtonElement>('.ralph-form-close')?.click();
    flushSolid();

    expect(container?.hasAttribute('inert')).toBe(false);
  });

  it('does not close when the backdrop is clicked', () => {
    mountView(() => RalphForm());

    const overlay = document.body.querySelector('.ralph-form-overlay');
    expect(overlay).toBeInstanceOf(HTMLDivElement);

    overlay?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(document.body.querySelector('.ralph-form-overlay')).toBeInstanceOf(HTMLDivElement);
    expect(ralphStore.showRalphForm()).toBe(true);
  });

  it('closes on Escape and restores focus to the opener', async () => {
    container!.tabIndex = -1;
    container!.focus();
    flushSolid();
    mountView(() => RalphForm());
    await flushMicrotasks();
    flushSolid();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    flushSolid();

    expect(document.body.querySelector('.ralph-form-overlay')).toBeNull();
    expect(ralphStore.showRalphForm()).toBe(false);
    expect(document.activeElement).toBe(container);
  });

  it('closes a nested picker before closing the modal and resets it for the next open', async () => {
    mountView(() => RalphForm());
    await flushMicrotasks();
    flushSolid();

    document.body
      .querySelector<HTMLButtonElement>('.ralph-form-card .model-picker-btn')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await waitFor(
      () => {
        expect(document.body.querySelector('.ralph-form-card .dropdown-menu')).not.toBeNull();
      },
      { quiet: true }
    );
    flushSolid();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    flushSolid();

    expect(document.body.querySelector('.ralph-form-overlay')).not.toBeNull();
    expect(document.body.querySelector('.ralph-form-card .dropdown-menu')).toBeNull();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    flushSolid();
    expect(document.body.querySelector('.ralph-form-overlay')).toBeNull();

    ralphStore.setShowRalphForm(true);
    flushSolid();
    await flushMicrotasks();
    flushSolid();
    expect(document.body.querySelector('.ralph-form-overlay')).not.toBeNull();
    expect(document.body.querySelector('.ralph-form-card .dropdown-menu')).toBeNull();
  });

  it('still closes from the explicit cancel button', () => {
    mountView(() => RalphForm());

    const cancelButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel'
    );
    expect(cancelButton).toBeInstanceOf(HTMLButtonElement);

    cancelButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(document.body.querySelector('.ralph-form-overlay')).toBeNull();
    expect(ralphStore.showRalphForm()).toBe(false);
  });

  it('does not start a full-permission run when closed during session creation', async () => {
    const creation = createDeferred<{ id: string }>();
    stateMock.activeSessionId = 'existing-session';
    stateMock.editorContext.activeFile = {
      path: '/repo/docs/RALPH.md',
      relativePath: 'docs/RALPH.md',
      language: 'markdown',
    };
    stateMock.editorContext.workspacePath = '/repo';
    clientMocks.create.mockReturnValue(creation.promise);
    openCodeMocks.deleteSessionImmediately
      .mockRejectedValueOnce(new Error('transient delete failure'))
      .mockResolvedValue(undefined);
    mountView(() => RalphForm());

    const startButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start loop'
    );
    startButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await waitFor(() => expect(clientMocks.create).toHaveBeenCalledTimes(1), { quiet: true });
    flushSolid();

    const cancelButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel'
    );
    cancelButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    creation.resolve({ id: 'orphaned-ralph-session' });
    flushSolid();

    await waitFor(
      () => {
        expect(openCodeMocks.deleteSessionImmediately).toHaveBeenCalledWith(
          'orphaned-ralph-session',
          {
            directory: '/repo',
          }
        );
      },
      { quiet: true }
    );
    flushSolid();
    expect(openCodeMocks.deleteSessionImmediately).toHaveBeenCalledTimes(2);
    expect(clientMocks.sendAsync).not.toHaveBeenCalled();
    expect(openCodeMocks.selectSession).not.toHaveBeenCalled();
    expect(openCodeMocks.deleteSession).not.toHaveBeenCalledWith('orphaned-ralph-session');
    expect(openCodeMocks.deleteSession).not.toHaveBeenCalledWith('existing-session');
    expect(ralphRunner.start).not.toHaveBeenCalled();
  });

  it('cleans up after a session selection that finishes after cancellation', async () => {
    const selection = createDeferred<void>();
    stateMock.editorContext.activeFile = {
      path: '/repo/docs/RALPH.md',
      relativePath: 'docs/RALPH.md',
      language: 'markdown',
    };
    stateMock.editorContext.workspacePath = '/repo';
    clientMocks.create.mockResolvedValue({ id: 'orphaned-ralph-session' });
    clientMocks.sendAsync.mockResolvedValue(undefined);
    openCodeMocks.selectSession.mockImplementation(async () => {
      await selection.promise;
      stateMock.activeSessionId = 'orphaned-ralph-session';
    });
    mountView(() => RalphForm());

    const startButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start loop'
    );
    startButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await waitFor(() => expect(openCodeMocks.selectSession).toHaveBeenCalledTimes(1), {
      quiet: true,
    });
    flushSolid();

    const cancelButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel'
    );
    cancelButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    selection.resolve();
    flushSolid();

    await waitFor(
      () =>
        expect(openCodeMocks.deleteSessionImmediately).toHaveBeenCalledWith(
          'orphaned-ralph-session',
          { directory: '/repo' }
        ),
      { quiet: true }
    );
    flushSolid();
    expect(ralphRunner.start).not.toHaveBeenCalled();
  });

  it('starts orphan cleanup immediately when canceled during anchor submission', async () => {
    const anchor = createDeferred<void>();
    stateMock.editorContext.activeFile = {
      path: '/repo/docs/RALPH.md',
      relativePath: 'docs/RALPH.md',
      language: 'markdown',
    };
    stateMock.editorContext.workspacePath = '/repo';
    clientMocks.create.mockResolvedValue({ id: 'orphaned-ralph-session' });
    clientMocks.sendAsync.mockReturnValue(anchor.promise);
    mountView(() => RalphForm());

    const startButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start loop'
    );
    startButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await waitFor(() => expect(clientMocks.sendAsync).toHaveBeenCalledTimes(1), { quiet: true });
    flushSolid();

    const cancelButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel'
    );
    cancelButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    await waitFor(
      () => {
        expect(openCodeMocks.deleteSessionImmediately).toHaveBeenCalledWith(
          'orphaned-ralph-session',
          { directory: '/repo' }
        );
      },
      { quiet: true }
    );
    flushSolid();
    anchor.resolve();
    flushSolid();
    await flushMicrotasks();
    flushSolid();
    expect(openCodeMocks.selectSession).not.toHaveBeenCalled();
    expect(ralphRunner.start).not.toHaveBeenCalled();
  });

  it('fills the plan path from the picker button', async () => {
    clientMocks.pickWorkspaceFile.mockResolvedValue({
      path: 'docs/RALPH.md',
      workspaceDirectory: '/repo-b',
    });
    mountView(() => RalphForm());

    const pickButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Pick file'
    );
    expect(pickButton).toBeInstanceOf(HTMLButtonElement);

    pickButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    const input = document.body.querySelector('input[type="text"]');
    expect(input).toBeInstanceOf(HTMLInputElement);
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    expect((input as HTMLInputElement | null)?.value).toBe('docs/RALPH.md');
    expect(clientMocks.pickWorkspaceFile).toHaveBeenCalledTimes(1);
  });

  it('starts in the workspace root returned with a multi-root plan selection', async () => {
    stateMock.editorContext.workspacePath = '/repo-a';
    clientMocks.pickWorkspaceFile.mockResolvedValue({
      path: 'docs/RALPH.md',
      workspaceDirectory: '/repo-b/',
    });
    clientMocks.create.mockResolvedValue({ id: 'ralph-session' });
    clientMocks.sendAsync.mockResolvedValue(undefined);
    mountView(() => RalphForm());

    const pickButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Pick file'
    );
    pickButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    stateMock.editorContext.workspacePath = '/repo-a-changed';
    const startButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start loop'
    );
    startButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(ralphRunner.start).toHaveBeenCalledWith(
      expect.objectContaining({
        planDocPath: 'docs/RALPH.md',
        workspaceDirectory: '/repo-b',
      })
    );
    expect(clientMocks.create).toHaveBeenCalledWith(expect.anything(), {
      directory: '/repo-b',
    });
    expect(openCodeMocks.selectSession).toHaveBeenCalledWith('ralph-session', {
      directory: '/repo-b',
    });
  });

  it('preselects the current context document when the form opens', () => {
    stateMock.editorContext.activeFile = {
      path: '/repo/RALPH.md',
      relativePath: 'RALPH.md',
      language: 'markdown',
    };

    mountView(() => RalphForm());

    const input = document.body.querySelector('input[type="text"]');
    expect(input).toBeInstanceOf(HTMLInputElement);
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    expect((input as HTMLInputElement | null)?.value).toBe('RALPH.md');
  });

  it('starts the loop with OpenCode default reasoning', async () => {
    stateMock.selectedModel = { providerID: 'openai', modelID: 'gpt-5.5' };
    stateMock.providers = [
      {
        id: 'openai',
        name: 'OpenAI',
        source: 'api',
        models: {
          'gpt-5.5': {
            id: 'gpt-5.5',
            name: 'GPT 5.5',
            capabilities: { toolcall: true },
            cost: { input: 0, output: 0 },
            variants: { low: {}, medium: {}, high: {} },
          },
        },
      },
    ];
    stateMock.editorContext.activeFile = {
      path: '/repo/docs/RALPH.md',
      relativePath: 'docs/RALPH.md',
      language: 'markdown',
    };
    stateMock.editorContext.workspacePath = '/repo/';
    clientMocks.create.mockResolvedValue({ id: 'ralph-session' });
    clientMocks.sendAsync.mockResolvedValue(undefined);
    mountView(() => RalphForm());

    const startButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start loop'
    );
    expect(startButton).toBeInstanceOf(HTMLButtonElement);

    startButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(ralphRunner.start).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDirectory: '/repo',
        model: { providerID: 'openai', modelID: 'gpt-5.5' },
      })
    );
    expect(clientMocks.create).toHaveBeenCalledWith(expect.anything(), { directory: '/repo' });
    expect(clientMocks.sendAsync).toHaveBeenCalledWith('ralph-session', expect.anything(), {
      directory: '/repo',
    });
  });

  it('allows the reasoning picker to extend beyond the scrolling form body', async () => {
    stateMock.selectedModel = { providerID: 'openai', modelID: 'gpt-5.5' };
    stateMock.providers = [
      {
        id: 'openai',
        name: 'OpenAI',
        source: 'api',
        models: {
          'gpt-5.5': {
            id: 'gpt-5.5',
            name: 'GPT 5.5',
            capabilities: { toolcall: true },
            cost: { input: 0, output: 0 },
            variants: { low: {}, medium: {}, high: {} },
          },
        },
      },
    ];
    mountView(() => RalphForm());

    document.body.querySelector<HTMLButtonElement>('[aria-label="Thinking level"]')?.click();
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(document.body.querySelector('.ralph-form-body-picker-open')).not.toBeNull();
    expect(document.body.querySelector('.variant-popover')).not.toBeNull();
  });

  it('does not start without an originating workspace directory', async () => {
    stateMock.editorContext.activeFile = {
      path: '/tmp/RALPH.md',
      relativePath: '/tmp/RALPH.md',
      language: 'markdown',
    };
    mountView(() => RalphForm());

    const startButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start loop'
    );
    startButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(document.body.textContent).toContain(
      'Open the plan from a workspace folder before starting Ralph'
    );
    expect(clientMocks.create).not.toHaveBeenCalled();
    expect(ralphRunner.start).not.toHaveBeenCalled();
  });

  it('prefills the provider default model when no model is selected', () => {
    stateMock.providers = [
      {
        id: 'github-copilot',
        name: 'GitHub Copilot',
        source: 'api',
        models: {
          'gpt-5.4': {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            capabilities: { toolcall: true },
            cost: { input: 1, output: 1 },
          },
          'gpt-5.4-mini': {
            id: 'gpt-5.4-mini',
            name: 'GPT-5.4 Mini',
            capabilities: { toolcall: true },
            cost: { input: 1, output: 1 },
          },
        },
      },
    ];
    stateMock.providerDefaults = { 'github-copilot': 'gpt-5.4-mini' };

    mountView(() => RalphForm());

    const modelButton = document.body.querySelector<HTMLButtonElement>('.model-picker-btn');
    expect(modelButton?.textContent).toContain('GPT-5.4 Mini');
  });

  it('uses a selection-only model popup in the Ralph form', async () => {
    stateMock.providers = [
      {
        id: 'openai',
        name: 'OpenAI',
        source: 'api',
        models: {
          'gpt-5.4': {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            capabilities: { toolcall: true },
            cost: { input: 1, output: 1 },
          },
        },
      },
    ];
    stateMock.selectedModel = { providerID: 'openai', modelID: 'gpt-5.4' };

    mountView(() => RalphForm());

    const modelButton = document.body.querySelector<HTMLButtonElement>('.model-picker-btn');
    modelButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(document.body.textContent).not.toContain('Manage models');
  });

  it('renders the model popup outside the scrolling form body', async () => {
    mountView(() => RalphForm());

    document.body.querySelector<HTMLButtonElement>('.ralph-form-card .model-picker-btn')?.click();
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    const anchor = document.body.querySelector('.ralph-form-card .model-picker-anchor');
    expect(anchor).not.toBeNull();
    expect(anchor?.closest('.ralph-form-body')).toBeNull();
    flushSolid();
    expect(anchor?.closest('.ralph-form-picker-portal')).not.toBeNull();
    flushSolid();
  });

  it('identifies a previously active blank session for cleanup', () => {
    expect(
      shouldDeletePreviousBlankSession(
        'draft-session',
        {
          messages: [],
          queuedMessages: [],
          sessionStatus: {},
        },
        false
      )
    ).toBe(true);
  });

  it('does not clean up the previous session when it has queued work', () => {
    expect(
      shouldDeletePreviousBlankSession(
        'draft-session',
        {
          messages: [],
          queuedMessages: [{ sessionId: 'draft-session' }],
          sessionStatus: {},
        },
        false
      )
    ).toBe(false);
  });
});
