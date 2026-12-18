/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- VS Code webview panels are a host boundary; these tests use partial panel and URI fixtures. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerStatus } from '../shared/protocol';
import { SchedulesService, type SchedulesServer } from './schedules-service';

const mocks = vi.hoisted(() => {
  type Listener = (value: unknown) => void;
  const panels: Array<{
    visible: boolean;
    webview: {
      html: string;
      cspSource: string;
      postMessage: ReturnType<typeof vi.fn>;
      receive: (message: unknown) => void;
      onDidReceiveMessage: (listener: Listener) => { dispose: () => void };
    };
    reveal: ReturnType<typeof vi.fn>;
    dispose: () => void;
    onDidDispose: (listener: () => void) => { dispose: () => void };
    onDidChangeViewState: (listener: Listener) => { dispose: () => void };
    setVisible: (visible: boolean) => void;
    iconPath?: unknown;
  }> = [];
  const createWebviewPanel = vi.fn(() => {
    let receive: Listener = () => undefined;
    let disposed: () => void = () => undefined;
    let viewState: Listener = () => undefined;
    const panel = {
      visible: true,
      webview: {
        html: '',
        cspSource: 'vscode-webview-resource:',
        postMessage: vi.fn(() => Promise.resolve(true)),
        receive: (message: unknown) => receive(message),
        onDidReceiveMessage: (listener: Listener) => {
          receive = listener;
          return { dispose: () => (receive = () => undefined) };
        },
      },
      reveal: vi.fn(),
      dispose: () => disposed(),
      onDidDispose: (listener: () => void) => {
        disposed = listener;
        return { dispose: vi.fn() };
      },
      onDidChangeViewState: (listener: Listener) => {
        viewState = listener;
        return { dispose: vi.fn() };
      },
      setVisible: (visible: boolean) => {
        panel.visible = visible;
        viewState({ webviewPanel: panel });
      },
    };
    panels.push(panel);
    return panel;
  });
  return {
    panels,
    createWebviewPanel,
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn<(...args: unknown[]) => Promise<string | undefined>>(),
    writeText: vi.fn<(text: string) => Promise<void>>(() => Promise.resolve()),
  };
});

vi.mock('vscode', () => ({
  window: {
    createWebviewPanel: mocks.createWebviewPanel,
    showErrorMessage: mocks.showErrorMessage,
    showWarningMessage: mocks.showWarningMessage,
  },
  ViewColumn: { Active: -1 },
  Uri: { joinPath: (_base: unknown, ...parts: string[]) => ({ fsPath: parts.join('/') }) },
  env: { language: 'en-US', clipboard: { writeText: mocks.writeText } },
}));
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

import { SchedulesPanel } from './schedules-panel';

// Polls every 5 ms instead of 50 ms; the 1 s timeout is unchanged. Under fake timers each poll
// also advances the fake clock by 5 ms.
const waitFor = <T>(callback: () => T | Promise<T>) => vi.waitFor(callback, { interval: 5 });

function setup(status: 'active' | 'paused' = 'active') {
  const server: SchedulesServer = {
    apiVersion: 2,
    status: { state: 'running', url: 'http://127.0.0.1:4096' } satisfies ServerStatus,
    request: vi.fn(async (method: string) =>
      method === 'GET'
        ? {
            data: [
              {
                id: 'aut_1',
                name: 'Nightly',
                directory: '/repo',
                trigger: { type: 'every', every: '1 day' },
                tz: 'UTC',
                action: { type: 'shell', command: 'npm test' },
                status,
                runCount: 0,
                time: { created: 1, updated: 1 },
              },
            ],
          }
        : { data: null }
    ),
    on: vi.fn(),
    off: vi.fn(),
  };
  const service = new SchedulesService(server, {
    isChatVisible: () => false,
    setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => undefined,
  });
  const openSession = vi.fn(() => Promise.resolve());
  const panel = new SchedulesPanel({
    extensionUri: { fsPath: '/extension' } as never,
    service,
    workspaceFolders: () => [{ name: 'repo', path: '/repo' }],
    openSession,
  });
  return { server, service, panel, openSession };
}

const lastState = (panel: (typeof mocks.panels)[number]) =>
  panel.webview.postMessage.mock.calls
    .map(([message]) => message as { type: string; state?: { rows: Array<{ id: string }> } })
    .findLast((message) => message.type === 'state');

describe('SchedulesPanel', () => {
  beforeEach(() => {
    mocks.panels.length = 0;
    mocks.createWebviewPanel.mockClear();
    mocks.showErrorMessage.mockClear();
    mocks.writeText.mockClear();
    mocks.showWarningMessage.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens one tab, loads schedules, and reuses the tab', async () => {
    const { panel, server } = setup();

    panel.open();
    const tab = mocks.panels[0]!;
    expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
      'varro.schedules',
      'OpenCode Schedules',
      -1,
      expect.objectContaining({ enableScripts: true })
    );
    expect(tab.webview.html).toContain('<title>OpenCode Schedules</title>');
    await waitFor(() =>
      expect(lastState(tab)?.state?.rows.map((row) => row.id)).toEqual(['aut_1'])
    );
    // Live updates keep the page's displayed order.
    expect(lastState(tab)).toMatchObject({ reorder: false });

    panel.open();
    expect(mocks.createWebviewPanel).toHaveBeenCalledOnce();
    expect(tab.reveal).toHaveBeenCalled();
    // Revisiting the tab re-sorts it.
    expect(tab.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'state', reorder: true })
    );
    await waitFor(() => expect(server.request).toHaveBeenCalledTimes(2));
  });

  it('scopes the tab to the opening folder and refocuses it when a chat reopens it', async () => {
    const { panel } = setup();
    panel.open({ projectPath: '/repo' });
    const tab = mocks.panels[0]!;
    await waitFor(() => expect(lastState(tab)?.state?.rows).toHaveLength(1));
    expect(lastState(tab)?.state).toMatchObject({
      project: { name: 'repo', path: '/repo' },
      rows: [{ id: 'aut_1', inProject: true }],
    });

    panel.open({ projectPath: '/elsewhere', focusProject: true });

    expect(tab.webview.postMessage).toHaveBeenCalledWith({ type: 'focus-project' });
    expect(lastState(tab)?.state).toMatchObject({
      project: { path: '/elsewhere' },
      rows: [{ inProject: false }],
    });
  });

  it('answers control requests and rejects unknown actions', async () => {
    const { panel, server } = setup();
    panel.open();
    const tab = mocks.panels[0]!;
    await waitFor(() => expect(lastState(tab)?.state?.rows).toHaveLength(1));

    tab.webview.receive({ action: 'control', id: 'aut_1', control: 'delete' });
    tab.webview.receive({ action: 'control', id: 'aut_1', control: 'pause' });

    await waitFor(() =>
      expect(tab.webview.postMessage).toHaveBeenCalledWith({
        type: 'control-result',
        id: 'aut_1',
        error: undefined,
      })
    );
    const posts = vi.mocked(server.request).mock.calls.filter(([method]) => method === 'POST');
    expect(posts.map(([, path]) => path)).toEqual(['/api/experimental/automation/aut_1/pause']);
  });

  it('deletes a paused schedule only after the modal confirmation', async () => {
    const { panel, server } = setup('paused');
    panel.open();
    const tab = mocks.panels[0]!;
    await waitFor(() => expect(lastState(tab)?.state?.rows).toHaveLength(1));
    const deletes = () =>
      vi.mocked(server.request).mock.calls.filter(([method]) => method === 'DELETE');

    // Controlled time lets a delete scheduled after the cancellation show before the check.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.showWarningMessage.mockResolvedValueOnce(undefined);
    tab.webview.receive({ action: 'delete', id: 'aut_1' });
    await waitFor(() =>
      expect(tab.webview.postMessage).toHaveBeenCalledWith({
        type: 'control-result',
        id: 'aut_1',
        error: undefined,
      })
    );
    expect(mocks.showWarningMessage).toHaveBeenCalledWith(
      'Delete the schedule "Nightly"?',
      expect.objectContaining({ modal: true }),
      'Delete'
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deletes()).toHaveLength(0);

    mocks.showWarningMessage.mockResolvedValueOnce('Delete');
    tab.webview.receive({ action: 'delete', id: 'aut_1' });
    await waitFor(() => expect(deletes()).toHaveLength(1));
    expect(deletes()[0]?.[1]).toBe('/api/experimental/automation/aut_1');
  });

  it('does not apply a delete confirmation to a replacement server', async () => {
    const { panel, server, service } = setup('paused');
    panel.open();
    const tab = mocks.panels[0]!;
    await service.refresh();
    let choose!: (value: string) => void;
    mocks.showWarningMessage.mockReturnValueOnce(new Promise((resolve) => (choose = resolve)));
    tab.webview.receive({ action: 'delete', id: 'aut_1' });
    const [, status] = vi.mocked(server.on).mock.calls[0]!;
    status({ state: 'stopped' });
    status({ state: 'running', url: 'http://127.0.0.1:4097' });
    await service.refresh();
    choose('Delete');
    await waitFor(() =>
      expect(tab.webview.postMessage).toHaveBeenCalledWith({
        type: 'control-result',
        id: 'aut_1',
        error: undefined,
      })
    );
    expect(vi.mocked(server.request).mock.calls.some(([method]) => method === 'DELETE')).toBe(
      false
    );
  });

  it('refuses to delete an active schedule without asking', async () => {
    const { panel, server, service } = setup();
    const deleteSchedule = vi.spyOn(service, 'delete');
    panel.open();
    const tab = mocks.panels[0]!;
    await waitFor(() => expect(lastState(tab)?.state?.rows).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    tab.webview.receive({ action: 'delete', id: 'aut_1' });

    await waitFor(() =>
      expect(tab.webview.postMessage).toHaveBeenCalledWith({
        type: 'control-result',
        id: 'aut_1',
        error: 'Pause this schedule before deleting it.',
      })
    );
    // A dialog or delete scheduled after the refusal would show here.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
    // The service re-checks status only at call time, so the panel must not call it at all.
    expect(deleteSchedule).not.toHaveBeenCalled();
    expect(vi.mocked(server.request).mock.calls.some(([method]) => method === 'DELETE')).toBe(
      false
    );
  });

  it('reports a delete request for an unknown schedule without asking', async () => {
    const { panel } = setup();
    panel.open();
    const tab = mocks.panels[0]!;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    tab.webview.receive({ action: 'delete', id: 'missing' });

    await waitFor(() =>
      expect(tab.webview.postMessage).toHaveBeenCalledWith({
        type: 'control-result',
        id: 'missing',
        error: 'This schedule no longer exists.',
      })
    );
    // A dialog scheduled after the refusal would show here.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
  });

  it('opens only valid sessions with an absolute folder', () => {
    const { panel, openSession } = setup();
    panel.open();
    const tab = mocks.panels[0]!;

    tab.webview.receive({ action: 'openSession', sessionId: 'ses_1', directory: 'relative/path' });
    tab.webview.receive({ action: 'openSession', sessionId: 42 });
    tab.webview.receive({ action: 'openSession', sessionId: 'ses_2', directory: '/repo' });

    expect(openSession.mock.calls).toEqual([
      ['ses_1', undefined],
      ['ses_2', '/repo'],
    ]);
  });

  it('copies schedule text to the clipboard and reports failures', async () => {
    const { panel } = setup();
    panel.open();
    const tab = mocks.panels[0]!;

    tab.webview.receive({ action: 'copy', text: 42 });
    tab.webview.receive({ action: 'copy', text: 'npm test' });
    expect(mocks.writeText).toHaveBeenCalledExactlyOnceWith('npm test');

    mocks.writeText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    tab.webview.receive({ action: 'copy', text: 'npm test' });
    await waitFor(() =>
      expect(mocks.showErrorMessage).toHaveBeenCalledWith('Could not copy: clipboard unavailable')
    );
  });

  it('stops the fast cadence when the tab is hidden or closed', async () => {
    const { panel, service } = setup();
    const visibility = vi.spyOn(service, 'setPanelVisible');
    panel.open();
    const tab = mocks.panels[0]!;

    tab.setVisible(false);
    expect(visibility).toHaveBeenLastCalledWith(false);
    tab.setVisible(true);
    expect(visibility).toHaveBeenLastCalledWith(true);

    tab.dispose();
    expect(visibility).toHaveBeenLastCalledWith(false);
    const posts = tab.webview.postMessage.mock.calls.length;
    await service.refresh();
    expect(tab.webview.postMessage.mock.calls.length).toBe(posts);

    panel.open();
    expect(mocks.createWebviewPanel).toHaveBeenCalledTimes(2);
  });
});
