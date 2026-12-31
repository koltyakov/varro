/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- Tests feed server events into the real provider-owned state manager without starting a server. */
import type { FSWatcher } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MacOSNotificationHelper } from './macos-notification-helper';
import { ConnectionDeclinedError } from './server-crash';
import type { SessionStateManager } from './session-state-manager';
import type { RestProxy } from './rest-proxy';
import type { TrayProject, TraySession } from './macos-tray';
import type { WebviewSession } from './webview-session';
import { AUTO_APPROVE_JUDGE_TIMEOUT_MS } from '../shared/protocol';
import type { ServerEvent } from '../shared/protocol';
import {
  attachTestView,
  createContextProvider,
  createServer,
  createSidebarProviderInstance,
  createWorkspaceState,
  getVscodeMock,
} from './sidebar-provider.test-support';

async function mockDesktopNotifications(enabled = true) {
  const { NativeNotifications } = await import('./native-notifications');
  const show = vi.spyOn(NativeNotifications.prototype, 'show').mockResolvedValue();
  const dismiss = vi.spyOn(NativeNotifications.prototype, 'dismiss').mockResolvedValue();
  const sound = vi.spyOn(NativeNotifications.prototype, 'playSound').mockResolvedValue();
  const editorVisible = vi
    .spyOn(MacOSNotificationHelper.prototype, 'isEditorVisible')
    .mockResolvedValue(false);
  const vscode = getVscodeMock();
  vscode.window.state.focused = false;
  const config = vscode.workspace.getConfiguration('varro.notifications');
  await config.update('native', enabled);
  await config.update('sound', enabled);
  return { show, dismiss, sound, editorVisible, vscode };
}

async function createHarness(enabled = true) {
  const desktop = await mockDesktopNotifications(enabled);
  const values = new Map<string, unknown>();
  const globalState = createWorkspaceState();
  globalState.get.mockImplementation((key, fallback) => values.get(key) ?? fallback);
  globalState.update.mockImplementation(async (key, value) => {
    values.set(key, value);
  });
  const { provider, contextProvider, server } = await createSidebarProviderInstance({
    globalState,
  });
  const { view } = attachTestView(provider);
  await provider.handleMessage({ type: 'ready' });
  await provider.handleMessage({
    type: 'commands/state',
    payload: { canAbort: false, canSwitchSessions: false, model: null, sessionId: 'root' },
  });
  const state = (provider as unknown as { sessionState: SessionStateManager }).sessionState;
  state.handleServerEvent({
    type: 'session.updated',
    properties: { info: { id: 'root', title: 'Root conversation', directory: '/repo' } },
  });
  state.handleServerEvent({
    type: 'session.updated',
    properties: { info: { id: 'child', parentID: 'root', directory: '/repo' } },
  });
  vi.useFakeTimers();
  const traySnapshot = () =>
    (provider as unknown as { traySessions(): TraySession[] }).traySessions();
  const trayProjects = () =>
    (provider as unknown as { trayProjects(): TrayProject[] }).trayProjects();
  return {
    provider,
    contextProvider,
    server,
    state,
    view,
    ...desktop,
    traySnapshot,
    trayProjects,
    globalState,
  };
}

describe('SidebarProvider desktop notifications', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    getVscodeMock().env.remoteName = undefined;
    getVscodeMock().workspace.workspaceFile = undefined;
  });

  it.each(['completed', 'plan-ready'] as const)(
    'removes %s tray rows when the webview marks the chat read',
    async (kind) => {
      const test = await createHarness();
      try {
        const payload = { sessionId: 'root', directory: '/repo', kind, markerAt: Date.now() };
        await test.provider.handleMessage({
          type: 'session-unread-state/update',
          payload: { ...payload, unread: true },
        });
        expect(test.traySnapshot()).toEqual([expect.objectContaining({ status: kind })]);
        await test.provider.handleMessage({
          type: 'session-unread-state/update',
          payload: { ...payload, unread: false },
        });
        expect(test.traySnapshot()).toEqual([]);
      } finally {
        await test.provider.dispose();
      }
    }
  );

  it('keeps unread tray rows when a large session catalog evicts unrelated metadata', async () => {
    const test = await createHarness();
    try {
      const markerAt = Date.now();
      test.state.handleServerEvent({
        type: 'session.updated',
        properties: { info: { id: 'unread-plan', title: 'Unread plan', directory: '/repo' } },
      });
      test.state.setSessionUnreadState('root', 'completed', true, '/repo', markerAt);
      test.state.setSessionUnreadState('unread-plan', 'plan-ready', true, '/repo', markerAt);
      const unread = test.traySnapshot();
      expect(unread).toHaveLength(2);

      const loadCatalog = (prefix: string) => {
        for (let index = 0; index < 300; index += 1) {
          test.state.handleServerEvent({
            type: 'session.updated',
            properties: {
              info: { id: `${prefix}-${index}`, title: `Old chat ${index}`, directory: '/repo' },
            },
          });
        }
      };
      loadCatalog('history');
      expect(test.state.completed.size).toBe(2);
      expect(test.traySnapshot()).toEqual(unread);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(test.traySnapshot()).toEqual(unread);

      for (const sessionId of ['root', 'unread-plan']) {
        await test.provider.handleMessage({
          type: 'session-read-state/update',
          payload: { sessionId, seenAt: markerAt },
        });
      }
      expect(test.traySnapshot()).toEqual([]);
      loadCatalog('later');
      expect(test.state.directoryFor('root')).toBeUndefined();
      expect(test.state.directoryFor('unread-plan')).toBeUndefined();
    } finally {
      await test.provider.dispose();
    }
  });

  it.each(['completed', 'plan-ready'] as const)(
    'keeps unread %s in the tray through focus, visibility, and completed-list navigation',
    async (kind) => {
      const test = await createHarness();
      try {
        const markerAt = Date.now();
        const payload = { sessionId: 'root', directory: '/repo', kind, markerAt, unread: true };
        await test.provider.handleMessage({ type: 'session-unread-state/update', payload });
        const unread = test.traySnapshot();
        expect(unread).toEqual([expect.objectContaining({ status: kind })]);

        // The window can show a different chat or the session picker when it gains focus.
        await test.provider.handleMessage({
          type: 'commands/state',
          payload: { canAbort: false, canSwitchSessions: true, model: null, sessionId: 'other' },
        });
        test.vscode.window.state.focused = true;
        await test.provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
        const webviewSession = (test.provider as unknown as { webviewSession: WebviewSession })
          .webviewSession;
        webviewSession.handleVisible();
        await vi.advanceTimersByTimeAsync(300);
        expect(test.traySnapshot()).toEqual(unread);

        test.provider.openCompletedSessions();
        expect(test.traySnapshot()).toEqual(unread);
        // Repeated boot/unread events must agree with the existing indicator.
        webviewSession.handleVisible();
        await test.provider.handleMessage({ type: 'session-unread-state/update', payload });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(test.traySnapshot()).toEqual(unread);

        await test.provider.handleMessage({
          type: 'session-read-state/update',
          payload: { sessionId: 'other', seenAt: markerAt },
        });
        expect(test.traySnapshot()).toEqual(unread);
        await test.provider.handleMessage({
          type: 'session-read-state/update',
          payload: { sessionId: 'root', seenAt: markerAt },
        });
        expect(test.traySnapshot()).toEqual([]);
        await test.provider.handleMessage({ type: 'session-unread-state/update', payload });
        expect(test.traySnapshot()).toEqual([]);
      } finally {
        await test.provider.dispose();
      }
    }
  );

  it.each(['completed', 'plan-ready'] as const)(
    'acknowledges %s directly from VS Code read timestamps and preserves newer turns',
    async (kind) => {
      const test = await createHarness();
      try {
        const markerAt = Date.now();
        test.state.setSessionUnreadState('root', kind, true, '/repo', markerAt);
        expect(test.traySnapshot()).toHaveLength(1);
        await test.provider.handleMessage({
          type: 'session-read-state/update',
          payload: { sessionId: 'root', seenAt: markerAt },
        });
        expect(test.traySnapshot()).toEqual([]);
        // A hidden or stale webview must not restore the same response.
        test.state.setSessionUnreadState('root', kind, true, '/repo', markerAt);
        expect(test.traySnapshot()).toEqual([]);
        test.state.setSessionUnreadState('root', kind, true, '/repo', markerAt + 1);
        expect(test.traySnapshot()).toHaveLength(1);
        await test.provider.handleMessage({
          type: 'session-read-state/update',
          payload: { sessionId: 'root', seenAt: markerAt },
        });
        expect(test.traySnapshot()).toHaveLength(1);
      } finally {
        await test.provider.dispose();
      }
    }
  );

  it.each(['completed', 'plan-ready'] as const)(
    'excludes already-read %s history when the tray connects after VS Code restored its read state',
    async (kind) => {
      const test = await createHarness();
      try {
        const markerAt = Date.now();
        await test.globalState.update('varro.sessionReadState', { root: markerAt });
        // Session state can hydrate from events before a webview publishes unread indicators.
        test.state.setSessionUnreadState('root', kind, true, '/repo', markerAt);
        expect(test.state.completed.has('root')).toBe(true);
        expect(test.traySnapshot()).toEqual([]);
        test.state.setSessionUnreadState('root', kind, true, '/repo', markerAt + 1);
        expect(test.traySnapshot()).toHaveLength(1);
      } finally {
        await test.provider.dispose();
      }
    }
  );

  describe('for a chat named before this host connected', () => {
    // The host only sees activity: the events that carried the title are already gone.
    const finishTurn = (state: SessionStateManager) => {
      for (const type of ['busy', 'idle'] as const) {
        state.handleServerEvent({
          type: 'session.status',
          workspaceDirectory: '/repo',
          properties: { sessionID: 'early', status: { type } },
        });
      }
    };
    const rename = (state: SessionStateManager, title: string) =>
      state.handleServerEvent({
        type: 'session.updated',
        properties: { info: { id: 'early', title } },
      });
    const titleReads = (server: { request: ReturnType<typeof vi.fn> }) =>
      server.request.mock.calls.filter(([, path]) => path === '/session/early');

    it('reads the title once and follows later renames', async () => {
      const test = await createHarness();
      try {
        test.server.request.mockImplementation(async (_method: string, path: string) =>
          path === '/session/early' ? { id: 'early', title: 'Fuzzy tests' } : undefined
        );
        finishTurn(test.state);
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).toHaveBeenCalledExactlyOnceWith({
          projectName: 'Project: repo',
          chatTitle: 'Fuzzy tests',
          message: 'Response ready',
          sessionID: 'early',
        });
        expect(titleReads(test.server)).toEqual([
          ['GET', '/session/early', undefined, expect.objectContaining({ directory: '/repo' })],
        ]);

        rename(test.state, 'Renamed chat');
        // A new prompt, since resuming the same turn is not announced again.
        test.state.markSessionBusy('early');
        finishTurn(test.state);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(test.show).toHaveBeenCalledTimes(2);
        expect(test.show).toHaveBeenLastCalledWith(
          expect.objectContaining({ chatTitle: 'Renamed chat' })
        );
        expect(titleReads(test.server)).toHaveLength(1);
      } finally {
        await test.provider.dispose();
      }
    });

    it.each([
      { kind: 'completed', native: true },
      { kind: 'completed', native: false },
      { kind: 'plan-ready', native: true },
      { kind: 'plan-ready', native: false },
    ] as const)(
      'stays quiet when the $kind chat turns out to be a subagent, native=$native',
      async ({ kind, native }) => {
        const test = await createHarness();
        try {
          await test.vscode.workspace
            .getConfiguration('varro.notifications')
            .update('native', native);
          test.server.request.mockImplementation(async (_method: string, path: string) =>
            path === '/session/early'
              ? { id: 'early', parentID: 'root', title: 'Review the fix' }
              : undefined
          );
          if (kind === 'plan-ready') test.state.setSessionAgent('early', 'plan');
          finishTurn(test.state);
          await vi.advanceTimersByTimeAsync(5_000);
          expect(titleReads(test.server)).toHaveLength(1);
          expect(test.show).not.toHaveBeenCalled();
          expect(test.sound).not.toHaveBeenCalled();
          expect(test.state.completed.has('early')).toBe(false);

          // The subagent can still ask for input.
          test.state.handleServerEvent({
            type: 'question.asked',
            properties: { id: 'question', sessionID: 'early', questions: [] },
          });
          await vi.advanceTimersByTimeAsync(5_000);
          expect(test.sound).toHaveBeenCalledOnce();
          expect(test.show.mock.calls).toEqual(
            native
              ? [
                  [
                    expect.objectContaining({
                      chatTitle: 'Review the fix',
                      message: 'Your answer is needed',
                      sessionID: 'early',
                    }),
                  ],
                ]
              : []
          );
        } finally {
          await test.provider.dispose();
        }
      }
    );

    it('keeps a rename that arrives while the title is being read', async () => {
      const test = await createHarness();
      try {
        let finishRead: (session: { id: string; title: string }) => void = () => {};
        const read = new Promise<{ id: string; title: string }>(
          (resolve) => (finishRead = resolve)
        );
        test.server.request.mockImplementation((_method: string, path: string) =>
          path === '/session/early' ? read : Promise.resolve()
        );
        finishTurn(test.state);
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).not.toHaveBeenCalled();
        rename(test.state, 'Renamed chat');
        finishRead({ id: 'early', title: 'Fuzzy tests' });
        await vi.advanceTimersByTimeAsync(0);
        expect(test.show).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ chatTitle: 'Renamed chat' })
        );
        expect(test.state.titleFor('early')).toBe('Renamed chat');
      } finally {
        await test.provider.dispose();
      }
    });

    it('still notifies when the title read does not finish in time', async () => {
      const test = await createHarness();
      try {
        const deadline = new AbortController();
        vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
        test.server.request.mockImplementation((_method: string, path: string) =>
          path === '/session/early' ? new Promise(() => {}) : Promise.resolve()
        );
        finishTurn(test.state);
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).not.toHaveBeenCalled();
        deadline.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(test.show).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ chatTitle: 'Untitled chat' })
        );
      } finally {
        await test.provider.dispose();
      }
    });
  });

  it('uses the workspace folder display name as the project name', async () => {
    const test = await createHarness();
    try {
      test.contextProvider.context.workspaceFolders = [{ name: 'Friendly project', path: '/repo' }];
      test.vscode.workspace.workspaceFolders = [
        { name: 'Friendly project', uri: { fsPath: '/repo' }, index: 0 },
      ];
      test.state.markSessionBusy('root');
      test.state.handleServerEvent({ type: 'session.idle', properties: { sessionID: 'root' } });
      await vi.advanceTimersByTimeAsync(300);
      expect(test.show).toHaveBeenCalledWith({
        projectName: 'Project: Friendly project',
        chatTitle: 'Root conversation',
        message: 'Response ready',
        sessionID: 'root',
      });
    } finally {
      await test.provider.dispose();
    }
  });

  describe('a conversation moved from /origin to /decide', () => {
    const session = {
      id: 'moved',
      title: 'Update the compiler',
      directory: '/decide',
      projectID: 'project',
      version: '2',
      time: { created: 1, updated: 2 },
    };

    async function openWindow(root: string, storage?: string, hidden = false) {
      const contextProvider = createContextProvider();
      contextProvider.context.workspacePath = root;
      contextProvider.context.workspaceFolders = [{ name: root.slice(1), path: root }];
      contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
        path === root ? root : null
      );
      const workspaceState = createWorkspaceState();
      if (root === '/origin') {
        workspaceState.get.mockImplementation((key, fallback) =>
          key === 'varro.sessionTransfers'
            ? [
                {
                  server: 'http://127.0.0.1:4096',
                  origins: [root],
                  hiddenOrigins: hidden ? [root] : [],
                  session: { ...session, transfer: { originDirectory: root, available: false } },
                },
              ]
            : fallback
        );
      }
      const { provider } = await createSidebarProviderInstance({
        contextProvider,
        workspaceState,
        server: createServer({
          request: vi.fn(async (_method: string, path: string) =>
            path === '/session/moved' ? session : []
          ),
        }),
        globalStorageUri: storage ? { fsPath: storage, scheme: 'file', authority: '' } : undefined,
      });
      const { sessionState: state, restProxy } = provider as unknown as {
        sessionState: SessionStateManager;
        restProxy: RestProxy;
      };
      state.handleServerEvent({ type: 'session.updated', properties: { info: session } });
      // Even a hidden link can have a valid grant after an explicit history read.
      expect(await restProxy.authorizeSessionDirectory(session.id, session.directory)).toBe(true);
      const finish = (sessionID = session.id) => {
        state.markSessionBusy(sessionID);
        state.handleServerEvent({ type: 'session.idle', properties: { sessionID } });
      };
      return { provider, state, restProxy, finish };
    }

    it('keeps a hidden origin quiet even after the chat was authorized there', async () => {
      const test = await mockDesktopNotifications();
      vi.useFakeTimers();
      const origin = await openWindow('/origin', undefined, true);
      try {
        origin.finish();
        await vi.advanceTimersByTimeAsync(300);
        origin.state.handleServerEvent({
          type: 'session.updated',
          properties: { info: { ...session, id: 'child', parentID: session.id } },
        });
        origin.state.handleServerEvent({
          type: 'question.asked',
          properties: { id: 'question', sessionID: 'child', questions: [] },
        });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(test.show).not.toHaveBeenCalled();
        expect(test.sound).not.toHaveBeenCalled();
        expect(origin.state.pendingForUser.has('question')).toBe(true);
      } finally {
        await origin.provider.dispose();
      }
    });

    it.each([true, false])(
      'leaves alerts to the destination window (focused: %s)',
      async (focused) => {
        const fs = await vi.importActual<typeof FsPromises>('node:fs/promises');
        const storage = await fs.mkdtemp(join(tmpdir(), 'varro-moved-notifications-'));
        const test = await mockDesktopNotifications();
        const { NotificationWindows } = await import('./notification-windows');
        const registrations = vi.spyOn(NotificationWindows.prototype, 'select');
        const check = vi.spyOn(NotificationWindows.prototype, 'deliveryFilter');
        const origin = await openWindow('/origin', storage);
        const destination = await openWindow('/decide', storage);
        try {
          await Promise.all(registrations.mock.results.map((result) => result.value));
          vi.useFakeTimers();
          const onFocus = test.vscode.window.onDidChangeWindowState.mock.calls.at(-1)![0];
          const handler = test.vscode.window.registerUriHandler.mock.calls.at(-1)![0];
          const oldWindow = vi.spyOn(origin.provider, 'openSessionInSidebar').mockResolvedValue();
          const open = vi.spyOn(destination.provider, 'openSessionInSidebar').mockResolvedValue();
          // Both providers share the VS Code mock. Only the destination sees the focused event.
          origin.finish();
          test.vscode.window.state.focused = focused;
          destination.finish();
          test.vscode.window.state.focused = false;
          await vi.advanceTimersByTimeAsync(300);
          expect(check).toHaveBeenCalledOnce();
          await Promise.all(check.mock.results.map((result) => result.value));
          await vi.advanceTimersByTimeAsync(0);
          if (focused) {
            expect(test.show).not.toHaveBeenCalled();
            expect(test.sound).not.toHaveBeenCalled();
            return;
          }
          expect(test.show).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              projectName: 'Project: decide',
              sessionID: session.id,
            })
          );
          expect(test.sound).toHaveBeenCalledOnce();
          const sender = test.show.mock.contexts[0] as unknown as {
            notificationUrlFor(id: string): Promise<string>;
          };
          const url = new URL(await sender.notificationUrlFor(session.id));
          expect(url.searchParams.get('project')).toBe('/decide');
          await handler.handleUri({
            authority: url.hostname,
            path: url.pathname,
            query: url.search.slice(1),
          } as never);
          expect(open).toHaveBeenCalledExactlyOnceWith(session.id, '/decide', '/decide');
          expect(oldWindow).not.toHaveBeenCalled();
          test.vscode.window.state.focused = true;
          onFocus();
          expect(test.dismiss.mock.contexts[0]).toBe(test.show.mock.contexts[0]);
        } finally {
          await destination.provider.dispose();
          await origin.provider.dispose();
          await fs.rm(storage, { recursive: true, force: true });
        }
      }
    );

    it('keeps a visible link working when the destination window closes', async () => {
      const fs = await vi.importActual<typeof FsPromises>('node:fs/promises');
      const storage = await fs.mkdtemp(join(tmpdir(), 'varro-moved-notifications-'));
      const test = await mockDesktopNotifications();
      const origin = await openWindow('/origin', storage);
      try {
        const destination = await openWindow('/decide', storage);
        await destination.provider.dispose();
        origin.finish();
        await vi.waitFor(() =>
          expect(test.show).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ sessionID: session.id })
          )
        );
        expect(test.sound).toHaveBeenCalledOnce();
      } finally {
        await origin.provider.dispose();
        await fs.rm(storage, { recursive: true, force: true });
      }
    });

    it('leaves ordinary worktree chats in the same folder with their catalog owner', async () => {
      const fs = await vi.importActual<typeof FsPromises>('node:fs/promises');
      const storage = await fs.mkdtemp(join(tmpdir(), 'varro-worktree-notifications-'));
      const test = await mockDesktopNotifications();
      const { NotificationWindows } = await import('./notification-windows');
      const check = vi.spyOn(NotificationWindows.prototype, 'deliveryFilter');
      const origin = await openWindow('/origin', storage);
      try {
        vi.useFakeTimers();
        vi.spyOn(origin.restProxy, 'getAuthorizedSessionOwningRoot').mockReturnValue('/origin');
        origin.state.handleServerEvent({
          type: 'session.updated',
          properties: { info: { ...session, id: 'worktree' } },
        });
        origin.finish('worktree');
        await vi.advanceTimersByTimeAsync(300);
        expect(check).not.toHaveBeenCalled();
        expect(test.show).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionID: 'worktree' })
        );
      } finally {
        await origin.provider.dispose();
        await fs.rm(storage, { recursive: true, force: true });
      }
    });
  });

  it('lists all open roots with stable folder identities even when a saved workspace has no activity', async () => {
    const test = await createHarness();
    try {
      expect(test.trayProjects()).toEqual([
        { id: '/repo', name: 'repo', url: 'vscode://file/repo' },
      ]);
      test.vscode.workspace.workspaceFile = {
        scheme: 'file',
        path: '/work/Projects.code-workspace',
      };
      test.contextProvider.context.workspaceFolders = [
        { name: 'Repo', path: '/repo' },
        { name: 'Idle project', path: '/other' },
      ];
      test.vscode.workspace.workspaceFolders = [
        { name: 'Repo', uri: { fsPath: '/repo' }, index: 0 },
        { name: 'Idle project', uri: { fsPath: '/other' }, index: 1 },
      ];
      expect(test.traySnapshot()).toEqual([]);
      expect(test.trayProjects()).toEqual([
        { id: '/repo', name: 'Repo', url: 'vscode://file/work/Projects.code-workspace' },
        { id: '/other', name: 'Idle project', url: 'vscode://file/work/Projects.code-workspace' },
      ]);
      test.state.markSessionBusy('root');
      expect(test.traySnapshot()[0]).toMatchObject({
        projectID: '/repo',
        project: 'Repo',
        projectUrl: 'vscode://file/work/Projects.code-workspace',
      });
      test.contextProvider.context.workspaceFolders = [{ name: 'Renamed project', path: '/other' }];
      test.vscode.workspace.workspaceFolders = [
        { name: 'Renamed project', uri: { fsPath: '/other' }, index: 0 },
      ];
      expect(test.trayProjects()).toEqual([
        {
          id: '/other',
          name: 'Renamed project',
          url: 'vscode://file/work/Projects.code-workspace',
        },
      ]);
    } finally {
      await test.provider.dispose();
    }
  });

  it('keeps a restored chat running in the tray when the webview is working but host busy events are missing', async () => {
    const test = await createHarness();
    try {
      expect(test.state.busy.size).toBe(0);
      await test.provider.handleMessage({
        type: 'commands/state',
        payload: { canAbort: true, canSwitchSessions: true, model: null, sessionId: 'root' },
      });
      expect(test.traySnapshot()).toEqual([expect.objectContaining({ status: 'running' })]);
      const markerAt = Date.now();
      test.state.setSessionUnreadState('root', 'completed', true, '/repo', markerAt);
      expect(test.traySnapshot()).toEqual([expect.objectContaining({ status: 'running' })]);
      await test.provider.handleMessage({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: true, model: null, sessionId: 'root' },
      });
      expect(test.traySnapshot()).toEqual([expect.objectContaining({ status: 'completed' })]);
      await test.provider.handleMessage({
        type: 'session-read-state/update',
        payload: { sessionId: 'root', seenAt: markerAt },
      });
      expect(test.traySnapshot()).toEqual([]);
    } finally {
      await test.provider.dispose();
    }
  });

  it('does not let a delayed timestamp-free seen event clear a newer unread completion', async () => {
    const test = await createHarness();
    try {
      const markerAt = Date.now();
      await test.provider.handleMessage({
        type: 'session-read-state/update',
        payload: { sessionId: 'root', seenAt: markerAt - 1 },
      });
      test.state.setSessionUnreadState('root', 'completed', true, '/repo', markerAt);
      await test.provider.handleMessage({ type: 'session/seen', payload: { sessionId: 'root' } });
      expect(test.traySnapshot()).toEqual([
        expect.objectContaining({ status: 'completed', updatedAt: markerAt }),
      ]);
      await test.provider.handleMessage({
        type: 'session-read-state/update',
        payload: { sessionId: 'root', seenAt: markerAt },
      });
      expect(test.traySnapshot()).toEqual([]);
    } finally {
      await test.provider.dispose();
    }
  });

  it('refreshes projects from VS Code while the chat context still contains an older folder list', async () => {
    const test = await createHarness();
    try {
      test.vscode.workspace.workspaceFolders = [
        { name: 'Repo', uri: { fsPath: '/repo' }, index: 0 },
        { name: 'Added', uri: { fsPath: '/added' }, index: 1 },
      ];
      expect(test.trayProjects().map((project) => project.id)).toEqual(['/repo', '/added']);
      test.vscode.workspace.workspaceFolders = [];
      expect(test.trayProjects()).toEqual([]);
    } finally {
      await test.provider.dispose();
    }
  });

  it('keeps unread attention in a focused editor and clears errors only when seen', async () => {
    const test = await createHarness();
    try {
      test.vscode.window.state.focused = true;
      const failedAt = Date.now();
      const fail = (completed: number) =>
        test.state.handleServerEvent({
          type: 'message.updated',
          properties: {
            info: {
              id: `failed-${completed}`,
              sessionID: 'root',
              role: 'assistant',
              time: { created: completed - 1, completed },
              error: { name: 'UnknownError', data: { message: 'Failure' } },
            },
          },
        });
      fail(failedAt);
      expect(test.traySnapshot()).toEqual([
        expect.objectContaining({ status: 'error', updatedAt: failedAt }),
      ]);
      await test.provider.handleMessage({
        type: 'session-read-state/update',
        payload: { sessionId: 'root', seenAt: failedAt },
      });
      expect(test.traySnapshot()).toEqual([]);
      fail(failedAt);
      expect(test.traySnapshot()).toEqual([]);
      fail(failedAt + 1);
      expect(test.traySnapshot()).toEqual([
        expect.objectContaining({ status: 'error', updatedAt: failedAt + 1 }),
      ]);
      test.state.handleServerEvent({
        type: 'permission.asked',
        properties: { id: 'pending', sessionID: 'child', permission: 'edit', patterns: ['*'] },
      });
      test.state.revealPermission('pending');
      await test.provider.handleMessage({
        type: 'session-read-state/update',
        payload: { sessionId: 'root', seenAt: failedAt + 2 },
      });
      expect(test.traySnapshot()[0]?.status).toBe('permission');
      test.state.handleServerEvent({
        type: 'permission.replied',
        properties: { requestID: 'pending', sessionID: 'child' },
      });
      expect(test.traySnapshot()).toEqual([]);
      test.state.setSessionUnreadState('root', 'plan-ready', true, '/repo', failedAt + 3);
      expect(test.traySnapshot()[0]?.status).toBe('plan-ready');
    } finally {
      await test.provider.dispose();
    }
  });

  it('routes a project notification to its child chat in the originating window', async () => {
    const test = await createHarness();
    try {
      const provider = test.provider as unknown as {
        notificationWindowUrl(sessionID: string): Promise<string>;
      };
      const url = new URL(await provider.notificationWindowUrl('child'));
      expect(url.protocol).toBe('vscode:');
      expect(url.hostname).toBe('koltyakov.varro');
      expect(url.pathname).toBe('/notification');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        session: 'child',
        root: 'root',
        directory: '/repo',
        project: '/repo',
        origin: expect.any(String),
        windowId: '42',
      });
      const open = vi.spyOn(test.provider, 'openSessionInSidebar').mockResolvedValue();
      await test.vscode.window.registerUriHandler.mock.calls.at(-1)![0].handleUri({
        authority: url.hostname,
        path: url.pathname,
        query: url.search.slice(1),
      } as never);
      expect(open).toHaveBeenCalledExactlyOnceWith('child', '/repo', '/repo');
    } finally {
      await test.provider.dispose();
    }
  });

  it('keeps the session folder separate from the saved multi-root project used for reopening', async () => {
    const test = await createHarness();
    try {
      test.vscode.workspace.workspaceFile = {
        scheme: 'file',
        path: '/work/Projects.code-workspace',
        fsPath: '/work/Projects.code-workspace',
      };
      const provider = test.provider as unknown as {
        notificationWindowUrl(sessionID: string): Promise<string>;
      };
      test.contextProvider.context.workspacePath = '/another-root';
      const url = new URL(await provider.notificationWindowUrl('child'));
      expect(url.searchParams.get('directory')).toBe('/repo');
      expect(url.searchParams.get('project')).toBe('/work/Projects.code-workspace');
      test.vscode.env.asExternalUri.mockRejectedValueOnce(new Error('No callback'));
      expect(await provider.notificationWindowUrl('child')).toBe(
        'vscode://file/work/Projects.code-workspace?windowId=_blank'
      );
    } finally {
      await test.provider.dispose();
    }
  });

  it('routes a scratch notification to its originating window without opening a folder', async () => {
    const test = await createHarness();
    try {
      const scratch = '/varro/scratch folder';
      test.vscode.workspace.workspaceFolders = [];
      test.contextProvider.context.workspacePath = scratch;
      const provider = test.provider as unknown as {
        notificationWindowUrl(sessionID: string): Promise<string>;
      };
      const url = new URL(await provider.notificationWindowUrl('child'));
      expect(url.protocol).toBe('vscode:');
      expect(url.hostname).toBe('koltyakov.varro');
      expect(url.pathname).toBe('/notification');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        session: 'child',
        root: 'root',
        directory: scratch,
        origin: expect.any(String),
        windowId: '42',
      });
      expect(test.vscode.env.asExternalUri).toHaveBeenCalledOnce();
      const open = vi.spyOn(test.provider, 'openSessionInSidebar').mockResolvedValue();
      const handler = test.vscode.window.registerUriHandler.mock.calls.at(-1)?.[0];
      if (!handler) throw new Error('Missing notification URI handler');
      test.vscode.commands.executeCommand.mockClear();
      await handler.handleUri({
        authority: url.hostname,
        path: url.pathname,
        query: url.search.slice(1),
      } as never);
      expect(open).toHaveBeenCalledExactlyOnceWith('child', scratch, scratch);
      expect(test.vscode.commands.executeCommand).not.toHaveBeenCalled();
    } finally {
      await test.provider.dispose();
    }
  });

  it('opens a nested chat in its own directory under the authorized workspace root', async () => {
    const test = await createHarness();
    try {
      const nested = '/repo/work & notes';
      test.state.handleServerEvent({
        type: 'session.updated',
        properties: { info: { id: 'child', parentID: 'root', directory: nested } },
      });
      test.contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
        path === '/repo' ? path : null
      );
      const provider = test.provider as unknown as {
        notificationWindowUrl(id: string): Promise<string>;
        restProxy: RestProxy;
      };
      vi.spyOn(provider.restProxy, 'authorizeSessionDirectory').mockResolvedValue(true);
      vi.spyOn(provider.restProxy, 'getAuthorizedSessionOwningRoot').mockReturnValue('/repo');
      const url = new URL(await provider.notificationWindowUrl('child'));
      const open = vi.spyOn(test.provider, 'openSessionInSidebar');
      await test.vscode.window.registerUriHandler.mock.calls.at(-1)![0].handleUri({
        authority: url.hostname,
        path: url.pathname,
        query: url.search.slice(1),
      } as never);
      expect(open).toHaveBeenCalledExactlyOnceWith('child', nested, '/repo');
      expect(test.contextProvider.selectWorkspace).toHaveBeenCalledWith('/repo');
    } finally {
      await test.provider.dispose();
    }
  });

  it('opens the failed chat, not the chat on screen, from an in-app notification', async () => {
    const test = await createHarness();
    try {
      const nested = '/repo/nested';
      test.contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
        path === '/repo' ? path : null
      );
      const provider = test.provider as unknown as { restProxy: RestProxy };
      const authorize = vi
        .spyOn(provider.restProxy, 'authorizeSessionDirectory')
        .mockResolvedValue(true);
      const owner = vi
        .spyOn(provider.restProxy, 'getAuthorizedSessionOwningRoot')
        .mockReturnValue('/repo');
      vi.spyOn(
        test.provider as unknown as { isAnyChatVisible(): boolean },
        'isAnyChatVisible'
      ).mockReturnValue(false);
      const open = vi.spyOn(test.provider, 'openSessionInSidebar').mockResolvedValue();
      const fail = async (id: string, directory: string, action = Promise.resolve('Open Chat')) => {
        test.state.handleServerEvent({
          type: 'session.updated',
          properties: { info: { id, title: id, directory } },
        });
        test.vscode.window.showErrorMessage.mockReturnValueOnce(action as never);
        test.state.handleServerEvent({
          type: 'session.error',
          properties: { sessionID: id, error: { name: 'UnknownError' } },
        });
      };

      await fail('same-root', '/repo');
      await vi.waitFor(() => expect(open).toHaveBeenLastCalledWith('same-root', '/repo', '/repo'));
      expect(authorize).not.toHaveBeenCalled();

      await fail('nested-chat', nested);
      await vi.waitFor(() => expect(open).toHaveBeenLastCalledWith('nested-chat', nested, '/repo'));

      // The folder closes while the notification is still on screen.
      let click = (_action: string) => {};
      const pending = new Promise<string>((resolve) => (click = resolve));
      await fail('closed-folder', '/repo/closed', pending);
      await vi.waitFor(() =>
        expect(test.vscode.window.showErrorMessage).toHaveBeenLastCalledWith(
          expect.stringContaining('closed-folder'),
          'Open Chat'
        )
      );
      owner.mockReturnValue(undefined);
      click('Open Chat');
      await vi.waitFor(() =>
        expect(test.vscode.window.showWarningMessage).toHaveBeenCalledWith(
          'Varro could not open the notification chat: The chat workspace folder is not open in this window.'
        )
      );
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      await test.provider.dispose();
    }
  });

  it('retains the safe project-only link if a folder window callback cannot be issued', async () => {
    const test = await createHarness();
    try {
      test.vscode.env.asExternalUri.mockRejectedValueOnce(new Error('No callback'));
      const provider = test.provider as unknown as {
        notificationWindowUrl(id: string): Promise<string>;
      };
      expect(await provider.notificationWindowUrl('child')).toBe(
        'vscode://file/repo?windowId=_blank'
      );
    } finally {
      await test.provider.dispose();
    }
  });

  it.skipIf(process.platform !== 'darwin').each(['normal', 'missed'] as const)(
    'accepts a native macOS click before VS Code can route window 1 to window 14 (%s watch event)',
    async (delivery) => {
      const fs = await vi.importActual<typeof FsPromises>('node:fs/promises');
      const storage = await fs.mkdtemp(join(tmpdir(), 'varro-native-click-'));
      const { provider } = await createSidebarProviderInstance({
        globalStorageUri: { fsPath: storage, scheme: 'vscode-userdata', authority: '' },
      });
      try {
        const vscode = getVscodeMock();
        vscode.env.asExternalUri.mockImplementationOnce(async (uri) => ({
          toString: () => `${uri.toString()}&windowId=1`,
        }));
        const sender = provider as unknown as {
          notificationWindowUrl(id: string): Promise<string>;
          notificationClickRelay: { watcher: FSWatcher };
        };
        const url = new URL(await sender.notificationWindowUrl('requested'));
        const key = url.hash.slice(1);
        expect(key).toMatch(/^[a-f0-9]{64}$/);
        const open = vi.spyOn(provider, 'openSessionInSidebar').mockResolvedValue();
        vscode.commands.executeCommand.mockClear();
        if (delivery === 'missed') {
          // Simulate FSEvents losing the first mkdir without changing the marker or deadline.
          sender.notificationClickRelay.watcher.removeAllListeners('change');
        }
        await fs.mkdir(join(storage, 'notification-clicks', key));
        await vi.waitFor(() =>
          expect(open).toHaveBeenCalledExactlyOnceWith('requested', '/repo', '/repo')
        );
        expect(vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
          'workbench.action.focusWindow'
        );
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
        expect(await fs.readdir(join(storage, 'notification-clicks'))).toEqual([]);
      } finally {
        await provider.dispose();
        await fs.rm(storage, { recursive: true, force: true });
      }
    }
  );

  it('hands a misrouted notification back to the live sender without reopening its project', async () => {
    const fs = await vi.importActual<typeof FsPromises>('node:fs/promises');
    const storage = await fs.mkdtemp(join(tmpdir(), 'varro-click-'));
    const globalStorageUri = { fsPath: storage, scheme: 'file', authority: '' };
    const vscode = getVscodeMock();
    const { provider: sender } = await createSidebarProviderInstance({ globalStorageUri });
    const { provider: other, contextProvider } = await createSidebarProviderInstance({
      globalStorageUri,
    });
    try {
      const directory = '/repo';
      const state = (sender as unknown as { sessionState: SessionStateManager }).sessionState;
      state.handleServerEvent({
        type: 'session.updated',
        properties: { info: { id: 'child', parentID: 'root', directory } },
      });
      const url = new URL(
        await (
          sender as unknown as {
            notificationWindowUrl(id: string): Promise<string>;
          }
        ).notificationWindowUrl('child')
      );
      contextProvider.context.workspacePath = '/other';
      vscode.workspace.workspaceFolders = [{ name: 'other', uri: { fsPath: '/other' }, index: 0 }];
      const open = vi.spyOn(sender, 'openSessionInSidebar').mockResolvedValue();
      const wrongWindow = vi.spyOn(other, 'openSessionInSidebar');
      const handler = vscode.window.registerUriHandler.mock.calls.at(-1)![0];
      vscode.commands.executeCommand.mockClear();
      await handler.handleUri({
        authority: url.hostname,
        path: url.pathname,
        query: url.search.slice(1),
      } as never);
      expect(open).toHaveBeenCalledExactlyOnceWith('child', directory, directory);
      expect(wrongWindow).not.toHaveBeenCalled();
      expect(vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
        'workbench.action.focusWindow'
      );
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
      expect(await fs.readdir(join(storage, 'notification-clicks'))).toEqual([]);

      // Even a valid origin cannot be used to forward a different chat.
      url.searchParams.set('session', 'different');
      await handler.handleUri({
        authority: url.hostname,
        path: url.pathname,
        query: url.search.slice(1),
      } as never);
      expect(open).toHaveBeenCalledOnce();
      expect(wrongWindow).not.toHaveBeenCalled();
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.any(String),
        { modal: true, detail: directory },
        'Open Project in New Window'
      );
      expect(await fs.readdir(join(storage, 'notification-clicks'))).toEqual([]);
    } finally {
      await other.dispose();
      await sender.dispose();
      await fs.rm(storage, { recursive: true, force: true });
    }
  });

  it('handles a stale callback in a different window without navigating its chat', async () => {
    const test = await createHarness();
    const { provider: receiving } = await createSidebarProviderInstance();
    try {
      const sender = test.provider as unknown as {
        notificationWindowUrl(id: string): Promise<string>;
      };
      const url = new URL(await sender.notificationWindowUrl('child'));
      const handler = test.vscode.window.registerUriHandler.mock.calls.at(-1)![0];
      const click = () =>
        handler.handleUri({
          authority: url.hostname,
          path: url.pathname,
          query: url.search.slice(1),
        } as never);
      const sidebar = vi.spyOn(receiving, 'openSessionInSidebar');
      const editor = vi.spyOn(receiving, 'openSessionInEditor');
      test.vscode.commands.executeCommand.mockClear();
      await click();
      expect(test.vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.any(String),
        { modal: true, detail: '/repo' },
        'Open Project in New Window'
      );
      expect(test.vscode.commands.executeCommand).not.toHaveBeenCalled();
      test.vscode.window.showWarningMessage.mockResolvedValueOnce('Open Project in New Window');
      await click();
      expect(test.vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
        'vscode.openFolder',
        expect.objectContaining({ fsPath: '/repo' }),
        { forceNewWindow: true }
      );
      url.searchParams.delete('project'); // A scratch window has no project to reopen.
      test.vscode.commands.executeCommand.mockClear();
      await click();
      expect(test.vscode.window.showWarningMessage).toHaveBeenLastCalledWith(
        expect.stringContaining('no longer available')
      );
      expect(test.vscode.commands.executeCommand).not.toHaveBeenCalled();
      expect(sidebar).not.toHaveBeenCalled();
      expect(editor).not.toHaveBeenCalled();
    } finally {
      await receiving.dispose();
      await test.provider.dispose();
    }
  });

  it('does not fall back to opening scratch as a folder when window routing fails', async () => {
    const test = await createHarness();
    try {
      test.vscode.workspace.workspaceFolders = [];
      test.contextProvider.context.workspacePath = '/varro/scratch';
      test.vscode.env.asExternalUri.mockRejectedValueOnce(new Error('Window routing unavailable'));
      const provider = test.provider as unknown as {
        notificationWindowUrl(sessionID: string): Promise<string>;
      };
      await expect(provider.notificationWindowUrl('root')).rejects.toThrow(
        'Window routing unavailable'
      );
    } finally {
      await test.provider.dispose();
    }
  });

  it('asks about a refused connection again before opening a notification chat', async () => {
    const test = await createHarness();
    try {
      const open = vi.spyOn(test.provider, 'openSessionInSidebar').mockResolvedValue();
      const handler = test.vscode.window.registerUriHandler.mock.calls.at(-1)![0];
      const openLink = () =>
        handler.handleUri({
          authority: 'koltyakov.varro',
          path: '/notification',
          query: 'session=child&root=root&directory=%2Frepo',
        } as never);
      const openToast = async () => {
        test.vscode.window.showErrorMessage.mockResolvedValueOnce('Open Chat' as never);
        test.state.handleServerEvent({
          type: 'session.error',
          properties: { sessionID: 'root', error: { name: 'UnknownError' } },
        });
      };
      vi.spyOn(
        test.provider as unknown as { isAnyChatVisible(): boolean },
        'isAnyChatVisible'
      ).mockReturnValue(false);

      // A server that is only stopped keeps the chat opening at once.
      test.server.status = { state: 'stopped', url: '' };
      test.server.start.mockClear();
      await openLink();
      expect(open).toHaveBeenCalledOnce();
      expect(test.server.start).not.toHaveBeenCalled();

      test.server.isConnectionDeclined = true;
      test.server.start.mockRejectedValue(new ConnectionDeclinedError());
      await openLink();
      expect(test.server.start).toHaveBeenCalledExactlyOnceWith({ askAgain: true });
      expect(open).toHaveBeenCalledOnce();
      expect(test.vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('left untouched')
      );

      test.server.start.mockResolvedValue('http://127.0.0.1:4096');
      await openLink();
      expect(open).toHaveBeenCalledTimes(2);
      await openToast();
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(3));
      expect(test.server.start.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ askAgain: true }])
      );
    } finally {
      await test.provider.dispose();
    }
  });

  it('opens a notification chat in the sidebar and ignores unrelated or out-of-workspace links', async () => {
    const test = await createHarness();
    try {
      const open = vi.spyOn(test.provider, 'openSessionInSidebar').mockResolvedValue();
      const handler = test.vscode.window.registerUriHandler.mock.calls.at(-1)?.[0];
      if (!handler) throw new Error('Missing notification URI handler');
      const uri = {
        authority: 'koltyakov.varro',
        path: '/notification',
        query: 'session=child&root=root&directory=%2Frepo',
      };
      await handler.handleUri(uri as never);
      expect(open).toHaveBeenCalledExactlyOnceWith('child', '/repo', '/repo');
      await handler.handleUri({ ...uri, path: '/another-action' } as never);
      await handler.handleUri({ ...uri, query: 'session=%00bad' } as never);
      expect(open).toHaveBeenCalledOnce();
      test.contextProvider.getOpenWorkspaceRoot.mockReturnValue(null);
      await handler.handleUri(uri as never);
      expect(open).toHaveBeenCalledOnce();
      expect(test.vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('workspace folder is not open')
      );
    } finally {
      await test.provider.dispose();
    }
  });

  it.each([
    { windowFocused: true, chatFocused: true, visible: true, editorVisible: true, notify: false },
    { windowFocused: true, chatFocused: false, visible: true, editorVisible: true, notify: false },
    { windowFocused: false, chatFocused: true, visible: true, editorVisible: false, notify: true },
    {
      windowFocused: false,
      chatFocused: false,
      visible: false,
      editorVisible: false,
      notify: true,
    },
    { windowFocused: true, chatFocused: true, visible: false, editorVisible: false, notify: false },
    { windowFocused: false, chatFocused: false, visible: true, editorVisible: true, notify: true },
    {
      windowFocused: false,
      chatFocused: false,
      visible: false,
      editorVisible: true,
      notify: true,
    },
  ])(
    'uses originating window focus independently of chat focus and visibility: %o',
    async (scenario) => {
      const test = await createHarness();
      try {
        test.vscode.window.state.focused = scenario.windowFocused;
        test.editorVisible.mockResolvedValue(scenario.editorVisible);
        test.view.visible = scenario.visible;
        await test.provider.handleMessage({
          type: 'webview/focus',
          payload: { focused: scenario.chatFocused },
        });
        test.state.handleServerEvent({
          type: 'question.asked',
          properties: { id: 'question', sessionID: 'child', questions: [] },
        });
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).toHaveBeenCalledTimes(Number(scenario.notify));
        expect(test.sound).toHaveBeenCalledTimes(Number(scenario.notify));
        expect(test.editorVisible).not.toHaveBeenCalled();
      } finally {
        await test.provider.dispose();
      }
    }
  );

  describe.each(['permission', 'question', 'completed', 'plan-ready'] as const)(
    '%s in an unfocused window while another VS Code window is active',
    (kind) => {
      it.each([
        { native: true, sound: true },
        { native: true, sound: false },
        { native: false, sound: true },
        { native: false, sound: false },
      ])('honors notification settings: %o', async ({ native, sound }) => {
        const test = await createHarness();
        try {
          const config = test.vscode.workspace.getConfiguration('varro.notifications');
          await config.update('native', native);
          await config.update('sound', {
            permission: sound,
            question: sound,
            completed: sound,
            planReady: sound,
          });
          // Another visible editor window must not override this window's focus state.
          test.editorVisible.mockResolvedValue(true);
          test.vscode.window.state.focused = false;
          test.view.visible = true;
          await test.provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
          if (kind === 'permission') {
            test.state.handleServerEvent({
              type: 'permission.asked',
              properties: { id: 'permission', sessionID: 'child', permission: 'bash' },
            });
            test.state.revealPermission('permission');
          } else if (kind === 'question') {
            test.state.handleServerEvent({
              type: 'question.asked',
              properties: { id: 'question', sessionID: 'child', questions: [] },
            });
          } else {
            if (kind === 'plan-ready') test.state.setSessionAgent('root', 'plan');
            test.state.markSessionBusy('root');
            test.state.handleServerEvent({
              type: 'session.idle',
              properties: { sessionID: 'root' },
            });
          }
          await vi.advanceTimersByTimeAsync(300);
          expect(test.show).toHaveBeenCalledTimes(Number(native));
          expect(test.sound).toHaveBeenCalledTimes(Number(sound));
          expect(test.editorVisible).not.toHaveBeenCalled();
        } finally {
          await test.provider.dispose();
        }
      });
    }
  );

  it.each([
    { focused: false, timed: true, notified: 1 },
    { focused: false, timed: false, notified: 1 },
    { focused: true, timed: true, notified: 0 },
  ])(
    'reports a finished run once after a read of its earlier step (focused: $focused, timed: $timed)',
    async ({ focused, timed, notified }) => {
      const test = await createHarness();
      try {
        test.vscode.window.state.focused = focused;
        const stepAt = Date.now() + 1_000;
        const finishedAt = stepAt + 8_000;
        const status = (type: 'busy' | 'idle', timestamp?: number) =>
          test.state.handleServerEvent({
            type: 'session.status',
            properties: { sessionID: 'root', status: { type }, timestamp },
          });
        status('busy');
        status('idle', timed ? finishedAt : undefined);

        // Both read messages arrive while the alert waits for its batch.
        await vi.advanceTimersByTimeAsync(100);
        await test.provider.handleMessage({
          type: 'session-unread-state/update',
          payload: {
            sessionId: 'root',
            directory: '/repo',
            kind: 'completed',
            unread: false,
            markerAt: stepAt,
          },
        });
        await test.provider.handleMessage({
          type: 'session-read-state/update',
          payload: { sessionId: 'root', seenAt: stepAt },
        });
        expect(test.show).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(test.show).toHaveBeenCalledTimes(notified);
        expect(test.sound).toHaveBeenCalledTimes(notified);
        // Without a server time the host cannot tell which reply was read.
        if (timed)
          expect(test.traySnapshot()).toEqual([
            expect.objectContaining({ status: 'completed', updatedAt: finishedAt }),
          ]);
      } finally {
        await test.provider.dispose();
      }
    }
  );

  it('keeps other sessions quiet while the VS Code window is focused', async () => {
    const test = await createHarness();
    try {
      test.vscode.window.state.focused = true;
      await test.provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      test.state.handleServerEvent({
        type: 'question.asked',
        properties: { id: 'question', sessionID: 'other', questions: [] },
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(test.show).not.toHaveBeenCalled();
    } finally {
      await test.provider.dispose();
    }
  });

  it('dismisses delivered banners on window focus without acknowledging unread chats', async () => {
    const test = await createHarness();
    try {
      test.state.markSessionBusy('root');
      test.state.handleServerEvent({ type: 'session.idle', properties: { sessionID: 'root' } });
      test.state.setSessionUnreadState('root', 'completed', true, '/repo', Date.now());
      await vi.advanceTimersByTimeAsync(300);
      expect(test.show).toHaveBeenCalledOnce();
      const unread = test.traySnapshot();
      const onFocus = test.vscode.window.onDidChangeWindowState.mock.calls.at(-1)?.[0];
      if (!onFocus) throw new Error('Missing window focus listener');
      onFocus();
      expect(test.dismiss).not.toHaveBeenCalled();
      test.vscode.window.state.focused = true;
      onFocus();
      onFocus();
      expect(test.dismiss).toHaveBeenCalledOnce();
      expect(test.traySnapshot()).toEqual(unread);
      expect(test.state.completed.has('root')).toBe(true);
    } finally {
      await test.provider.dispose();
    }
  });

  it.each([
    { setting: 'permission', kind: 'permission' },
    { setting: 'question', kind: 'question' },
    { setting: 'completed', kind: 'completed' },
    { setting: 'planReady', kind: 'plan-ready' },
  ] as const)(
    'applies the $setting checkbox independently of OS banners',
    async ({ setting, kind }) => {
      const test = await createHarness();
      try {
        const sound = { permission: true, question: true, completed: true, planReady: true };
        sound[setting] = false;
        await test.vscode.workspace.getConfiguration('varro.notifications').update('sound', sound);
        if (kind === 'permission') {
          test.state.handleServerEvent({
            type: 'permission.asked',
            properties: { id: 'permission', sessionID: 'child', permission: 'bash' },
          });
          test.state.revealPermission('permission');
        } else if (kind === 'question') {
          test.state.handleServerEvent({
            type: 'question.asked',
            properties: { id: 'question', sessionID: 'child', questions: [] },
          });
        } else {
          if (kind === 'plan-ready') test.state.setSessionAgent('root', 'plan');
          test.state.markSessionBusy('root');
          test.state.handleServerEvent({ type: 'session.idle', properties: { sessionID: 'root' } });
        }
        await vi.advanceTimersByTimeAsync(300);
        expect(test.sound).not.toHaveBeenCalled();
        expect(test.show).toHaveBeenCalledOnce();
      } finally {
        await test.provider.dispose();
      }
    }
  );

  it('shows native delivery failures once while keeping sound working', async () => {
    const test = await createHarness();
    try {
      test.show.mockRejectedValue(new Error('Notification service unavailable.'));
      test.vscode.window.showWarningMessage.mockClear();
      for (const id of ['first', 'second']) {
        test.state.handleServerEvent({
          type: 'question.asked',
          properties: { id, sessionID: 'child', questions: [] },
        });
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(test.sound).toHaveBeenCalledTimes(2);
      expect(test.vscode.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith(
        'Varro could not show a system notification: Notification service unavailable.',
        'Show Output'
      );
    } finally {
      await test.provider.dispose();
    }
  });

  it.each([
    { value: { question: true }, plays: true },
    { value: { permission: true }, plays: false },
    { value: {}, plays: false },
    { value: true, plays: true },
    { value: false, plays: false },
  ])('reads the single sound setting $value', async ({ value, plays }) => {
    const test = await createHarness();
    try {
      await test.vscode.workspace.getConfiguration('varro.notifications').update('sound', value);
      test.state.handleServerEvent({
        type: 'question.asked',
        properties: { id: 'question', sessionID: 'child', questions: [] },
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(test.sound).toHaveBeenCalledTimes(Number(plays));
      expect(test.show).toHaveBeenCalledOnce();
    } finally {
      await test.provider.dispose();
    }
  });

  it.each(['message.updated', 'session.next.step.ended'] as const)(
    'notifies for a completed reply through %s once the server is idle',
    async (type) => {
      const test = await createHarness();
      try {
        test.vscode.window.state.focused = false;
        await test.provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
        test.state.handleServerEvent({
          type: 'session.status',
          properties: { sessionID: 'root', status: { type: 'busy' } },
        });
        const terminal: ServerEvent =
          type === 'message.updated'
            ? {
                type,
                properties: {
                  info: {
                    id: 'reply',
                    sessionID: 'root',
                    role: 'assistant',
                    finish: 'stop',
                    time: { created: 1, completed: Date.now() },
                  },
                },
              }
            : {
                type,
                properties: {
                  sessionID: 'root',
                  assistantMessageID: 'reply',
                  finish: 'stop',
                  timestamp: Date.now(),
                },
              };
        test.state.handleServerEvent(terminal);
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).not.toHaveBeenCalled();
        test.state.handleServerEvent({
          type: 'session.status',
          properties: { sessionID: 'root', status: { type: 'idle' } },
        });
        test.state.handleServerEvent(terminal);
        test.state.handleServerEvent({ type: 'session.idle', properties: { sessionID: 'root' } });
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).toHaveBeenCalledExactlyOnceWith({
          projectName: 'Project: repo',
          chatTitle: 'Root conversation',
          message: 'Response ready',
          sessionID: 'root',
        });
        expect(test.sound).toHaveBeenCalledOnce();

        // A second user turn must have its own completion notification.
        test.state.markSessionBusy('root');
        test.state.handleServerEvent({ type: 'session.idle', properties: { sessionID: 'root' } });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(test.show).toHaveBeenCalledTimes(2);
      } finally {
        await test.provider.dispose();
      }
    }
  );

  it('reports a completed plan as ready for review', async () => {
    const test = await createHarness();
    try {
      test.state.setSessionAgent('root', 'plan');
      test.state.markSessionBusy('root');
      test.state.handleServerEvent({ type: 'session.idle', properties: { sessionID: 'root' } });
      await vi.advanceTimersByTimeAsync(300);
      expect(test.show).toHaveBeenCalledExactlyOnceWith({
        projectName: 'Project: repo',
        chatTitle: 'Root conversation',
        message: 'Plan ready for review',
        sessionID: 'root',
      });
      expect(test.sound).toHaveBeenCalledOnce();
    } finally {
      await test.provider.dispose();
    }
  });

  it.each([
    'focused',
    'child',
    'cancelled',
    'failed',
    'continuing',
    'history',
    'disabled',
  ] as const)('does not emit a completion notification for %s', async (reason) => {
    const test = await createHarness(reason !== 'disabled');
    try {
      const sessionID = reason === 'child' ? 'child' : 'root';
      if (reason === 'focused') test.vscode.window.state.focused = true;
      if (reason === 'focused')
        await test.provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      if (reason !== 'history') test.state.markSessionBusy(sessionID);
      if (reason === 'cancelled' || reason === 'failed') {
        test.state.handleServerEvent({
          type: 'session.error',
          properties: {
            sessionID,
            error: {
              name: reason === 'cancelled' ? 'MessageAbortedError' : 'UnknownError',
              data: { message: 'Stopped' },
            },
          },
        });
      } else if (reason === 'continuing') {
        test.state.handleServerEvent({
          type: 'session.next.step.ended',
          properties: { sessionID, finish: 'stop', executionContinues: true },
        });
      } else {
        test.state.handleServerEvent({ type: 'session.idle', properties: { sessionID } });
      }
      if (reason === 'history')
        test.state.setSessionUnreadState(sessionID, 'completed', true, '/repo', 2);
      await vi.advanceTimersByTimeAsync(300);
      expect(test.show).not.toHaveBeenCalled();
      expect(test.sound).not.toHaveBeenCalled();
    } finally {
      await test.provider.dispose();
    }
  });

  it.each(['new-turn', 'pending-child', 'seen-in-background'] as const)(
    'rechecks completion after %s without relying on unread markers',
    async (change) => {
      const test = await createHarness();
      try {
        test.vscode.window.state.focused = false;
        test.state.markSessionBusy('root');
        test.state.handleServerEvent({ type: 'session.idle', properties: { sessionID: 'root' } });
        if (change === 'new-turn') test.state.markSessionBusy('root');
        if (change === 'pending-child')
          test.state.handleServerEvent({
            type: 'permission.asked',
            properties: { id: 'late-permission', sessionID: 'child', permission: 'bash' },
          });
        if (change === 'seen-in-background') test.state.acknowledgeCompletedSession('root');
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).toHaveBeenCalledTimes(change === 'seen-in-background' ? 1 : 0);
        expect(test.sound).toHaveBeenCalledTimes(change === 'seen-in-background' ? 1 : 0);
      } finally {
        await test.provider.dispose();
      }
    }
  );

  it.each(['permission.asked', 'permission.v2.asked'] as const)(
    'keeps automatic %s quiet and notifies only after manual reveal',
    async (type) => {
      const test = await createHarness();
      const ask = (id: string): ServerEvent =>
        type === 'permission.asked'
          ? { type, properties: { id, sessionID: 'child', permission: 'bash' } }
          : { type, properties: { id, sessionID: 'child', action: 'bash', resources: ['*'] } };
      try {
        test.state.handleServerEvent(ask('auto'));
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).not.toHaveBeenCalled();
        test.state.handleServerEvent(
          type === 'permission.asked'
            ? { type: 'permission.replied', properties: { requestID: 'auto', sessionID: 'child' } }
            : {
                type: 'permission.v2.replied',
                properties: { requestID: 'auto', sessionID: 'child', reply: { type: 'once' } },
              }
        );
        await vi.advanceTimersByTimeAsync(AUTO_APPROVE_JUDGE_TIMEOUT_MS);
        expect(test.sound).not.toHaveBeenCalled();
        test.state.handleServerEvent(ask('manual'));
        test.state.revealPermission('manual');
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).toHaveBeenCalledOnce();
        expect(test.sound).toHaveBeenCalledOnce();
      } finally {
        await test.provider.dispose();
      }
    }
  );

  it('notifies after the judge timeout without any webview reveal', async () => {
    const test = await createHarness();
    try {
      test.view.visible = false;
      test.state.handleServerEvent({
        type: 'permission.asked',
        properties: { id: 'timeout', sessionID: 'child', permission: 'bash' },
      });
      await vi.advanceTimersByTimeAsync(AUTO_APPROVE_JUDGE_TIMEOUT_MS + 300);
      expect(test.sound).toHaveBeenCalledOnce();
    } finally {
      await test.provider.dispose();
    }
  });

  it.each(['disabled', 'remote', 'other-workspace'] as const)(
    'does not deliver when %s',
    async (reason) => {
      const test = await createHarness(reason !== 'disabled');
      try {
        if (reason === 'remote') test.vscode.env.remoteName = 'ssh-remote';
        test.state.handleServerEvent({
          type: 'question.asked',
          workspaceDirectory: reason === 'other-workspace' ? '/other' : '/repo',
          properties: { id: 'question', sessionID: 'other', questions: [] },
        });
        await vi.advanceTimersByTimeAsync(300);
        expect(test.show).not.toHaveBeenCalled();
        expect(test.sound).not.toHaveBeenCalled();
      } finally {
        await test.provider.dispose();
      }
    }
  );
});
