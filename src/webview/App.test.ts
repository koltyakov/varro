import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';

// SAFETY: The fixture provides the Error | null fields read by this statement.
const appMocks = vi.hoisted(() => ({
  apiCall: vi.fn(),
  cleanupBridge: vi.fn(),
  onMessage: vi.fn(() => vi.fn()),
  slowRequestHandlers: new Set<(requests: SlowApiRequest[]) => void>(),
  postMessage: vi.fn(() => true),
  logError: vi.fn(),
  ralphError: { current: null as Error | null },
  useOpenCode: vi.fn(),
  chatMountCount: 0,
}));

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise App's module-level view routing integration. */
vi.mock('./hooks/useOpenCode', () => ({
  useOpenCode: appMocks.useOpenCode,
}));

vi.mock('./lib/bridge', () => ({
  apiCall: appMocks.apiCall,
  cleanupBridge: appMocks.cleanupBridge,
  onMessage: appMocks.onMessage,
  onSlowApiRequestsChange: (handler: (requests: SlowApiRequest[]) => void) => {
    appMocks.slowRequestHandlers.add(handler);
    handler([]);
    return () => appMocks.slowRequestHandlers.delete(handler);
  },
  postMessage: appMocks.postMessage,
}));

vi.mock('./lib/log', () => ({
  logError: appMocks.logError,
  logInfo: vi.fn(),
}));

vi.mock('./components/Chat', () => ({
  Chat: () => {
    appMocks.chatMountCount += 1;
    return 'New Chat';
  },
}));

vi.mock('./components/ralph/RalphForm', () => ({
  RalphForm: () => {
    if (appMocks.ralphError.current) throw appMocks.ralphError.current;
    return 'Ralph Form';
  },
}));

import { AppRoot } from './App';
import type { SlowApiRequest } from './lib/bridge';
import { NO_CONNECTION_REPORT } from '../shared/connection-notices';
import {
  errorRetry,
  resetDefaultAppState,
  setConnectionInitialized,
  setStartupWaitingForPlugins,
  setStartupAddonWarning,
  setError,
  setErrorRetry,
  setState,
  showModels,
  state,
} from './lib/state';
import { ralphStore } from './lib/stores/ralph-store';
import { showSessionActionFeedback } from './components/chat/SessionActionFeedback';
import { wifiIcon } from './lib/ui-icons';
import { statusIcons } from './lib/status-icons';
import { toCssUrl } from './components/UiIcon';
import {
  providerConnectionRequest,
  resetProviderConnectionState,
} from './lib/provider-connection-state';

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

function mountAppRoot() {
  cleanup = render(() => AppRoot(), container!);
}

describe('AppRoot', () => {
  beforeEach(() => {
    resetDefaultAppState();
    flushSolid();
    resetProviderConnectionState();
    flushSolid();
    appMocks.ralphError.current = null;
    flushSolid();
    ralphStore.setShowRalphForm(false);
    flushSolid();
    appMocks.cleanupBridge.mockReset();
    flushSolid();
    appMocks.logError.mockReset();
    flushSolid();
    appMocks.postMessage.mockReset().mockReturnValue(true);
    flushSolid();
    appMocks.useOpenCode.mockReset();
    flushSolid();
    appMocks.chatMountCount = 0;
    flushSolid();
    container = document.createElement('div');
    flushSolid();
    document.body.appendChild(container);
    flushSolid();
  });

  afterEach(() => {
    cleanup?.();
    flushSolid();
    cleanup = undefined;
    flushSolid();
    container?.remove();
    flushSolid();
    container = null;
    flushSolid();
    resetDefaultAppState();
    flushSolid();
    resetProviderConnectionState();
    flushSolid();
    vi.useRealTimers();
    flushSolid();
  });

  it('does not reset singleton state during render', () => {
    mountAppRoot();
    flushSolid();

    setState(storePath('serverStatus', { state: 'error', message: 'boom' }));
    flushSolid();
    setState(storePath('activeSessionId', 'session-1'));
    flushSolid();
    setState(
      storePath('messages', [
        {
          info: {
            id: 'message-1',
            sessionID: 'session-1',
            role: 'user',
            time: { created: 0 },
            agent: 'build',
            model: { providerID: 'openai', modelID: 'gpt-5' },
          },
          parts: [],
        },
      ])
    );
    flushSolid();
    setError('test error');
    flushSolid();

    expect(state.serverStatus).toEqual({ state: 'error', message: 'boom' });
    expect(state.serverStatus.state).toBe('error');
    expect(state.activeSessionId).toBe('session-1');

    const dispose = cleanup;
    if (!dispose) throw new Error('Expected AppRoot to be mounted');
    dispose();
    flushSolid();
    cleanup = undefined;
    flushSolid();
    mountAppRoot();
    flushSolid();

    expect(state.serverStatus).toEqual({ state: 'error', message: 'boom' });
    expect(state.activeSessionId).toBe('session-1');
    expect(state.messages).toHaveLength(1);
  });

  it('cleans up the bridge only when the Solid root is disposed', () => {
    mountAppRoot();
    flushSolid();

    expect(appMocks.cleanupBridge).not.toHaveBeenCalled();
    cleanup?.();
    flushSolid();
    cleanup = undefined;
    flushSolid();

    expect(appMocks.cleanupBridge).toHaveBeenCalledOnce();
  });

  it('shows a loading screen until the recent view is restored', () => {
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    mountAppRoot();
    flushSolid();

    expect(container?.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe(
      'Loading workspace'
    );
    const dots = container?.querySelector('[role="status"] > [aria-hidden="true"]');
    expect(dots?.classList).toContain('gap-[8px]');
    expect(Array.from(dots?.children ?? [])).toHaveLength(3);
    for (const dot of Array.from(dots?.children ?? [])) {
      expect(dot.classList).toContain('loading-dot');
    }
    expect(container?.textContent?.trim()).toBe('');
    expect(container?.textContent).not.toContain('New Chat');

    setConnectionInitialized(true);
    flushSolid();

    expect(container?.querySelector('[role="status"]')).toBeNull();
    expect(container?.textContent).toContain('New Chat');
  });

  describe('slow requests while a view loads', () => {
    const request = { id: 1, method: 'GET', path: '/session/session-1/message', startedAt: 1 };
    const { id: _id, ...sharedRequest } = request;
    // SAFETY: The host installs this startup state on the window before the webview runs.
    const hostWindow = window as Window & { __initialWebviewState?: unknown };
    const notice = () => container?.querySelector('.chat-transport-notice')?.textContent ?? '';
    const lastReport = () =>
      appMocks.postMessage.mock.calls
        .flat()
        .findLast((message: { type: string }) => message.type === 'connection-notices/report');

    function mountLoadingView(surface: 'editor' | 'sidebar') {
      hostWindow.__initialWebviewState = {
        webviewContext: {
          viewId: 'view-1',
          surface,
          initialRoute: { type: 'session', sessionId: 'session-1' },
        },
      };
      setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
      flushSolid();
      mountAppRoot();
      flushSolid();
      for (const handler of appMocks.slowRequestHandlers) handler([request]);
      flushSolid();
    }

    afterEach(() => {
      delete hostWindow.__initialWebviewState;
    });

    it('says that a chat tab waits for its saved messages, unless the sidebar does', () => {
      mountLoadingView('editor');
      expect(appMocks.chatMountCount).toBe(0);
      expect(notice()).toContain('Waiting for OpenCode');
      expect(notice()).toContain('Messages pending.');
      expect(lastReport()).toMatchObject({ payload: { slowRequests: [sharedRequest] } });

      setState(storePath('connectionNotices', 'shownInSidebar', true));
      flushSolid();
      expect(notice()).toBe('');
      setState(storePath('connectionNotices', 'shownInSidebar', false));
      flushSolid();
      expect(notice()).not.toBe('');
      setState(storePath('connectionNotices', 'dismissed', ['slow']));
      flushSolid();
      expect(notice()).toBe('');
    });

    it('withdraws the report when the chat takes over', () => {
      mountLoadingView('editor');
      setConnectionInitialized(true);
      flushSolid();
      expect(appMocks.chatMountCount).toBe(1);
      expect(appMocks.slowRequestHandlers.size).toBe(0);
      expect(lastReport()).toMatchObject({ payload: NO_CONNECTION_REPORT });
    });

    it('leaves the sidebar loading screen as it was', () => {
      mountLoadingView('sidebar');
      expect(notice()).toBe('');
      expect(lastReport()).toBeUndefined();
    });
  });

  it('never opens provider management or the add dialog for an empty catalog', () => {
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    setState(storePath('providersLoaded', true));
    flushSolid();
    setState(storePath('providers', []));
    flushSolid();
    mountAppRoot();
    flushSolid();
    setConnectionInitialized(true);
    flushSolid();

    expect(appMocks.chatMountCount).toBe(1);
    expect(container?.textContent).not.toContain('No providers configured');
    expect(showModels()).toBe(false);
    expect(providerConnectionRequest()).toBeNull();
  });

  it('shows plugin activation waiting without exposing an uninitialized chat', () => {
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    mountAppRoot();
    flushSolid();
    setStartupWaitingForPlugins(true);
    flushSolid();
    expect(container?.querySelector('[role="status"]')?.textContent).toContain(
      'Waiting for OpenCode plugins to activate'
    );
    expect(appMocks.chatMountCount).toBe(0);
    setStartupWaitingForPlugins(false);
    flushSolid();
    setConnectionInitialized(true);
    flushSolid();
    expect(container?.textContent).not.toContain('Waiting for OpenCode plugins to activate');
    expect(appMocks.chatMountCount).toBe(1);
  });

  it('shows OpenCode-reported addon failures separately from the unknown activation cause', () => {
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    mountAppRoot();
    flushSolid();
    setStartupWaitingForPlugins(true);
    flushSolid();
    expect(container?.textContent).toContain('OpenCode has not identified which addon');
    setStartupAddonWarning(
      'OpenCode also reports: MCP "atlassian" timed out. These failures may be separate from plugin activation.'
    );
    flushSolid();
    expect(container?.textContent).toContain('MCP "atlassian" timed out');
    expect(container?.textContent).toContain('may be separate');
  });

  it('does not open provider setup for configured providers', () => {
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    setState(storePath('providersLoaded', true));
    flushSolid();
    setState(storePath('providers', [{ id: 'openai', name: 'OpenAI', source: 'api', models: {} }]));
    flushSolid();
    setConnectionInitialized(true);
    flushSolid();
    mountAppRoot();
    flushSolid();

    expect(showModels()).toBe(false);
    expect(providerConnectionRequest()).toBeNull();
    expect(appMocks.chatMountCount).toBe(1);
  });

  it('keeps the mounted chat visible while a running server reconnects', () => {
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    setConnectionInitialized(true);
    flushSolid();
    mountAppRoot();
    flushSolid();

    expect(appMocks.chatMountCount).toBe(1);

    setState(storePath('serverReconnecting', true));
    flushSolid();
    setState(storePath('serverStatus', { state: 'starting' }));
    flushSolid();
    setConnectionInitialized(false);
    flushSolid();

    expect(container?.textContent).toContain('New Chat');
    const reconnectToast = document.body.querySelector<HTMLElement>('.session-action-feedback');
    expect(reconnectToast?.textContent).toContain('Reconnecting to server');
    expect(reconnectToast?.getAttribute('role')).toBe('status');
    expect(reconnectToast?.classList).toContain('is-warning');
    expect(
      reconnectToast
        ?.querySelector<HTMLElement>('.session-action-feedback-icon > *')
        ?.style.getPropertyValue('--ui-icon-mask')
    ).toContain(wifiIcon);
    expect(appMocks.chatMountCount).toBe(1);

    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    setConnectionInitialized(true);
    flushSolid();
    setState(storePath('serverReconnecting', false));
    flushSolid();

    expect(document.body.querySelector('.session-action-feedback')).toBeNull();
    expect(appMocks.chatMountCount).toBe(1);
  });

  it('shows the animated logo, then loading, then the restored chat', () => {
    setState(storePath('serverStatus', { state: 'stopped' }));
    flushSolid();
    setState(storePath('emptyStateLogoUri', 'https://example.test/varro.png'));
    flushSolid();
    mountAppRoot();
    flushSolid();

    expect(container?.querySelector('.server-status-detecting-logo')?.classList).toContain(
      'animate-pulse-soft'
    );
    expect(appMocks.chatMountCount).toBe(0);

    setState(storePath('serverStatus', { state: 'starting' }));
    flushSolid();
    expect(container?.querySelector('.server-status-detecting-logo')).toBeNull();
    expect(container?.textContent).toContain('Connecting to OpenCode...');
    expect(appMocks.chatMountCount).toBe(0);

    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    expect(container?.querySelector('[aria-label="Loading workspace"]')).not.toBeNull();
    expect(container?.querySelector('.server-status-detecting-logo')).toBeNull();
    expect(appMocks.chatMountCount).toBe(0);

    setConnectionInitialized(true);
    flushSolid();
    expect(container?.querySelector('[aria-label="Loading workspace"]')).toBeNull();
    expect(appMocks.chatMountCount).toBe(1);
  });

  it.each([null, '/varro/scratch'])(
    'shows chat with no open folder and working directory %s',
    (workspacePath) => {
      setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
      flushSolid();
      setConnectionInitialized(true);
      flushSolid();
      setState(
        storePath('editorContext', {
          ...state.editorContext,
          workspacePath,
          workspaceDirectory: workspacePath,
          workspaceFolders: [],
        })
      );
      flushSolid();
      mountAppRoot();
      flushSolid();

      expect(container?.textContent).not.toContain('Open a folder to use Varro');
      expect(container?.textContent).toContain('New Chat');
      expect(appMocks.chatMountCount).toBe(1);
      setState(
        storePath('editorContext', {
          ...state.editorContext,
          workspacePath: '/repo',
          workspaceDirectory: '/repo',
          workspaceFolders: [{ name: 'repo', path: '/repo' }],
        })
      );
      flushSolid();
      expect(appMocks.chatMountCount).toBe(1);
      setState(
        storePath('editorContext', {
          ...state.editorContext,
          workspacePath: '/varro/scratch',
          workspaceDirectory: '/varro/scratch',
          workspaceFolders: [],
        })
      );
      flushSolid();
      expect(container?.textContent).toContain('New Chat');
      expect(appMocks.chatMountCount).toBe(1);
    }
  );

  it('keeps normal startup and recovery screens available without an open folder', () => {
    setState(
      storePath('editorContext', {
        ...state.editorContext,
        workspacePath: '/varro/scratch',
        workspaceDirectory: '/varro/scratch',
        workspaceFolders: [],
      })
    );
    flushSolid();
    setState(storePath('serverStatus', { state: 'starting' }));
    flushSolid();
    mountAppRoot();
    flushSolid();
    expect(container?.textContent).toContain('Connecting to OpenCode...');
    setState(
      storePath('serverStatus', { state: 'error', message: 'Failed to bind local server port' })
    );
    flushSolid();
    expect(container?.textContent).toContain('Failed to bind local server port');
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    expect(container?.querySelector('[aria-label="Loading workspace"]')).not.toBeNull();
    expect(appMocks.chatMountCount).toBe(0);
    setConnectionInitialized(true);
    flushSolid();
    expect(container?.textContent).toContain('New Chat');
    expect(appMocks.chatMountCount).toBe(1);
  });

  it('renders the root fallback when app initialization throws', () => {
    appMocks.useOpenCode.mockImplementationOnce(() => {
      throw new Error('initialization failed');
    });
    flushSolid();

    expect(() => mountAppRoot()).not.toThrow();
    expect(container?.textContent).toContain('Something went wrong');
    expect(container?.textContent).toContain('initialization failed');
    expect(container?.textContent).not.toContain('Error: initialization failed');
    expect(appMocks.logError).toHaveBeenCalledWith(
      'app:error-boundary',
      expect.stringContaining('Error: initialization failed')
    );
    expect(appMocks.cleanupBridge).not.toHaveBeenCalled();
    const errorIcon = container?.querySelector<HTMLElement>(
      '.service-symbol[data-tone="error"] .ui-icon'
    );
    expect(errorIcon?.style.getPropertyValue('--ui-icon-width')).toBe(
      'var(--service-icon-size, 20px)'
    );
    expect(errorIcon?.getAttribute('aria-hidden')).toBe('true');
    expect(errorIcon?.style.getPropertyValue('--ui-icon-mask')).toBe(
      toCssUrl(statusIcons.warningCircle)
    );

    const reloadButton = Array.from(container?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Reload sidebar'
    );
    reloadButton?.click();
    flushSolid();
    expect(appMocks.postMessage).toHaveBeenCalledWith({ type: 'webview/reload' });
    cleanup?.();
    flushSolid();
    cleanup = undefined;
    flushSolid();
    expect(appMocks.cleanupBridge).toHaveBeenCalledOnce();
  });

  it('reports and displays non-Error initialization failures', () => {
    appMocks.useOpenCode.mockImplementationOnce(() => {
      throw { reason: 'invalid startup state' };
    });
    flushSolid();

    expect(() => mountAppRoot()).not.toThrow();
    expect(container?.textContent).toContain('{"reason":"invalid startup state"}');
    expect(container?.textContent).not.toContain('Unknown error');
    expect(appMocks.logError).toHaveBeenCalledWith(
      'app:error-boundary',
      expect.stringContaining('Cause: {"reason":"invalid startup state"}')
    );
  });

  it('reports an undefined initialization failure from its wrapped cause', () => {
    appMocks.useOpenCode.mockImplementationOnce(() => {
      throw undefined;
    });
    flushSolid();

    expect(() => mountAppRoot()).not.toThrow();
    expect(container?.textContent).toContain('Something went wrongundefined');
    expect(container?.textContent).not.toContain('Unknown error');
    expect(appMocks.logError).toHaveBeenCalledWith(
      'app:error-boundary',
      expect.stringContaining('Cause: undefined')
    );
  });

  it('identifies a Promise initialization failure', () => {
    appMocks.useOpenCode.mockImplementationOnce(() => {
      throw Promise.resolve();
    });
    flushSolid();

    expect(() => mountAppRoot()).not.toThrow();
    expect(container?.textContent).toContain('[object Promise]');
    expect(appMocks.logError).toHaveBeenCalledWith(
      'app:error-boundary',
      expect.stringContaining('Cause: [object Promise]')
    );
  });

  it('keeps RalphForm failures inside the root boundary', async () => {
    appMocks.ralphError.current = new Error('ralph failed');
    flushSolid();
    ralphStore.setShowRalphForm(true);
    flushSolid();

    expect(() => mountAppRoot()).not.toThrow();
    await vi.waitFor(() => {
      expect(container?.textContent).toContain('Something went wrong');
      expect(container?.textContent).toContain('ralph failed');
    });
    flushSolid();
  });

  it('renders RalphForm synchronously the first time it is opened', () => {
    ralphStore.setShowRalphForm(true);
    flushSolid();

    mountAppRoot();
    flushSolid();

    expect(container?.textContent).toContain('Ralph Form');
  });

  it('shows app errors in a notice and runs its retry action', () => {
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    setConnectionInitialized(true);
    flushSolid();
    setError('Failed to send message');
    flushSolid();
    mountAppRoot();
    flushSolid();

    const errorNotice = document.body.querySelector<HTMLElement>('.chat-transport-notice');
    expect(errorNotice?.textContent).toContain('Failed to send message');
    expect(errorNotice?.querySelector('.chat-transport-copy')?.getAttribute('role')).toBe('alert');
    expect(errorNotice?.querySelector('.chat-transport-copy')?.getAttribute('aria-live')).toBe(
      'assertive'
    );
    expect(container?.textContent).not.toContain('Failed to send message');
    expect(errorNotice?.querySelector('[aria-label="Retry"]')).toBeNull();

    const retry = vi.fn();
    setErrorRetry(retry);
    flushSolid();
    const retryButton = errorNotice?.querySelector('[aria-label="Retry"]');
    expect(retryButton).toBeInstanceOf(HTMLButtonElement);

    retryButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    expect(retry).toHaveBeenCalledTimes(1);

    errorNotice
      ?.querySelector<HTMLButtonElement>('[aria-label="Dismiss error"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    expect(document.body.querySelector('.chat-transport-notice')).toBeNull();
  });

  it('shows transient warnings with warning semantics', () => {
    vi.useFakeTimers();
    flushSolid();
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    setConnectionInitialized(true);
    flushSolid();
    mountAppRoot();
    flushSolid();

    showSessionActionFeedback(
      'Could not check limits: the connection to the provider was refused after 3 attempts',
      'warning'
    );
    flushSolid();

    const warning = document.body.querySelector<HTMLElement>('.chat-transport-notice');
    expect(warning?.textContent).toContain('Could not check limits');
    expect(warning?.classList.contains('is-warning')).toBe(true);
    expect(warning?.querySelector('.chat-transport-copy')?.getAttribute('role')).toBe('status');
    expect(warning?.querySelector('.chat-transport-copy')?.getAttribute('aria-live')).toBe(
      'polite'
    );

    vi.advanceTimersByTime(1_600);
    flushSolid();
    expect(document.body.querySelector('.chat-transport-notice')).not.toBeNull();

    vi.advanceTimersByTime(3_560);
    flushSolid();
    expect(document.body.querySelector('.chat-transport-notice')).toBeNull();
  });

  it('anchors image feedback above the input without moving other feedback', () => {
    setState(storePath('serverStatus', { state: 'running', url: 'http://127.0.0.1:4096' }));
    flushSolid();
    setConnectionInitialized(true);
    flushSolid();
    mountAppRoot();
    flushSolid();
    const inputShell = document.createElement('div');
    container?.appendChild(inputShell);
    flushSolid();

    showSessionActionFeedback('This image is already attached', 'warning', inputShell);
    flushSolid();

    const warningToast = inputShell.querySelector<HTMLElement>('.session-action-feedback');
    expect(warningToast?.textContent).toContain('This image is already attached');
    expect(warningToast?.classList.contains('is-input-anchored')).toBe(true);
    expect(warningToast?.getAttribute('role')).toBe('status');
    expect(warningToast?.parentElement).toBe(inputShell);
    expect(document.body.querySelectorAll('.session-action-feedback')).toHaveLength(1);

    setError('Failed to send message');
    flushSolid();
    expect(inputShell.querySelector('.session-action-feedback')).toBeNull();
    expect(document.body.querySelector('.chat-transport-notice')?.textContent).toContain(
      'Failed to send message'
    );

    setError(null);
    flushSolid();
    expect(inputShell.querySelector('.session-action-feedback')).not.toBeNull();

    showSessionActionFeedback('Session renamed');
    flushSolid();
    expect(inputShell.querySelector('.session-action-feedback')).toBeNull();
    const successToast = document.body.querySelector<HTMLElement>('.session-action-feedback');
    expect(successToast?.textContent).toContain('Session renamed');
    expect(successToast?.classList.contains('is-input-anchored')).toBe(false);
  });

  it('clears the retry action whenever the error changes', () => {
    setErrorRetry(vi.fn());
    flushSolid();
    expect(errorRetry()).not.toBeNull();

    setError('another failure');
    flushSolid();
    expect(errorRetry()).toBeNull();
  });
});
