/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- The panel fixture implements the VS Code host boundary and inspects private lifecycle state used by these tests. */
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  attachTestView,
  createContextProvider,
  createServer,
  createSidebarProviderInstance,
  createStoredWorkspaceState,
  createWorkspaceState,
  getVscodeMock,
  waitFor,
} from './sidebar-provider.test-support';
import type {
  DroppedFile,
  EditorContext,
  QueuedMessageSnapshot,
  ServerEvent,
  SiblingWorkspaceAlert,
} from '../shared/protocol';
import type { ConnectionNotices, ConnectionReport } from '../shared/connection-notices';
import type { SessionStateManager } from './session-state-manager';
import { parseExtensionMessage } from '../shared/extension-message';
import { projectV2Event } from './opencode/v2/events';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const LABELED_WORKTREE_READS = [
  ['session list', '/session?limit=300'],
  ['scope options', '/varro/session-history-scope?directory=%2Frepo&options=true'],
  ['session location', '/varro/session/s-main/location'],
] as const;

/**
 * A V2 sidebar whose labeled reads use project `git`. `inventory` answers each worktree
 * inventory read, so a test can hold one open or fail it.
 */
type WorktreeInventory = Array<{ strategy: string; directory: string }>;

async function createWorktreeLabelProvider(
  inventory: () => Promise<WorktreeInventory> = async () => [
    { strategy: 'git', directory: '/linked' },
  ]
) {
  const session = { id: 's-main', directory: '/repo', projectID: 'git', title: 'Main' };
  const request = vi.fn(async (_method: string, path: string) => {
    const pathname = new URL(path, 'http://localhost').pathname;
    if (path === '/project/current') return { id: 'git', vcs: 'git', worktree: '/repo' };
    if (path.startsWith('/experimental/worktree?')) return inventory();
    if (path.startsWith('/experimental/session?')) return { data: [session] };
    if (pathname === `/session/${session.id}`) return session;
    if (pathname === '/session') return [session];
    return [];
  });
  const server = createServer({ apiVersion: 2, isAttachOnly: true, request });
  const created = await createSidebarProviderInstance({ server });
  const { posted } = attachTestView(created.provider);
  const eventHandler = server.on.mock.calls.find(([type]) => type === 'event')?.[1] as
    | ((event: unknown) => void)
    | undefined;
  if (!eventHandler) throw new Error('Missing server event listener');
  let nextEvent = 0;
  return {
    ...created,
    posted,
    inventoryReads: () =>
      request.mock.calls.filter(([, path]) => path.startsWith('/experimental/worktree?')).length,
    /** Sends OpenCode's V2 event through the transport projection and the bridge. */
    worktreeUpdated: () => {
      nextEvent += 1;
      for (const event of projectV2Event({
        id: `evt_worktree_${nextEvent}`,
        created: Date.now(),
        type: 'worktree.updated',
        data: { projectID: 'git' },
      }))
        eventHandler(event);
    },
  };
}

function countCatalogInvalidations(messages: readonly unknown[]) {
  return messages.filter(
    (message) => (message as { type?: string }).type === 'session/catalog-invalidated'
  ).length;
}

function findApiResponse(messages: readonly unknown[], id: number) {
  return messages.find(
    (message) =>
      (message as { type?: string }).type === 'api/response' &&
      (message as { payload: { id: number } }).payload.id === id
  ) as { payload: { data?: unknown; error?: unknown } } | undefined;
}

/** Sends one API request from `receive` and waits for its successful answer in `messages`. */
async function readThroughView(
  receive: (message: unknown) => void | Promise<void>,
  messages: () => readonly unknown[],
  id: number,
  path: string
) {
  await receive({ type: 'api/request', payload: { id, method: 'GET', path } });
  await waitFor(() => {
    const response = findApiResponse(messages(), id);
    expect(response?.payload.error).toBeUndefined();
    expect(response?.payload.data).toBeDefined();
  });
}

it.each([undefined, { fsPath: '/private/lookup-state', scheme: 'file', authority: '' }])(
  'opens only the project window for a cross-project reference with storage %j',
  async (globalStorageUri) => {
    const reference = { id: 'ses_other', title: 'Other', directory: '/other' };
    const server = createServer({ request: vi.fn(async () => reference) });
    const { provider } = await createSidebarProviderInstance({ server, globalStorageUri });
    const openEditor = vi.spyOn(provider, 'openSessionInEditor');
    const openSidebar = vi.spyOn(provider, 'openSessionInSidebar');
    attachTestView(provider);
    try {
      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 99, method: 'POST', path: '/varro/session/ses_other/reference' },
      });
      expect(getVscodeMock().commands.executeCommand).toHaveBeenCalledWith(
        'vscode.openFolder',
        expect.objectContaining({ fsPath: '/other' }),
        { forceNewWindow: true }
      );
      expect(openEditor).not.toHaveBeenCalled();
      expect(openSidebar).not.toHaveBeenCalled();
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
      expect(server.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    } finally {
      await provider.dispose();
    }
  }
);

it('reveals the sending session once, in the window that owns its workspace', async () => {
  const fs = await vi.importActual<typeof FsPromises>('node:fs/promises');
  const storage = await fs.mkdtemp(join(tmpdir(), 'varro-sender-'));
  const globalStorageUri = { fsPath: storage, scheme: 'file', authority: '' };
  const reference = { id: 'ses_other', title: 'Other', directory: '/other' };
  const server = createServer({ request: vi.fn(async () => reference) });
  const { provider } = await createSidebarProviderInstance({ server, globalStorageUri });
  attachTestView(provider);
  const vscode = getVscodeMock();
  try {
    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 99,
        method: 'POST',
        path: '/varro/session/ses_other/reference',
        body: { reveal: true },
      },
    });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'vscode.openFolder',
      expect.objectContaining({ fsPath: '/other' }),
      { forceNewWindow: true }
    );
    expect(await fs.readdir(join(storage, 'session-opens'))).toHaveLength(1);
    vscode.workspace.workspaceFolders = [{ name: 'other', uri: { fsPath: '/other' }, index: 0 }];
    const target = await createSidebarProviderInstance({ server, globalStorageUri });
    try {
      const open = vi.spyOn(target.provider, 'openSessionInSidebar');
      await waitFor(() =>
        expect(open).toHaveBeenCalledExactlyOnceWith('ses_other', '/other', '/other')
      );
      expect(server.request).toHaveBeenCalledWith('GET', '/session/ses_other', undefined, {
        directory: '/other',
      });
      expect(await fs.readdir(join(storage, 'session-opens'))).toEqual([]);
    } finally {
      await target.provider.dispose();
    }
  } finally {
    await provider.dispose();
    await fs.rm(storage, { recursive: true, force: true });
  }
});

function lastEditorContext(messages: unknown[]) {
  return (messages as Array<{ type?: string; payload?: EditorContext }>)
    .filter((message) => message.type === 'context/update')
    .at(-1)?.payload;
}

function lastSiblingWorkspaceAlerts(messages: unknown[]) {
  return (messages as Array<{ type?: string; payload?: SiblingWorkspaceAlert[] }>)
    .filter((message) => message.type === 'sibling-workspace-alerts/update')
    .at(-1)?.payload;
}

function lastConnectionNotices(editor: ReturnType<typeof createPanel>) {
  return editor.panel.webview.postMessage.mock.calls
    .map(([message]) => message as { type?: string; payload?: ConnectionNotices })
    .filter((message) => message.type === 'connection-notices/update')
    .at(-1)?.payload;
}

function createPanel() {
  const messageListeners: Array<(message: unknown) => void> = [];
  const disposeListeners: Array<() => void> = [];
  const viewStateListeners: Array<(event: { webviewPanel: unknown }) => void> = [];
  const registeredDisposables: Array<{ dispose: ReturnType<typeof vi.fn> }> = [];
  const registration = () => {
    const disposable = { dispose: vi.fn() };
    registeredDisposables.push(disposable);
    return disposable;
  };
  const panel = {
    title: '',
    iconPath: undefined as unknown,
    options: { retainContextWhenHidden: true },
    visible: true,
    active: false,
    viewColumn: 2,
    reveal: vi.fn(),
    dispose: vi.fn(() => {
      for (const listener of disposeListeners) listener();
    }),
    webview: {
      cspSource: 'vscode-webview-resource:',
      options: {},
      html: '',
      postMessage: vi.fn<(_message: unknown) => boolean | Promise<boolean>>(() => true),
      onDidReceiveMessage: vi.fn((listener: (message: unknown) => void) => {
        messageListeners.push(listener);
        return registration();
      }),
      asWebviewUri: vi.fn((uri: { toString(): string }) => uri),
    },
    onDidDispose: vi.fn((listener: () => void) => {
      disposeListeners.push(listener);
      return registration();
    }),
    onDidChangeViewState: vi.fn((listener: (event: { webviewPanel: unknown }) => void) => {
      viewStateListeners.push(listener);
      return registration();
    }),
  };
  return {
    panel,
    registeredDisposables,
    receive: (message: unknown) => messageListeners.at(-1)?.(message),
    ready: () => {
      const documentId = panel.webview.html.match(/"documentId":(\d+)/)?.[1];
      expect(documentId).toBeDefined();
      messageListeners.at(-1)?.({ type: 'ready', payload: { documentId: Number(documentId) } });
    },
    setVisible: (visible: boolean) => {
      panel.visible = visible;
      for (const listener of viewStateListeners) listener({ webviewPanel: panel });
    },
    setActive: (active: boolean) => {
      panel.active = active;
      for (const listener of viewStateListeners) listener({ webviewPanel: panel });
    },
  };
}

type TestProvider = Awaited<ReturnType<typeof createSidebarProviderInstance>>['provider'];

/** A provider whose global workspace is `/repo-a`, with the sidebar view attached. */
async function createRepoAProvider() {
  const contextProvider = createContextProvider();
  contextProvider.context.workspacePath = '/repo-a';
  const instance = await createSidebarProviderInstance({ contextProvider });
  return { ...instance, posted: attachTestView(instance.provider).posted };
}

async function openNewEditorPanel(provider: TestProvider) {
  const editor = createPanel();
  getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
  await provider.openNewEditor();
  return editor;
}

/** Restores `editor-first` and `editor-second` panels and waits for both editor surfaces. */
async function restoreTwoEditors(provider: TestProvider, workspacePaths?: [string, string]) {
  const first = createPanel();
  const second = createPanel();
  await provider.deserializeWebviewPanel(first.panel as never, {
    'varro.editorViewId': 'editor-first',
    ...(workspacePaths && { 'varro.workspacePath': workspacePaths[0] }),
  });
  await provider.deserializeWebviewPanel(second.panel as never, {
    'varro.editorViewId': 'editor-second',
    ...(workspacePaths && { 'varro.workspacePath': workspacePaths[1] }),
  });
  await waitFor(() => expect(first.panel.webview.html).toContain('varro-editor-surface'));
  await waitFor(() => expect(second.panel.webview.html).toContain('varro-editor-surface'));
  return { first, second };
}

/** Restores two ready editors and waits until `editor-first` owns permission automation. */
async function restoreTwoReadyEditors(provider: TestProvider) {
  const editors = await restoreTwoEditors(provider);
  editors.first.receive({ type: 'ready' });
  editors.second.receive({ type: 'ready' });
  await waitFor(() =>
    expect(editors.first.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'permission-automation/update',
      payload: expect.objectContaining({ owner: true }),
    })
  );
  return editors;
}

function sessionStateOf(provider: TestProvider) {
  return (provider as unknown as { sessionState: SessionStateManager }).sessionState;
}

function waitForEditorWorkspace(editor: ReturnType<typeof createPanel>, workspacePath: string) {
  return waitFor(() =>
    expect(
      lastEditorContext(editor.panel.webview.postMessage.mock.calls.map(([message]) => message))
        ?.workspacePath
    ).toBe(workspacePath)
  );
}

describe('SidebarProvider editor panels', () => {
  it('excludes selected providers only from visible chats in this window', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { ProviderLimitStatusBar } = await import('./provider-limits/status-bar');
    const excluded = vi.spyOn(ProviderLimitStatusBar.prototype, 'setVisibleChatProviders');
    const sidebar = createPanel();
    const editor = createPanel();
    try {
      await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
      await waitFor(() => expect(sidebar.panel.webview.html).toContain('documentId'));
      sidebar.ready();
      sidebar.receive({
        type: 'commands/state',
        payload: {
          canAbort: false,
          canSwitchSessions: false,
          model: { providerID: 'openai', modelID: 'gpt' },
        },
      });
      await waitFor(() => expect(excluded).toHaveBeenLastCalledWith(['openai']));

      getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
      await provider.openNewEditor();
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      editor.receive({
        type: 'commands/state',
        payload: {
          canAbort: false,
          canSwitchSessions: false,
          model: { providerID: 'anthropic', modelID: 'claude' },
        },
      });
      await waitFor(() => expect(excluded).toHaveBeenLastCalledWith(['openai', 'anthropic']));
      editor.setVisible(false);
      expect(excluded).toHaveBeenLastCalledWith(['openai']);
      editor.setVisible(true);
      expect(excluded).toHaveBeenLastCalledWith(['openai', 'anthropic']);
      sidebar.setVisible(false);
      expect(excluded).toHaveBeenLastCalledWith(['anthropic']);
      sidebar.setVisible(true);
      expect(excluded).toHaveBeenLastCalledWith(['openai', 'anthropic']);

      await provider.handleMessage({
        type: 'commands/state',
        payload: {
          canAbort: false,
          canSwitchSessions: false,
          model: { providerID: 'openai', modelID: 'gpt' },
          modelVisible: false,
        },
      });
      expect(excluded).toHaveBeenLastCalledWith(['anthropic']);
      await provider.handleMessage({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: false, model: null },
      });
      expect(excluded).toHaveBeenLastCalledWith(['anthropic']);
      editor.panel.dispose();
      expect(excluded).toHaveBeenLastCalledWith([]);
    } finally {
      excluded.mockRestore();
      await provider.dispose();
    }
  });

  it('refreshes cached history options without forwarding unlisted session details', async () => {
    const rows: { id: string; directory: string; projectID: string }[] = [];
    const server = createServer({
      apiVersion: 2,
      isAttachOnly: true,
      request: vi.fn(async (_method: string, path: string) => {
        if (path === '/project/current') return { id: 'git', vcs: 'git', worktree: '/repo' };
        if (path.startsWith('/experimental/worktree?'))
          return rows.some((row) => row.directory === '/linked')
            ? [{ strategy: 'git', directory: '/linked' }]
            : [];
        if (path.startsWith('/experimental/session?')) return { data: [...rows] };
        return [];
      }),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    const readOptions = (id: number) =>
      provider.handleMessage({
        type: 'api/request',
        payload: {
          id,
          method: 'GET',
          path: '/varro/session-history-scope?directory=%2Frepo&options=true',
        },
      });
    const notify = (directory: string, projectID: string, parentID?: string) => {
      const info = { id: `s${rows.length}`, directory, projectID, parentID };
      rows.push(info);
      provider.post({
        type: 'server/event',
        payload: { type: 'session.created', properties: { info } },
      });
    };
    try {
      await readOptions(9150);
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 9150, data: { nested: false, worktree: false } },
      });
      posted.length = 0;
      notify('/repo-other', 'other');
      notify('/repo/sub', 'other', 'parent');
      notify('/repo', 'git');
      expect(posted).not.toContainEqual({ type: 'session/history-options-invalidated' });
      posted.length = 0;
      notify('/linked', 'git');
      expect(posted).toContainEqual({ type: 'session/history-options-invalidated' });
      posted.length = 0;
      notify('/linked', 'git');
      expect(posted).toContainEqual({ type: 'session/history-options-invalidated' });
      await readOptions(9151);
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 9151, data: { nested: false, worktree: true, worktrees: ['/linked'] } },
      });
      expect(posted).not.toContainEqual(
        expect.objectContaining({
          type: 'server/event',
          payload: expect.objectContaining({ type: 'session.created' }),
        })
      );
      posted.length = 0;
      notify('/repo/sub', 'other');
      expect(posted).toContainEqual({ type: 'session/history-options-invalidated' });
      await readOptions(9152);
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 9152, data: { nested: true, worktree: true, worktrees: ['/linked'] } },
      });
    } finally {
      await provider.dispose();
    }
  });

  it('refreshes worktrees on window focus and reloads lists when OpenCode reports a change', async () => {
    const request = vi.fn(async (method: string, path: string) => {
      if (path === '/project/current') return { id: 'git', vcs: 'git', worktree: '/repo' };
      if (method === 'POST' && path.startsWith('/experimental/worktree/refresh')) return true;
      if (path.startsWith('/experimental/worktree?'))
        return [{ strategy: 'git', directory: '/linked' }];
      if (path.startsWith('/experimental/session?'))
        return { data: [{ id: 's1', directory: '/linked', projectID: 'git' }] };
      return [];
    });
    const server = createServer({ apiVersion: 2, isAttachOnly: true, request });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    const vscode = getVscodeMock();
    const refreshes = () =>
      request.mock.calls.filter(
        ([method, path]) => method === 'POST' && path.startsWith('/experimental/worktree/refresh')
      );
    const worktreeUpdated = (projectID: string) =>
      provider.post({
        type: 'server/event',
        payload: { type: 'worktree.updated', properties: { projectID } },
      });
    try {
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 9153,
          method: 'GET',
          path: '/varro/session-history-scope?directory=%2Frepo&options=true',
        },
      });
      expect(refreshes()).toHaveLength(0);

      const onWindowState = vscode.window.onDidChangeWindowState.mock.calls.at(-1)?.[0];
      if (!onWindowState) throw new Error('Missing window state listener');
      vscode.window.state.focused = false;
      onWindowState();
      vscode.window.state.focused = true;
      onWindowState();
      await waitFor(() => expect(refreshes()).toHaveLength(1));

      posted.length = 0;
      worktreeUpdated('other');
      expect(posted).not.toContainEqual({ type: 'session/catalog-invalidated' });
      worktreeUpdated('git');
      expect(posted).toEqual([{ type: 'session/catalog-invalidated' }]);
      // The dropped inventory is read again before another change can reload the list.
      posted.length = 0;
      worktreeUpdated('git');
      expect(posted).toEqual([]);
    } finally {
      vscode.window.state.focused = true;
      await provider.dispose();
    }
  });

  it('reloads worktree labels for an external removal after removing another worktree', async () => {
    let worktrees = ['/linked-a', '/linked-b'];
    const sessions = [
      { id: 's-a', directory: '/linked-a', projectID: 'git', title: 'A' },
      { id: 's-b', directory: '/linked-b', projectID: 'git', title: 'B' },
    ];
    const request = vi.fn(async (method: string, path: string, body?: unknown) => {
      const pathname = new URL(path, 'http://localhost').pathname;
      if (path === '/project/current') return { id: 'git', vcs: 'git', worktree: '/repo' };
      if (method === 'POST' && path.startsWith('/experimental/worktree/refresh')) return true;
      if (method === 'DELETE' && path.startsWith('/experimental/worktree?')) {
        const directory = (body as { directory?: string } | undefined)?.directory;
        worktrees = worktrees.filter((value) => value !== directory);
        return true;
      }
      if (path.startsWith('/experimental/worktree?'))
        return worktrees.map((directory) => ({ strategy: 'git', directory }));
      if (pathname.startsWith('/session/'))
        return sessions.find((session) => pathname === `/session/${session.id}`);
      if (pathname === '/session' || path.startsWith('/experimental/session?')) return sessions;
      return [];
    });
    const server = createServer({ apiVersion: 2, isAttachOnly: true, request });
    const contextProvider = createContextProvider();
    // Only the main checkout is open, so its linked worktrees can be removed.
    contextProvider.context.workspaceDirectory = '/repo';
    const { provider } = await createSidebarProviderInstance({ server, contextProvider });
    const { posted } = attachTestView(provider);
    const eventHandler = server.on.mock.calls.find(([type]) => type === 'event')?.[1] as
      | ((event: unknown) => void)
      | undefined;
    if (!eventHandler) throw new Error('Missing server event listener');
    // OpenCode V2 streams this shape; the transport projects it before the bridge parses it.
    const nativeWorktreeUpdated = (id: string) => {
      for (const event of projectV2Event({
        id,
        created: Date.now(),
        type: 'worktree.updated',
        data: { projectID: 'git' },
      }))
        eventHandler(event);
    };
    const apiResponse = (id: number) =>
      posted.find(
        (message) =>
          (message as { type?: string; payload?: { id?: number } }).type === 'api/response' &&
          (message as { payload: { id: number } }).payload.id === id
      ) as { payload: { data?: unknown; error?: unknown } } | undefined;
    try {
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 9159,
          method: 'POST',
          path: '/varro/session-history-scope?directory=%2Frepo',
          body: { scope: 'project' },
        },
      });
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 9160,
          method: 'GET',
          path: '/session?limit=300&directory=%2Frepo',
        },
      });
      await waitFor(() =>
        expect(apiResponse(9160)?.payload.data).toEqual(
          expect.objectContaining({
            items: [
              expect.objectContaining({ id: 's-a', isGitWorktree: true }),
              expect.objectContaining({ id: 's-b', isGitWorktree: true }),
            ],
          })
        )
      );

      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 9161,
          method: 'DELETE',
          path: '/varro/session/s-a/worktree?directory=%2Flinked-a',
        },
      });
      await waitFor(() => expect(apiResponse(9161)?.payload).toEqual({ id: 9161, data: true }));
      expect(worktrees).toEqual(['/linked-b']);

      // B is removed outside VS Code. The view still shows the labels it read before.
      worktrees = [];
      posted.length = 0;
      nativeWorktreeUpdated('evt_worktree_b');
      expect(posted).toContainEqual({ type: 'session/catalog-invalidated' });
    } finally {
      await provider.dispose();
    }
  });

  it('keeps worktree labels tracked across session catalog invalidations', async () => {
    const { provider, posted, inventoryReads, worktreeUpdated } =
      await createWorktreeLabelProvider();
    const sidebar = (message: unknown) => provider.handleMessage(message as never);
    try {
      await readThroughView(sidebar, () => posted, 9170, '/session?limit=300');
      const reads = inventoryReads();
      // Each scope change invalidates the session catalog without reading labels again.
      for (const [id, scope] of [
        [9171, 'project'],
        [9172, 'directory'],
      ] as const) {
        await provider.handleMessage({
          type: 'api/request',
          payload: {
            id,
            method: 'POST',
            path: '/varro/session-history-scope?directory=%2Frepo',
            body: { scope },
          },
        });
        await waitFor(() =>
          expect(findApiResponse(posted, id)?.payload.data).toEqual(
            expect.objectContaining({ scope })
          )
        );
      }
      expect(countCatalogInvalidations(posted)).toBe(2);
      expect(inventoryReads()).toBe(reads);

      posted.length = 0;
      worktreeUpdated();
      expect(countCatalogInvalidations(posted)).toBe(1);
    } finally {
      await provider.dispose();
    }
  });

  it('reloads once per labeled read when worktree events repeat', async () => {
    const { provider, posted, worktreeUpdated } = await createWorktreeLabelProvider();
    const sidebar = (message: unknown) => provider.handleMessage(message as never);
    try {
      await readThroughView(sidebar, () => posted, 9175, '/session?limit=300');
      posted.length = 0;
      worktreeUpdated();
      worktreeUpdated();
      worktreeUpdated();
      expect(countCatalogInvalidations(posted)).toBe(1);

      await readThroughView(sidebar, () => posted, 9176, '/session?limit=300');
      posted.length = 0;
      worktreeUpdated();
      worktreeUpdated();
      expect(countCatalogInvalidations(posted)).toBe(1);
    } finally {
      await provider.dispose();
    }
  });

  it('posts a worktree reload to each view that read labels', async () => {
    const { provider, posted, worktreeUpdated } = await createWorktreeLabelProvider();
    const editor = await openNewEditorPanel(provider);
    const sidebar = (message: unknown) => provider.handleMessage(message as never);
    const editorMessages = () =>
      editor.panel.webview.postMessage.mock.calls.map(([message]) => message);
    try {
      await readThroughView(sidebar, () => posted, 9180, '/session?limit=300');
      await readThroughView(editor.receive, editorMessages, 9181, '/session?limit=300');
      posted.length = 0;
      editor.panel.webview.postMessage.mockClear();
      worktreeUpdated();
      expect(countCatalogInvalidations(posted)).toBe(1);
      expect(countCatalogInvalidations(editorMessages())).toBe(1);

      // Each view tracks its own labels, so only the view that read again reloads.
      await readThroughView(sidebar, () => posted, 9182, '/session?limit=300');
      posted.length = 0;
      editor.panel.webview.postMessage.mockClear();
      worktreeUpdated();
      expect(countCatalogInvalidations(posted)).toBe(1);
      expect(countCatalogInvalidations(editorMessages())).toBe(0);
    } finally {
      await provider.dispose();
    }
  });

  it.each(LABELED_WORKTREE_READS)(
    'reloads for a worktree change while a %s read awaits the inventory',
    async (_name, path) => {
      const inventory = deferred<WorktreeInventory>();
      const { provider, posted, inventoryReads, worktreeUpdated } =
        await createWorktreeLabelProvider(() => inventory.promise);
      try {
        const read = provider.handleMessage({
          type: 'api/request',
          payload: { id: 9185, method: 'GET', path },
        });
        await waitFor(() => expect(inventoryReads()).toBe(1));
        posted.length = 0;
        worktreeUpdated();
        worktreeUpdated();
        expect(countCatalogInvalidations(posted)).toBe(1);

        inventory.resolve([{ strategy: 'git', directory: '/linked' }]);
        await read;
        await waitFor(() => expect(findApiResponse(posted, 9185)?.payload.data).toBeDefined());
        // The completed read delivered labels again, so the next change reloads once more.
        posted.length = 0;
        worktreeUpdated();
        worktreeUpdated();
        expect(countCatalogInvalidations(posted)).toBe(1);
      } finally {
        await provider.dispose();
      }
    }
  );

  it.each(LABELED_WORKTREE_READS)(
    'reloads at most once after a failed %s inventory read',
    async (_name, path) => {
      const { provider, posted, inventoryReads, worktreeUpdated } =
        await createWorktreeLabelProvider(() =>
          Promise.reject(new Error('Worktree inventory unavailable'))
        );
      const sidebar = (message: unknown) => provider.handleMessage(message as never);
      try {
        await readThroughView(sidebar, () => posted, 9190, path);
        expect(inventoryReads()).toBe(1);
        // The view may still show labels from an earlier read, so the failed read keeps its
        // mark. A repeated change does not reload again.
        posted.length = 0;
        worktreeUpdated();
        worktreeUpdated();
        expect(countCatalogInvalidations(posted)).toBe(1);
      } finally {
        await provider.dispose();
      }
    }
  );

  it('persists hiding a moved link and invalidates lists without changing the conversation', async () => {
    const workspaceState = createWorkspaceState();
    const moved = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/outside',
      title: 'Moved chat',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false },
    };
    workspaceState.get.mockImplementation((key, fallback) =>
      key === 'varro.sessionTransfers'
        ? [{ server: 'http://127.0.0.1:4096', origins: ['/repo'], session: moved }]
        : fallback
    );
    const { provider, server } = await createSidebarProviderInstance({ workspaceState });
    const { posted } = attachTestView(provider);
    try {
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 9020,
          method: 'POST',
          path: '/varro/session-transfer/hide?directory=%2Frepo',
          body: { sessionID: 'moved' },
        },
      });
      expect(workspaceState.update).toHaveBeenCalledWith('varro.sessionTransfers', [
        {
          server: server.url,
          origins: ['/repo'],
          hiddenOrigins: ['/repo'],
          session: moved,
        },
      ]);
      expect(posted).toContainEqual({ type: 'session/catalog-invalidated' });
      expect(posted).toContainEqual({ type: 'api/response', payload: { id: 9020, data: true } });
      expect(server.request).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('records the original folder even when a different workspace folder is selected', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/other';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo', path: '/repo' },
      { name: 'Other', path: '/other' },
    ];
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
      path === '/repo' || path === '/other' ? path : null
    );
    const server = createServer({
      request: vi.fn(async () => ({
        id: 'session-1',
        directory: '/outside',
        projectID: 'project-1',
        title: 'Transferred chat',
        version: '2',
        time: { created: 1, updated: 2 },
      })),
    });
    const { provider, workspaceState } = await createSidebarProviderInstance({
      contextProvider,
      server,
    });
    try {
      provider.post({
        type: 'server/event',
        payload: {
          type: 'session.next.moved',
          workspaceDirectory: '/repo',
          properties: { sessionID: 'session-1', location: { directory: '/outside' } },
        },
      });
      await waitFor(() =>
        expect(workspaceState.update).toHaveBeenCalledWith('varro.sessionTransfers', [
          expect.objectContaining({
            origins: ['/repo'],
            session: expect.objectContaining({
              transfer: { originDirectory: '/repo', available: false },
            }),
          }),
        ])
      );
    } finally {
      await provider.dispose();
    }
  });

  it('does not turn an unverified editor route into a transfer read capability', async () => {
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    const server = createServer({
      request: vi.fn(async () => ({ id: 'foreign', directory: '/outside' })),
    });
    const { provider, workspaceState } = await createSidebarProviderInstance({
      contextProvider,
      server,
    });
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      await provider.openSessionInEditor('foreign', undefined, undefined, undefined, '/repo');
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      provider.post({
        type: 'server/event',
        payload: {
          type: 'session.next.moved',
          workspaceDirectory: '/outside',
          properties: { sessionID: 'foreign', location: { directory: '/outside' } },
        },
      });
      await Promise.resolve();
      expect(server.request).not.toHaveBeenCalledWith('GET', '/session/foreign');
      expect(workspaceState.update).not.toHaveBeenCalledWith(
        'varro.sessionTransfers',
        expect.anything()
      );
    } finally {
      await provider.dispose();
    }
  });
  it.each([
    ['/other', true],
    ['/outside', true],
    ['/worktrees/feature', true],
    ['/unverified', false],
  ] as const)(
    'handles an active conversation moving to %s without treating it as deleted',
    async (directory, available) => {
      const contextProvider = createContextProvider();
      contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
        path === '/repo' || path === '/other' ? path : null
      );
      const server = createServer({
        request: vi.fn(async (_method, path, _body, options) => {
          if (path === '/project/current') return { id: 'project-1', worktree: '/repo' };
          if (path === '/project') return [{ id: 'project-1', vcs: 'git' }];
          if (path.startsWith('/experimental/worktree'))
            return [{ directory: '/worktrees/feature', strategy: 'git' }];
          return {
            id: 'session-1',
            directory,
            projectID:
              directory === '/unverified' && options?.directory === '/repo'
                ? 'different-project'
                : 'project-1',
            title: 'Transferred chat',
            version: '2',
            time: { created: 1, updated: 2 },
          };
        }),
      });
      const { provider } = await createSidebarProviderInstance({ contextProvider, server });
      const editor = createPanel();
      getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
      try {
        await provider.openSessionInEditor(
          'session-1',
          'Transferred chat',
          undefined,
          undefined,
          '/repo'
        );
        await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
        editor.ready();
        const move = {
          type: 'server/event',
          payload: {
            type: 'session.next.moved',
            seq: 9,
            workspaceDirectory: '/repo',
            properties: { sessionID: 'session-1', location: { directory } },
          },
        } as const;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          provider.post(move);
          expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
            type: 'server/event',
            payload: {
              type: 'session.next.moved',
              properties: { sessionID: 'session-1' },
              seq: 9,
              sequenceOnly: true,
            },
          });
          // Under fake timers each poll also advances the fake clock.
          await vi.waitFor(() =>
            expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
              type: 'session/transferred',
              payload: { sessionId: 'session-1', directory, available },
            })
          );
          // Let time pass so a delayed close of the moved conversation's panel would show.
          await vi.advanceTimersByTimeAsync(1_000);
        } finally {
          vi.useRealTimers();
        }
        expect(editor.panel.dispose).not.toHaveBeenCalled();
        if (directory === '/outside' || directory === '/unverified') {
          expect(server.request).toHaveBeenCalledWith(
            'GET',
            '/session/session-1',
            undefined,
            expect.objectContaining({ directory: '/repo' })
          );
          expect(
            server.request.mock.calls.some(([, , , options]) => options?.directory === directory)
          ).toBe(false);
        }
        expect(getVscodeMock().commands.executeCommand).not.toHaveBeenCalledWith(
          'vscode.openFolder',
          expect.anything(),
          expect.anything()
        );
        editor.panel.webview.postMessage.mockClear();
        provider.post(move);
        await Promise.resolve();
        expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'session/transferred' })
        );
        if (directory === '/outside' || !available) {
          await provider.handleMessage({
            type: 'session/open-transferred',
            payload: { sessionId: 'foreign' },
          });
          expect(getVscodeMock().commands.executeCommand).not.toHaveBeenCalledWith(
            'vscode.openFolder',
            expect.anything(),
            expect.anything()
          );
          editor.receive({ type: 'session/open-transferred', payload: { sessionId: 'session-1' } });
          await waitFor(() =>
            expect(getVscodeMock().commands.executeCommand).toHaveBeenCalledWith(
              'vscode.openFolder',
              expect.objectContaining({ fsPath: directory }),
              true
            )
          );
        }
        expect(server.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
      } finally {
        await provider.dispose();
      }
    }
  );

  it('ignores foreign and obsolete session moves', async () => {
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    const server = createServer({
      request: vi.fn(async () => ({ id: 'session-1', directory: '/newer' })),
    });
    const { provider } = await createSidebarProviderInstance({ server, contextProvider });
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    // Move events start this handler without awaiting it.
    const transfers = vi.spyOn(
      provider as unknown as {
        handleSessionTransfer(sessionId: string, directory: string): Promise<void>;
      },
      'handleSessionTransfer'
    );
    try {
      await provider.openSessionInEditor('session-1', undefined, undefined, undefined, '/repo');
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        for (const sessionID of ['foreign', 'session-1'])
          provider.post({
            type: 'server/event',
            payload: {
              type: 'session.next.moved',
              workspaceDirectory: sessionID === 'session-1' ? '/repo' : '/outside',
              properties: { sessionID, location: { directory: '/obsolete' } },
            },
          });
        // Under fake timers each poll also advances the fake clock.
        await vi.waitFor(() =>
          expect(server.request).toHaveBeenCalledWith('GET', '/session/session-1')
        );
        expect(transfers).toHaveBeenCalledWith('session-1', '/obsolete', expect.anything());
        await Promise.allSettled(transfers.mock.results.map((result) => result.value));
        // Let time pass after the refused move, so a later transfer notice would show.
        await vi.advanceTimersByTimeAsync(1_000);
      } finally {
        vi.useRealTimers();
      }
      expect(server.request).not.toHaveBeenCalledWith('GET', '/session/foreign');
      expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session/transferred' })
      );
    } finally {
      await provider.dispose();
    }
  });
  it('opens a session by ID in its recorded workspace and queues navigation until the sidebar is ready', async () => {
    const { provider, server, contextProvider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    try {
      server.request.mockResolvedValue({ id: 'ses_1', directory: '/second' });
      await provider.openSession('ses_1');
      expect(contextProvider.selectWorkspace).toHaveBeenCalledExactlyOnceWith('/second');
      await provider.handleMessage({ type: 'ready' });
      await provider.handleMessage({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: false, model: null },
      });
      expect(posted).toContainEqual({
        type: 'command/open-session',
        payload: { sessionId: 'ses_1', directory: '/second' },
      });
    } finally {
      await provider.dispose();
    }
  });

  it('reveals an existing editor and routes to the requested child instead of opening a duplicate', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      await provider.openSessionInEditor('root', 'Root', undefined, 'root', '/repo');
      server.request.mockResolvedValue({ id: 'child', parentID: 'root', directory: '/repo' });
      await provider.openSession('child', '/repo');
      expect(editor.panel.reveal).toHaveBeenCalledWith(2, false);
      expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(editor.panel.dispose).not.toHaveBeenCalled();
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      editor.receive({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: false, model: null },
      });
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'command/open-session',
          payload: { sessionId: 'child', directory: '/repo' },
        })
      );
    } finally {
      await provider.dispose();
    }
  });

  it('rejects foreign, mismatched and unknown sessions without changing the active chat', async () => {
    const { provider, contextProvider, server } = await createSidebarProviderInstance();
    try {
      contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
        path === '/repo' ? path : null
      );
      await expect(provider.openSession('ses_1', '/foreign')).rejects.toThrow(
        'not open in this window'
      );
      expect(server.request).not.toHaveBeenCalled();
      server.request.mockResolvedValue({ id: 'ses_1', directory: '/foreign' });
      await expect(provider.openSession('ses_1')).rejects.toThrow('not open in this window');
      await expect(provider.openSession('ses_1', '/repo')).rejects.toThrow('requested directory');
      server.request.mockResolvedValue(null);
      await expect(provider.openSession('missing')).rejects.toThrow('missing');
      expect(contextProvider.selectWorkspace).not.toHaveBeenCalled();
      expect(getVscodeMock().commands.executeCommand).not.toHaveBeenCalledWith(
        'varro.chat.focusInput'
      );
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('notification clicks reveal the existing root panel and route to its child chat', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      await provider.openSessionInEditor('root', 'Root chat', undefined, 'root', '/repo');
      const sidebar = vi.spyOn(provider, 'openSessionInSidebar');
      const open = vi.spyOn(provider, 'openSessionInEditor');
      const handler = vscode.window.registerUriHandler.mock.calls.at(-1)?.[0];
      if (!handler) throw new Error('Missing notification URI handler');
      await handler.handleUri({
        authority: 'koltyakov.varro',
        path: '/notification',
        query: 'session=child&root=root&directory=%2Frepo',
      } as never);
      expect(open).toHaveBeenCalledExactlyOnceWith('child', undefined, undefined, 'root', '/repo');
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(editor.panel.reveal).toHaveBeenCalledWith(2, false);
      expect(editor.panel.dispose).not.toHaveBeenCalled();
      expect(sidebar).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('restores only the saved reverse flag when window chats are reopened', async () => {
    const values = new Map<string, unknown>();
    const globalState = createWorkspaceState();
    globalState.get.mockImplementation((key, fallback) => values.get(key) ?? fallback);
    globalState.update.mockImplementation(async (key, value) => {
      values.set(key, value);
    });
    const vscode = getVscodeMock();
    for (const [source, reversed] of [
      ['Dark Modern', false],
      ['Light+', true],
      ['Dark 2026', false],
    ] as const) {
      const { provider } = await createSidebarProviderInstance({ globalState });
      await vscode.workspace.getConfiguration('workbench').update('colorTheme', source);
      const editor = createPanel();
      vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
      await provider.openNewWindow();
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'theme/update',
            payload: expect.objectContaining({
              windowChatTheme: expect.objectContaining({ source, reversed }),
            }),
          })
        )
      );
      editor.receive({ type: 'window-chat-theme/set-reversed', payload: { reversed: !reversed } });
      expect(values.get('varro.windowChatThemeReversed')).toBe(!reversed);
      expect(globalState.update).toHaveBeenCalledWith('varro.windowChatThemeReversed', !reversed);
      editor.panel.dispose();
      await provider.dispose();
    }
  });

  it('refreshes an open window counterpart after the configured theme catches up with its kind', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    await vscode.workspace.getConfiguration('workbench').update('colorTheme', 'Dark Modern');
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    await provider.openNewWindow();
    await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
    editor.ready();
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'theme/update',
          payload: expect.objectContaining({
            windowChatTheme: expect.objectContaining({ source: 'Dark Modern' }),
          }),
        })
      )
    );
    const changeConfiguredTheme = async (theme: string) => {
      await vscode.workspace.getConfiguration('workbench').update('colorTheme', theme);
      editor.panel.webview.postMessage.mockClear();
      // Notify every subscriber, including those registered when the editor opens.
      for (const [listener] of vscode.workspace.onDidChangeConfiguration.mock.calls) {
        listener?.({ affectsConfiguration: (key) => key === 'workbench.colorTheme' });
      }
    };
    try {
      vscode.window.activeColorTheme.kind = vscode.ColorThemeKind.Light;
      await changeConfiguredTheme('Light Modern');
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'theme/update',
            payload: expect.objectContaining({
              theme: 'light',
              windowChatTheme: expect.objectContaining({ source: 'Light Modern' }),
            }),
          })
        )
      );
      // A same-kind change has no active-color-theme event, but still changes the pair.
      await changeConfiguredTheme('Light+');
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'theme/update',
            payload: expect.objectContaining({
              theme: 'light',
              windowChatTheme: expect.objectContaining({ source: 'Light+' }),
            }),
          })
        )
      );
    } finally {
      vscode.window.activeColorTheme.kind = vscode.ColorThemeKind.Dark;
      editor.panel.dispose();
      await provider.dispose();
    }
  });

  it('offers a local theme toggle only to window chats and drops it when that panel closes', async () => {
    const { provider } = await createSidebarProviderInstance();
    const windowEditor = createPanel();
    const regularEditor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(windowEditor.panel)
      .mockReturnValueOnce(regularEditor.panel);
    await provider.openNewWindow();
    await waitFor(() => expect(windowEditor.panel.webview.html).toContain('documentId'));
    windowEditor.ready();
    await waitFor(() =>
      expect(windowEditor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'theme/update',
          payload: expect.objectContaining({ windowChatTheme: expect.any(Object) }),
        })
      )
    );
    windowEditor.panel.dispose();
    await provider.openNewEditor();
    await waitFor(() => expect(regularEditor.panel.webview.html).toContain('documentId'));
    regularEditor.ready();
    await waitFor(() =>
      expect(regularEditor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'theme/update',
          payload: { theme: 'dark', windowChatTheme: undefined },
        })
      )
    );
  });

  it('moves an existing session editor into a compact window without duplicating it', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    await provider.openSessionInEditor('session-1');
    await provider.openSessionInEditor(
      'session-1',
      undefined,
      undefined,
      undefined,
      undefined,
      true
    );
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
    expect(editor.panel.reveal).toHaveBeenCalledWith(editor.panel.viewColumn, false);
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.moveEditorToNewWindow'
    );
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.enableCompactAuxiliaryWindow'
    );
  });

  it('enables compact mode only after moving the new editor into its window', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    const moveStarted = deferred<void>();
    const moved = deferred<void>();
    vscode.commands.executeCommand.mockImplementation(async (command?: string) => {
      if (command === 'workbench.action.moveEditorToNewWindow') {
        moveStarted.resolve();
        await moved.promise;
      }
      return undefined;
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const opening = provider.openNewWindow();
      await moveStarted.promise;
      // Let time pass while the move is still pending, so a delayed activation would show.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(editor.panel.reveal).toHaveBeenCalledWith(editor.panel.viewColumn, false);
      expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(
        'workbench.action.enableCompactAuxiliaryWindow'
      );
      moved.resolve();
      await opening;
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
        'workbench.action.enableCompactAuxiliaryWindow'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads folder read status from global storage in a separate multi-root workspace', async () => {
    const values = new Map<string, unknown>();
    const globalState = createWorkspaceState();
    globalState.get.mockImplementation((key, fallback) => values.get(key) ?? fallback);
    globalState.update.mockImplementation(async (key, value) => {
      values.set(key, value);
    });
    const folder = await createSidebarProviderInstance({ globalState });
    await folder.provider.handleMessage({
      type: 'session-read-state/update',
      payload: { sessionId: 'project-chat', seenAt: 200 },
    });
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-b';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    const workspace = await createSidebarProviderInstance({
      globalState: folder.globalState,
      contextProvider,
    });
    expect(workspace.workspaceState).not.toBe(folder.workspaceState);
    const editor = await openNewEditorPanel(workspace.provider);
    expect(editor.panel.webview.html).toContain('"sessionReadState":{"project-chat":200}');
  });

  it('reconciles folder reads on focus in an already open workspace and ignores stale unread reports', async () => {
    const globalState = createStoredWorkspaceState(new Map());
    const folder = await createSidebarProviderInstance({ globalState });
    const contextProvider = createContextProvider();
    contextProvider.context.workspaceFolders = [
      { name: 'Repo', path: '/repo' },
      { name: 'Other', path: '/other' },
    ];
    const workspace = await createSidebarProviderInstance({ globalState, contextProvider });
    const { posted } = attachTestView(workspace.provider);
    const focus = getVscodeMock().window.onDidChangeWindowState.mock.calls.at(-1)![0];
    const state = (workspace.provider as unknown as { sessionState: SessionStateManager })
      .sessionState;
    try {
      await workspace.provider.handleMessage({ type: 'ready' });
      state.setSessionUnreadState('chat', 'completed', true, '/repo', 200);
      state.setSessionUnreadState('other', 'plan-ready', true, '/other', 400);
      await folder.provider.handleMessage({
        type: 'session-read-state/update',
        payload: { sessionId: 'chat', seenAt: 200 },
      });
      focus();
      await waitFor(() =>
        expect(posted).toContainEqual({
          type: 'session-read-state/sync',
          payload: { state: { chat: 200 } },
        })
      );
      expect([...state.completed]).toEqual(['other']);
      state.setSessionUnreadState('chat', 'completed', true, '/repo', 200);
      expect(state.completed.has('chat')).toBe(false);
      state.setSessionUnreadState('chat', 'completed', true, '/repo', 201);
      expect(state.completed.has('chat')).toBe(true);
    } finally {
      await Promise.all([folder.provider.dispose(), workspace.provider.dispose()]);
    }
  });

  it('sets chat focus context keys for the focused sidebar or editor chat', async () => {
    const { provider } = await createSidebarProviderInstance();
    attachTestView(provider);
    const editor = await openNewEditorPanel(provider);
    const executeCommand = getVscodeMock().commands.executeCommand;
    const focusContext = () =>
      (executeCommand.mock.calls as unknown[][])
        .filter(
          ([command, key]) =>
            command === 'setContext' &&
            (key === 'varro:chatFocused' || key === 'varro:focusedChatSurface')
        )
        .map(([, key, value]) => [key, value]);
    executeCommand.mockClear();

    await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
    expect(focusContext()).toEqual([
      ['varro:chatFocused', true],
      ['varro:focusedChatSurface', 'sidebar'],
    ]);

    executeCommand.mockClear();
    editor.receive({ type: 'webview/focus', payload: { focused: true } });
    await waitFor(() =>
      expect(focusContext()).toEqual([
        ['varro:chatFocused', true],
        ['varro:focusedChatSurface', 'editor'],
      ])
    );

    executeCommand.mockClear();
    editor.receive({ type: 'webview/focus', payload: { focused: false } });
    await waitFor(() =>
      expect(focusContext()).toEqual([
        ['varro:chatFocused', false],
        ['varro:focusedChatSurface', undefined],
      ])
    );

    editor.receive({ type: 'webview/focus', payload: { focused: true } });
    await waitFor(() => expect(focusContext()).toHaveLength(4));
    executeCommand.mockClear();
    editor.panel.dispose();
    expect(focusContext()).toEqual([
      ['varro:chatFocused', false],
      ['varro:focusedChatSurface', undefined],
    ]);
    await provider.dispose();
  });

  it('toggles dictation in the focused chat, and reveals the last focused one from elsewhere', async () => {
    const { provider } = await createSidebarProviderInstance();
    const sidebar = createPanel();
    const editor = createPanel();
    const revealSidebar = vi.fn(async () => {});
    const start = async (view: ReturnType<typeof createPanel>) => {
      await waitFor(() => expect(view.panel.webview.html).toContain('documentId'));
      view.ready();
      view.receive({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: false, model: null },
      });
    };
    const toggles = (view: ReturnType<typeof createPanel>) =>
      view.panel.webview.postMessage.mock.calls.filter(
        ([message]) => (message as { type?: string }).type === 'command/toggle-dictation'
      ).length;
    try {
      await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
      await start(sidebar);
      getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
      await provider.openNewEditor();
      await start(editor);

      await provider.toggleDictation(revealSidebar);
      expect(revealSidebar).toHaveBeenCalledOnce();
      await waitFor(() => expect(toggles(sidebar)).toBe(1));

      editor.receive({ type: 'webview/focus', payload: { focused: true } });
      editor.panel.reveal.mockClear();
      await provider.toggleDictation(revealSidebar);
      await waitFor(() => expect(toggles(editor)).toBe(1));
      expect(editor.panel.reveal).not.toHaveBeenCalled();

      editor.receive({ type: 'webview/focus', payload: { focused: false } });
      await provider.toggleDictation(revealSidebar);
      expect(editor.panel.reveal).toHaveBeenCalledOnce();
      expect(toggles(editor)).toBe(2);
      expect(toggles(sidebar)).toBe(1);
      expect(revealSidebar).toHaveBeenCalledOnce();
    } finally {
      await provider.dispose();
    }
  });

  it('routes external context to the last focused chat and clears only that workspace draft', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'webview/focus', payload: { focused: true } });
    const targetViewId = provider.captureContextTarget();
    const sidebarFile = {
      path: '/repo-a/sidebar.ts',
      relativePath: 'sidebar.ts',
      type: 'file',
    } as const;
    const editorFile = {
      path: '/repo-a/editor.ts',
      relativePath: 'editor.ts',
      type: 'file',
    } as const;

    provider.postDroppedFiles([sidebarFile]);
    provider.postDroppedFiles([editorFile], targetViewId);
    provider.postTerminalSelection({ text: 'npm test', terminalName: 'Terminal 1' }, targetViewId);

    expect(targetViewId).not.toBe('sidebar');
    expect(posted).toContainEqual({ type: 'files/dropped', payload: [sidebarFile] });
    expect(posted).not.toContainEqual({ type: 'files/dropped', payload: [editorFile] });
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'files/dropped',
      payload: [editorFile],
    });
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'terminal-selection/update',
      payload: { text: 'npm test', terminalName: 'Terminal 1' },
    });

    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    editor.panel.webview.postMessage.mockClear();
    editor.receive({ type: 'context/request' });

    expect(provider.getContextFiles()).toEqual([sidebarFile]);
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'terminal-selection/update',
      payload: null,
    });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'files/dropped' })
    );
  });

  it('keeps a sibling plan-ready event after the plan session is seen', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const sessionState = sessionStateOf(provider);

    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'plan-1', agent: 'plan', directory: '/repo-b' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'plan-1', status: { type: 'busy' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'plan-1', status: { type: 'idle' } },
    });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([
      { name: 'Repo B', path: '/repo-b', kinds: ['plan-ready'], count: 1 },
    ]);

    await provider.handleMessage({ type: 'session/seen', payload: { sessionId: 'plan-1' } });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([
      { name: 'Repo B', path: '/repo-b', kinds: ['plan-ready'], count: 1 },
    ]);

    await provider.handleMessage({
      type: 'session-plan-state/update',
      payload: { sessionId: 'plan-1', skippedAt: 1 },
    });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([]);
  });

  it('alerts only for requested sibling events while Varro is hidden', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
      { name: 'Repo C', path: '/repo-c' },
    ];
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted, view } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    view.visible = false;
    const sessionState = sessionStateOf(provider);

    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'sibling', directory: '/repo-b', title: 'Sibling work' } },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: {
        id: 'question-1',
        sessionID: 'sibling',
        questions: [{ header: 'Choice', question: 'Choose', options: [] }],
      },
    });
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'regular', directory: '/repo-b', title: 'Regular work' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'regular', status: { type: 'busy' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'regular', status: { type: 'idle' } },
    });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([
      { name: 'Repo B', path: '/repo-b', kinds: ['attention'], count: 1 },
    ]);
    const statusItemIndex = getVscodeMock().window.createStatusBarItem.mock.calls.findIndex(
      ([id]) => id === 'varro.session-status'
    );
    const statusItem =
      getVscodeMock().window.createStatusBarItem.mock.results[statusItemIndex]?.value;
    expect(statusItem?.text).toBe('$(bell-dot) Varro: 1 workspace event');
    expect(statusItem?.tooltip).toContain('Repo B: 1');
    expect(statusItem?.show).toHaveBeenCalled();

    view.visible = true;
    await provider.openSiblingWorkspaceSessions();

    expect(contextProvider.selectWorkspace).toHaveBeenCalledWith('/repo-b');
    expect(posted).toContainEqual({ type: 'command/search-sessions' });

    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    await provider.openSessionInEditor('sibling');
    await waitFor(() => expect(editor.panel.webview.onDidReceiveMessage).toHaveBeenCalled());
    editor.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'session', sessionId: 'sibling' } },
    });

    await waitFor(() => expect(lastSiblingWorkspaceAlerts(posted)).toEqual([]));
  });

  it('recomputes sibling alerts when workspace folders change', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceFolders = [{ name: 'Repo A', path: '/repo-a' }];
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'sibling', directory: '/repo-b' } },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: {
        id: 'question-1',
        sessionID: 'sibling',
        questions: [{ header: 'Choice', question: 'Choose', options: [] }],
      },
    });
    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([]);

    contextProvider.context.workspaceFolders.push({ name: 'Repo B', path: '/repo-b' });
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([
      { name: 'Repo B', path: '/repo-b', kinds: ['attention'], count: 1 },
    ]);
  });

  it('alerts when the previously open session needs attention after switching workspaces', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    await provider.handleMessage({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: false,
        model: null,
        sessionId: 'session-a',
      },
    });

    await provider.handleMessage({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: 1 },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: {
        id: 'question-a',
        sessionID: 'session-a',
        questions: [{ header: 'Choice', question: 'Choose', options: [] }],
      },
    });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([
      { name: 'Repo A', path: '/repo-a', kinds: ['attention'], count: 1 },
    ]);
  });

  it.each(['sidebar', 'editor'] as const)(
    'acknowledges %s workspace selection when global context emits no update',
    async (surface) => {
      const contextProvider = createContextProvider();
      const { provider } = await createSidebarProviderInstance({ contextProvider });
      const { posted } = attachTestView(provider);
      const editor = await openNewEditorPanel(provider);
      // Another endpoint already selected this global workspace, so no context event fires.
      contextProvider.context.workspacePath = '/repo-b';
      contextProvider.selectWorkspace.mockResolvedValueOnce(undefined);
      posted.length = 0;
      editor.panel.webview.postMessage.mockClear();

      const selectionMessage = {
        type: 'workspace/select' as const,
        payload: { path: '/repo-b', requestId: 7 },
      };
      if (surface === 'sidebar') await provider.handleMessage(selectionMessage);
      else editor.receive(selectionMessage);

      await waitFor(() => {
        const messages =
          surface === 'sidebar'
            ? posted
            : editor.panel.webview.postMessage.mock.calls.map(([message]) => message);
        expect(lastEditorContext(messages)?.workspacePath).toBe('/repo-b');
        expect(messages).not.toContainEqual(
          expect.objectContaining({ type: 'workspace/select-failed' })
        );
      });
    }
  );

  it('posts authoritative sidebar context and a correlated failure when persistence rejects', async () => {
    const contextProvider = createContextProvider();
    contextProvider.selectWorkspace.mockRejectedValueOnce(new Error('Persistence failed'));
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: 8 },
    });

    expect(lastEditorContext(posted)?.workspacePath).toBe('/repo-b');
    expect(posted).toContainEqual({
      type: 'workspace/select-failed',
      payload: { path: '/repo-b', requestId: 8, error: 'Persistence failed' },
    });
    expect(
      posted
        .map(parseExtensionMessage)
        .filter(
          (message) =>
            message?.type === 'context/update' || message?.type === 'workspace/select-failed'
        )
        .slice(-2)
        .map((message) => message.type)
    ).toEqual(['context/update', 'workspace/select-failed']);
  });

  it('keeps workspace selections independent while sharing active editor context', async () => {
    const contextProvider = createContextProvider();
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    const editor = await openNewEditorPanel(provider);

    await provider.handleMessage({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: 1 },
    });
    contextProvider.context.activeFile = {
      path: '/repo-b/app.ts',
      relativePath: 'app.ts',
      language: 'typescript',
    };
    contextProvider.context.activeWorkspacePath = '/repo-b';
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(lastEditorContext(posted)?.workspacePath).toBe('/repo-b');
    expect(
      lastEditorContext(editor.panel.webview.postMessage.mock.calls.map(([message]) => message))
    ).toMatchObject({ workspacePath: '/repo', activeFile: contextProvider.context.activeFile });

    editor.receive({ type: 'workspace/select', payload: { path: '/repo-c', requestId: 2 } });
    await waitForEditorWorkspace(editor, '/repo-c');
    expect(contextProvider.selectWorkspace).not.toHaveBeenCalledWith('/repo-c');
    contextProvider.context.activeFile = null;
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(lastEditorContext(posted)?.workspacePath).toBe('/repo-b');
    expect(
      lastEditorContext(editor.panel.webview.postMessage.mock.calls.map(([message]) => message))
        ?.workspacePath
    ).toBe('/repo-c');

    const secondEditor = await openNewEditorPanel(provider);
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(
      lastEditorContext(
        secondEditor.panel.webview.postMessage.mock.calls.map(([message]) => message)
      )?.workspacePath
    ).toBe('/repo-b');
  });

  it('scopes editor API requests to the editor workspace', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    attachTestView(provider);
    const editor = await openNewEditorPanel(provider);

    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    editor.receive({
      type: 'api/request',
      payload: { id: 41, method: 'GET', path: '/config/providers' },
    });

    await waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/config/providers',
        undefined,
        expect.objectContaining({ directory: '/repo-b' })
      )
    );
  });

  it('keeps an API request in the workspace where dispatch started', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const editor = await openNewEditorPanel(provider);

    editor.receive({
      type: 'api/request',
      payload: { id: 42, method: 'GET', path: '/config/providers' },
    });
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });

    await waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/config/providers',
        undefined,
        expect.objectContaining({ directory: '/repo' })
      )
    );
  });

  it('opens relative editor paths from the editor workspace', async () => {
    const contextProvider = createContextProvider();
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });

    editor.receive({ type: 'vscode/open', payload: { path: 'src/app.ts', kind: 'file' } });

    await waitFor(() =>
      expect(contextProvider.openPath).toHaveBeenCalledWith('src/app.ts', {
        line: undefined,
        kind: 'file',
        view: undefined,
        workspaceDirectory: '/repo-b',
      })
    );
  });

  it('rejects workspace selections outside the open workspace folders', async () => {
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path: string) =>
      path === '/repo' ? path : null
    );
    const { provider, server } = await createSidebarProviderInstance({ contextProvider });
    const editor = await openNewEditorPanel(provider);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      editor.receive({ type: 'workspace/select', payload: { path: '/outside', requestId: 1 } });
      editor.receive({
        type: 'api/request',
        payload: { id: 42, method: 'GET', path: '/config/providers' },
      });

      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() => expect(server.request).toHaveBeenCalled());
      await vi.waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'workspace/select-failed',
          payload: {
            path: '/outside',
            requestId: 1,
            error: 'Selected workspace folder is not open',
          },
        })
      );
      // Let time pass after the refusal, so a later request scoped to the folder would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(server.request).not.toHaveBeenCalledWith(
      'GET',
      '/config/providers',
      undefined,
      expect.objectContaining({ directory: '/outside' })
    );
  });

  it('routes session events only to endpoints in the matching workspace', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    await waitForEditorWorkspace(editor, '/repo-b');

    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });
    const eventA = {
      type: 'session.status' as const,
      seq: 10,
      properties: { sessionID: 'session-a', status: { type: 'busy' as const } },
    };
    const eventB = {
      type: 'session.status' as const,
      seq: 20,
      properties: { sessionID: 'session-b', status: { type: 'busy' as const } },
    };
    provider.post({ type: 'server/event', payload: eventA });
    provider.post({ type: 'server/event', payload: eventB });

    const sidebarEvents = (posted as Array<{ type?: string; payload?: unknown }>).filter(
      (message) => message.type === 'server/event'
    );
    const editorEvents = editor.panel.webview.postMessage.mock.calls
      .map(([message]) => message as { type?: string; payload?: unknown })
      .filter((message) => message.type === 'server/event');
    expect(sidebarEvents).toEqual([
      { type: 'server/event', payload: eventA },
      {
        type: 'server/event',
        payload: { type: eventB.type, properties: eventB.properties },
      },
    ]);
    expect(editorEvents).toEqual([
      {
        type: 'server/event',
        payload: { type: eventA.type, properties: eventA.properties },
      },
      { type: 'server/event', payload: eventB },
    ]);
  });

  it('routes unsaved multi-root workspace events by stored session scope', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-b';
    contextProvider.context.workspaceDirectory = '/repo-a';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    contextProvider.getOpenWorkspaceRoot.mockImplementation((directory: string) =>
      directory === '/repo-a' || directory === '/repo-b' ? directory : null
    );
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'ordinary-a', directory: '/repo-a' } },
    });
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: {
        info: {
          id: 'workspace-a',
          directory: '/repo-a',
          metadata: { varro: { workspaceScope: 'workspace', schemaVersion: 1 } },
        },
      },
    });
    const ordinaryPermission = {
      type: 'permission.asked' as const,
      properties: { id: 'permission-ordinary', sessionID: 'ordinary-a', permission: 'bash' },
    };
    const workspaceQuestion = {
      type: 'question.asked' as const,
      properties: { id: 'question-workspace', sessionID: 'workspace-a', questions: [] },
    };
    sessionState.handleServerEvent(ordinaryPermission);
    sessionState.handleServerEvent(workspaceQuestion);
    posted.length = 0;

    provider.post({ type: 'server/event', payload: ordinaryPermission });
    provider.post({ type: 'server/event', payload: workspaceQuestion });

    expect(posted).not.toContainEqual({ type: 'server/event', payload: ordinaryPermission });
    expect(posted).toContainEqual({ type: 'server/event', payload: workspaceQuestion });
  });

  it('projects sibling catalog events without detailed session data', async () => {
    const { provider, posted } = await createRepoAProvider();
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });
    posted.length = 0;
    const event = {
      type: 'session.updated' as const,
      seq: 42,
      properties: {
        info: {
          id: 'session-b',
          directory: '/repo-b',
          title: 'Sibling',
          permission: { edit: 'allow' },
          revert: { messageID: 'message-b' },
          metadata: { secret: true },
          path: { cwd: '/repo-b', root: '/repo-b' },
          summary: {
            additions: 3,
            deletions: 4,
            files: 2,
            diffs: [{ file: 'sibling.ts', before: '', after: 'secret' }],
          },
        },
      },
    };

    provider.post({ type: 'server/event', payload: event as never });

    expect(posted).toEqual([
      {
        type: 'server/event',
        payload: {
          type: 'session.updated',
          properties: {
            info: {
              id: 'session-b',
              directory: '/repo-b',
              title: 'Sibling',
              summary: { additions: 3, deletions: 4, files: 2 },
            },
          },
        },
      },
    ]);

    posted.length = 0;
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.status',
        seq: 43,
        properties: {
          sessionID: 'session-b',
          status: { type: 'busy', metadata: { secret: true } },
        },
      } as never,
    });
    expect(posted).toEqual([
      {
        type: 'server/event',
        payload: {
          type: 'session.status',
          properties: { sessionID: 'session-b', status: { type: 'busy' } },
        },
      },
    ]);
  });

  it.each(['session.created', 'session.updated'] as const)(
    'provisionally authorizes an unknown nested %s event for immediate activation',
    async (eventType) => {
      const contextProvider = createContextProvider();
      contextProvider.getOpenWorkspaceRoot.mockImplementation((path: string) =>
        path === '/repo' ? '/repo' : null
      );
      const server = createServer({
        request: vi.fn(async (method: string, path: string) => {
          if (method === 'GET' && path === '/session/nested') {
            return { id: 'nested', directory: '/repo/packages/app' };
          }
          throw new Error(`Unexpected request: ${method} ${path}`);
        }),
      });
      const { provider } = await createSidebarProviderInstance({ contextProvider, server });
      const { posted } = attachTestView(provider);
      const scopeStore = (
        provider as unknown as {
          sessionHistoryScopes: {
            associate(root: string, key: string): Promise<void>;
            set(key: string, scope: 'descendants'): Promise<void>;
          };
        }
      ).sessionHistoryScopes;
      await scopeStore.associate('/repo', 'directory:/repo');
      await scopeStore.set('directory:/repo', 'descendants');
      const event = {
        type: eventType,
        properties: {
          info: {
            id: 'nested',
            directory: '/repo/packages/app',
            title: 'Nested',
            permission: { edit: 'allow' },
          },
        },
      };

      provider.post({ type: 'server/event', payload: event as never });
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 301,
          method: 'POST',
          path: '/varro/session/nested/activate',
          body: { directory: '/repo/packages/app' },
        },
      });
      const outsideEvent = {
        type: eventType,
        properties: { info: { id: 'outside', directory: '/outside' } },
      };
      provider.post({ type: 'server/event', payload: outsideEvent as never });
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 302,
          method: 'POST',
          path: '/varro/session/outside/activate',
          body: { directory: '/outside' },
        },
      });

      expect(posted).toContainEqual({
        type: 'server/event',
        payload: {
          type: eventType,
          properties: {
            info: { id: 'nested', directory: '/repo/packages/app', title: 'Nested' },
          },
        },
      });
      expect(server.request).toHaveBeenCalledOnce();
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/session/nested',
        undefined,
        expect.objectContaining({
          directory: '/repo/packages/app',
          signal: expect.any(AbortSignal),
        })
      );
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 301,
          data: { id: 'nested', directory: '/repo/packages/app' },
        },
      });
      expect(posted).not.toContainEqual({
        type: 'server/event',
        payload: expect.objectContaining({
          properties: expect.objectContaining({
            info: expect.objectContaining({ id: 'outside' }),
          }),
        }),
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 302,
          error: 'Workspace directory is not an open workspace folder',
        },
      });
    }
  );

  it('refreshes Project scope once before routing an unknown project session', async () => {
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const server = createServer({
      request: vi.fn(async (_method: string, path: string) => {
        if (path === '/project/current') {
          return { id: 'project-1', worktree: '/repo', vcs: 'git' };
        }
        if (path === '/session?limit=1000000&scope=project') {
          return [
            {
              id: 'project-session',
              projectID: 'project-1',
              directory: '/worktrees/feature',
            },
          ];
        }
        throw new Error(`Unexpected path: ${path}`);
      }),
    });
    const { provider } = await createSidebarProviderInstance({ contextProvider, server });
    const { posted } = attachTestView(provider);
    const scopeStore = (
      provider as unknown as {
        sessionHistoryScopes: {
          associate(root: string, key: string): Promise<void>;
          set(key: string, scope: 'project'): Promise<void>;
        };
      }
    ).sessionHistoryScopes;
    await scopeStore.associate('/repo', 'project:project-1');
    await scopeStore.set('project:project-1', 'project');
    const authorized = {
      type: 'session.status' as const,
      properties: { sessionID: 'project-session', status: { type: 'busy' as const } },
    };

    provider.post({ type: 'server/event', payload: authorized });
    await waitFor(() =>
      expect(posted).toContainEqual({ type: 'server/event', payload: authorized })
    );
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.status',
        properties: { sessionID: 'unrelated', status: { type: 'busy' } },
      },
    });
    await Promise.resolve();

    expect(
      server.request.mock.calls.filter(
        ([, path]) => path === '/session?limit=1000000&scope=project'
      )
    ).toHaveLength(1);
    expect(posted).not.toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          properties: expect.objectContaining({ sessionID: 'unrelated' }),
        }),
      })
    );
  });

  it('drops detailed events that have no provable workspace owner', async () => {
    const { provider, posted } = await createRepoAProvider();
    const event = {
      type: 'message.updated' as const,
      properties: { info: { id: 'message-without-session', role: 'assistant' as const } },
    };

    provider.post({ type: 'server/event', payload: event as never });

    expect(posted).toEqual([]);
  });

  it('routes envelope-scoped workspace events only to the matching endpoint', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    await waitForEditorWorkspace(editor, '/repo-b');
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const event = { type: 'catalog.updated' as const, workspaceDirectory: '/repo-b' };

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toEqual([]);
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'server/event',
      payload: event,
    });
  });

  it('broadcasts unscoped plugin-added events so provider catalogs refresh', async () => {
    const { provider, posted } = await createRepoAProvider();
    const event = { type: 'plugin.added' as const, properties: {} };

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toContainEqual({ type: 'server/event', payload: event });
  });

  it('does not broadcast folder events when the workspace file is inside that folder', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceDirectory = '/repo-a';
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    await waitForEditorWorkspace(editor, '/repo-b');
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const event = {
      type: 'message.updated' as const,
      workspaceDirectory: '/repo-a',
      properties: {
        info: { id: 'message-a', sessionID: 'session-a', role: 'assistant' as const },
      },
    };

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toContainEqual({ type: 'server/event', payload: event });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith({
      type: 'server/event',
      payload: event,
    });
  });

  it('does not defer message updates because their info id is a message id', async () => {
    const { provider, posted } = await createRepoAProvider();
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    posted.length = 0;
    const event = {
      type: 'message.updated' as const,
      properties: {
        info: { id: 'message-1', sessionID: 'session-a', role: 'assistant' as const },
      },
    };

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toContainEqual({ type: 'server/event', payload: event });
  });

  it('reconciles healthy roots without marking failed-root sessions idle', async () => {
    const server = createServer({
      request: vi.fn(
        async (
          _method: string,
          _path: string,
          _body?: unknown,
          options?: { directory?: string }
        ) => {
          if (options?.directory === '/repo-b') throw new Error('repo-b unavailable');
          return {};
        }
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    const internals = provider as unknown as {
      sessionState: SessionStateManager;
      runSessionReconcile(): Promise<void>;
    };
    for (const [sessionID, directory] of [
      ['session-a', '/repo-a'],
      ['session-b', '/repo-b'],
    ] as const) {
      internals.sessionState.handleServerEvent({
        type: 'session.created',
        properties: { info: { id: sessionID, directory } },
      });
    }
    internals.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-a', status: { type: 'busy' } },
    });
    const failedPromptAttempt = internals.sessionState.markSessionBusy('session-b');
    if (!failedPromptAttempt) throw new Error('Expected a busy attempt');
    internals.sessionState.deferPromptFailure(failedPromptAttempt);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);

    await internals.runSessionReconcile();
    now.mockReturnValue(11_001);
    await internals.runSessionReconcile();
    now.mockRestore();

    expect(internals.sessionState.busy.has('session-a')).toBe(false);
    expect(internals.sessionState.busy.has('session-b')).toBe(true);
    expect(posted).toContainEqual({
      type: 'server/event',
      payload: { type: 'session.idle', properties: { sessionID: 'session-a' } },
    });
    expect(posted).not.toContainEqual({
      type: 'server/event',
      payload: { type: 'session.idle', properties: { sessionID: 'session-b' } },
    });
  });

  it('preserves a deferred prompt added while status reconciliation is in flight', async () => {
    const status = deferred<unknown>();
    const server = createServer({
      request: vi.fn(() => status.promise),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const internals = provider as unknown as {
      sessionState: SessionStateManager;
      runSessionReconcile(): Promise<void>;
    };
    internals.sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    const failedPromptAttempt = internals.sessionState.markSessionBusy('session-a');
    if (!failedPromptAttempt) throw new Error('Expected a busy attempt');

    const reconciliation = internals.runSessionReconcile();
    await waitFor(() => expect(server.request).toHaveBeenCalledOnce());
    internals.sessionState.deferPromptFailure(failedPromptAttempt);
    status.resolve({});
    await reconciliation;

    expect(internals.sessionState.busy.has('session-a')).toBe(true);
  });

  it('coalesces concurrent session reconciliation into one follow-up pass', async () => {
    const requests: Array<ReturnType<typeof deferred<unknown>>> = [];
    let activePasses = 0;
    let maximumActivePasses = 0;
    const server = createServer({
      request: vi.fn(() => {
        activePasses += 1;
        maximumActivePasses = Math.max(maximumActivePasses, activePasses);
        const request = deferred<unknown>();
        requests.push(request);
        return request.promise.finally(() => {
          activePasses -= 1;
        });
      }),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const internals = provider as unknown as {
      sessionState: SessionStateManager;
      runSessionReconcile(): Promise<void>;
    };
    internals.sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    internals.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-a', status: { type: 'busy' } },
    });

    const first = internals.runSessionReconcile();
    await waitFor(() => expect(requests).toHaveLength(1));
    const second = internals.runSessionReconcile();
    const third = internals.runSessionReconcile();

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(activePasses).toBe(1);
    requests[0]?.resolve({ 'session-a': { type: 'busy' } });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(activePasses).toBe(1);
    requests[1]?.resolve({ 'session-a': { type: 'busy' } });
    await Promise.all([first, second, third]);

    expect(server.request).toHaveBeenCalledTimes(2);
    expect(maximumActivePasses).toBe(1);
  });

  it('does not rerun session reconciliation after disposal starts', async () => {
    const status = deferred<unknown>();
    const server = createServer({ request: vi.fn(() => status.promise) });
    const { provider } = await createSidebarProviderInstance({ server });
    const internals = provider as unknown as {
      disposing: boolean;
      sessionState: SessionStateManager;
      runSessionReconcile(): Promise<void>;
    };
    internals.sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    internals.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-a', status: { type: 'busy' } },
    });

    const reconciliation = internals.runSessionReconcile();
    await waitFor(() => expect(server.request).toHaveBeenCalledOnce());
    void internals.runSessionReconcile();
    internals.disposing = true;
    status.resolve({});
    await reconciliation;

    expect(server.request).toHaveBeenCalledOnce();
    expect(internals.sessionState.busy.has('session-a')).toBe(true);
  });

  it('routes sibling session lifecycle events to the endpoint that owns its queue', async () => {
    const { provider, server, posted } = await createRepoAProvider();
    await provider.handleMessage({ type: 'ready' });
    const internals = provider as unknown as {
      queuedMessages: { update(messages: QueuedMessageSnapshot[]): Promise<void> };
      runSessionReconcile(): Promise<void>;
    };
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });
    await internals.queuedMessages.update([
      {
        id: 'queue-1',
        sessionId: 'session-b',
        text: 'Continue in sibling workspace',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    server.request.mockResolvedValueOnce({});
    await internals.runSessionReconcile();
    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-b', status: 'idle' },
    });
    const busyEvent = {
      type: 'session.status' as const,
      properties: { sessionID: 'session-b', status: { type: 'busy' as const } },
    };
    const idleEvent = {
      type: 'session.idle' as const,
      properties: { sessionID: 'session-b' },
    };
    const completionEvent = {
      type: 'message.updated' as const,
      properties: {
        info: {
          id: 'assistant-1',
          sessionID: 'session-b',
          role: 'assistant' as const,
          time: { created: 1, completed: 2 },
        },
      },
    };

    provider.post({ type: 'server/event', payload: busyEvent });
    provider.post({ type: 'server/event', payload: idleEvent });
    sessionState.handleServerEvent(busyEvent);
    const idleStatusCountBeforeCompletion = (
      posted as Array<{ type?: string; payload?: unknown }>
    ).filter(
      (message) =>
        message.type === 'queued-messages/session-status' &&
        (message.payload as { status?: string } | undefined)?.status === 'idle'
    ).length;
    sessionState.handleServerEvent(completionEvent);
    provider.post({ type: 'server/event', payload: completionEvent });

    const lifecycleEvents = (posted as Array<{ type?: string; payload?: unknown }>).filter(
      (message) => message.type === 'server/event'
    );
    expect(lifecycleEvents).toEqual([
      { type: 'server/event', payload: busyEvent },
      { type: 'server/event', payload: idleEvent },
    ]);
    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-b', status: 'busy' },
    });
    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-b', status: 'idle' },
    });
    expect(idleStatusCountBeforeCompletion).toBe(2);
    expect(
      (posted as Array<{ type?: string; payload?: unknown }>).filter(
        (message) =>
          message.type === 'queued-messages/session-status' &&
          (message.payload as { status?: string } | undefined)?.status === 'idle'
      )
    ).toHaveLength(idleStatusCountBeforeCompletion);

    posted.length = 0;
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.status',
        properties: {
          sessionID: 'session-b',
          status: { type: 'retry', attempt: 1, message: 'Retrying', next: 8_000 },
        },
      },
    });
    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-b', status: 'busy' },
    });
  });

  it('does not report queued-message idle while a newer busy attempt remains', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const internals = provider as unknown as {
      queuedMessages: { update(messages: QueuedMessageSnapshot[]): Promise<void> };
      postQueuedSessionStatusFor(sessionId: string, status: 'busy' | 'idle'): void;
      sessionState: SessionStateManager;
    };
    await internals.queuedMessages.update([
      {
        id: 'queue-1',
        sessionId: 'session-1',
        text: 'Follow up',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    internals.sessionState.markSessionBusy('session-1');
    posted.length = 0;

    internals.postQueuedSessionStatusFor('session-1', 'idle');

    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-1', status: 'busy' },
    });
    expect(posted).not.toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-1', status: 'idle' },
    });
  });

  it('elects one permission automation owner in each endpoint workspace', async () => {
    const { provider, posted } = await createRepoAProvider();
    await provider.handleMessage({ type: 'ready' });
    const { first, second } = await restoreTwoEditors(provider, ['/repo-b', '/repo-b']);
    const { endpoints } = provider as unknown as { endpoints: Set<{ ready: boolean }> };
    const readyViews = () => [...endpoints].filter((endpoint) => endpoint.ready).length;
    first.receive({ type: 'ready' });
    await waitFor(() => expect(readyViews()).toBe(2));
    second.receive({ type: 'ready' });
    await waitFor(() => expect(readyViews()).toBe(3));

    const isOwner = (messages: unknown[]) =>
      (messages as Array<{ type?: string; payload?: { owner?: boolean } }>)
        .filter((message) => message.type === 'permission-automation/update')
        .at(-1)?.payload?.owner;
    const isEditorOwner = ({ panel }: typeof first) =>
      isOwner(panel.webview.postMessage.mock.calls.map(([message]) => message));
    expect(isOwner(posted)).toBe(true);
    expect([isEditorOwner(first), isEditorOwner(second)]).toEqual([true, false]);
  });

  it('advances the permission automation lease when an owner changes workspaces', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'permission-automation/update' })
      )
    );
    const updates = () =>
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type?: string; payload?: { lease?: number } })
        .filter((message) => message.type === 'permission-automation/update');
    const initialLease = updates().at(-1)?.payload?.lease;

    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });

    await waitFor(() => expect(updates().at(-1)?.payload?.lease).not.toBe(initialLease));
    expect(updates().at(-1)?.payload?.lease).toBeGreaterThan(initialLease ?? -1);
  });

  it("keeps workspace A's permission automation lease when workspace B loses its owner", async () => {
    const { provider, posted } = await createRepoAProvider();
    await provider.handleMessage({ type: 'ready' });
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 2 } });
    editor.receive({ type: 'ready' });

    const sidebarUpdates = () =>
      (posted as Array<{ type?: string; payload?: { lease?: number } }>).filter(
        (message) => message.type === 'permission-automation/update'
      );
    await waitFor(() => expect(sidebarUpdates().at(-1)?.payload?.lease).toBeTypeOf('number'));
    const workspaceALease = sidebarUpdates().at(-1)?.payload?.lease;

    editor.setVisible(false);

    await waitFor(() => expect(sidebarUpdates().length).toBeGreaterThan(1));
    expect(sidebarUpdates().at(-1)?.payload?.lease).toBe(workspaceALease);
  });

  it('routes session deletion before removing its workspace metadata', async () => {
    const { provider, server, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const eventHandler = server.on.mock.calls.find(([type]) => type === 'event')?.[1];

    eventHandler?.({ type: 'session.deleted', properties: { info: { id: 'session-a' } } });

    expect(posted).toContainEqual({
      type: 'server/event',
      payload: { type: 'session.deleted', properties: { info: { id: 'session-a' } } },
    });
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'server/event',
      payload: { type: 'session.deleted', properties: { info: { id: 'session-a' } } },
    });
  });

  it('defers unknown-session events until their workspace is known', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const event = {
      type: 'permission.asked' as const,
      properties: { id: 'permission-unknown', sessionID: 'session-unknown', permission: 'bash' },
    };
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent(event);

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toEqual([]);
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalled();

    const created = {
      type: 'session.created' as const,
      properties: { info: { id: 'session-unknown', directory: '/repo-b' } },
    };
    sessionState.handleServerEvent(created);
    provider.post({ type: 'server/event', payload: created });

    expect(posted).toEqual([{ type: 'server/event', payload: created }]);
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'server/event',
      payload: created,
    });
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'server/event',
      payload: event,
    });
    expect(
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type?: string; payload?: unknown })
        .filter((message) => message.type === 'server/event')
        .map((message) => message.payload)
    ).toEqual([event, created]);
  });

  it('flushes deferred events when REST bootstrap learns the session workspace', async () => {
    const { provider, server, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const event = {
      type: 'permission.asked' as const,
      properties: {
        id: 'permission-bootstrap',
        sessionID: 'session-bootstrap',
        permission: 'bash',
      },
    };
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent(event);
    provider.post({ type: 'server/event', payload: event });
    server.request.mockImplementation(async (_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return [{ id: 'session-bootstrap', directory: '/repo-b' }];
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      editor.receive({
        type: 'api/request',
        payload: { id: 43, method: 'GET', path: '/session' },
      });

      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'server/event',
          payload: event,
        })
      );
      // Let time pass with both views ready, so a later delivery to the sidebar would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(posted).not.toContainEqual({ type: 'server/event', payload: event });
  });

  it('coalesces session-directory reconciliation during bulk bootstrap', async () => {
    const { provider } = await createSidebarProviderInstance();
    const access = provider as unknown as {
      sessionState: SessionStateManager;
      flushDeferredWorkspaceEvents(): void;
      reconcilePermissionAutomationOwners(): void;
    };
    const flushDeferred = vi.spyOn(access, 'flushDeferredWorkspaceEvents');
    const reconcileOwners = vi.spyOn(access, 'reconcilePermissionAutomationOwners');

    access.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    access.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });

    expect(flushDeferred).not.toHaveBeenCalled();
    expect(reconcileOwners).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(flushDeferred).toHaveBeenCalledOnce();
    expect(reconcileOwners).toHaveBeenCalledOnce();
  });

  it('reassigns an actionable permission after its session workspace is discovered', async () => {
    const { provider, posted } = await createRepoAProvider();
    await provider.handleMessage({ type: 'ready' });
    const sessionState = sessionStateOf(provider);
    const consumeRecoverySnapshot = vi.spyOn(sessionState, 'consumeRecoverySnapshot');
    const editor = await openNewEditorPanel(provider);
    // Finish recovery before ready so its boot replay cannot race the reconciliation assertions.
    expect(consumeRecoverySnapshot).toHaveBeenCalledOnce();
    await consumeRecoverySnapshot.mock.results[0]!.value;
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.objectContaining({ owner: true }),
      })
    );
    sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: {
        id: 'permission-late-workspace',
        sessionID: 'session-late-workspace',
        permission: 'bash',
      },
    });
    const access = provider as unknown as {
      reconcilePermissionAutomationOwners(resendActionable?: boolean): void;
    };
    access.reconcilePermissionAutomationOwners(true);
    expect(posted).not.toContainEqual({
      type: 'permission/actionable',
      payload: { permissionId: 'permission-late-workspace' },
    });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith({
      type: 'permission/actionable',
      payload: { permissionId: 'permission-late-workspace' },
    });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      sessionState.handleServerEvent({
        type: 'session.created',
        properties: { info: { id: 'session-late-workspace', directory: '/repo-b' } },
      });

      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'permission/actionable',
          payload: { permissionId: 'permission-late-workspace' },
        })
      );
      // Let time pass with both views ready, so a later delivery to a non-owner would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(posted).not.toContainEqual({
      type: 'permission/actionable',
      payload: { permissionId: 'permission-late-workspace' },
    });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'permission-automation/update' })
    );
  });

  it('exposes an external active file to workspace-scoped endpoints', async () => {
    const { provider, posted, contextProvider } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    contextProvider.context.activeWorkspacePath = null;
    contextProvider.context.activeFile = {
      path: '/tmp/notes.ts',
      relativePath: '/tmp/notes.ts',
      language: 'typescript',
    };
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(lastEditorContext(posted)?.activeFile).toEqual(contextProvider.context.activeFile);
    expect(
      lastEditorContext(editor.panel.webview.postMessage.mock.calls.map(([message]) => message))
        ?.activeFile
    ).toEqual(contextProvider.context.activeFile);
  });

  it('runs editor terminal commands in the editor workspace', async () => {
    const { provider } = await createSidebarProviderInstance();
    attachTestView(provider);
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 2 } });
    await waitForEditorWorkspace(editor, '/repo-b');
    editor.receive({
      type: 'terminal/run',
      payload: { command: 'opencode auth login', title: 'OpenCode' },
    });

    await waitFor(() =>
      expect(getVscodeMock().window.createTerminal).toHaveBeenCalledWith({
        name: 'OpenCode',
        cwd: '/repo-b',
      })
    );
  });

  it('restores an editor workspace from its persisted panel state', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    attachTestView(provider);
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'varro.editorViewId': 'editor-repo-b',
      'varro.lastOpenedView': { type: 'session', sessionId: 'session-b' },
      'varro.workspacePath': '/repo-b',
    });
    restored.receive({ type: 'ready' });

    await waitForEditorWorkspace(restored, '/repo-b');
  });

  it('retains editor content and readiness across tab switches without another handshake', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = await openNewEditorPanel(provider);

    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledWith(
      'varro.editor',
      'Varro: New Session',
      expect.anything(),
      { enableScripts: true, retainContextWhenHidden: true }
    );
    expect(posted).toContainEqual({
      type: 'editor-tabs/state',
      payload: { open: true, sessionIds: [], openSessionIds: [] },
    });

    await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
    const visibleHtml = editor.panel.webview.html;
    editor.ready();
    const internals = provider as unknown as {
      editorPanels: Map<
        string,
        { ready: boolean; webviewSession: { isReady: boolean; getRequestGeneration(): number } }
      >;
    };
    const endpoint = [...internals.editorPanels.values()][0]!;
    await waitFor(() => expect(endpoint.ready).toBe(true));
    const generation = endpoint.webviewSession.getRequestGeneration();

    for (let cycle = 0; cycle < 3; cycle += 1) {
      editor.setVisible(false);
      expect(endpoint.ready).toBe(false);
      expect(endpoint.webviewSession.isReady).toBe(true);
      expect(editor.panel.webview.html).toBe(visibleHtml);
      expect(endpoint.webviewSession.getRequestGeneration()).toBe(generation);
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.objectContaining({ owner: false }),
      });

      editor.panel.webview.postMessage.mockClear();
      const event: ServerEvent = {
        type: 'session.status',
        seq: cycle + 1,
        workspaceDirectory: '/repo',
        properties: { sessionID: 'session-1', status: { type: 'busy' } },
      };
      provider.post({ type: 'server/event', payload: event });
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'server/event',
        payload: event,
      });

      editor.setVisible(true);
      expect(endpoint.ready).toBe(true);
      expect(editor.panel.webview.html).toBe(visibleHtml);
      expect(endpoint.webviewSession.getRequestGeneration()).toBe(generation);
      expect(editor.panel.webview.onDidReceiveMessage).toHaveBeenCalledOnce();
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.objectContaining({ owner: true }),
      });
    }

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'server/status',
        payload: expect.anything(),
      })
    );

    editor.panel.dispose();
    expect(posted).toContainEqual({
      type: 'editor-tabs/state',
      payload: { open: false, sessionIds: [], openSessionIds: [] },
    });
  });

  it('suspends restored non-retained editors until their replacement document is ready', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    editor.panel.options.retainContextWhenHidden = false;
    try {
      await provider.deserializeWebviewPanel(editor.panel as never, {
        'varro.editorViewId': 'legacy-editor',
        'varro.lastOpenedView': { type: 'session', sessionId: 'session-1' },
      });
      await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
      editor.ready();
      const internals = provider as unknown as {
        editorPanels: Map<
          string,
          { ready: boolean; webviewSession: { isReady: boolean; getRequestGeneration(): number } }
        >;
      };
      const endpoint = [...internals.editorPanels.values()][0]!;
      await waitFor(() => expect(endpoint.ready).toBe(true));
      const generation = endpoint.webviewSession.getRequestGeneration();
      editor.setVisible(false);
      expect(endpoint.ready).toBe(false);
      expect(endpoint.webviewSession.isReady).toBe(false);
      expect(endpoint.webviewSession.getRequestGeneration()).toBe(generation + 1);

      editor.panel.webview.postMessage.mockClear();
      const event: ServerEvent = {
        type: 'session.status',
        seq: 1,
        workspaceDirectory: '/repo',
        properties: { sessionID: 'session-1', status: { type: 'busy' } },
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        provider.post({ type: 'server/event', payload: event });
        // Let time pass while the editor stays suspended, so a deferred delivery would show.
        await vi.advanceTimersByTimeAsync(1_000);
      } finally {
        vi.useRealTimers();
      }
      expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith({
        type: 'server/event',
        payload: event,
      });

      editor.setVisible(true);
      expect(endpoint.ready).toBe(false);
      expect(editor.panel.webview.onDidReceiveMessage).toHaveBeenCalledTimes(2);
      editor.ready();
      await waitFor(() => expect(endpoint.ready).toBe(true));
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
      expect(editor.panel.dispose).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('broadcasts only visible editor sessions as read', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('session-1');
    expect(posted).toContainEqual({
      type: 'editor-tabs/state',
      payload: {
        open: true,
        sessionIds: ['session-1'],
        openSessionIds: ['session-1'],
      },
    });

    const hiddenMessagesStart = posted.length;
    editor.setVisible(false);
    expect(posted.slice(hiddenMessagesStart)).toContainEqual({
      type: 'editor-tabs/state',
      payload: { open: true, sessionIds: [], openSessionIds: ['session-1'] },
    });

    const visibleMessagesStart = posted.length;
    editor.setVisible(true);
    expect(posted.slice(visibleMessagesStart)).toContainEqual({
      type: 'editor-tabs/state',
      payload: {
        open: true,
        sessionIds: ['session-1'],
        openSessionIds: ['session-1'],
      },
    });
  });

  it('tracks the active root across visible splits and clears it for a non-chat editor', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const first = createPanel();
    const second = createPanel();
    first.panel.active = true;
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    try {
      await provider.openSessionInEditor('child', 'Child', undefined, 'root');
      await provider.openSessionInEditor('second');
      const snapshots = () =>
        posted.map(parseExtensionMessage).filter((msg) => msg?.type === 'editor-tabs/state');
      const both = {
        open: true,
        sessionIds: ['root', 'second'],
        openSessionIds: ['root', 'second'],
      };
      expect(snapshots().at(-1)?.payload).toEqual({ ...both, activeSessionId: 'root' });
      const before = snapshots().length;
      first.setActive(false);
      second.setActive(true);
      await Promise.resolve();
      expect(snapshots().slice(before)).toEqual([
        { type: 'editor-tabs/state', payload: { ...both, activeSessionId: 'second' } },
      ]);
      second.setActive(false);
      await Promise.resolve();
      expect(snapshots().at(-1)?.payload).toEqual(both);
      first.setActive(true);
      first.setVisible(false);
      await Promise.resolve();
      expect(snapshots().at(-1)?.payload).toEqual({ ...both, sessionIds: ['second'] });
    } finally {
      await provider.dispose();
    }
  });

  it('closes a session editor before opening that session in the sidebar', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('session-1');
    await provider.openSessionInSidebar('session-1');

    expect(getVscodeMock().commands.executeCommand).toHaveBeenCalledWith('varro.chat.focusInput');
    expect(editor.panel.dispose).toHaveBeenCalledOnce();
    await provider.handleMessage({ type: 'ready' });
    await provider.handleMessage({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: false, model: null },
    });
    expect(posted).toContainEqual({
      type: 'command/open-session',
      payload: { sessionId: 'session-1' },
    });
  });

  it('restores and deduplicates a persisted session panel', async () => {
    const { provider } = await createSidebarProviderInstance();
    const first = createPanel();
    const duplicate = createPanel();
    const state = {
      'varro.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    };

    await provider.deserializeWebviewPanel(first.panel as never, state);
    await provider.deserializeWebviewPanel(duplicate.panel as never, state);

    expect(first.panel.title).toBe('Varro: Session');
    expect(getVscodeMock().Uri.joinPath).toHaveBeenCalledWith(
      expect.anything(),
      'assets',
      'icon.png'
    );
    expect(first.panel.iconPath).toEqual(
      expect.objectContaining({ toString: expect.any(Function) })
    );
    expect(first.panel.reveal).toHaveBeenCalledOnce();
    expect(duplicate.panel.dispose).toHaveBeenCalledOnce();
  });

  it('normalizes a persisted trashed-session route to a new session', async () => {
    const trashedSession = {
      id: 'session-trashed',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Trashed session',
      version: '1',
      time: { created: 1, updated: 2 },
    };
    const storage = new Map<string, unknown>([
      [
        'varro.sessionTrash',
        [
          {
            rootID: trashedSession.id,
            deletedAt: 3,
            expiresAt: 4,
            root: trashedSession,
            sessions: [trashedSession],
          },
        ],
      ],
    ]);
    const workspaceState = {
      get: vi.fn((key: string, fallback?: unknown) =>
        storage.has(key) ? storage.get(key) : fallback
      ),
      update: vi.fn(() => Promise.resolve()),
    };
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'varro.lastOpenedView': { type: 'session', sessionId: trashedSession.id, timestamp: 1 },
    });
    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('Varro: New Session');
    expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
  });

  it('deduplicates restored panels that share a persisted view identity', async () => {
    const { provider } = await createSidebarProviderInstance();
    const first = createPanel();
    const duplicate = createPanel();

    await provider.deserializeWebviewPanel(first.panel as never, {
      'varro.editorViewId': 'editor-shared',
      'varro.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    });
    await provider.deserializeWebviewPanel(duplicate.panel as never, {
      'varro.editorViewId': 'editor-shared',
      'varro.lastOpenedView': { type: 'session', sessionId: 'session-2', timestamp: 2 },
    });

    expect(first.panel.reveal).toHaveBeenCalledOnce();
    expect(duplicate.panel.dispose).toHaveBeenCalledOnce();
  });

  it('rejects a new-chat route until a restored session is confirmed', async () => {
    const { provider } = await createSidebarProviderInstance();
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'varro.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    });
    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('Varro: Session');
    expect(restored.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'command/open-session',
      payload: { sessionId: 'session-1' },
    });

    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'session', sessionId: 'session-1', title: 'Restored session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('Restored session');
  });

  it('releases the restored-session latch when the editor becomes ready', async () => {
    const { provider } = await createSidebarProviderInstance();
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'varro.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    });
    restored.receive({ type: 'ready' });
    await waitFor(() =>
      expect(
        lastEditorContext(restored.panel.webview.postMessage.mock.calls.map(([message]) => message))
      ).toBeDefined()
    );
    restored.panel.webview.postMessage.mockClear();

    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('Varro: New Session');
    expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
  });

  it('does not restore the previous route after a busy session is detached', async () => {
    const { provider } = await createSidebarProviderInstance();
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'varro.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    });
    restored.receive({ type: 'ready' });
    await waitFor(() =>
      expect(
        lastEditorContext(restored.panel.webview.postMessage.mock.calls.map(([message]) => message))
      ).toBeDefined()
    );
    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();
    restored.panel.webview.postMessage.mockClear();

    restored.receive({
      type: 'commands/state',
      payload: {
        canAbort: true,
        canSwitchSessions: true,
        model: null,
        sessionId: 'session-1',
      },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('Varro: New Session');
    expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
  });

  it.each([
    { source: 'header', route: { type: 'new-session' }, title: 'Varro: New Session' },
    {
      source: 'notification',
      route: { type: 'session', sessionId: 'session-2', title: 'Notified session' },
      title: 'Notified session',
    },
  ])(
    'accepts $source navigation after command state confirms the restored session',
    async ({ route, title }) => {
      const { provider } = await createSidebarProviderInstance();
      const restored = createPanel();

      await provider.deserializeWebviewPanel(restored.panel as never, {
        'varro.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
      });
      restored.receive({
        type: 'commands/state',
        payload: {
          canAbort: true,
          canSwitchSessions: true,
          model: null,
          sessionId: 'session-1',
        },
      });
      await Promise.resolve();
      restored.panel.webview.postMessage.mockClear();

      restored.receive({ type: 'editor/route-changed', payload: { route } });
      await Promise.resolve();

      expect(restored.panel.title).toBe(title);
      expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'command/open-session' })
      );
    }
  );

  it('releases a restored-session latch after authoritative deletion', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'varro.lastOpenedView': { type: 'session', sessionId: 'session-deleted', timestamp: 1 },
    });
    const eventHandler = server.on.mock.calls.find(([type]) => type === 'event')?.[1];
    eventHandler?.({
      type: 'session.deleted',
      properties: { info: { id: 'session-deleted' } },
    });
    restored.panel.webview.postMessage.mockClear();

    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('Varro: New Session');
    expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
  });

  it('rekeys a draft when its editor route changes', async () => {
    const { provider } = await createSidebarProviderInstance();
    const draft = createPanel();

    await provider.deserializeWebviewPanel(draft.panel as never, undefined);
    draft.receive({
      type: 'editor/route-changed',
      payload: {
        route: { type: 'session', sessionId: 'session-2', title: 'Fix editor sessions' },
      },
    });
    await Promise.resolve();
    await provider.openSessionInEditor('session-2');

    expect(draft.panel.title).toBe('Fix editor sessions');
    expect(draft.panel.reveal).toHaveBeenCalledOnce();
  });

  it('highlights only the reselected editor once it is ready, including repeated selections', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    const otherEditor = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(editor.panel)
      .mockReturnValueOnce(otherEditor.panel);

    await provider.openSessionInEditor('session-1');
    await provider.openSessionInEditor('session-2');
    const highlight = { type: 'command/highlight-session' };
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(highlight);

    await provider.openSessionInEditor('session-1');
    expect(editor.panel.reveal).toHaveBeenCalledWith(2, false);
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(highlight);
    await waitFor(() => expect(editor.panel.webview.html).toContain('type="module"'));
    editor.ready();
    editor.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: true, model: null },
    });
    await waitFor(() => expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(highlight));
    const delivered = editor.panel.webview.postMessage.mock.calls
      .map(([message]) => parseExtensionMessage(message))
      .find((message) => message?.type === highlight.type);
    expect(delivered).toEqual(highlight);

    editor.panel.webview.postMessage.mockClear();
    await provider.openSessionInEditor('session-1');
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(highlight);
    const focus = { type: 'command/focus-input' };
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(focus);
    expect(otherEditor.panel.webview.postMessage).not.toHaveBeenCalledWith(focus);
    expect(posted).not.toContainEqual(focus);
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
    expect(otherEditor.panel.webview.postMessage).not.toHaveBeenCalledWith(highlight);
    expect(posted).not.toContainEqual(highlight);
    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledTimes(2);
  });

  it('reuses an editor for another session in the same conversation tree', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('root-session', 'Root', undefined, 'root-session');
    await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({ type: 'command/focus-input' })
    );
    editor.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: true, model: null },
    });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.objectContaining({ owner: true }),
      })
    );
    editor.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: true, model: null },
    });
    await Promise.resolve();
    editor.panel.webview.postMessage.mockClear();
    await provider.openSessionInEditor('child-session', 'Child', undefined, 'root-session');
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'command/open-session',
        payload: { sessionId: 'child-session' },
      })
    );
    editor.panel.webview.postMessage.mockClear();
    await provider.openSessionInEditor('root-session', 'Root', undefined, 'root-session');

    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
    expect(editor.panel.reveal).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'command/open-session',
        payload: { sessionId: 'root-session' },
      })
    );
  });

  it('stores and broadcasts the model variant before opening an editor', async () => {
    const { provider, workspaceState } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('session-1', 'Session 1', {
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'xhigh',
    });

    expect(workspaceState.update).toHaveBeenCalledWith('varro.sessionSelectedModels', {
      'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
    });
    expect(posted).toContainEqual({
      type: 'session-models/sync',
      payload: {
        models: {
          'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
        },
      },
    });
  });

  it('uses authoritative session metadata for an editor title', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('session-1');
    expect(editor.panel.title).toBe('Varro: Session');

    (
      provider as unknown as {
        sessionState: {
          handleServerEvent(event: {
            type: 'session.updated';
            properties: { info: { id: string; title: string } };
          }): void;
        };
      }
    ).sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', title: 'Authoritative title' } },
    });
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.updated',
        properties: { info: { id: 'session-1', title: 'Authoritative title' } },
      },
    });

    expect(editor.panel.title).toBe('Authoritative title');
  });

  it('does not replace a known editor title with placeholder updates', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    const sessionState = sessionStateOf(provider);

    await provider.openSessionInEditor('session-1');
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', title: 'Stable title' } },
    });
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.updated',
        properties: { info: { id: 'session-1', title: 'Stable title' } },
      },
    });

    editor.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'session', sessionId: 'session-1', title: 'New Chat' } },
    });
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', title: 'New Chat' } },
    });
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.updated',
        properties: { info: { id: 'session-1', title: 'New Chat' } },
      },
    });

    expect(editor.panel.title).toBe('Stable title');
  });

  describe('connection notices', () => {
    const slowRequests = [{ method: 'GET', path: '/session/status', startedAt: 1 }];
    const report = (
      view: ReturnType<typeof createPanel>,
      payload: Partial<ConnectionReport> = {}
    ) =>
      view.receive({
        type: 'connection-notices/report',
        payload: { canShow: true, reconnecting: false, slowRequests: [], ...payload },
      });
    const waitForNotices = (
      view: ReturnType<typeof createPanel>,
      expected: Partial<ConnectionNotices>
    ) => waitFor(() => expect(lastConnectionNotices(view)).toMatchObject(expected));

    async function openSidebarAndEditor() {
      const { provider } = await createSidebarProviderInstance();
      const sidebar = createPanel();
      await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
      await waitFor(() => expect(sidebar.panel.webview.html).toContain('__initialWebviewState'));
      const editor = await openNewEditorPanel(provider);
      await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
      editor.ready();
      sidebar.receive({ type: 'ready' });
      await waitForNotices(sidebar, { slowRequests: [] });
      return { sidebar, editor };
    }

    it('leaves notices to the editor until the sidebar can display them', async () => {
      const { sidebar, editor } = await openSidebarAndEditor();
      report(editor, { slowRequests });
      // Ready, but still loading its workspace.
      await waitForNotices(sidebar, { shownInSidebar: false, slowRequests });
      expect(lastConnectionNotices(editor)?.shownInSidebar).toBe(false);

      report(sidebar);
      await waitForNotices(editor, { shownInSidebar: true, slowRequests: [] });
      // A settings panel now covers the sidebar.
      report(sidebar, { canShow: false });
      await waitForNotices(editor, { shownInSidebar: false });

      report(sidebar);
      await waitForNotices(editor, { shownInSidebar: true });
      sidebar.setVisible(false);
      await waitForNotices(editor, { shownInSidebar: false });
      sidebar.setVisible(true);
      await waitForNotices(editor, { shownInSidebar: true });
    });

    it('hands a visible reconnect notice to the sidebar', async () => {
      const { sidebar, editor } = await openSidebarAndEditor();
      report(sidebar);
      report(editor, { reconnecting: true });
      await waitForNotices(sidebar, { reconnecting: true });
    });

    it('closes a notice in every view until the trouble ends', async () => {
      const { sidebar, editor } = await openSidebarAndEditor();
      report(sidebar);
      report(editor, { reconnecting: true, slowRequests });
      await waitForNotices(sidebar, { reconnecting: true, dismissed: [] });

      sidebar.receive({ type: 'connection-notices/dismiss', payload: { kind: 'slow' } });
      await waitForNotices(sidebar, { dismissed: ['slow'] });
      // The editor takes over from a covered sidebar without repeating the closed notice.
      report(sidebar, { canShow: false });
      await waitForNotices(editor, { shownInSidebar: false, dismissed: ['slow'] });

      report(editor, { reconnecting: true });
      await waitForNotices(editor, { dismissed: [] });
      report(editor, { reconnecting: true, slowRequests });
      await waitForNotices(sidebar, { slowRequests, dismissed: [] });
    });

    it('returns notices to the editor when the sidebar fails to receive them', async () => {
      const { sidebar, editor } = await openSidebarAndEditor();
      const post = sidebar.panel.webview.postMessage;
      post.mockImplementation((message) => {
        if ((message as { type?: string }).type === 'connection-notices/update')
          throw new Error('Webview is disposed');
        return true;
      });
      report(sidebar);
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'connection-notices/update',
            payload: expect.objectContaining({ shownInSidebar: true }),
          })
        )
      );
      await waitForNotices(editor, { shownInSidebar: false });
    });

    it('keeps requests of a hidden editor but drops those of a reloaded one', async () => {
      const { sidebar, editor } = await openSidebarAndEditor();
      report(editor, { slowRequests });
      await waitForNotices(sidebar, { slowRequests });

      editor.setVisible(false);
      await waitForNotices(sidebar, { slowRequests: [] });
      editor.setVisible(true);
      await waitForNotices(sidebar, { slowRequests });

      editor.receive({ type: 'webview/reload' });
      await waitForNotices(sidebar, { slowRequests: [] });
      await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
      const updates = sidebar.panel.webview.postMessage.mock.calls.length;
      editor.ready();
      await waitForNotices(editor, { shownInSidebar: false });
      expect(
        JSON.stringify(sidebar.panel.webview.postMessage.mock.calls.slice(updates))
      ).not.toContain('"path":"/session/status"');
    });
  });

  it('treats only the ready sidebar active route as visible attention', async () => {
    const { provider } = await createSidebarProviderInstance();
    const sidebar = createPanel();
    const isVisible = (sessionId: string) =>
      (
        provider as unknown as {
          isSessionAttentionVisible(id: string): boolean;
        }
      ).isSessionAttentionVisible(sessionId);

    expect(isVisible('session-1')).toBe(false);
    await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
    await waitFor(() => expect(sidebar.panel.webview.html).toContain('__initialWebviewState'));
    expect(isVisible('session-1')).toBe(false);

    sidebar.receive({ type: 'ready' });
    sidebar.receive({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: false,
        model: null,
        sessionId: 'session-1',
      },
    });
    await waitFor(() => expect(isVisible('session-1')).toBe(true));
    expect(isVisible('session-2')).toBe(false);

    sidebar.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: false, model: null },
    });
    await waitFor(() => expect(isVisible('session-1')).toBe(true));

    sidebar.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: false, model: null, sessionId: null },
    });
    await waitFor(() => expect(isVisible('session-1')).toBe(false));
  });

  it('shows status attention only while every Varro chat is hidden', async () => {
    const { provider } = await createSidebarProviderInstance();
    const sidebar = createPanel();
    await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
    await waitFor(() => expect(sidebar.panel.webview.html).toContain('__initialWebviewState'));
    sidebar.receive({ type: 'ready' });
    const sessionState = sessionStateOf(provider);
    const statusItem = getVscodeMock().window.createStatusBarItem.mock.results.find(
      (result) => result.value.name === 'Varro Attention'
    )?.value;

    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: {
        info: { id: 'session-1', title: 'Blocked work', directory: '/repo' },
      },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: { id: 'question-1', sessionID: 'session-1', questions: [] },
    });
    statusItem?.show.mockClear();
    statusItem?.hide.mockClear();

    sidebar.receive({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: true,
        model: null,
        sessionId: 'session-1',
      },
    });
    sidebar.receive({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: true,
        model: null,
        sessionId: 'session-2',
      },
    });

    expect(statusItem?.show).not.toHaveBeenCalled();
    expect(statusItem?.hide).not.toHaveBeenCalled();
    expect(provider.getStatusBarClickAction()).toBe('focus');

    sidebar.setVisible(false);

    expect(statusItem?.show).toHaveBeenCalledOnce();
    expect(statusItem?.text).toBe('$(bell-dot) Varro: 1 waiting');
    expect(provider.getStatusBarClickAction()).toBe('attention');

    statusItem?.show.mockClear();
    statusItem?.hide.mockClear();
    sessionState.handleServerEvent({
      type: 'question.replied',
      properties: { requestID: 'question-1', sessionID: 'session-1' },
    });
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: {
        info: { id: 'session-1', title: 'Updated blocked work', directory: '/repo' },
      },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: { id: 'question-2', sessionID: 'session-1', questions: [] },
    });

    expect(statusItem?.show).not.toHaveBeenCalled();
    expect(statusItem?.hide).not.toHaveBeenCalled();
    expect(statusItem?.text).toBe('$(bell-dot) Varro: 1 waiting');

    sidebar.setVisible(true);

    expect(statusItem?.hide).toHaveBeenCalledOnce();
    expect(provider.getStatusBarClickAction()).toBe('focus');
  });

  it('shows status attention for a dedicated multi-root workspace request', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-b';
    contextProvider.context.workspaceDirectory = '/workspaces';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    contextProvider.getOpenWorkspaceRoot.mockImplementation((directory: string) =>
      directory === '/repo-a' || directory === '/repo-b' ? directory : null
    );
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { view } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    view.visible = false;
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'workspace-session', directory: '/workspaces' } },
    });
    sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: {
        id: 'workspace-permission',
        sessionID: 'workspace-session',
        permission: 'bash',
      },
    });
    sessionState.revealPermission('workspace-permission');
    const statusItem = getVscodeMock().window.createStatusBarItem.mock.results.find(
      (result) => result.value.name === 'Varro Attention'
    )?.value;

    expect(statusItem?.text).toBe('$(bell-dot) Varro: 1 waiting');
    expect(provider.getStatusBarClickAction()).toBe('attention');
  });

  it('does not pulse plan attention while the visible chat resumes from a question', async () => {
    const { provider } = await createSidebarProviderInstance();
    const sidebar = createPanel();
    await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
    await waitFor(() => expect(sidebar.panel.webview.html).toContain('__initialWebviewState'));
    sidebar.receive({ type: 'ready' });
    sidebar.receive({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: false,
        model: null,
        sessionId: 'plan-1',
      },
    });
    await waitFor(() =>
      expect(
        (
          provider as unknown as {
            isSessionAttentionVisible(sessionId: string): boolean;
          }
        ).isSessionAttentionVisible('plan-1')
      ).toBe(true)
    );
    const sessionState = (
      provider as unknown as {
        sessionState: {
          handleServerEvent(event: unknown): void;
          setSessionUnreadState(
            sessionId: string,
            kind: 'plan-ready',
            unread: boolean,
            directory: string,
            markerAt: number
          ): void;
          completed: ReadonlySet<string>;
        };
      }
    ).sessionState;
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: {
        info: { id: 'plan-1', title: 'Visible plan', directory: '/repo', agent: 'plan' },
      },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: { id: 'question-1', sessionID: 'plan-1', questions: [] },
    });
    sessionState.handleServerEvent({
      type: 'question.replied',
      properties: { requestID: 'question-1', sessionID: 'plan-1' },
    });
    const statusItem = getVscodeMock().window.createStatusBarItem.mock.results.find(
      (result) => result.value.name === 'Varro Attention'
    )?.value;
    statusItem?.show.mockClear();
    statusItem?.hide.mockClear();

    sessionState.setSessionUnreadState('plan-1', 'plan-ready', true, '/repo', 500);

    expect(sessionState.completed.has('plan-1')).toBe(false);
    expect(statusItem?.show).not.toHaveBeenCalled();

    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'plan-1', status: { type: 'busy' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'plan-1', status: { type: 'idle' } },
    });

    expect(sessionState.completed.has('plan-1')).toBe(true);
    expect(statusItem?.show).not.toHaveBeenCalled();
  });

  it('shows plan notifications only when no Varro chat is visible', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { view } = attachTestView(provider);
    const sessionState = (
      provider as unknown as {
        sessionState: { handleServerEvent(event: unknown): void };
      }
    ).sessionState;
    const completePlan = (sessionId: string, title: string) => {
      sessionState.handleServerEvent({
        type: 'session.created',
        properties: { info: { id: sessionId, title } },
      });
      sessionState.handleServerEvent({
        type: 'message.updated',
        properties: { info: { sessionID: sessionId, role: 'assistant', agent: 'plan' } },
      });
      sessionState.handleServerEvent({
        type: 'session.status',
        properties: { sessionID: sessionId, status: { type: 'busy' } },
      });
      sessionState.handleServerEvent({
        type: 'session.status',
        properties: { sessionID: sessionId, status: { type: 'idle' } },
      });
    };

    completePlan('session-visible', 'Visible plan');
    expect(getVscodeMock().window.showInformationMessage).not.toHaveBeenCalled();

    view.visible = false;
    completePlan('session-hidden', 'Hidden plan');
    expect(getVscodeMock().window.showInformationMessage).toHaveBeenCalledWith(
      'Varro has a plan ready for review for "Hidden plan".',
      'Open Chat'
    );
  });

  it('moves a sidebar queue to an editor opened for the same session', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    const internals = provider as unknown as {
      endpoints: Set<{ ready: boolean; surface: string; viewId: string }>;
      queuedMessages: { update(messages: QueuedMessageSnapshot[]): Promise<void> };
      setEndpointReady(endpoint: unknown, ready: boolean): void;
    };
    const sidebar = [...internals.endpoints].find((endpoint) => endpoint.surface === 'sidebar');
    if (!sidebar) throw new Error('Expected sidebar endpoint');
    internals.setEndpointReady(sidebar, true);
    await internals.queuedMessages.update([
      {
        id: 'queue-1',
        sessionId: 'session-1',
        text: 'Continue in the editor',
        agent: 'build',
        droppedFiles: [{ path: '/repo/file.ts', relativePath: 'file.ts', type: 'file' }],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);

    await provider.openSessionInEditor('session-1');
    await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
    editor.receive({ type: 'ready' });

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [
            expect.objectContaining({
              id: 'queue-1',
              sessionId: 'session-1',
              text: 'Continue in the editor',
              agent: 'build',
              ownerViewId: expect.stringMatching(/^editor-/),
              droppedFiles: [{ path: '/repo/file.ts', relativePath: 'file.ts', type: 'file' }],
            }),
          ],
        },
      })
    );
  });

  it('transfers an editor queue to the next ready view when hidden', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { first, second } = await restoreTwoEditors(provider);
    first.receive({ type: 'ready' });
    second.receive({ type: 'ready' });
    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.any(Object),
      })
    );
    first.receive({
      type: 'queued-messages/update',
      payload: {
        mutationId: 'enqueue-1',
        messages: [
          {
            id: 'queue-1',
            sessionId: 'session-1',
            text: 'Continue',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    });
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [expect.objectContaining({ id: 'queue-1' })],
          mutationId: 'enqueue-1',
        },
      })
    );
    second.panel.webview.postMessage.mockClear();

    first.setVisible(false);

    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [expect.objectContaining({ id: 'queue-1', ownerViewId: 'editor-second' })],
        },
      })
    );
  });

  it('transfers an editor queue when delivery failure makes its endpoint unavailable', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { first, second } = await restoreTwoReadyEditors(provider);
    first.receive({
      type: 'queued-messages/update',
      payload: {
        messages: [
          {
            id: 'queue-1',
            messageId: 'message-1',
            sessionId: 'session-1',
            text: 'Continue',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    });
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: { messages: [expect.objectContaining({ id: 'queue-1' })] },
      })
    );
    second.panel.webview.postMessage.mockClear();
    first.panel.webview.postMessage.mockResolvedValueOnce(false);

    provider.post({ type: 'command/focus-input' });

    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [expect.objectContaining({ id: 'queue-1', ownerViewId: 'editor-second' })],
        },
      })
    );
  });

  it('does not leave an optimistically transferred queue unclaimable after persistence fails', async () => {
    const { provider, workspaceState } = await createSidebarProviderInstance();
    const { first, second } = await restoreTwoReadyEditors(provider);
    first.receive({
      type: 'queued-messages/update',
      payload: {
        messages: [
          {
            id: 'queue-1',
            sessionId: 'session-1',
            text: 'Continue',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    });
    const queuedMessages = (
      provider as unknown as { queuedMessages: { whenIdle(): Promise<void> } }
    ).queuedMessages;
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: { messages: [expect.objectContaining({ id: 'queue-1' })] },
      })
    );
    await queuedMessages.whenIdle();

    let rejectedOwnershipWrite = false;
    workspaceState.update.mockImplementation((key: string) => {
      if (!rejectedOwnershipWrite && key === 'varro.queuedMessages') {
        rejectedOwnershipWrite = true;
        return Promise.reject(new Error('ownership write failed'));
      }
      return Promise.resolve();
    });
    second.panel.webview.postMessage.mockClear();

    first.panel.dispose();

    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [expect.objectContaining({ id: 'queue-1', ownerViewId: 'editor-second' })],
        },
      })
    );
    await queuedMessages.whenIdle();
    const latestSnapshot = (
      second.panel.webview.postMessage.mock.calls.map(([message]) => message) as Array<{
        type?: string;
        payload?: { messages?: QueuedMessageSnapshot[] };
      }>
    )
      .filter((message) => message.type === 'queued-messages/sync')
      .at(-1);
    second.receive({
      type: 'queued-messages/claim',
      payload: { requestId: 91, itemId: 'queue-1', sessionId: 'session-1' },
    });
    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/claim-result',
        payload: expect.objectContaining({ requestId: 91 }),
      })
    );
    const claimResult = (
      second.panel.webview.postMessage.mock.calls.map(([message]) => message) as Array<{
        type?: string;
        payload?: { requestId?: number; granted?: boolean };
      }>
    ).findLast((message) => message.type === 'queued-messages/claim-result');

    expect({
      messages: latestSnapshot?.payload?.messages ?? [],
      granted: claimResult?.payload?.granted,
    }).toEqual({
      messages: [expect.objectContaining({ id: 'queue-1', ownerViewId: 'editor-second' })],
      granted: true,
    });
  });

  it('retries queue ownership after two persistence failures remove the durable owner', async () => {
    const { provider, workspaceState } = await createSidebarProviderInstance();
    const { first, second } = await restoreTwoReadyEditors(provider);
    first.receive({
      type: 'queued-messages/update',
      payload: {
        messages: [
          {
            id: 'queue-retry',
            sessionId: 'session-retry',
            text: 'Continue after persistence recovers',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    });
    const queuedMessages = (
      provider as unknown as { queuedMessages: { whenIdle(): Promise<void> } }
    ).queuedMessages;
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: { messages: [expect.objectContaining({ id: 'queue-retry' })] },
      })
    );
    await queuedMessages.whenIdle();

    let ownershipWriteAttempts = 0;
    workspaceState.update.mockImplementation((key: string) => {
      if (key !== 'varro.queuedMessages') return Promise.resolve();
      ownershipWriteAttempts += 1;
      return ownershipWriteAttempts <= 2
        ? Promise.reject(new Error(`ownership write ${ownershipWriteAttempts} failed`))
        : Promise.resolve();
    });

    first.panel.dispose();
    await queuedMessages.whenIdle();

    expect(ownershipWriteAttempts).toBe(3);
    second.receive({
      type: 'queued-messages/claim',
      payload: { requestId: 92, itemId: 'queue-retry', sessionId: 'session-retry' },
    });
    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/claim-result',
        payload: expect.objectContaining({ requestId: 92, granted: true }),
      })
    );
  });

  it('keeps interrupted recovery claimable until the elected view acknowledges it', async () => {
    const storage = new Map<string, unknown>([
      [
        'varro.interruptedSessions',
        [{ id: 'session-1', title: 'Interrupted', directory: '/repo' }],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const { first, second } = await restoreTwoEditors(provider);
    expect(first.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      first.receive({ type: 'ready' });
      second.receive({ type: 'ready' });
      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'recovery/interrupted-sessions',
          payload: { claimId: 1, sessionIds: ['session-1'] },
        })
      );
      // Let time pass with both views ready, so a later claim to the other view would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(second.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );

    first.setVisible(false);
    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-1'] },
      })
    );
    first.receive({
      type: 'recovery/interrupted-sessions-ack',
      payload: { claimId: 1, consumedSessionIds: ['session-1'] },
    });
    await Promise.resolve();
    expect(storage.get('varro.interruptedSessions')).toEqual([
      { id: 'session-1', title: 'Interrupted', directory: '/repo' },
    ]);

    second.receive({
      type: 'recovery/interrupted-sessions-ack',
      payload: { claimId: 2, consumedSessionIds: ['session-1'] },
    });
    await waitFor(() => expect(storage.get('varro.interruptedSessions')).toEqual([]));
    await provider.dispose();

    const restarted = await createSidebarProviderInstance({ workspaceState });
    const third = await openNewEditorPanel(restarted.provider);
    await waitFor(() => expect(third.panel.webview.html).toContain('varro-editor-surface'));
    third.receive({ type: 'ready' });
    await Promise.resolve();
    expect(third.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );
  });

  it('partitions interrupted recovery claims by endpoint workspace', async () => {
    const storage = new Map<string, unknown>([
      [
        'varro.interruptedSessions',
        [
          { id: 'session-a', title: 'A', directory: '/repo-a' },
          { id: 'session-b', title: 'B', directory: '/repo-b' },
        ],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const { first, second } = await restoreTwoEditors(provider, ['/repo-a', '/repo-b']);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      first.receive({ type: 'ready' });
      second.receive({ type: 'ready' });
      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'recovery/interrupted-sessions',
          payload: { claimId: 1, sessionIds: ['session-a'] },
        })
      );
      // Let time pass with both views ready, so a later claim to the other workspace would show.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(second.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'recovery/interrupted-sessions',
          payload: expect.objectContaining({ sessionIds: expect.arrayContaining(['session-a']) }),
        })
      );

      first.receive({
        type: 'recovery/interrupted-sessions-ack',
        payload: { claimId: 1, consumedSessionIds: ['session-a'] },
      });
      await vi.waitFor(() =>
        expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'recovery/interrupted-sessions',
          payload: { claimId: 2, sessionIds: ['session-b'] },
        })
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(first.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'recovery/interrupted-sessions',
          payload: expect.objectContaining({ sessionIds: expect.arrayContaining(['session-b']) }),
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('reassigns interrupted recovery when the claiming view changes workspace', async () => {
    const storage = new Map<string, unknown>([
      [
        'varro.interruptedSessions',
        [{ id: 'session-a', title: 'Interrupted', directory: '/repo-a' }],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const { first, second } = await restoreTwoEditors(provider, ['/repo-a', '/repo-a']);
    first.receive({ type: 'ready' });
    second.receive({ type: 'ready' });
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-a'] },
      })
    );

    first.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });

    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-a'] },
      })
    );
  });

  it('retains legacy interrupted recovery until bootstrap resolves its workspace', async () => {
    const storage = new Map<string, unknown>([
      ['varro.interruptedSessions', [{ id: 'session-legacy', title: 'Legacy' }]],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider, server } = await createSidebarProviderInstance({ workspaceState });
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'varro.editorViewId': 'editor-legacy',
      'varro.workspacePath': '/repo-b',
    });
    await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
    editor.receive({ type: 'ready' });
    await Promise.resolve();
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );
    expect(storage.get('varro.interruptedSessions')).toEqual([
      { id: 'session-legacy', title: 'Legacy' },
    ]);
    server.request.mockImplementation(async (_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return [{ id: 'session-legacy', directory: '/repo-b' }];
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    editor.receive({
      type: 'api/request',
      payload: { id: 44, method: 'GET', path: '/session' },
    });

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-legacy'] },
      })
    );
  });

  it('redelivers an unacknowledged recovery claim after the webview reloads', async () => {
    const storage = new Map<string, unknown>([
      [
        'varro.interruptedSessions',
        [{ id: 'session-1', title: 'Interrupted', directory: '/repo' }],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'varro.editorViewId': 'editor-recovery',
    });
    await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-1'] },
      })
    );

    const endpoint = [
      ...(
        provider as unknown as {
          editorPanels: Map<string, { webviewSession: { reload(): Promise<void> } }>;
        }
      ).editorPanels.values(),
    ][0];
    if (!endpoint) throw new Error('Expected an editor endpoint');
    editor.panel.webview.postMessage.mockClear();
    await endpoint.webviewSession.reload();
    editor.receive({ type: 'ready' });

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-1'] },
      })
    );
    expect(storage.get('varro.interruptedSessions')).toEqual([
      { id: 'session-1', title: 'Interrupted', directory: '/repo' },
    ]);
    await provider.dispose();
  });

  it('retains failed recovery work without retrying until the webview reloads', async () => {
    const storage = new Map<string, unknown>([
      [
        'varro.interruptedSessions',
        [{ id: 'session-1', title: 'Interrupted', directory: '/repo' }],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'varro.editorViewId': 'editor-recovery',
    });
    await waitFor(() => expect(editor.panel.webview.html).toContain('varro-editor-surface'));
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-1'] },
      })
    );

    editor.panel.webview.postMessage.mockClear();
    editor.receive({
      type: 'recovery/interrupted-sessions-ack',
      payload: { claimId: 1, consumedSessionIds: [] },
    });
    await waitFor(() =>
      expect(workspaceState.update).toHaveBeenCalledWith('varro.interruptedSessions', [
        { id: 'session-1', title: 'Interrupted', directory: '/repo' },
      ])
    );
    expect(storage.get('varro.interruptedSessions')).toEqual([
      { id: 'session-1', title: 'Interrupted', directory: '/repo' },
    ]);
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );

    const endpoint = [
      ...(
        provider as unknown as {
          editorPanels: Map<string, { webviewSession: { reload(): Promise<void> } }>;
        }
      ).editorPanels.values(),
    ][0];
    if (!endpoint) throw new Error('Expected an editor endpoint');
    await endpoint.webviewSession.reload();
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-1'] },
      })
    );
    await provider.dispose();
  });

  it('releases failed recovery only when its claimant endpoint becomes unready', async () => {
    const storage = new Map<string, unknown>([
      [
        'varro.interruptedSessions',
        [{ id: 'session-a', title: 'Interrupted', directory: '/repo-a' }],
      ],
    ]);
    const workspaceState = {
      get: vi.fn((key: string, fallback?: unknown) =>
        storage.has(key) ? storage.get(key) : fallback
      ),
      update: vi.fn((key: string, value: unknown) => {
        storage.set(key, value);
        return Promise.resolve();
      }),
    };
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const claimant = createPanel();
    const unrelated = createPanel();
    await provider.deserializeWebviewPanel(claimant.panel as never, {
      'varro.editorViewId': 'editor-claimant',
      'varro.workspacePath': '/repo-a',
    });
    await provider.deserializeWebviewPanel(unrelated.panel as never, {
      'varro.editorViewId': 'editor-unrelated',
      'varro.workspacePath': '/repo-b',
    });
    await waitFor(() => expect(claimant.panel.webview.html).toContain('varro-editor-surface'));
    await waitFor(() => expect(unrelated.panel.webview.html).toContain('varro-editor-surface'));
    claimant.receive({ type: 'ready' });
    unrelated.receive({ type: 'ready' });
    await waitFor(() =>
      expect(claimant.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-a'] },
      })
    );
    claimant.receive({
      type: 'recovery/interrupted-sessions-ack',
      payload: { claimId: 1, consumedSessionIds: [] },
    });
    await waitFor(() =>
      expect(workspaceState.update).toHaveBeenCalledWith(
        'varro.interruptedSessions',
        expect.any(Array)
      )
    );
    claimant.panel.webview.postMessage.mockClear();

    unrelated.setVisible(false);
    await Promise.resolve();

    expect(claimant.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );

    const claimantEndpoint = [
      ...(
        provider as unknown as {
          editorPanels: Map<
            string,
            { viewId: string; webviewSession: { reload(): Promise<void> } }
          >;
        }
      ).editorPanels.values(),
    ].find((endpoint) => endpoint.viewId === 'editor-claimant');
    if (!claimantEndpoint) throw new Error('Expected the claimant editor endpoint');
    await claimantEndpoint.webviewSession.reload();
    claimant.receive({ type: 'ready' });

    await waitFor(() =>
      expect(claimant.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-a'] },
      })
    );
    await provider.dispose();
  });

  it('replays only the images belonging to the selected editor draft', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'varro.editorViewId': 'draft-editor',
    });
    const key = 'varro.inputDraft:["draft-editor","/repo","first"]:session';
    const image = {
      id: 'img',
      url: 'data:image/png;base64,AA==',
      mime: 'image/png',
      filename: 'one.png',
      size: 1,
    };
    editor.receive({ type: 'composer/draft-select', payload: { key, restore: true } });
    editor.receive({ type: 'composer/images-update', payload: { images: [image], key } });
    editor.receive({ type: 'composer/draft-select', payload: { key: null, restore: true } });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'composer/images-sync' })
    );
    editor.receive({ type: 'composer/draft-select', payload: { key, restore: true } });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'composer/images-sync',
        draftKey: key,
        payload: { images: [expect.objectContaining(image)] },
      })
    );
    editor.panel.dispose();
    await provider.dispose();
  });

  it('releases decoded editor draft image files when the panel closes', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'varro.editorViewId': 'editor-draft',
    });
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'context/update' })
      )
    );
    const internals = provider as unknown as {
      draftImages: {
        list(viewId: string): Array<{ contextFile?: DroppedFile }>;
        update(images: unknown[], viewId: string): Promise<void>;
      };
      droppedFilesService: {
        fromContent(...args: unknown[]): Promise<DroppedFile[]>;
        removeOwnedFiles(paths: Iterable<string>): Promise<void>;
      };
    };
    vi.spyOn(internals.droppedFilesService, 'fromContent').mockResolvedValue([
      {
        path: '/tmp/varro/image.png',
        relativePath: 'image.png',
        type: 'file',
      },
    ]);
    const removeOwnedFiles = vi
      .spyOn(internals.droppedFilesService, 'removeOwnedFiles')
      .mockResolvedValue();
    editor.receive({
      type: 'composer/images-update',
      payload: {
        images: [
          {
            id: 'image-1',
            url: 'data:image/png;base64,AA==',
            mime: 'image/png',
            filename: 'image.png',
            size: 1,
          },
        ],
      },
    });
    await waitFor(() => expect(internals.draftImages.list('editor-draft')).toHaveLength(1));
    editor.receive({
      type: 'images/store',
      payload: { id: 'image-1', name: 'image.png', content: 'AA==', size: 1 },
    });
    await waitFor(() =>
      expect(internals.draftImages.list('editor-draft')[0]?.contextFile?.path).toBe(
        '/tmp/varro/image.png'
      )
    );

    editor.panel.dispose();

    await waitFor(() => expect(removeOwnedFiles).toHaveBeenCalledWith(['/tmp/varro/image.png']));
    expect(internals.draftImages.list('editor-draft')).toEqual([]);
  });

  it('keeps editor draft image files still referenced by a transferred queued message', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'varro.editorViewId': 'editor-draft',
    });
    const contextFile: DroppedFile = {
      path: '/tmp/varro/image.png',
      relativePath: 'image.png',
      type: 'file',
    };
    const image = {
      id: 'image-1',
      url: 'data:image/png;base64,AA==',
      mime: 'image/png',
      filename: 'image.png',
      size: 1,
      contextFile,
    };
    const internals = provider as unknown as {
      draftImages: { update(images: unknown[], viewId: string): Promise<void> };
      queuedMessages: { update(messages: QueuedMessageSnapshot[]): Promise<void> };
      droppedFilesService: { removeOwnedFiles(paths: Iterable<string>): Promise<void> };
    };
    const removeOwnedFiles = vi
      .spyOn(internals.droppedFilesService, 'removeOwnedFiles')
      .mockResolvedValue();
    // The panel's dispose handler starts this release without awaiting it.
    const transfer = vi.spyOn(
      provider as unknown as { transferEditorDraftState(viewId: string): Promise<void> },
      'transferEditorDraftState'
    );
    await internals.draftImages.update([image], 'editor-draft');
    await internals.queuedMessages.update([
      {
        id: 'queue-1',
        ownerViewId: 'editor-draft',
        sessionId: 'session-1',
        text: 'Inspect the image',
        droppedFiles: [],
        clipboardImages: [image],
        terminalSelection: null,
      },
    ]);

    editor.panel.dispose();
    expect(transfer).toHaveBeenCalledExactlyOnceWith('editor-draft');
    await transfer.mock.results[0]?.value;

    expect(removeOwnedFiles).toHaveBeenCalled();
    expect(removeOwnedFiles.mock.calls.flatMap(([paths]) => [...paths])).not.toContain(
      contextFile.path
    );
  });

  it('removes a stored image if its target disappears before storage completes', async () => {
    const { provider } = await createSidebarProviderInstance();
    let finishStore!: (files: DroppedFile[]) => void;
    const stored = new Promise<DroppedFile[]>((resolve) => {
      finishStore = resolve;
    });
    const service = (
      provider as unknown as {
        droppedFilesService: {
          fromContent(...args: unknown[]): Promise<DroppedFile[]>;
          removeOwnedFile(path: string): Promise<void>;
        };
      }
    ).droppedFilesService;
    vi.spyOn(service, 'fromContent').mockReturnValue(stored);
    const removeOwnedFile = vi.spyOn(service, 'removeOwnedFile').mockResolvedValue();
    const post = vi.fn();
    let available = true;
    const operation = (
      provider as unknown as {
        storeImage(
          payload: { id: string; name: string; content: string; size: number },
          postMessage: (message: unknown) => void,
          isAvailable: () => boolean
        ): Promise<void>;
      }
    ).storeImage(
      { id: 'image-1', name: 'image.png', content: 'AA==', size: 1 },
      post,
      () => available
    );
    available = false;
    finishStore([{ path: '/tmp/varro/late.png', relativePath: 'late.png', type: 'file' }]);
    await operation;

    expect(removeOwnedFile).toHaveBeenCalledWith('/tmp/varro/late.png');
    expect(post).not.toHaveBeenCalled();
  });

  it('waits for model persistence so delayed hints reach initial state and existing views', async () => {
    const updateStarted = deferred<void>();
    const updated = deferred<void>();
    const workspaceState = {
      get: vi.fn((_key: string, fallback?: unknown) => fallback),
      update: vi
        .fn()
        .mockImplementationOnce(() => {
          updateStarted.resolve();
          return updated.promise;
        })
        .mockResolvedValue(undefined),
    };
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const opening = provider.openSessionInEditor('session-1', 'Session 1', {
        providerID: 'openai',
        modelID: 'gpt-5.6-sol',
        variant: 'xhigh',
      });
      await updateStarted.promise;
      // Let time pass while persistence is still pending, so an early panel would show.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(workspaceState.update).toHaveBeenCalledOnce();
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
      updated.resolve();
      await opening;
    } finally {
      vi.useRealTimers();
    }

    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
    await waitFor(() => expect(editor.panel.webview.html).toContain('gpt-5.6-sol'));
    expect(posted).toContainEqual({
      type: 'session-models/sync',
      payload: {
        models: {
          'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
        },
      },
    });
  });

  it('reopens a session editor after its previous panel is closed', async () => {
    const { provider } = await createSidebarProviderInstance();
    const first = createPanel();
    const second = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);

    await provider.openSessionInEditor('session-1');
    first.panel.dispose();
    await provider.openSessionInEditor('session-1');

    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledTimes(2);
    expect(second.panel.title).toBe('Varro: Session');
  });

  it('leaves panels open while the extension deactivates so VS Code can restore them', async () => {
    const { provider } = await createSidebarProviderInstance();
    const panel = createPanel();
    await provider.deserializeWebviewPanel(panel.panel as never, undefined);

    await provider.dispose();

    expect(panel.panel.dispose).not.toHaveBeenCalled();
    expect(panel.registeredDisposables.length).toBeGreaterThan(0);
    expect(panel.registeredDisposables.every((item) => item.dispose.mock.calls.length === 1)).toBe(
      true
    );
  });

  it('does not create or attach editor endpoints after deactivation starts', async () => {
    const { provider } = await createSidebarProviderInstance();
    const restored = createPanel();
    await provider.dispose();

    await provider.openNewEditor();
    await provider.deserializeWebviewPanel(restored.panel as never, undefined);

    expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
    expect(restored.panel.onDidDispose).not.toHaveBeenCalled();
    expect(restored.panel.webview.onDidReceiveMessage).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'prepares a hidden restored editor with retention %s for its first reveal',
    async (retainsContext) => {
      const { provider } = await createSidebarProviderInstance();
      const panel = createPanel();
      panel.panel.options.retainContextWhenHidden = retainsContext;
      panel.panel.visible = false;

      await provider.deserializeWebviewPanel(panel.panel as never, {
        'varro.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
      });

      expect(panel.panel.webview.html).toContain('--vscode-editor-background');
      expect(panel.panel.webview.html).not.toContain('webview.mjs');

      panel.setVisible(true);
      await waitFor(() => expect(panel.panel.webview.html).toContain('type="module"'));
      expect(panel.panel.webview.onDidReceiveMessage).toHaveBeenCalledTimes(retainsContext ? 1 : 2);

      panel.panel.webview.postMessage.mockClear();
      panel.ready();
      await waitFor(() =>
        expect(panel.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'server/status',
          payload: expect.anything(),
        })
      );
    }
  );

  it('initializes a new editor whose panel starts hidden', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    editor.panel.visible = false;
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openNewEditor();
    await waitFor(() => expect(editor.panel.webview.html).toContain('type="module"'));
    editor.panel.webview.postMessage.mockClear();
    editor.ready();

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'server/status',
        payload: expect.anything(),
      })
    );
    const internals = provider as unknown as {
      editorPanels: Map<string, { ready: boolean; webviewSession: { isReady: boolean } }>;
    };
    const endpoint = [...internals.editorPanels.values()][0]!;
    expect(endpoint.webviewSession.isReady).toBe(true);
    expect(endpoint.ready).toBe(false);
    editor.setVisible(true);
    expect(endpoint.ready).toBe(true);
    expect(editor.panel.webview.onDidReceiveMessage).toHaveBeenCalledOnce();
  });
});
