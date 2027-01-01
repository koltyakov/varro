import { flush as flushSolid, reconcile } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { ProviderAuthMethod } from '../../shared/opencode-types';
import type { Provider } from '../types';
import { codexLoginWarningDismissal } from '../lib/codex-login-warning';
import {
  markProviderAuthFailure,
  providerRequiresReconnection,
  resetProviderConnectionState,
} from '../lib/provider-connection-state';
import { resetDefaultAppState, setState, state } from '../lib/state';
import { ProviderConnectionDialog } from './ProviderConnectionDialog';

type TestRuntimeValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | TestRuntimeObject
  | readonly TestRuntimeValue[];
interface TestRuntimeObject {
  readonly [key: string]: TestRuntimeValue;
  readonly type?: string;
  readonly id?: string | number;
  readonly message?: string;
}

type DialogProps = Parameters<typeof ProviderConnectionDialog>[0];

const clientMocks = vi.hoisted(() => ({
  authorizeProvider: vi.fn(),
  completeProviderAuth: vi.fn(),
  connectApiProvider: vi.fn(),
}));
const postMessageMock = vi.hoisted(() => vi.fn());
const openProviderSetupMock = vi.hoisted(() => vi.fn());

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise provider-dialog integration with bridge and client modules. */
vi.mock('../lib/bridge', () => ({ postMessage: postMessageMock }));
vi.mock('../lib/client', () => ({
  client: {
    config: {
      authorizeProvider: clientMocks.authorizeProvider,
      completeProviderAuth: clientMocks.completeProviderAuth,
      connectApiProvider: clientMocks.connectApiProvider,
    },
  },
}));
vi.mock('../lib/provider-setup', () => ({ openProviderSetup: openProviderSetupMock }));

/** OpenCode saved the login but still has to check it. */
const CLAUDE_LOGIN_SAVED = { url: '', method: 'complete', instructions: '', pendingCheck: true };

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;
let originalResizeObserver: typeof globalThis.ResizeObserver | undefined;
let originalClipboardDescriptor: PropertyDescriptor | undefined;

function applyState(setter: Parameters<typeof setState>[0]) {
  setState(setter);
  flushSolid();
}

function catalogProvider(id: string, name = id): Provider {
  return { id, name, source: 'api', models: {} };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderDialog(overrides: Partial<DialogProps> = {}) {
  const onClose = vi.fn();
  const props: DialogProps = {
    catalogProviders: [
      catalogProvider('anthropic', 'Anthropic'),
      catalogProvider('openai', 'OpenAI'),
    ],
    providerLoadError: '',
    isLoadingProviders: false,
    onClose,
    ...overrides,
  };
  cleanup = render(() => ProviderConnectionDialog(props), container!);
  flushSolid();
  return onClose;
}

function dialog() {
  return document.body.querySelector<HTMLElement>('.provider-connect-dialog');
}

function optionElements() {
  return Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('.provider-connect-option'));
}

function optionByName(name: string) {
  const match = optionElements().find(
    (option) => option.querySelector('.provider-connect-option-name')?.textContent === name
  );
  if (!match) throw new Error(`No provider option named ${name}`);
  return match;
}

function searchInput() {
  return dialog()!.querySelector<HTMLInputElement>('[aria-label="Search providers"]');
}

function methodButton(label: string) {
  return Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('.provider-connect-method')).find(
    (button) => button.textContent?.includes(label)
  );
}

function findButton(text: string) {
  return Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === text
  );
}

function primaryButton() {
  return dialog()!.querySelector<HTMLButtonElement>('.provider-connect-primary')!;
}

function alertText() {
  return dialog()!.querySelector('[role="alert"]')?.textContent ?? '';
}

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSolid();
}

function click(target: HTMLElement) {
  target.click();
  flushSolid();
}

function pressKey(element: HTMLElement, key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  return event;
}

async function flush(count = 6) {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
}

function chooseProvider(name: string) {
  click(optionByName(name));
}

function chooseMethod(label: string) {
  const button = methodButton(label);
  if (!button) throw new Error(`No auth method labelled ${label}`);
  click(button);
}

async function startApiFlow() {
  chooseProvider('OpenAI');
  chooseMethod('API key');
  const keyInput = dialog()!.querySelector<HTMLInputElement>('input[type="password"]');
  if (!keyInput) throw new Error('No API key input');
  return keyInput;
}

it('finishes an external credential connection without a key, browser handoff, or OAuth callback', async () => {
  applyState(
    storePath('providerAuthMethods', 'openai', [{ type: 'external', label: 'CLI credentials' }])
  );
  clientMocks.authorizeProvider.mockResolvedValue({
    url: '',
    method: 'complete',
    instructions: '',
  });
  const onClose = renderDialog();
  chooseProvider('OpenAI');
  chooseMethod('CLI credentials');
  expect(dialog()!.querySelector('input[type="password"]')).toBeNull();
  click(primaryButton());
  await flush();
  flushSolid();
  expect(clientMocks.authorizeProvider).toHaveBeenCalledWith(
    { providerID: 'openai', method: 0, inputs: {} },
    { signal: expect.any(AbortSignal) }
  );
  expect(clientMocks.completeProviderAuth).not.toHaveBeenCalled();
  expect(postMessageMock).toHaveBeenCalledWith({ type: 'providers/auth-changed' });
  expect(
    postMessageMock.mock.calls.some(([message]) => message.type === 'vscode/open-external')
  ).toBe(false);
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'keeps the Claude Code login open until OpenCode confirms it (auth methods loaded: %s)',
  async (methodsLoaded) => {
    if (methodsLoaded) {
      applyState(
        storePath('providerAuthMethods', 'claude-agent', [
          {
            type: 'external',
            label: 'Claude Code login (claude auth login)',
          },
        ])
      );
    }
    flushSolid();
    markProviderAuthFailure('claude-agent', 'message-1');
    flushSolid();
    const check = deferred<boolean>();
    clientMocks.authorizeProvider.mockResolvedValue(CLAUDE_LOGIN_SAVED);
    clientMocks.completeProviderAuth.mockReturnValue(check.promise);
    const onClose = renderDialog({
      catalogProviders: [catalogProvider('claude-agent', 'Claude Agent')],
      initialProviderID: 'claude-agent',
      lockProvider: true,
      reauthentication: true,
    });
    chooseMethod('Claude Code login');
    expect(dialog()?.textContent).toContain('Sign in with Claude Code');
    expect(dialog()?.querySelector('code')?.textContent).toBe('claude auth login');
    expect(findButton('Use terminal setup')).toBeUndefined();
    expect(dialog()?.querySelector('input[type="password"]')).toBeNull();
    expect(primaryButton().textContent).toBe("I've signed in");

    click(findButton('Run')!);
    expect(openProviderSetupMock).toHaveBeenCalledWith('claude-agent');
    expect(clientMocks.authorizeProvider).not.toHaveBeenCalled();
    expect(providerRequiresReconnection('claude-agent')).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    click(primaryButton());
    await flush();
    flushSolid();
    expect(clientMocks.authorizeProvider).toHaveBeenCalledWith(
      { providerID: 'claude-agent', method: 0, inputs: {}, reauthenticate: true },
      { signal: expect.any(AbortSignal) }
    );
    expect(clientMocks.completeProviderAuth).toHaveBeenCalledWith(
      { providerID: 'claude-agent', method: 0 },
      { signal: expect.any(AbortSignal) }
    );
    expect(clientMocks.connectApiProvider).not.toHaveBeenCalled();
    expect(dialog()?.querySelector('[role="status"]')?.textContent).toContain(
      'Checking your Claude Code login'
    );
    expect(primaryButton().textContent).toBe('Checking...');
    expect(primaryButton().disabled).toBe(true);
    expect(providerRequiresReconnection('claude-agent')).toBe(true);
    expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).not.toHaveBeenCalled();

    check.resolve(true);
    await flush();
    flushSolid();
    expect(providerRequiresReconnection('claude-agent')).toBe(false);
    expect(postMessageMock).toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(postMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'vscode/open-external' })
    );
    expect(onClose).toHaveBeenCalledOnce();
  }
);

it.each([true, false])(
  'shows why OpenCode rejected the Claude Code login and checks again (after a failed reply: %s)',
  async (failedReply) => {
    if (failedReply) markProviderAuthFailure('claude-agent', 'message-1');
    flushSolid();
    clientMocks.authorizeProvider.mockResolvedValue(CLAUDE_LOGIN_SAVED);
    clientMocks.completeProviderAuth.mockRejectedValueOnce(
      new Error('Claude Code is not logged in. Run `claude auth login` in a terminal.')
    );
    const onClose = renderDialog({
      catalogProviders: [catalogProvider('claude-agent', 'Claude Agent')],
      initialProviderID: 'claude-agent',
      lockProvider: true,
    });
    chooseMethod('Claude Code login');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(alertText()).toContain('Claude Code is not logged in');
    expect(alertText()).toContain('Run `claude auth login` in a terminal.');
    expect(dialog()?.querySelector('[role="status"]')).toBeNull();
    expect(providerRequiresReconnection('claude-agent')).toBe(failedReply);
    expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).not.toHaveBeenCalled();
    expect(findButton('Run')?.disabled).toBe(false);
    expect(primaryButton().textContent).toBe('Check again');
    expect(primaryButton().disabled).toBe(false);

    click(primaryButton());
    await flush();
    flushSolid();
    // The retry replaces the sign-in the rejected attempt saved instead of adding another.
    const attempt = { providerID: 'claude-agent', method: 0, inputs: {} };
    expect(clientMocks.authorizeProvider.mock.calls.map(([body]) => body)).toEqual([
      failedReply ? { ...attempt, reauthenticate: true } : attempt,
      { ...attempt, reauthenticate: true },
    ]);
    expect(providerRequiresReconnection('claude-agent')).toBe(false);
    expect(postMessageMock).toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).toHaveBeenCalledOnce();
  }
);

it('stops checking the Claude Code login when the user goes back', async () => {
  markProviderAuthFailure('claude-agent', 'message-1');
  flushSolid();
  const check = deferred<boolean>();
  clientMocks.authorizeProvider.mockResolvedValue(CLAUDE_LOGIN_SAVED);
  clientMocks.completeProviderAuth.mockReturnValue(check.promise);
  const onClose = renderDialog({
    catalogProviders: [catalogProvider('claude-agent', 'Claude Agent')],
    initialProviderID: 'claude-agent',
    lockProvider: true,
    reauthentication: true,
  });
  chooseMethod('Claude Code login');
  click(primaryButton());
  await flush();
  flushSolid();
  const options: { signal: AbortSignal } = clientMocks.completeProviderAuth.mock.calls[0]![1];
  expect(options.signal.aborted).toBe(false);

  click(findButton('Back to methods')!);
  expect(options.signal.aborted).toBe(true);
  check.resolve(true);
  await flush();
  flushSolid();
  expect(providerRequiresReconnection('claude-agent')).toBe(true);
  expect(onClose).not.toHaveBeenCalled();

  chooseMethod('Claude Code login');
  expect(dialog()?.querySelector('[role="status"]')).toBeNull();
  expect(primaryButton().textContent).toBe("I've signed in");
});

it('routes Claude Agent terminal fallback to Claude Code without prematurely completing reauthentication', () => {
  markProviderAuthFailure('claude-agent', 'message-1');
  flushSolid();
  const onClose = renderDialog({
    catalogProviders: [catalogProvider('claude-agent', 'Claude Agent')],
    initialProviderID: 'claude-agent',
    lockProvider: true,
    reauthentication: true,
  });
  click(findButton('Use terminal setup')!);
  expect(openProviderSetupMock).toHaveBeenCalledWith('claude-agent');
  expect(providerRequiresReconnection('claude-agent')).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
  expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  resetDefaultAppState();
  flushSolid();
  resetProviderConnectionState();
  flushSolid();
  originalResizeObserver = globalThis.ResizeObserver;
  originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver;
  postMessageMock.mockReset();
  openProviderSetupMock.mockReset();
  clientMocks.authorizeProvider.mockReset();
  clientMocks.completeProviderAuth.mockReset();
  clientMocks.connectApiProvider.mockReset();
  clientMocks.authorizeProvider.mockResolvedValue({
    url: 'https://auth.example.com/oauth',
    method: 'auto',
    instructions: 'Approve access in your browser',
  });
  clientMocks.completeProviderAuth.mockResolvedValue(true);
  clientMocks.connectApiProvider.mockResolvedValue(true);
  codexLoginWarningDismissal.reset();
  flushSolid();
  applyState(
    storePath('providerAuthMethods', {
      anthropic: [{ type: 'oauth', label: 'Claude subscription' }],
      openai: [{ type: 'api', label: 'API key' }],
    })
  );
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  Reflect.deleteProperty(window, '__initialWebviewState');
  container?.remove();
  flushSolid();
  container = null;
  resetDefaultAppState();
  flushSolid();
  resetProviderConnectionState();
  flushSolid();
  if (originalResizeObserver) globalThis.ResizeObserver = originalResizeObserver;
  else Reflect.deleteProperty(globalThis, 'ResizeObserver');
  flushSolid();
  if (originalClipboardDescriptor)
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
  else Reflect.deleteProperty(navigator, 'clipboard');
  flushSolid();
  vi.restoreAllMocks();
  flushSolid();
});

describe('ProviderConnectionDialog provider list', () => {
  it('renders sorted provider options with method counts', () => {
    renderDialog();

    expect(dialog()?.getAttribute('aria-labelledby')).toBe('provider-connect-title');
    expect(dialog()?.textContent).toContain('Connect provider');
    expect(dialog()?.textContent).toContain('Choose a provider to connect to OpenCode.');
    expect(optionElements().map((option) => option.textContent)).toEqual([
      expect.stringContaining('Anthropic'),
      expect.stringContaining('OpenAI'),
    ]);
    expect(optionByName('Anthropic').textContent).toContain('1 method');
    expect(optionByName('Anthropic').querySelector('.provider-connect-option-id')).toBeNull();
    expect(searchInput()?.getAttribute('aria-expanded')).toBe('true');
  });

  it('includes auth-plugin-only providers named from configured state or a formatted id', () => {
    applyState((draft) => {
      const current = draft['providerAuthMethods'];
      const incoming = {
        'auth-only': [{ type: 'oauth', label: 'Auth only login' }],
        'zendesk-chat': [{ type: 'oauth', label: 'Zendesk login' }],
      } satisfies typeof current;
      if (incoming === null || incoming === undefined || current === null || current === undefined)
        draft['providerAuthMethods'] = incoming;
      else reconcile(incoming)(current);
    });
    applyState(storePath('providers', [catalogProvider('zendesk-chat', 'Zendesk Support')]));

    renderDialog({ catalogProviders: [] });

    expect(
      optionElements().map(
        (option) => option.querySelector('.provider-connect-option-name')?.textContent
      )
    ).toEqual(['Auth Only', 'Zendesk Support']);
  });

  it('shows a skeleton instead of the picker while providers load', () => {
    renderDialog({ isLoadingProviders: true });

    expect(dialog()?.querySelector('.provider-connect-skeleton')).toBeInstanceOf(HTMLElement);
    expect(searchInput()).toBeNull();
    expect(optionElements()).toHaveLength(0);
  });

  it('surfaces catalog load errors next to the auth-plugin fallbacks', () => {
    renderDialog({
      catalogProviders: [],
      providerLoadError: 'Catalog request failed (503)',
    });

    expect(alertText()).toContain('Could not load the full provider catalog');
    expect(alertText()).toContain('Catalog request failed (503)');
    expect(optionByName('Openai')).toBeInstanceOf(HTMLButtonElement);
  });

  it('does not describe an unfiltered empty list as a search miss', () => {
    // Replace rather than merge, so no auth-plugin fallback providers remain.
    applyState((draft) => {
      draft.providerAuthMethods = {};
    });
    applyState(storePath('providers', []));

    renderDialog({ catalogProviders: [] });

    expect(optionElements()).toHaveLength(0);
    expect(dialog()?.textContent).toContain('No providers available.');
    expect(dialog()?.textContent).not.toContain('No matching providers.');
  });

  it('filters providers by name or id and reports empty results', () => {
    renderDialog({
      catalogProviders: [
        catalogProvider('anthropic', 'Anthropic'),
        catalogProvider('custom-cloud', 'Custom Cloud'),
        catalogProvider('openai', 'OpenAI'),
      ],
    });

    type(searchInput()!, 'custom');

    expect(optionElements()).toHaveLength(1);
    expect(
      optionByName('Custom Cloud').querySelector('.provider-connect-option-id')?.textContent
    ).toBe('custom-cloud');

    type(searchInput()!, 'no-such-provider');

    expect(optionElements()).toHaveLength(0);
    expect(dialog()?.textContent).toContain('No matching providers.');
  });

  it('moves the active option with arrow keys and selects it with Enter', () => {
    renderDialog();

    const search = searchInput()!;
    expect(search.getAttribute('aria-activedescendant')).toBe('provider-connect-option-0');

    pressKey(search, 'ArrowDown');
    flushSolid();
    expect(search.getAttribute('aria-activedescendant')).toBe('provider-connect-option-1');

    pressKey(search, 'ArrowUp');
    flushSolid();
    expect(search.getAttribute('aria-activedescendant')).toBe('provider-connect-option-0');

    pressKey(search, 'ArrowDown');
    flushSolid();
    const enter = pressKey(search, 'Enter');
    flushSolid();

    expect(enter.defaultPrevented).toBe(true);
    expect(searchInput()).toBeNull();
    expect(dialog()?.querySelector('.provider-connect-subtitle')?.textContent).toBe('OpenAI');
  });
});

describe('ProviderConnectionDialog method selection', () => {
  const openaiMethods: ProviderAuthMethod[] = [
    { id: 'key', type: 'api', label: 'API key' },
    { id: 'chatgpt-token-sharing', type: 'oauth', label: 'Sign in with ChatGPT' },
    { id: 'chatgpt-headless', type: 'oauth', label: 'Codex device code (legacy)' },
    { id: 'chatgpt-browser', type: 'oauth', label: 'Codex browser (legacy)' },
  ];

  it.each([true, false])(
    'preselects Codex browser from a warning without starting OAuth (IDs: %s)',
    async (withIDs) => {
      applyState(
        storePath(
          'providerAuthMethods',
          'openai',
          openaiMethods.map(({ id, ...method }) => (withIDs ? { id, ...method } : method))
        )
      );
      renderDialog({
        initialProviderID: 'openai',
        initialMethodID: 'chatgpt-browser',
        lockProvider: true,
      });
      expect(dialog()!.querySelector('.provider-connect-form')).not.toBeNull();
      expect(clientMocks.authorizeProvider).not.toHaveBeenCalled();
      click(primaryButton());
      await flush();
      flushSolid();
      expect(clientMocks.authorizeProvider).toHaveBeenCalledWith(
        { providerID: 'openai', method: 3, inputs: {} },
        { signal: expect.any(AbortSignal) }
      );
    }
  );

  it('leaves method selection open if Codex browser is unavailable', () => {
    applyState(storePath('providerAuthMethods', 'openai', [openaiMethods[1]!]));
    renderDialog({
      initialProviderID: 'openai',
      initialMethodID: 'chatgpt-browser',
      lockProvider: true,
    });
    expect(methodButton('ChatGPT token sharing')).toBeInstanceOf(HTMLButtonElement);
    expect(clientMocks.authorizeProvider).not.toHaveBeenCalled();
  });

  it('clears the saved notice dismissal only after successful OpenAI authentication', async () => {
    codexLoginWarningDismissal.dismiss('connection');
    renderDialog({ initialProviderID: 'openai' });
    chooseMethod('API key');
    const input = dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!;
    type(input, 'test-key');
    expect(codexLoginWarningDismissal.read()?.dismissed).toBe(true);
    click(primaryButton());
    await flush();
    flushSolid();
    expect(codexLoginWarningDismissal.read()).toBeNull();
  });

  it('retains the saved notice dismissal when authentication fails or is cancelled', async () => {
    codexLoginWarningDismissal.dismiss('connection');
    clientMocks.authorizeProvider.mockRejectedValue(new Error('Authentication failed'));
    applyState(storePath('providerAuthMethods', 'openai', openaiMethods));
    renderDialog({
      initialProviderID: 'openai',
      initialMethodID: 'chatgpt-browser',
      lockProvider: true,
    });
    click(primaryButton());
    await flush();
    flushSolid();
    expect(codexLoginWarningDismissal.read()?.dismissed).toBe(true);
    click(findButton('Back to methods')!);
    click(dialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!);
    expect(codexLoginWarningDismissal.read()?.dismissed).toBe(true);
  });

  it.each([true, false])(
    'recommends Codex browser and explains OpenAI methods without changing the catalog (IDs supplied: %s)',
    (withIDs) => {
      const methods = openaiMethods.map(({ id, ...method }) =>
        withIDs ? { id, ...method } : method
      );
      applyState(storePath('providerAuthMethods', 'openai', methods));
      renderDialog({ initialProviderID: 'openai' });

      const buttons = Array.from(dialog()!.querySelectorAll('.provider-connect-method'));
      expect(
        buttons.map(
          (button) => button.querySelector('.provider-connect-method-heading > span')?.textContent
        )
      ).toEqual([
        'ChatGPT via Codex',
        'ChatGPT via Codex device code',
        'ChatGPT token sharing',
        'OpenAI API key',
      ]);
      expect(buttons[0]?.textContent).toContain('Recommended');
      expect(
        buttons.map((button) => {
          const description = button.querySelector('.provider-connect-method-description');
          expect(description?.getAttribute('title')).toBe(description?.textContent);
          return description?.textContent;
        })
      ).toEqual([
        'Usage limits and reset credits when available.',
        'Sign in using a device code.',
        'View usage limits in ChatGPT settings.',
        'Uses separate API billing.',
      ]);
      expect(dialog()!.querySelectorAll('.provider-connect-method-recommendation')).toHaveLength(1);
      expect(dialog()!.textContent).not.toContain('(legacy)');
      expect(state.providerAuthMethods.openai).toEqual(methods);
    }
  );

  it.each([
    ['ChatGPT via Codex', 3],
    ['ChatGPT via Codex device code', 2],
    ['ChatGPT token sharing', 1],
  ] as const)('keeps the original auth index for %s after reordering', async (label, index) => {
    applyState(storePath('providerAuthMethods', 'openai', openaiMethods));
    renderDialog({ initialProviderID: 'openai', lockProvider: true, reauthentication: true });
    chooseMethod(label);
    click(primaryButton());
    await flush();
    flushSolid();

    expect(clientMocks.authorizeProvider).toHaveBeenCalledWith(
      { providerID: 'openai', method: index, inputs: {} },
      { signal: expect.any(AbortSignal) }
    );
    expect(clientMocks.completeProviderAuth).toHaveBeenCalledWith(
      { providerID: 'openai', method: index, attemptID: undefined },
      { signal: expect.any(AbortSignal) }
    );
    expect(state.providerAuthMethods.openai).toEqual(openaiMethods);
  });

  it('replaces the saved sign-in only after it failed', async () => {
    applyState(storePath('providerAuthMethods', 'openai', openaiMethods));
    markProviderAuthFailure('openai', 'message-1');
    flushSolid();
    renderDialog({ initialProviderID: 'openai', lockProvider: true, reauthentication: true });
    chooseMethod('ChatGPT via Codex');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(clientMocks.authorizeProvider).toHaveBeenCalledWith(
      { providerID: 'openai', method: 3, inputs: {}, reauthenticate: true },
      { signal: expect.any(AbortSignal) }
    );
  });

  it('uses stable OpenAI IDs even if upstream changes the labels', () => {
    applyState(
      storePath('providerAuthMethods', 'openai', [
        { id: 'chatgpt-token-sharing', type: 'oauth', label: 'New sharing label' },
        { id: 'chatgpt-browser', type: 'oauth', label: 'New browser label' },
      ])
    );
    renderDialog({ initialProviderID: 'openai' });

    expect(methodButton('ChatGPT via Codex')?.textContent).toContain('Recommended');
    expect(methodButton('ChatGPT token sharing')).toBeInstanceOf(HTMLButtonElement);
  });

  it('leaves unknown OpenAI OAuth methods unchanged and does not recommend a missing browser method', () => {
    applyState(
      storePath('providerAuthMethods', 'openai', [
        { id: 'custom-login', type: 'oauth', label: 'Codex browser (legacy)' },
        openaiMethods[1]!,
      ])
    );
    renderDialog({ initialProviderID: 'openai' });

    expect(methodButton('Codex browser (legacy)')).toBeInstanceOf(HTMLButtonElement);
    expect(dialog()!.querySelector('.provider-connect-method-recommendation')).toBeNull();
  });

  it('does not relabel or reorder other providers', () => {
    applyState(storePath('providerAuthMethods', 'anthropic', openaiMethods));
    renderDialog({ initialProviderID: 'anthropic' });

    expect(
      Array.from(dialog()!.querySelectorAll('.provider-connect-method-heading > span')).map(
        (label) => label.textContent
      )
    ).toEqual(openaiMethods.map((method) => method.label));
    expect(dialog()!.querySelector('.provider-connect-method-recommendation')).toBeNull();
  });

  it('preselects a trimmed initial provider id', () => {
    renderDialog({ initialProviderID: ' openai ' });

    expect(searchInput()).toBeNull();
    expect(dialog()?.querySelector('.provider-connect-subtitle')?.textContent).toBe('OpenAI');
    expect(methodButton('API key')).toBeInstanceOf(HTMLButtonElement);
  });

  it('ignores initial provider ids that are not offered', () => {
    renderDialog({ initialProviderID: 'unknown-provider' });

    expect(searchInput()).toBeInstanceOf(HTMLInputElement);
  });

  it('locks onto the initial provider for re-authentication', () => {
    renderDialog({
      initialProviderID: 'anthropic',
      lockProvider: true,
      reauthentication: true,
    });

    expect(dialog()?.textContent).toContain('Re-authenticate provider');
    expect(dialog()?.querySelector('.provider-connect-subtitle')?.textContent).toBe('Anthropic');
    expect(findButton('Back to providers')).toBeUndefined();
    expect(methodButton('Claude subscription')).toBeInstanceOf(HTMLButtonElement);
  });

  it('lists each auth method with its label and type, then opens the OAuth handoff', () => {
    applyState(
      storePath('providerAuthMethods', {
        openai: [
          { type: 'oauth', label: 'ChatGPT subscription' },
          { type: 'api', label: 'API key' },
        ],
      })
    );
    renderDialog();

    chooseProvider('OpenAI');

    expect(dialog()?.textContent).toContain('Choose how you want to authenticate.');
    const methods = Array.from(dialog()!.querySelectorAll('.provider-connect-method'));
    expect(methods[0]?.textContent).toContain('ChatGPT subscription');
    expect(methods[0]?.textContent).toContain('OAuth');
    expect(methods[1]?.textContent).toContain('API key');
    expect(findButton('Back to providers')).toBeInstanceOf(HTMLButtonElement);

    chooseMethod('ChatGPT subscription');

    expect(dialog()?.textContent).toContain('Continue with OpenAI');
    expect(dialog()?.textContent).toContain('OpenCode will guide you through authorization');
    expect(primaryButton().textContent).toBe('Continue');
  });

  it('falls back to a generic API key method for catalog providers without plugins', () => {
    renderDialog({
      catalogProviders: [catalogProvider('grok', 'Grok')],
    });

    chooseProvider('Grok');

    expect(methodButton('API key')).toBeInstanceOf(HTMLButtonElement);
  });

  it('directs providers without embedded methods to terminal setup', () => {
    applyState(storePath('providerAuthMethods', { 'legacy-idp': [] }));
    renderDialog({ catalogProviders: [catalogProvider('legacy-idp', 'Legacy')] });

    chooseProvider('Legacy');

    expect(dialog()?.textContent).toContain(
      'This provider has no embedded authentication methods. Use terminal setup instead.'
    );
    expect(findButton('Use terminal setup')).toBeInstanceOf(HTMLButtonElement);
  });

  it('omits terminal actions the host cannot perform', () => {
    Object.assign(window, { __initialWebviewState: { hostCapabilities: { terminals: false } } });
    applyState(storePath('providerAuthMethods', { 'legacy-idp': [] }));
    renderDialog({
      catalogProviders: [
        catalogProvider('legacy-idp', 'Legacy'),
        catalogProvider('claude-agent', 'Claude Agent'),
      ],
    });

    chooseProvider('Legacy');
    expect(dialog()?.textContent).toContain('Run opencode auth login in a terminal instead.');
    expect(findButton('Use terminal setup')).toBeUndefined();

    click(findButton('Back to providers')!);
    chooseProvider('Claude Agent');
    chooseMethod('Claude Code login');
    expect(dialog()?.querySelector('code')?.textContent).toBe('claude auth login');
    expect(findButton('Run')).toBeUndefined();
    expect(primaryButton().textContent).toBe("I've signed in");
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    click(
      dialog()!.querySelector<HTMLButtonElement>('[aria-label="Copy command: claude auth login"]')!
    );
    expect(writeText).toHaveBeenCalledExactlyOnceWith('claude auth login');
    click(findButton('Back to methods')!);
    expect(methodButton('Claude Code login')).toBeInstanceOf(HTMLButtonElement);
  });

  it('returns to the provider list from the methods step', () => {
    renderDialog();

    chooseProvider('OpenAI');
    expect(findButton('Back to providers')).toBeInstanceOf(HTMLButtonElement);
    click(findButton('Back to providers')!);

    expect(searchInput()).toBeInstanceOf(HTMLInputElement);
    expect(dialog()?.querySelector('.provider-connect-method')).toBeNull();
  });
});

describe('ProviderConnectionDialog API key flow', () => {
  it('keeps Connect disabled until a non-blank API key is entered', async () => {
    renderDialog();
    const keyInput = await startApiFlow();
    flushSolid();

    expect(primaryButton().textContent).toBe('Connect');
    expect(primaryButton().disabled).toBe(true);

    type(keyInput, '   ');

    expect(primaryButton().disabled).toBe(true);

    type(keyInput, 'sk-test');

    expect(primaryButton().disabled).toBe(false);
  });

  it('connects with the trimmed key, reports the auth change, and clears failure notices', async () => {
    markProviderAuthFailure('openai', 'message-1');
    flushSolid();
    expect(providerRequiresReconnection('openai')).toBe(true);
    const onClose = renderDialog();
    const keyInput = await startApiFlow();
    flushSolid();

    type(keyInput, '  sk-test  ');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(clientMocks.connectApiProvider).toHaveBeenCalledWith(
      { providerID: 'openai', key: 'sk-test', metadata: {}, reauthenticate: true },
      { signal: expect.any(AbortSignal) }
    );
    expect(postMessageMock).toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(providerRequiresReconnection('openai')).toBe(false);
  });

  it('posts providers/auth-changed when reconnecting a locked provider', async () => {
    const onClose = renderDialog({
      initialProviderID: 'openai',
      lockProvider: true,
      reauthentication: true,
    });
    chooseMethod('API key');
    const keyInput = dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!;

    type(keyInput, 'sk-again');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(postMessageMock).toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the failure and stays open when connecting is rejected', async () => {
    clientMocks.connectApiProvider.mockRejectedValue(new Error('Invalid API key'));
    const onClose = renderDialog();
    const keyInput = await startApiFlow();
    flushSolid();

    type(keyInput, 'sk-bad');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(alertText()).toContain('Invalid API key');
    expect(onClose).not.toHaveBeenCalled();
    expect(primaryButton().disabled).toBe(false);
    expect(primaryButton().textContent).toBe('Connect');
  });

  it('keeps auth failures visible when saving credentials returns false', async () => {
    markProviderAuthFailure('openai', 'message-1');
    flushSolid();
    clientMocks.connectApiProvider.mockResolvedValue(false);
    const onClose = renderDialog();
    const keyInput = await startApiFlow();
    flushSolid();

    type(keyInput, 'sk-test');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(alertText()).toContain('Provider credentials were not saved');
    expect(providerRequiresReconnection('openai')).toBe(true);
    expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores a successful credential save after the dialog is cancelled', async () => {
    markProviderAuthFailure('openai', 'message-1');
    flushSolid();
    const completion = deferred<boolean>();
    clientMocks.connectApiProvider.mockImplementation(() => completion.promise);
    const onClose = renderDialog();
    const keyInput = await startApiFlow();
    flushSolid();

    type(keyInput, 'sk-test');
    click(primaryButton());
    await flush();
    flushSolid();
    click(dialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!);
    completion.resolve(true);
    flushSolid();
    await flush();
    flushSolid();

    expect(providerRequiresReconnection('openai')).toBe(true);
    expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps a replacement connection busy when the cancelled request settles', async () => {
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    clientMocks.connectApiProvider
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const onClose = renderDialog();
    type(await startApiFlow(), 'first-key');
    click(primaryButton());
    click(findButton('Back to methods')!);
    chooseMethod('API key');
    const keyInput = dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!;
    type(keyInput, 'second-key');
    click(primaryButton());

    first.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(primaryButton().disabled).toBe(true);
    expect(keyInput.disabled).toBe(true);
    expect(primaryButton().textContent).toBe('Connecting...');
    expect(onClose).not.toHaveBeenCalled();

    second.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores duplicate form submissions while saving credentials', async () => {
    const completion = deferred<boolean>();
    clientMocks.connectApiProvider.mockReturnValue(completion.promise);
    renderDialog();
    type(await startApiFlow(), 'test-key');
    click(primaryButton());
    dialog()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(clientMocks.connectApiProvider).toHaveBeenCalledTimes(1);
    completion.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
  });

  it('cancels credential saving on unmount and ignores its late result', async () => {
    const completion = deferred<boolean>();
    let signal: AbortSignal | undefined;
    clientMocks.connectApiProvider.mockImplementation(
      (_body: TestRuntimeValue, options: { signal: AbortSignal }) => {
        signal = options.signal;
        return completion.promise;
      }
    );
    const onClose = renderDialog();
    type(await startApiFlow(), 'test-key');
    click(primaryButton());
    cleanup!();
    cleanup = undefined;
    expect(signal?.aborted).toBe(true);
    completion.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(onClose).not.toHaveBeenCalled();
    expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
  });

  it('disables inputs and shows Connecting while the request is pending', async () => {
    const completion = deferred<boolean>();
    clientMocks.connectApiProvider.mockImplementation(() => completion.promise);
    const onClose = renderDialog();
    const keyInput = await startApiFlow();
    flushSolid();

    type(keyInput, 'sk-slow');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(primaryButton().textContent).toBe('Connecting...');
    expect(primaryButton().disabled).toBe(true);
    expect(keyInput.disabled).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    completion.resolve(true);
    flushSolid();
    await flush();
    flushSolid();

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sends visible text prompt inputs as trimmed metadata', async () => {
    applyState(
      storePath('providerAuthMethods', {
        openai: [
          {
            type: 'api',
            label: 'Azure OpenAI',
            prompts: [
              {
                type: 'text',
                key: 'resourceName',
                message: 'Resource name',
                placeholder: 'my-org',
              },
            ],
          },
        ],
      })
    );
    renderDialog();
    chooseProvider('OpenAI');
    chooseMethod('Azure OpenAI');

    const promptInput = dialog()!.querySelectorAll<HTMLInputElement>('.provider-connect-input')[0]!;
    expect(promptInput.getAttribute('placeholder')).toBe('my-org');
    const keyInput = dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!;

    type(keyInput, 'sk-azure');
    expect(primaryButton().disabled).toBe(true);

    type(promptInput, ' my-org ');
    expect(primaryButton().disabled).toBe(false);

    click(primaryButton());
    await flush();
    flushSolid();

    expect(clientMocks.connectApiProvider).toHaveBeenCalledWith(
      {
        providerID: 'openai',
        key: 'sk-azure',
        metadata: { resourceName: 'my-org' },
      },
      { signal: expect.any(AbortSignal) }
    );
  });

  it('initializes prompt defaults, reveals dependent fields, and preserves edits', async () => {
    applyState(
      storePath('providerAuthMethods', {
        openai: [
          {
            type: 'api',
            label: 'Configured key',
            prompts: [
              {
                type: 'select',
                key: 'enabled',
                message: 'Enabled',
                default: 'false',
                options: [
                  { value: 'true', label: 'Yes' },
                  { value: 'false', label: 'No' },
                ],
              },
              {
                type: 'text',
                key: 'count',
                message: 'Count',
                default: '0',
                when: { key: 'enabled', op: 'eq', value: 'false' },
              },
            ],
          },
        ],
      })
    );
    renderDialog();
    chooseProvider('OpenAI');
    chooseMethod('Configured key');
    expect(dialog()!.querySelector('.provider-connect-select-trigger')?.textContent).toContain(
      'No'
    );
    const count = dialog()!.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(count.value).toBe('0');
    type(count, '2');
    type(dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!, 'key');
    expect(primaryButton().disabled).toBe(false);
    click(primaryButton());
    await flush();
    flushSolid();
    expect(clientMocks.connectApiProvider).toHaveBeenCalledWith(
      {
        providerID: 'openai',
        key: 'key',
        metadata: { enabled: 'false', count: '2' },
      },
      { signal: expect.any(AbortSignal) }
    );
  });

  it('renders select prompts as a listbox and reveals conditional prompts', async () => {
    applyState(
      storePath('providerAuthMethods', {
        gitlab: [
          {
            type: 'api',
            label: 'Self-hosted GitLab',
            prompts: [
              {
                type: 'select',
                key: 'deployment',
                message: 'Select GitLab deployment type',
                options: [
                  { label: 'GitLab.com', value: 'cloud', hint: 'Hosted by GitLab' },
                  { label: 'Self-managed', value: 'self-managed' },
                ],
              },
              {
                type: 'text',
                key: 'baseUrl',
                message: 'GitLab URL',
                placeholder: 'https://git.example.com',
                when: { key: 'deployment', op: 'eq', value: 'self-managed' },
              },
            ],
          },
        ],
      })
    );
    renderDialog({ catalogProviders: [catalogProvider('gitlab', 'GitLab')] });
    chooseProvider('GitLab');
    chooseMethod('Self-hosted GitLab');

    expect(dialog()?.querySelector('select')).toBeNull();
    const trigger = dialog()!.querySelector<HTMLButtonElement>('.provider-connect-select-trigger')!;
    expect(trigger.textContent).toContain('Select an option');
    expect(dialog()?.textContent).not.toContain('GitLab URL');

    click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(dialog()?.querySelector('.provider-connect-body')?.classList).toContain(
      'has-open-select'
    );
    expect(dialog()?.textContent).toContain('Hosted by GitLab');

    const selfManaged = Array.from(
      dialog()!.querySelectorAll<HTMLButtonElement>('.provider-connect-select-option')
    ).find((option) => option.textContent?.trim() === 'Self-managed')!;
    click(selfManaged);

    expect(trigger.textContent).toContain('Self-managed');
    expect(dialog()?.querySelector('.provider-connect-body')?.classList).not.toContain(
      'has-open-select'
    );

    const baseUrlInput = dialog()!.querySelector<HTMLInputElement>(
      '.provider-connect-input[placeholder="https://git.example.com"]'
    );
    expect(baseUrlInput).toBeInstanceOf(HTMLInputElement);

    type(baseUrlInput!, 'https://git.example.com');
    const keyInput = dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!;
    type(keyInput, 'glpat-token');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(clientMocks.connectApiProvider).toHaveBeenCalledWith(
      {
        providerID: 'gitlab',
        key: 'glpat-token',
        metadata: { deployment: 'self-managed', baseUrl: 'https://git.example.com' },
      },
      { signal: expect.any(AbortSignal) }
    );
  });

  it.each(['api', 'oauth'] as const)(
    'uses active hidden defaults to reveal required %s fields without rendering hidden controls',
    async (authType) => {
      applyState(
        storePath('providerAuthMethods', {
          openai: [
            {
              type: authType,
              label: 'Enterprise',
              prompts: [
                {
                  key: 'deployment',
                  type: 'select',
                  message: 'Deployment',
                  default: 'enterprise',
                  options: [
                    { value: 'enterprise', label: 'Enterprise' },
                    { value: 'public', label: 'Public' },
                  ],
                },
                {
                  key: 'enterprise',
                  type: 'text',
                  message: 'Hidden flag',
                  hidden: true,
                  default: 'true',
                  when: { key: 'deployment', op: 'eq', value: 'enterprise' },
                },
                {
                  key: 'organization',
                  type: 'text',
                  message: 'Organization',
                  required: true,
                  when: { key: 'enterprise', op: 'eq', value: 'true' },
                },
              ],
            },
          ],
        })
      );
      renderDialog();
      chooseProvider('OpenAI');
      chooseMethod('Enterprise');
      expect(dialog()?.textContent).toContain('Organization');
      expect(dialog()?.textContent).not.toContain('Hidden flag');
      expect(primaryButton().disabled).toBe(true);
      const select = dialog()!.querySelector<HTMLButtonElement>(
        '.provider-connect-select-trigger'
      )!;
      click(select);
      click(findButton('Public')!);
      expect(dialog()?.textContent).not.toContain('Organization');
      click(select);
      click(findButton('Enterprise')!);
      type(dialog()!.querySelector<HTMLInputElement>('input[type="text"]')!, 'acme');
      if (authType === 'api')
        type(dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!, 'key');
      click(primaryButton());
      await flush();
      flushSolid();
      const answers = { deployment: 'enterprise', organization: 'acme' };
      expect(
        authType === 'api' ? clientMocks.connectApiProvider : clientMocks.authorizeProvider
      ).toHaveBeenCalledWith(
        authType === 'api'
          ? { providerID: 'openai', key: 'key', metadata: answers }
          : { providerID: 'openai', method: 0, inputs: answers },
        { signal: expect.any(AbortSignal) }
      );
    }
  );
});

describe('ProviderConnectionDialog OAuth flow', () => {
  async function startPasteFlow(automatic: Promise<boolean>) {
    clientMocks.authorizeProvider.mockResolvedValue({
      url: 'https://auth.example.com/oauth',
      method: 'auto',
      instructions: 'Sign in',
      attemptID: 'attempt-paste',
      paste: true,
    });
    clientMocks.completeProviderAuth.mockReturnValueOnce(automatic);
    const onClose = renderDialog();
    chooseProvider('Anthropic');
    chooseMethod('Claude subscription');
    primaryButton().click();
    await flush();
    return onClose;
  }

  function redirectInput() {
    return dialog()!.querySelector<HTMLInputElement>(
      '[aria-describedby="provider-connect-redirect-help"]'
    )!;
  }

  it('offers an editable redirect URL while automatic authorization remains active', async () => {
    const automatic = deferred<boolean>();
    const onClose = await startPasteFlow(automatic.promise);
    flushSolid();
    const input = redirectInput();
    expect(input.labels?.[0]?.textContent).toContain('Browser redirect URL');
    expect(input.disabled).toBe(false);
    expect(input.required).toBe(false);
    expect(input.autocomplete).toBe('off');
    expect(dialog()?.textContent).toContain('Automatic sign-in is still active');
    expect(primaryButton().textContent).toBe('Submit redirect URL');
    expect(primaryButton().disabled).toBe(true);
    dialog()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    flushSolid();
    await flush();
    flushSolid();
    expect(clientMocks.completeProviderAuth).toHaveBeenCalledTimes(1);
    automatic.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('submits the full redirect URL once without replacing or aborting the automatic callback', async () => {
    const automatic = deferred<boolean>();
    const submitted = deferred<boolean>();
    const onClose = await startPasteFlow(automatic.promise);
    flushSolid();
    clientMocks.completeProviderAuth.mockReturnValueOnce(submitted.promise);
    const redirect = 'http://127.0.0.1:1455/callback?code=a%2Bb&state=opaque%2Fstate';
    type(redirectInput(), `  ${redirect}  `);
    const form = dialog()!.querySelector('form')!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    flushSolid();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    flushSolid();
    await flush();
    flushSolid();
    expect(clientMocks.completeProviderAuth).toHaveBeenCalledTimes(2);
    expect(clientMocks.completeProviderAuth).toHaveBeenLastCalledWith(
      {
        providerID: 'anthropic',
        method: 0,
        attemptID: 'attempt-paste',
        code: redirect,
        submitOnly: true,
      },
      { signal: expect.any(AbortSignal) }
    );
    const options: { signal: AbortSignal } = clientMocks.completeProviderAuth.mock.calls[0]![1];
    expect(options.signal.aborted).toBe(false);
    expect(redirectInput().disabled).toBe(true);
    expect(primaryButton().textContent).toBe('Submitting redirect URL...');
    submitted.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(redirectInput().value).toBe('');
    expect(redirectInput().disabled).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    automatic.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each(['rejected', 'false'] as const)(
    'keeps a %s redirect editable for retry without stopping automatic completion',
    async (failure) => {
      const automatic = deferred<boolean>();
      const onClose = await startPasteFlow(automatic.promise);
      flushSolid();
      if (failure === 'rejected')
        clientMocks.completeProviderAuth.mockRejectedValueOnce(new Error('Invalid redirect URL'));
      else clientMocks.completeProviderAuth.mockResolvedValueOnce(false);
      type(redirectInput(), 'http://localhost/callback?code=wrong');
      click(primaryButton());
      await flush();
      flushSolid();
      expect(alertText()).toContain(
        failure === 'rejected' ? 'Invalid redirect URL' : 'Redirect URL was not accepted'
      );
      expect(redirectInput().value).toContain('code=wrong');
      expect(primaryButton().disabled).toBe(false);
      const options: { signal: AbortSignal } = clientMocks.completeProviderAuth.mock.calls[0]![1];
      expect(options.signal.aborted).toBe(false);
      clientMocks.completeProviderAuth.mockResolvedValueOnce(true);
      type(redirectInput(), 'http://localhost/callback?code=correct');
      click(primaryButton());
      await flush();
      flushSolid();
      expect(alertText()).toBe('');
      expect(onClose).not.toHaveBeenCalled();
      automatic.resolve(true);
      flushSolid();
      await flush();
      flushSolid();
      expect(onClose).toHaveBeenCalledOnce();
    }
  );

  it('finishes only once if browser authorization completes while URL submission is pending', async () => {
    const automatic = deferred<boolean>();
    const submitted = deferred<boolean>();
    const onClose = await startPasteFlow(automatic.promise);
    flushSolid();
    clientMocks.completeProviderAuth.mockReturnValueOnce(submitted.promise);
    type(redirectInput(), 'http://localhost/callback?code=fixture');
    click(primaryButton());
    await flush();
    flushSolid();
    const options: { signal: AbortSignal } = clientMocks.completeProviderAuth.mock.calls[1]![1];
    automatic.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(options.signal.aborted).toBe(true);
    submitted.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(onClose).toHaveBeenCalledOnce();
    expect(
      postMessageMock.mock.calls.filter(([message]) => message.type === 'providers/auth-changed')
    ).toHaveLength(1);
  });

  it.each(['close', 'back', 'unmount'] as const)(
    'cancels both OAuth requests on %s and ignores their late responses',
    async (action) => {
      const automatic = deferred<boolean>();
      const submitted = deferred<boolean>();
      const onClose = await startPasteFlow(automatic.promise);
      flushSolid();
      clientMocks.completeProviderAuth.mockReturnValueOnce(submitted.promise);
      type(redirectInput(), 'http://localhost/callback?code=fixture');
      click(primaryButton());
      await flush();
      flushSolid();
      const options: { signal: AbortSignal }[] = clientMocks.completeProviderAuth.mock.calls.map(
        ([, requestOptions]) => requestOptions
      );
      if (action === 'close')
        dialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
      else if (action === 'back') findButton('Back to methods')!.click();
      else {
        cleanup!();
        cleanup = undefined;
      }
      flushSolid();
      expect(options.every((option) => option.signal.aborted)).toBe(true);
      automatic.resolve(true);
      flushSolid();
      submitted.resolve(true);
      flushSolid();
      await flush();
      flushSolid();
      expect(onClose).toHaveBeenCalledTimes(action === 'close' ? 1 : 0);
      expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    }
  );

  it('does not let a cancelled URL submission re-enable controls in a newer attempt', async () => {
    const oldAutomatic = deferred<boolean>();
    const oldSubmission = deferred<boolean>();
    const onClose = await startPasteFlow(oldAutomatic.promise);
    flushSolid();
    clientMocks.completeProviderAuth.mockReturnValueOnce(oldSubmission.promise);
    type(redirectInput(), 'http://localhost/callback?code=old');
    click(primaryButton());
    await flush();
    flushSolid();
    click(findButton('Back to methods')!);
    const currentAutomatic = deferred<boolean>();
    const currentSubmission = deferred<boolean>();
    clientMocks.completeProviderAuth
      .mockReturnValueOnce(currentAutomatic.promise)
      .mockReturnValueOnce(currentSubmission.promise);
    chooseMethod('Claude subscription');
    click(primaryButton());
    await flush();
    flushSolid();
    type(redirectInput(), 'http://localhost/callback?code=current');
    click(primaryButton());
    await flush();
    flushSolid();
    oldAutomatic.resolve(true);
    flushSolid();
    oldSubmission.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(primaryButton().disabled).toBe(true);
    expect(primaryButton().textContent).toBe('Submitting redirect URL...');
    expect(onClose).not.toHaveBeenCalled();
    currentSubmission.resolve(true);
    flushSolid();
    currentAutomatic.resolve(true);
    flushSolid();
    await flush();
    flushSolid();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each(['auto', 'code'] as const)(
    'copies the full authorization URL during a pending %s exchange without submitting or cancelling',
    async (method) => {
      const url =
        'https://auth.example.com/oauth?state=abc%2B123&redirect_uri=http%3A%2F%2Flocalhost';
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });
      clientMocks.authorizeProvider.mockResolvedValue({
        url,
        method,
        instructions: 'Approve access in your browser',
      });
      const completion = deferred<boolean>();
      clientMocks.completeProviderAuth.mockReturnValue(completion.promise);
      const onClose = renderDialog();
      chooseProvider('Anthropic');
      chooseMethod('Claude subscription');
      expect(dialog()?.querySelector('[aria-label^="Copy authorization URL:"]')).toBeNull();
      click(primaryButton());
      await flush();
      flushSolid();

      const urlInput = dialog()!.querySelector<HTMLInputElement>(
        '#provider-connect-authorization-url'
      )!;
      expect(urlInput.value).toBe(url);
      expect(urlInput.readOnly).toBe(true);
      expect(urlInput.disabled).toBe(false);
      urlInput.focus();
      flushSolid();
      expect(urlInput.selectionStart).toBe(0);
      expect(urlInput.selectionEnd).toBe(url.length);

      const copyButton = dialog()!.querySelector<HTMLButtonElement>(
        '[aria-label^="Copy authorization URL:"]'
      )!;
      expect(copyButton.disabled).toBe(false);
      click(copyButton);
      await flush();
      flushSolid();

      expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
      expect(copyButton.getAttribute('aria-label')).toBe('Copied');
      expect(clientMocks.authorizeProvider).toHaveBeenCalledTimes(1);
      expect(clientMocks.completeProviderAuth).toHaveBeenCalledTimes(method === 'auto' ? 1 : 0);
      if (method === 'auto') {
        const options: { signal: AbortSignal } = clientMocks.completeProviderAuth.mock.calls[0]![1];
        expect(options.signal.aborted).toBe(false);
      }
      expect(onClose).not.toHaveBeenCalled();

      click(findButton('Back to methods')!);
      expect(dialog()?.querySelector('#provider-connect-authorization-url')).toBeNull();
      expect(dialog()?.querySelector('[aria-label="Copied"]')).toBeNull();
      completion.resolve(true);
      flushSolid();
      await flush();
      flushSolid();
      expect(onClose).not.toHaveBeenCalled();
    }
  );

  it.each(['auto', 'code'] as const)(
    'completes the exact %s OAuth attempt returned to this dialog',
    async (method) => {
      clientMocks.authorizeProvider.mockResolvedValue({
        url: '',
        method,
        instructions: 'Sign in',
        attemptID: 'attempt-for-this-dialog',
      });
      renderDialog();
      chooseProvider('Anthropic');
      chooseMethod('Claude subscription');
      click(primaryButton());
      await flush();
      flushSolid();
      if (method === 'code') {
        type(
          dialog()!.querySelector<HTMLInputElement>('.provider-connect-authorization input')!,
          'code'
        );
        click(primaryButton());
        await flush();
        flushSolid();
      }
      flushSolid();
      expect(clientMocks.completeProviderAuth).toHaveBeenCalledWith(
        {
          providerID: 'anthropic',
          method: 0,
          attemptID: 'attempt-for-this-dialog',
          code: method === 'code' ? 'code' : undefined,
        },
        { signal: expect.any(AbortSignal) }
      );
    }
  );
  it('does not require a conditional enterprise field for GitHub.com re-authentication', async () => {
    applyState(
      storePath('providerAuthMethods', {
        'github-copilot': [
          {
            type: 'oauth',
            label: 'Login with GitHub Copilot',
            prompts: [
              {
                type: 'select',
                key: 'deploymentType',
                message: 'Select GitHub deployment type',
                options: [{ value: 'github.com', label: 'GitHub.com' }],
              },
              {
                type: 'text',
                key: 'enterpriseUrl',
                message: 'GitHub Enterprise URL',
                when: [{ key: 'deploymentType', op: 'eq', value: 'enterprise' }],
              },
            ],
          },
        ],
      })
    );
    renderDialog({
      catalogProviders: [catalogProvider('github-copilot', 'GitHub Copilot')],
      initialProviderID: 'github-copilot',
      lockProvider: true,
      reauthentication: true,
    });

    chooseMethod('Login with GitHub Copilot');
    expect(dialog()?.textContent).not.toContain('GitHub Enterprise URL');
    const select = dialog()!.querySelector<HTMLButtonElement>('.provider-connect-select-trigger')!;
    click(select);
    click(findButton('GitHub.com')!);

    expect(primaryButton().disabled).toBe(false);
    click(primaryButton());
    await flush();
    flushSolid();
    expect(clientMocks.authorizeProvider).toHaveBeenCalledWith(
      {
        providerID: 'github-copilot',
        method: 0,
        inputs: { deploymentType: 'github.com' },
      },
      { signal: expect.any(AbortSignal) }
    );
  });

  it.each(['auto', 'code'] as const)(
    'keeps auth failures visible when the %s exchange returns false',
    async (method) => {
      markProviderAuthFailure('anthropic', 'message-1');
      flushSolid();
      clientMocks.authorizeProvider.mockResolvedValue({
        url: 'https://auth.example.com/oauth',
        method,
        instructions: 'Approve access in your browser',
      });
      clientMocks.completeProviderAuth.mockResolvedValue(false);
      const onClose = renderDialog();
      chooseProvider('Anthropic');
      chooseMethod('Claude subscription');
      click(primaryButton());
      await flush();
      flushSolid();

      if (method === 'code') {
        const codeInput = dialog()!.querySelector<HTMLInputElement>(
          '.provider-connect-authorization .provider-connect-input'
        )!;
        type(codeInput, 'test-code');
        click(primaryButton());
        await flush();
        flushSolid();
      }
      flushSolid();

      expect(alertText()).toContain('Provider authorization did not complete');
      expect(providerRequiresReconnection('anthropic')).toBe(true);
      expect(postMessageMock).not.toHaveBeenCalledWith({ type: 'providers/auth-changed' });
      expect(onClose).not.toHaveBeenCalled();
    }
  );

  it('authorizes, opens the browser, and completes an automatic exchange', async () => {
    const completion = deferred<boolean>();
    clientMocks.completeProviderAuth.mockImplementation(() => completion.promise);
    const onClose = renderDialog();

    chooseProvider('Anthropic');
    chooseMethod('Claude subscription');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(clientMocks.authorizeProvider).toHaveBeenCalledWith(
      { providerID: 'anthropic', method: 0, inputs: {} },
      { signal: expect.any(AbortSignal) }
    );
    expect(postMessageMock).toHaveBeenCalledWith({
      type: 'vscode/open-external',
      payload: { url: 'https://auth.example.com/oauth' },
    });
    expect(clientMocks.completeProviderAuth).toHaveBeenCalledWith(
      { providerID: 'anthropic', method: 0 },
      { signal: expect.any(AbortSignal) }
    );
    expect(dialog()?.textContent).toContain('Approve access in your browser');
    expect(primaryButton().textContent).toBe('Waiting for authorization...');
    expect(primaryButton().disabled).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    completion.resolve(true);
    flushSolid();
    await flush();
    flushSolid();

    expect(postMessageMock).toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'unmount'])('aborts a pending authorization exchange on %s', async (action) => {
    let capturedSignal: AbortSignal | undefined;
    clientMocks.completeProviderAuth.mockImplementation(
      (_body: TestRuntimeValue, options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal;
        return new Promise<boolean>(() => {});
      }
    );
    const onClose = renderDialog();

    chooseProvider('Anthropic');
    chooseMethod('Claude subscription');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(capturedSignal?.aborted).toBe(false);

    if (action === 'close')
      dialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    else {
      cleanup!();
      cleanup = undefined;
    }
    flushSolid();

    expect(capturedSignal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(action === 'close' ? 1 : 0);
  });

  it('completes automatic authorization without opening an empty URL', async () => {
    clientMocks.authorizeProvider.mockResolvedValue({
      url: '',
      method: 'auto',
      instructions: 'Sign in with `az login` before continuing.',
    });
    applyState(
      storePath('providerAuthMethods', {
        azure: [{ type: 'oauth', label: 'Microsoft Entra ID (Azure CLI)' }],
      })
    );
    const onClose = renderDialog({ catalogProviders: [catalogProvider('azure', 'Azure')] });

    chooseProvider('Azure');
    chooseMethod('Microsoft Entra ID (Azure CLI)');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(postMessageMock).not.toHaveBeenCalledWith({
      type: 'vscode/open-external',
      payload: { url: '' },
    });
    expect(findButton('Open authorization page')).toBeUndefined();
    expect(dialog()?.querySelector('#provider-connect-authorization-url')).toBeNull();
    expect(dialog()?.querySelector('[aria-label^="Copy authorization URL:"]')).toBeNull();
    expect(clientMocks.completeProviderAuth).toHaveBeenCalledWith(
      { providerID: 'azure', method: 0 },
      { signal: expect.any(AbortSignal) }
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('collects and submits an authorization code for manual exchanges', async () => {
    clientMocks.authorizeProvider.mockResolvedValue({
      url: 'https://auth.example.com/device',
      method: 'code',
      instructions: 'Enter code ABCD-1234 in your browser',
    });
    const onClose = renderDialog();

    chooseProvider('Anthropic');
    chooseMethod('Claude subscription');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(dialog()?.textContent).toContain('Enter code ABCD-1234 in your browser');
    expect(
      dialog()!.querySelector('[aria-label="Copy authorization code: ABCD-1234"]')
    ).toBeInstanceOf(HTMLButtonElement);

    click(findButton('Open authorization page')!);
    expect(postMessageMock).toHaveBeenLastCalledWith({
      type: 'vscode/open-external',
      payload: { url: 'https://auth.example.com/device' },
    });

    const codeInput = dialog()!.querySelector<HTMLInputElement>(
      '.provider-connect-authorization .provider-connect-input'
    )!;
    expect(primaryButton().textContent).toBe('Complete connection');

    click(primaryButton());
    await flush();
    flushSolid();
    expect(clientMocks.completeProviderAuth).not.toHaveBeenCalled();

    type(codeInput, 'GHIJ-7890');
    expect(primaryButton().disabled).toBe(false);
    click(primaryButton());
    await flush();
    flushSolid();

    expect(clientMocks.completeProviderAuth).toHaveBeenCalledWith(
      { providerID: 'anthropic', method: 0, code: 'GHIJ-7890' },
      { signal: expect.any(AbortSignal) }
    );
    expect(postMessageMock).toHaveBeenCalledWith({ type: 'providers/auth-changed' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('surfaces authorization failures without closing', async () => {
    clientMocks.authorizeProvider.mockRejectedValue(new Error('Browser blocked the redirect'));
    const onClose = renderDialog();

    chooseProvider('Anthropic');
    chooseMethod('Claude subscription');
    click(primaryButton());
    await flush();
    flushSolid();

    expect(alertText()).toContain('Browser blocked the redirect');
    expect(onClose).not.toHaveBeenCalled();
    expect(primaryButton().textContent).toBe('Continue');
    expect(primaryButton().disabled).toBe(false);
  });
});

describe('ProviderConnectionDialog closing and cancellation', () => {
  it('renders the close control with the shared icon sizing', () => {
    renderDialog();

    const closeIcon = dialog()?.querySelector<HTMLElement>('.provider-connect-close .ui-icon');
    expect(closeIcon?.style.getPropertyValue('--ui-icon-width')).toBe('16px');
    expect(closeIcon?.style.getPropertyValue('--ui-icon-height')).toBe('16px');
    expect(closeIcon?.getAttribute('aria-hidden')).toBe('true');
  });

  it('closes on Escape from anywhere in the dialog', () => {
    const onClose = renderDialog();

    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    document.dispatchEvent(event);
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('returns to the methods step from credential entry without closing', async () => {
    const onClose = renderDialog();
    const keyInput = await startApiFlow();
    flushSolid();
    type(keyInput, 'sk-discarded');

    click(findButton('Cancel')!);

    expect(onClose).not.toHaveBeenCalled();
    expect(dialog()!.querySelector('input[type="password"]')).toBeNull();
    expect(methodButton('API key')).toBeInstanceOf(HTMLButtonElement);

    chooseMethod('API key');
    expect(dialog()!.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('');
  });

  it('hands off to terminal setup and closes', () => {
    const onClose = renderDialog();

    click(findButton('Use terminal setup')!);

    expect(openProviderSetupMock).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
