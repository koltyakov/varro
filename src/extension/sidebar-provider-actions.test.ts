/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-module-mocking, anti-slop/require-safety-comment-for-type-assertion -- These action tests verify imported VS Code commands with partial provider and private-state fixtures. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';

const mocks = vi.hoisted(() => {
  const config = {
    update: vi.fn(() => Promise.resolve()),
    get: vi.fn(() => true),
    inspect: vi.fn<() => { globalValue?: string }>(),
  };

  return {
    config,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      show: vi.fn(),
    },
    vscode: {
      window: {
        showOpenDialog: vi.fn<() => Promise<{ scheme: string; fsPath: string }[] | undefined>>(),
        showWarningMessage: vi.fn<() => Promise<string | undefined>>(),
        showInformationMessage:
          vi.fn<(message: string, ...items: string[]) => Promise<string | undefined>>(),
        showErrorMessage: vi.fn(),
      },
      commands: {
        executeCommand: vi.fn((_command: string, ..._args: unknown[]) => Promise.resolve()),
      },
      env: {
        remoteName: undefined as string | undefined,
        clipboard: { writeText: vi.fn(() => Promise.resolve()) },
        openExternal: vi.fn(() => Promise.resolve()),
      },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: '/repo' } }],
        getConfiguration: vi.fn(() => config),
      },
      Uri: {
        file: vi.fn((fsPath: string) => ({ fsPath })),
        parse: vi.fn((value: string) => ({ value })),
      },
      ConfigurationTarget: {
        Global: 'global',
      },
    },
  };
});

vi.mock('vscode', () => mocks.vscode);
vi.mock('./logger', () => ({ logger: mocks.logger }));

import type { SidebarProviderActionDeps } from './sidebar-provider-actions';
import { createSidebarProviderActions } from './sidebar-provider-actions';
import { DictationIntegration } from './dictation-integration';

type SessionDiffProvider = Pick<SidebarProviderActionDeps['sessionDiffProvider'], 'open'>;
type ToolOutputProvider = Pick<SidebarProviderActionDeps['toolOutputProvider'], 'open'>;
type SidebarProviderActionFixtureDeps = Omit<
  SidebarProviderActionDeps,
  'sessionDiffProvider' | 'toolOutputProvider'
> & {
  sessionDiffProvider: SessionDiffProvider;
  toolOutputProvider: ToolOutputProvider;
};
type CreateSidebarProviderActionsForTest = (
  deps: SidebarProviderActionFixtureDeps
) => ReturnType<typeof createSidebarProviderActions>;

const createSidebarProviderActionsForTest =
  createSidebarProviderActions as CreateSidebarProviderActionsForTest;

function createActionFixture() {
  const contextProvider = {
    context: { workspaceDirectory: '/repo' },
    getOpenWorkspaceRoot: vi.fn((directory: string) => (directory === '/repo' ? '/repo' : null)),
    terminalSelection: { text: 'npm test', terminalName: 'Terminal 1' } as {
      text: string;
      terminalName: string;
    } | null,
    clearTerminalSelection: vi.fn(),
    readFile: vi.fn(() => Promise.resolve()),
    openPath: vi.fn<SidebarProviderActionDeps['contextProvider']['openPath']>(() =>
      Promise.resolve('opened')
    ),
  };
  contextProvider.clearTerminalSelection.mockImplementation(() => {
    contextProvider.terminalSelection = null;
  });

  const webviewSession = {
    updateCommandState: vi.fn(),
    reload: vi.fn(() => Promise.resolve()),
  };
  let terminalSelection = { text: 'npm test', terminalName: 'Terminal 1' } as {
    text: string;
    terminalName: string;
  } | null;
  const contextFilesState = {
    notifyContextFilesChanged: vi.fn(),
    getTerminalSelection: vi.fn(() => terminalSelection),
    setTerminalSelection: vi.fn((selection: typeof terminalSelection) => {
      terminalSelection = selection;
    }),
  };
  const sessionExportService = {
    exportSession: vi.fn(() => Promise.resolve()),
  };
  const usageReportService = {
    openReport: vi.fn(() => Promise.resolve()),
    openSessionReport: vi.fn(() => Promise.resolve()),
  };
  const restProxy = {
    handleRequest: vi.fn(() => Promise.resolve()),
    cancelRequest: vi.fn(),
    authorizeSessionDirectory: vi.fn((_sessionID: string, directory: string) =>
      Promise.resolve(
        Boolean(contextProvider.getOpenWorkspaceRoot(directory)) ||
          contextProvider.context.workspaceDirectory === directory
      )
    ),
  };
  const sessionDiffProvider = {
    open: vi.fn<SessionDiffProvider['open']>(() => Promise.resolve('unavailable')),
  } satisfies SessionDiffProvider;
  const toolOutputProvider = {
    open: vi.fn<ToolOutputProvider['open']>(() => Promise.resolve(undefined)),
  } satisfies ToolOutputProvider;
  const server = {
    getWorkspaceCwd: vi.fn(() => '/repo'),
    request: vi.fn(async (_method: string, path: string) => ({
      id: decodeURIComponent(path.slice('/session/'.length)),
      directory: '/repo',
    })),
    readRestartBlockers: vi.fn(() =>
      Promise.resolve({
        totalSessionCount: 2,
        directories: [{ directory: '/repo', sessionCount: 2 }],
      })
    ),
  };

  const deps = {
    dictationIntegration: new DictationIntegration(),
    contextProvider: contextProvider as unknown as SidebarProviderActionDeps['contextProvider'],
    extensionId: 'koltyakov.varro',
    webviewSession,
    contextFilesState:
      contextFilesState as unknown as SidebarProviderActionDeps['contextFilesState'],
    sessionExportService:
      sessionExportService as unknown as SidebarProviderActionDeps['sessionExportService'],
    usageReportService:
      usageReportService as unknown as SidebarProviderActionDeps['usageReportService'],
    restProxy: restProxy as unknown as SidebarProviderActionDeps['restProxy'],
    getWorkspaceDirectory: vi.fn(() => '/repo'),
    sessionDiffProvider,
    toolOutputProvider,
    server: server as unknown as SidebarProviderActionDeps['server'],
    post: vi.fn(),
    setProviderWatchActive: vi.fn(),
    setActiveChatModel: vi.fn(),
    acknowledgeSessionSeen: vi.fn(),
    updateSessionReadState: vi.fn(),
    setWebviewFocus: vi.fn(),
    revealPermission: vi.fn(),
    setMermaidPreviewOpen: vi.fn(),
    setActiveRoute: vi.fn(),
    refreshProviders: vi.fn(() => Promise.resolve()),
    providerAuthChanged: vi.fn(() => Promise.resolve()),
    postContext: vi.fn(),
    selectWorkspace: vi.fn(() => Promise.resolve()),
    postTerminalSelection: vi.fn(),
    postConfigState: vi.fn(),
    handleReadyMessage: vi.fn(() => Promise.resolve()),
    handleDroppedPaths: vi.fn(() => Promise.resolve()),
    handleDroppedContent: vi.fn(() => Promise.resolve()),
    storePdf: vi.fn(() => Promise.resolve()),
    storeImage: vi.fn(() => Promise.resolve()),
    releaseImages: vi.fn(() => Promise.resolve()),
    removeContextFile: vi.fn(),
    clearContextFiles: vi.fn(),
    pickFiles: vi.fn(() => Promise.resolve()),
    searchFiles: vi.fn(),
    runInTerminal: vi.fn(),
    openSessionInTerminal: vi.fn(),
    openSessionInEditor: vi.fn(),
    openSessionInSidebar: vi.fn(),
    importLegacySession: vi.fn(() => Promise.resolve()),
    openNewEditor: vi.fn(),
    openNewWindow: vi.fn(),
    showWorktreeFiles: vi.fn(),
    editorRouteChanged: vi.fn(),
    handleRalphMessage: vi.fn<SidebarProviderActionDeps['handleRalphMessage']>(),
    handlePromptCacheMessage: vi.fn<SidebarProviderActionDeps['handlePromptCacheMessage']>(),
    updateQuotaContinuation: vi.fn(() => Promise.resolve()),
    updateQueuedMessages: vi.fn<SidebarProviderActionDeps['updateQueuedMessages']>(() =>
      Promise.resolve()
    ),
    claimQueuedMessage: vi.fn<SidebarProviderActionDeps['claimQueuedMessage']>(),
    releaseQueuedMessage: vi.fn<SidebarProviderActionDeps['releaseQueuedMessage']>(),
    acknowledgeInterruptedSessions: vi.fn<
      SidebarProviderActionDeps['acknowledgeInterruptedSessions']
    >(() => Promise.resolve()),
    updatePermissionMode: vi.fn<SidebarProviderActionDeps['updatePermissionMode']>(() =>
      Promise.resolve()
    ),
    migratePermissionModes: vi.fn<SidebarProviderActionDeps['migratePermissionModes']>(() =>
      Promise.resolve()
    ),
    updateSessionModel: vi.fn<SidebarProviderActionDeps['updateSessionModel']>(() =>
      Promise.resolve()
    ),
    migrateSessionModels: vi.fn<SidebarProviderActionDeps['migrateSessionModels']>(() =>
      Promise.resolve()
    ),
    updateSessionPlanState: vi.fn<SidebarProviderActionDeps['updateSessionPlanState']>(() =>
      Promise.resolve()
    ),
    updateSessionUnreadState: vi.fn<SidebarProviderActionDeps['updateSessionUnreadState']>(),
    updateModelPreferences: vi.fn<SidebarProviderActionDeps['updateModelPreferences']>(() =>
      Promise.resolve()
    ),
    migrateModelPreferences: vi.fn<SidebarProviderActionDeps['migrateModelPreferences']>(() =>
      Promise.resolve()
    ),
    updateDraftImages: vi.fn<SidebarProviderActionDeps['updateDraftImages']>(() =>
      Promise.resolve()
    ),
    handleDraftMessage: vi.fn<SidebarProviderActionDeps['handleDraftMessage']>(),
  } satisfies SidebarProviderActionFixtureDeps;

  return {
    actions: createSidebarProviderActionsForTest(deps),
    contextFilesState,
    contextProvider,
    deps,
    restProxy,
    sessionExportService,
    usageReportService,
    server,
    webviewSession,
  };
}

type ActionFixture = ReturnType<typeof createActionFixture>;
const NESTED_SESSION_DIRECTORY = '/repo/packages/app';
const nestedSessionActionCases: Array<{
  name: string;
  invoke(fixture: ActionFixture): void | Promise<void>;
  verify(fixture: ActionFixture): void;
}> = [
  {
    name: 'terminal open',
    invoke: ({ actions }) =>
      actions.openSessionInOpenCode('nested-session', NESTED_SESSION_DIRECTORY),
    verify: ({ deps }) => {
      expect(deps.openSessionInTerminal).toHaveBeenCalledWith(
        'nested-session',
        NESTED_SESSION_DIRECTORY
      );
    },
  },
  {
    name: 'editor open',
    invoke: ({ actions }) =>
      actions.openSessionInEditor(
        'nested-session',
        'Nested session',
        undefined,
        undefined,
        NESTED_SESSION_DIRECTORY,
        true
      ),
    verify: ({ deps }) => {
      expect(deps.openSessionInEditor).toHaveBeenCalledWith(
        'nested-session',
        'Nested session',
        undefined,
        undefined,
        NESTED_SESSION_DIRECTORY,
        true
      );
    },
  },
  {
    name: 'sidebar open',
    invoke: ({ actions }) =>
      actions.openSessionInSidebar('nested-session', NESTED_SESSION_DIRECTORY),
    verify: ({ deps }) => {
      expect(deps.openSessionInSidebar).toHaveBeenCalledWith(
        'nested-session',
        NESTED_SESSION_DIRECTORY
      );
    },
  },
  {
    name: 'export',
    invoke: ({ actions }) => actions.exportSession('nested-session', NESTED_SESSION_DIRECTORY),
    verify: ({ sessionExportService }) => {
      expect(sessionExportService.exportSession).toHaveBeenCalledWith(
        'nested-session',
        NESTED_SESSION_DIRECTORY
      );
    },
  },
  {
    name: 'session usage report',
    invoke: ({ actions }) =>
      actions.generateSessionUsageReport('nested-session', NESTED_SESSION_DIRECTORY),
    verify: ({ usageReportService }) => {
      expect(usageReportService.openSessionReport).toHaveBeenCalledWith(
        'nested-session',
        NESTED_SESSION_DIRECTORY
      );
    },
  },
];

describe('createSidebarProviderActions', () => {
  it('posts correlated dictation results to the requesting view and routes the provider', async () => {
    const request = vi
      .spyOn(DictationIntegration.prototype, 'request')
      .mockResolvedValue({ available: true, running: true, state: 'recording' });
    try {
      const { actions, deps } = createActionFixture();
      await actions.requestDictation({
        requestId: 'dictation-1',
        action: 'start',
        provider: 'hex',
      });
      expect(request).toHaveBeenCalledWith('start', expect.any(Function), 'hex');
      expect(deps.post).toHaveBeenCalledWith({
        type: 'dictation/result',
        payload: { requestId: 'dictation-1', available: true, running: true, state: 'recording' },
      });
    } finally {
      request.mockRestore();
    }
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.vscode.workspace.getConfiguration.mockReturnValue(mocks.config);
    mocks.vscode.Uri.parse.mockImplementation((value: string) => ({ value }));
  });

  it('routes workspace selection through the endpoint callback', async () => {
    const { actions, deps } = createActionFixture();

    await actions.selectWorkspace({ path: '/repo-b', requestId: 7 });

    expect(deps.selectWorkspace).toHaveBeenCalledWith('/repo-b');
    expect(deps.post).not.toHaveBeenCalled();
  });

  it.each([new Error('Selection failed'), 'Selection failed'])(
    'posts a correlated workspace failure and rethrows %s',
    async (error) => {
      const { actions, deps } = createActionFixture();
      vi.mocked(deps.selectWorkspace).mockRejectedValueOnce(error);

      await expect(actions.selectWorkspace({ path: '/repo-b', requestId: 7 })).rejects.toBe(error);

      expect(deps.post).toHaveBeenCalledWith({
        type: 'workspace/select-failed',
        payload: { path: '/repo-b', requestId: 7, error: 'Selection failed' },
      });
    }
  );

  it('opens an OpenCode session in the terminal', async () => {
    const { actions, deps } = createActionFixture();

    await actions.openSessionInOpenCode('session-1');

    expect(deps.openSessionInTerminal).toHaveBeenCalledWith('session-1');
  });

  it.each(nestedSessionActionCases)(
    'preserves the exact authorized session directory for $name',
    async ({ invoke, verify }) => {
      const fixture = createActionFixture();
      fixture.contextProvider.getOpenWorkspaceRoot.mockImplementation((directory: string) =>
        directory === '/repo' || directory === NESTED_SESSION_DIRECTORY ? '/repo' : null
      );
      const request = vi.fn(
        async (
          _method: string,
          _path: string,
          _body?: Record<string, never>,
          options?: { directory?: string }
        ) => {
          if (options?.directory !== NESTED_SESSION_DIRECTORY) {
            throw new Error('404 Session not found in this OpenCode instance');
          }
          return {
            id: 'nested-session',
            projectID: 'project-1',
            directory: NESTED_SESSION_DIRECTORY,
          };
        }
      );
      Object.assign(fixture.server, { request });

      await Promise.resolve(invoke(fixture)).catch(() => undefined);

      expect(request).toHaveBeenCalledWith('GET', '/session/nested-session', undefined, {
        directory: NESTED_SESSION_DIRECTORY,
      });
      verify(fixture);
    }
  );

  it.each(nestedSessionActionCases)(
    'supports an authorized nested session for $name with exact-root workspace matching',
    async ({ invoke, verify }) => {
      const fixture = createActionFixture();
      fixture.contextProvider.getOpenWorkspaceRoot.mockImplementation((directory: string) =>
        directory === '/repo' ? '/repo' : null
      );
      fixture.restProxy.authorizeSessionDirectory.mockResolvedValue(true);
      const request = vi.fn(
        async (
          _method: string,
          _path: string,
          _body?: Record<string, never>,
          options?: { directory?: string }
        ) => {
          if (options?.directory !== NESTED_SESSION_DIRECTORY) {
            throw new Error('404 Session not found in this OpenCode instance');
          }
          return {
            id: 'nested-session',
            projectID: 'project-1',
            directory: NESTED_SESSION_DIRECTORY,
          };
        }
      );
      Object.assign(fixture.server, { request });

      await expect(Promise.resolve().then(() => invoke(fixture))).resolves.toBeUndefined();

      expect(request).toHaveBeenCalledWith('GET', '/session/nested-session', undefined, {
        directory: NESTED_SESSION_DIRECTORY,
      });
      verify(fixture);
    }
  );

  it('opens generated Markdown directly in the preview editor', async () => {
    const { actions, deps } = createActionFixture();
    const uri = {
      scheme: 'varro-tool-output',
      path: '/id/Review implementation (task_result).md',
    } as vscode.Uri;
    deps.toolOutputProvider.open.mockResolvedValueOnce(uri);

    await actions.openText({
      content: '# Findings',
      title: 'Review implementation (task_result)',
      view: 'markdown-preview',
    });

    expect(deps.toolOutputProvider.open).toHaveBeenCalledWith({
      content: '# Findings',
      title: 'Review implementation (task_result)',
      language: 'markdown',
      show: false,
    });
    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith(
      'vscode.openWith',
      uri,
      'vscode.markdown.preview.editor'
    );
  });

  it('refuses to open an OpenCode session from another workspace', async () => {
    const { actions, deps, server } = createActionFixture();
    Object.assign(server, {
      getWorkspaceCwd: vi.fn(() => '/repo'),
      request: vi.fn(async () => ({ id: 'session-foreign', directory: '/other-repo' })),
    });

    await expect(actions.openSessionInOpenCode('session-foreign')).rejects.toThrow(
      'Session does not belong to the current workspace'
    );

    expect(deps.openSessionInTerminal).not.toHaveBeenCalled();
  });

  it('validates a session before opening it in an editor', async () => {
    const { actions, deps, server } = createActionFixture();

    await actions.openSessionInEditor('session-1', 'Editor session');
    expect(deps.openSessionInEditor).toHaveBeenCalledWith(
      'session-1',
      'Editor session',
      undefined,
      undefined,
      '/repo',
      undefined
    );

    server.request.mockResolvedValueOnce({ id: 'session-foreign', directory: '/other-repo' });
    await expect(actions.openSessionInEditor('session-foreign')).rejects.toThrow(
      'Session does not belong to the current workspace'
    );
    expect(deps.openSessionInEditor).not.toHaveBeenCalledWith('session-foreign');
  });

  it('validates a session before opening it in the sidebar', async () => {
    const { actions, deps, server } = createActionFixture();

    await actions.openSessionInSidebar('session-1');
    expect(deps.openSessionInSidebar).toHaveBeenCalledWith('session-1', '/repo');

    server.request.mockResolvedValueOnce({ id: 'session-foreign', directory: '/other-repo' });
    await expect(actions.openSessionInSidebar('session-foreign')).rejects.toThrow(
      'Session does not belong to the current workspace'
    );
    expect(deps.openSessionInSidebar).not.toHaveBeenCalledWith('session-foreign');
  });

  it('does not fall back to opening a path rejected by the session diff guard', async () => {
    const { actions, contextProvider, deps } = createActionFixture();
    deps.sessionDiffProvider.open.mockResolvedValue('forbidden');

    await actions.openPath({
      path: '/other-repo/src/app.ts',
      view: 'diff',
      sessionID: 'session-foreign',
      requestId: 7,
    });

    expect(contextProvider.openPath).not.toHaveBeenCalled();
    expect(deps.post).toHaveBeenCalledWith({
      type: 'vscode/open-result',
      payload: { requestId: 7, status: 'unavailable' },
    });
  });

  it('opens a native diff through the exact session directory', async () => {
    const { actions, contextProvider, deps } = createActionFixture();
    deps.sessionDiffProvider.open.mockResolvedValue('opened');

    await actions.openPath({
      path: `${NESTED_SESSION_DIRECTORY}/src/app.ts`,
      view: 'diff',
      sessionID: 'nested-session',
      directory: NESTED_SESSION_DIRECTORY,
    } as never);

    expect(deps.sessionDiffProvider.open).toHaveBeenCalledWith(
      'nested-session',
      `${NESTED_SESSION_DIRECTORY}/src/app.ts`,
      NESTED_SESSION_DIRECTORY
    );
    expect(contextProvider.openPath).not.toHaveBeenCalled();
  });

  it('opens a Files row in the current workspace without using the newest session turn', async () => {
    const { actions, contextProvider, deps, restProxy } = createActionFixture();
    restProxy.authorizeSessionDirectory.mockResolvedValue(true);

    await actions.openPath({
      path: 'src/earlier-turn.ts',
      kind: 'file',
      view: 'workspace-diff',
      sessionID: 'nested-session',
      directory: NESTED_SESSION_DIRECTORY,
    });

    expect(deps.sessionDiffProvider.open).not.toHaveBeenCalled();
    expect(contextProvider.openPath).toHaveBeenCalledWith(
      resolve(NESTED_SESSION_DIRECTORY, 'src/earlier-turn.ts'),
      expect.objectContaining({ kind: 'file', view: 'diff' })
    );
  });

  it('falls back from an unavailable native diff within the exact session directory', async () => {
    const { actions, contextProvider, deps, restProxy } = createActionFixture();
    deps.sessionDiffProvider.open.mockResolvedValue('unavailable');
    restProxy.authorizeSessionDirectory.mockResolvedValue(true);

    await actions.openPath({
      path: 'src/app.ts',
      kind: 'file',
      view: 'diff',
      sessionID: 'nested-session',
      directory: NESTED_SESSION_DIRECTORY,
    });

    expect(deps.sessionDiffProvider.open).toHaveBeenCalledWith(
      'nested-session',
      'src/app.ts',
      NESTED_SESSION_DIRECTORY
    );
    expect(contextProvider.openPath).toHaveBeenCalledWith(
      resolve(NESTED_SESSION_DIRECTORY, 'src/app.ts'),
      expect.objectContaining({ kind: 'file', view: 'diff' })
    );
  });

  it('updates command state and mirrors the active chat model', () => {
    const { actions, deps, webviewSession } = createActionFixture();
    const model = { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' };

    actions.updateCommandState(true, false, model);

    expect(webviewSession.updateCommandState).toHaveBeenCalledWith(true, false, undefined);
    expect(deps.setActiveChatModel).toHaveBeenCalledWith(model, true);
    const history = { canNavigateBack: true, canNavigateForward: false };
    actions.updateCommandState(true, false, model, undefined, false, history);
    expect(deps.setActiveChatModel).toHaveBeenLastCalledWith(model, false);
    expect(webviewSession.updateCommandState).toHaveBeenLastCalledWith(true, false, history);
  });

  it('forwards session read acknowledgements', () => {
    const { actions, deps } = createActionFixture();

    actions.acknowledgeSessionSeen('session-1');

    expect(deps.acknowledgeSessionSeen).toHaveBeenCalledWith('session-1');
  });

  it('only saves a picked executable and clears it after confirmation', async () => {
    const { actions, server } = createActionFixture();
    const updateLaunchSettings = vi.fn();
    Object.assign(server, {
      status: { state: 'error', detail: { kind: 'cli-missing' } },
      updateLaunchSettings,
    });
    const dir = await mkdtemp(resolve(tmpdir(), 'varro-picker-'));
    try {
      const fsPath = resolve(dir, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
      await writeFile(fsPath, '', { mode: 0o755 });
      mocks.vscode.window.showOpenDialog
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([{ scheme: 'file', fsPath: process.execPath }])
        .mockResolvedValueOnce([{ scheme: 'file', fsPath }]);
      await actions.setupServer('choose');
      expect(mocks.vscode.window.showErrorMessage).not.toHaveBeenCalled();
      await actions.setupServer('choose');
      expect(mocks.vscode.window.showErrorMessage).toHaveBeenCalledOnce();
      expect(mocks.config.update).not.toHaveBeenCalled();
      mocks.config.inspect.mockReturnValueOnce({ globalValue: fsPath });
      await actions.setupServer('choose');
      expect(mocks.config.update).toHaveBeenCalledExactlyOnceWith(
        'server.command',
        fsPath,
        'global'
      );
      expect(updateLaunchSettings).toHaveBeenCalledWith({ command: fsPath, autoStart: true });
      expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
        'varro.server.restart'
      );
      Object.assign(server, { status: { state: 'error', detail: { kind: 'cli-path-invalid' } } });
      mocks.vscode.window.showWarningMessage
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce('Clear path');
      await actions.setupServer('automatic');
      expect(mocks.config.update).toHaveBeenCalledOnce();
      await actions.setupServer('automatic');
      expect(mocks.config.update).toHaveBeenLastCalledWith('server.command', undefined, 'global');
      expect(updateLaunchSettings).toHaveBeenLastCalledWith({ command: '', autoStart: true });
      expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledTimes(2);
      expect(mocks.vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(mocks.vscode.env.clipboard.writeText).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('uses a remote pick only in this window and leaves saving to Remote Settings', async () => {
    const { actions, server } = createActionFixture();
    const updateLaunchSettings = vi.fn();
    Object.assign(server, {
      status: { state: 'error', detail: { kind: 'cli-missing' } },
      updateLaunchSettings,
    });
    const dir = await mkdtemp(resolve(tmpdir(), 'varro-picker-'));
    mocks.vscode.env.remoteName = 'wsl';
    try {
      const fsPath = resolve(dir, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
      await writeFile(fsPath, '', { mode: 0o755 });
      const save = 'Copy Path and Open Remote Settings';
      mocks.vscode.window.showOpenDialog
        .mockResolvedValueOnce([{ scheme: 'vscode-remote', fsPath }])
        .mockResolvedValueOnce([{ scheme: 'vscode-remote', fsPath }]);
      mocks.vscode.window.showInformationMessage
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(save);

      await actions.setupServer('choose');
      await vi.waitFor(() =>
        expect(mocks.vscode.window.showInformationMessage).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(`using ${fsPath} in this window`),
          save
        )
      );
      expect(mocks.config.update).not.toHaveBeenCalled();
      expect(updateLaunchSettings).toHaveBeenCalledExactlyOnceWith({
        command: fsPath,
        autoStart: true,
      });
      expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
        'varro.server.restart'
      );
      expect(mocks.vscode.env.clipboard.writeText).not.toHaveBeenCalled();

      await actions.setupServer('choose');
      await vi.waitFor(() =>
        expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith(
          'workbench.action.openRemoteSettings',
          { query: '@id:varro.server.command' }
        )
      );
      expect(mocks.vscode.env.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(fsPath);
      expect(mocks.config.update).not.toHaveBeenCalled();
      expect(mocks.vscode.window.showErrorMessage).not.toHaveBeenCalled();
    } finally {
      mocks.vscode.env.remoteName = undefined;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('searches automatically in a remote window without clearing the shared user setting', async () => {
    const { actions, server } = createActionFixture();
    const updateLaunchSettings = vi.fn();
    Object.assign(server, {
      status: { state: 'error', detail: { kind: 'cli-path-invalid' } },
      updateLaunchSettings,
    });
    mocks.vscode.env.remoteName = 'ssh-remote';
    try {
      mocks.vscode.window.showWarningMessage
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce('Search automatically');
      mocks.vscode.window.showInformationMessage.mockResolvedValueOnce('Open Remote Settings');

      await actions.setupServer('automatic');
      expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('in this window'),
        { modal: true },
        'Search automatically'
      );
      expect(updateLaunchSettings).not.toHaveBeenCalled();
      expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();

      await actions.setupServer('automatic');
      expect(mocks.config.update).not.toHaveBeenCalled();
      expect(updateLaunchSettings).toHaveBeenCalledExactlyOnceWith({
        command: '',
        autoStart: true,
      });
      expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith('varro.server.restart');
      await vi.waitFor(() =>
        expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith(
          'workbench.action.openRemoteSettingsFile',
          { revealSetting: { key: 'varro.server.command', edit: true } }
        )
      );
      expect(mocks.vscode.env.clipboard.writeText).not.toHaveBeenCalled();
    } finally {
      mocks.vscode.env.remoteName = undefined;
    }
  });

  it('keeps the remote choice and explains what to save when Remote Settings cannot open', async () => {
    const { actions, server } = createActionFixture();
    const updateLaunchSettings = vi.fn();
    Object.assign(server, {
      status: { state: 'error', detail: { kind: 'cli-path-invalid' } },
      updateLaunchSettings,
    });
    mocks.vscode.env.remoteName = 'dev-container';
    try {
      mocks.vscode.window.showWarningMessage.mockResolvedValueOnce('Search automatically');
      mocks.vscode.window.showInformationMessage.mockResolvedValueOnce('Open Remote Settings');
      mocks.vscode.commands.executeCommand.mockImplementation((command: string) =>
        command === 'workbench.action.openRemoteSettingsFile'
          ? Promise.reject(new Error("command 'workbench.action.openRemoteSettingsFile' not found"))
          : Promise.resolve()
      );

      await actions.setupServer('automatic');
      await vi.waitFor(() =>
        expect(mocks.vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('Set varro.server.command there')
        )
      );
      expect(updateLaunchSettings).toHaveBeenCalledExactlyOnceWith({
        command: '',
        autoStart: true,
      });
      expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith('varro.server.restart');
      expect(mocks.config.update).not.toHaveBeenCalled();
    } finally {
      mocks.vscode.env.remoteName = undefined;
      mocks.vscode.commands.executeCommand.mockImplementation(() => Promise.resolve());
    }
  });

  it('only retries when a missing CLI appears, never on an attached or running server', async () => {
    const { actions, server } = createActionFixture();
    const detectInstalledCli = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    Object.assign(server, {
      status: { state: 'error', detail: { kind: 'cli-missing' } },
      detectInstalledCli,
      readInstalledCliVersion: vi.fn().mockResolvedValue('2.5.1'),
    });
    await actions.setupServer('detect');
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
    await actions.setupServer('detect');
    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
      'varro.server.restart'
    );
    Object.assign(server, { isAttachOnly: true });
    await actions.setupServer('check');
    Object.assign(server, { isAttachOnly: false, status: { state: 'running' } });
    await actions.setupServer('detect');
    expect(detectInstalledCli).toHaveBeenCalledTimes(2);
    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledTimes(1);
  });

  it('waits for npm to replace the CLI placeholder before restarting', async () => {
    const { actions, server } = createActionFixture();
    const readInstalledCliVersion = vi
      .fn()
      .mockRejectedValueOnce(new Error('postinstall script was not run'))
      .mockResolvedValueOnce(null)
      .mockResolvedValue('2.5.1');
    Object.assign(server, {
      status: { state: 'error', detail: { kind: 'cli-missing' } },
      detectInstalledCli: () => true,
      readInstalledCliVersion,
    });
    await actions.setupServer('detect');
    await actions.setupServer('detect');
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
    expect(mocks.vscode.window.showErrorMessage).not.toHaveBeenCalled();
    await Promise.all([actions.setupServer('detect'), actions.setupServer('detect')]);
    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
      'varro.server.restart'
    );
  });

  it('ignores an install check that finishes after the server starts', async () => {
    const { actions, server } = createActionFixture();
    Object.assign(server, {
      status: { state: 'error', detail: { kind: 'cli-missing' } },
      detectInstalledCli: () => true,
      readInstalledCliVersion: vi.fn().mockResolvedValue('2.5.1'),
    });
    const check = actions.setupServer('detect');
    Object.assign(server, { status: { state: 'running' } });
    await check;
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('posts blocker updates while polling and restarts once the server is idle', async () => {
    const { actions, deps, server } = createActionFixture();

    await actions.checkServerRestart(4);
    expect(deps.post).toHaveBeenCalledWith({
      type: 'server/restart-blocked',
      payload: {
        totalSessionCount: 2,
        directories: [{ directory: '/repo', sessionCount: 2 }],
        checkId: 4,
      },
    });

    server.readRestartBlockers.mockResolvedValueOnce({
      totalSessionCount: 0,
      directories: [],
    });
    await actions.checkServerRestart(5);
    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith('varro.server.restart');
  });

  it("opens Schedules scoped to the chat's folder", async () => {
    const { actions } = createActionFixture();

    await actions.openSchedules();

    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith('varro.schedules.open', {
      directory: '/repo',
    });
  });

  it('forwards host-backed actions to the injected dependencies', async () => {
    const {
      actions,
      contextFilesState,
      contextProvider,
      deps,
      restProxy,
      sessionExportService,
      usageReportService,
      webviewSession,
    } = createActionFixture();

    await actions.ready();
    actions.setWebviewFocus(true);
    actions.setProviderWatchActive(true);
    actions.requestContext();
    await actions.refreshProviders();
    await actions.providerAuthChanged();
    actions.showOutput();
    actions.clearTerminalSelection();
    await actions.runInTerminal('npm test', 'Tests');
    await actions.exportSession('session-1');
    await actions.generateUsageReport(false);
    await actions.reloadWebview();
    await actions.handleDroppedPaths(['/repo/a.ts']);
    await actions.handleDroppedContent([{ name: 'a.ts', content: 'QQ==', size: 1 }]);
    actions.removeContextFile('/repo/a.ts');
    actions.clearContextFiles();
    actions.notifyContextFilesChanged();
    await actions.pickFiles();
    actions.searchFiles(7, 'src', 25);
    await actions.readContextFile('/repo/a.ts');
    await actions.openPath({ path: '/repo/a.ts', line: 12, kind: 'file', view: 'diff' });
    await actions.handleApiRequest({ id: 4, method: 'GET', path: '/api', body: { ok: true } });

    expect(deps.handleReadyMessage).toHaveBeenCalledOnce();
    expect(deps.handleReadyMessage).toHaveBeenCalledWith(undefined);
    expect(deps.setWebviewFocus).toHaveBeenCalledWith(true);
    expect(deps.setProviderWatchActive).toHaveBeenCalledWith(true);
    expect(deps.postContext).toHaveBeenCalledTimes(2);
    expect(deps.refreshProviders).toHaveBeenCalledOnce();
    expect(deps.providerAuthChanged).toHaveBeenCalledOnce();
    expect(mocks.logger.show).toHaveBeenCalledOnce();
    expect(deps.postTerminalSelection).toHaveBeenNthCalledWith(1, {
      text: 'npm test',
      terminalName: 'Terminal 1',
    });
    expect(deps.postTerminalSelection).toHaveBeenNthCalledWith(2, null);
    expect(contextFilesState.setTerminalSelection).toHaveBeenCalledWith(null);
    expect(deps.runInTerminal).toHaveBeenCalledWith('npm test', 'Tests');
    expect(sessionExportService.exportSession).toHaveBeenCalledWith('session-1');
    expect(usageReportService.openReport).toHaveBeenCalledWith(false);
    expect(webviewSession.reload).toHaveBeenCalledOnce();
    expect(deps.handleDroppedPaths).toHaveBeenCalledWith(['/repo/a.ts']);
    expect(deps.handleDroppedContent).toHaveBeenCalledWith([
      { name: 'a.ts', content: 'QQ==', size: 1 },
    ]);
    expect(deps.removeContextFile).toHaveBeenCalledWith('/repo/a.ts', undefined);
    expect(deps.clearContextFiles).toHaveBeenCalledOnce();
    expect(contextFilesState.notifyContextFilesChanged).toHaveBeenCalledOnce();
    expect(deps.pickFiles).toHaveBeenCalledOnce();
    expect(deps.searchFiles).toHaveBeenCalledWith(7, 'src', 25);
    expect(contextProvider.readFile).toHaveBeenCalledWith('/repo/a.ts');
    expect(contextProvider.openPath).toHaveBeenCalledWith('/repo/a.ts', {
      line: 12,
      kind: 'file',
      view: 'diff',
      workspaceDirectory: '/repo',
    });
    expect(restProxy.handleRequest).toHaveBeenCalledWith(
      {
        id: 4,
        method: 'GET',
        path: '/api',
        body: { ok: true },
      },
      '/repo'
    );
  });

  it('exports from a dedicated workspace directory that is not an open folder', async () => {
    const { actions, contextProvider, server, sessionExportService } = createActionFixture();
    contextProvider.getOpenWorkspaceRoot.mockReturnValue(null);
    contextProvider.context.workspaceDirectory = '/dedicated';
    server.request.mockResolvedValue({ id: 'session-1', directory: '/dedicated' });

    await actions.exportSession('session-1', '/dedicated');

    expect(sessionExportService.exportSession).toHaveBeenCalledWith('session-1', '/dedicated');
  });

  it('refuses a session usage report for a folder that is not open', async () => {
    const { actions, contextProvider, usageReportService } = createActionFixture();
    contextProvider.getOpenWorkspaceRoot.mockReturnValue(null);

    await expect(actions.generateSessionUsageReport('session-1', '/elsewhere')).rejects.toThrow(
      'Session workspace folder is not open'
    );
    expect(usageReportService.openSessionReport).not.toHaveBeenCalled();
  });

  it('opens settings with explicit and default extension queries', async () => {
    const { actions } = createActionFixture();

    await actions.openSettings('@modified');
    await actions.openSettings();

    expect(mocks.vscode.commands.executeCommand).toHaveBeenNthCalledWith(
      1,
      'workbench.action.openSettings',
      '@modified'
    );
    expect(mocks.vscode.commands.executeCommand).toHaveBeenNthCalledWith(
      2,
      'workbench.action.openSettings',
      '@ext:koltyakov.varro'
    );
  });

  it('posts the correlated file-open result', async () => {
    const { actions, deps, contextProvider } = createActionFixture();
    contextProvider.openPath.mockResolvedValueOnce('unavailable');

    await actions.openPath({ path: '/repo/missing.ts', kind: 'file', exact: true, requestId: 41 });
    expect(contextProvider.openPath).toHaveBeenCalledWith(
      '/repo/missing.ts',
      expect.objectContaining({ exact: true })
    );

    expect(deps.post).toHaveBeenCalledWith({
      type: 'vscode/open-result',
      payload: { requestId: 41, status: 'unavailable' },
    });
  });

  it('forwards the Markdown heading fragment to file resolution', async () => {
    const { actions, contextProvider } = createActionFixture();

    await actions.openPath({
      path: '/repo/reports/plan.md',
      fragment: 'next-steps',
      kind: 'file',
      exact: true,
    });

    expect(contextProvider.openPath).toHaveBeenCalledWith(
      '/repo/reports/plan.md',
      expect.objectContaining({ fragment: 'next-steps', kind: 'file', exact: true })
    );
  });

  it.each(['/repo', '/repo/packages/app', '/worktrees/feature', '/scratch/no-project'])(
    'passes the authorized session directory %s and full range to file resolution',
    async (directory) => {
      const { actions, contextProvider, restProxy } = createActionFixture();
      restProxy.authorizeSessionDirectory.mockResolvedValue(true);
      await actions.openPath({
        path: 'models/file.py',
        line: 710,
        endLine: 744,
        sessionID: 'session-1',
        directory,
      });
      expect(restProxy.authorizeSessionDirectory).toHaveBeenCalledWith('session-1', directory);
      expect(contextProvider.openPath).toHaveBeenCalledWith('models/file.py', {
        line: 710,
        endLine: 744,
        workspaceDirectory: '/repo',
        sessionDirectory: directory,
      });
    }
  );

  it('does not resolve a file in an unauthorized session directory', async () => {
    const { actions, contextProvider, restProxy } = createActionFixture();
    restProxy.authorizeSessionDirectory.mockResolvedValue(false);
    await expect(
      actions.openPath({
        path: 'file.py',
        sessionID: 'session-1',
        directory: '/closed-repo',
      })
    ).rejects.toThrow('Session workspace folder is not open');
    expect(contextProvider.openPath).not.toHaveBeenCalled();
  });

  it.each(['denied', 'error'] as const)(
    'posts a correlated failure when directory authorization returns %s',
    async (failure) => {
      const { actions, deps, contextProvider, restProxy } = createActionFixture();
      if (failure === 'denied') restProxy.authorizeSessionDirectory.mockResolvedValue(false);
      else restProxy.authorizeSessionDirectory.mockRejectedValue(new Error('Catalog unavailable'));
      await expect(
        actions.openPath({
          path: 'file.py',
          sessionID: 'session-1',
          directory: '/closed-repo',
          requestId: 42,
        })
      ).rejects.toThrow(
        failure === 'denied' ? 'Session workspace folder is not open' : 'Catalog unavailable'
      );
      expect(deps.post).toHaveBeenCalledExactlyOnceWith({
        type: 'vscode/open-result',
        payload: { requestId: 42, status: 'unavailable' },
      });
      expect(contextProvider.openPath).not.toHaveBeenCalled();
    }
  );

  it('posts cancellation without reporting a missing file', async () => {
    const { actions, deps, contextProvider } = createActionFixture();
    contextProvider.openPath.mockResolvedValueOnce('cancelled');
    await actions.openPath({ path: 'shared.ts', requestId: 42 });
    expect(deps.post).toHaveBeenCalledWith({
      type: 'vscode/open-result',
      payload: { requestId: 42, status: 'cancelled' },
    });
  });

  it('opens the native folder picker', async () => {
    const { actions } = createActionFixture();

    await actions.openFolder();

    expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.files.openFolder'
    );
  });

  it.each(['/repo', '/worktrees/feature'])(
    'opens the verified session folder %s in a new window',
    async (directory) => {
      const { actions, restProxy, server } = createActionFixture();
      restProxy.authorizeSessionDirectory.mockResolvedValue(true);
      server.request.mockResolvedValue({ id: 'session-1', directory });
      await actions.openFolder({ sessionId: 'session-1', directory });
      expect(restProxy.authorizeSessionDirectory).toHaveBeenCalledWith('session-1', directory);
      expect(mocks.vscode.commands.executeCommand).toHaveBeenCalledWith(
        'vscode.openFolder',
        expect.objectContaining({ fsPath: directory }),
        true
      );
    }
  );

  it('rejects a stale folder target and an unapproved session', async () => {
    const { actions, restProxy, server } = createActionFixture();
    restProxy.authorizeSessionDirectory.mockResolvedValue(true);
    server.request.mockResolvedValue({ id: 'session-1', directory: '/elsewhere' });
    await expect(
      actions.openFolder({ sessionId: 'session-1', directory: '/repo' })
    ).rejects.toThrow('Session does not belong');
    restProxy.authorizeSessionDirectory.mockResolvedValue(false);
    await expect(
      actions.openFolder({ sessionId: 'foreign', directory: '/outside' })
    ).rejects.toThrow('Session workspace folder is not open');
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('uses the existing verified transfer action for an explicitly opened read-only link', async () => {
    const { deps, restProxy } = createActionFixture();
    restProxy.authorizeSessionDirectory.mockResolvedValue(false);
    const openTransferredSession = vi.fn(async () => {});
    const actions = createSidebarProviderActionsForTest({ ...deps, openTransferredSession });
    await actions.openFolder({ sessionId: 'session-1', directory: '/outside' });
    expect(openTransferredSession).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('shows a verified session folder outside the VS Code workspace in the Explorer tree', async () => {
    const { actions, deps, restProxy, server } = createActionFixture();
    restProxy.authorizeSessionDirectory.mockResolvedValue(true);
    server.request.mockResolvedValue({ id: 'session-1', directory: '/worktrees/feature' });
    await actions.openFolder({
      sessionId: 'session-1',
      directory: '/worktrees/feature',
      target: 'explorer',
    });
    expect(restProxy.authorizeSessionDirectory).toHaveBeenCalledWith(
      'session-1',
      '/worktrees/feature'
    );
    expect(deps.showWorktreeFiles).toHaveBeenCalledExactlyOnceWith('/worktrees/feature');
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('rejects the Explorer tree for a session folder already in the VS Code workspace', async () => {
    const { actions, deps, restProxy, server } = createActionFixture();
    restProxy.authorizeSessionDirectory.mockResolvedValue(true);
    server.request.mockResolvedValue({ id: 'session-1', directory: '/repo' });
    await expect(
      actions.openFolder({ sessionId: 'session-1', directory: '/repo', target: 'explorer' })
    ).rejects.toThrow('Session folder is already in the workspace');
    expect(deps.showWorktreeFiles).not.toHaveBeenCalled();
  });

  it('does not fall back to a transferred session window for the Explorer tree', async () => {
    const { deps, restProxy } = createActionFixture();
    restProxy.authorizeSessionDirectory.mockResolvedValue(false);
    const openTransferredSession = vi.fn(async () => {});
    const actions = createSidebarProviderActionsForTest({ ...deps, openTransferredSession });
    await expect(
      actions.openFolder({ sessionId: 'session-1', directory: '/outside', target: 'explorer' })
    ).rejects.toThrow('Session workspace folder is not open');
    expect(openTransferredSession).not.toHaveBeenCalled();
    expect(deps.showWorktreeFiles).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.com/docs',
    'http://example.com/docs',
    'http://localhost:3000',
    'http://app.above-all.test/documentation',
  ])('opens %s in the system browser without using integrated openers', async (url) => {
    const { actions } = createActionFixture();

    await actions.openExternal(url);

    expect(mocks.vscode.Uri.parse).toHaveBeenCalledWith(url);
    expect(mocks.vscode.env.openExternal).toHaveBeenCalledWith(
      { value: url },
      { allowContributedOpeners: 'default' }
    );
    expect(mocks.vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it.each(['javascript:alert(1)', 'file:///etc/passwd', 'command:test', 'http://', 'https://'])(
    'rejects the external URL %s',
    async (url) => {
      const { actions } = createActionFixture();

      await expect(actions.openExternal(url)).rejects.toThrow('Unsupported external URL');
      expect(mocks.vscode.env.openExternal).not.toHaveBeenCalled();
    }
  );

  it('persists supported config values and posts the refreshed state', async () => {
    const { actions, deps } = createActionFixture();

    await actions.updateConfig({
      desktopSessionPaneSide: 'right',
      defaultPermissionMode: 'full',
    });

    expect(mocks.vscode.workspace.getConfiguration).toHaveBeenCalledTimes(2);
    expect(mocks.vscode.workspace.getConfiguration).toHaveBeenNthCalledWith(1, 'varro');
    expect(mocks.config.update.mock.calls).toEqual([
      ['chat.sessionsPaneSide', 'right', 'global'],
      ['permissions.defaultMode', 'full', 'global'],
    ]);
    expect(deps.postConfigState).toHaveBeenCalledOnce();
  });

  it('routes webview logs to the matching logger level', () => {
    const { actions } = createActionFixture();

    actions.log({ msg: 'hello' });
    actions.log({ msg: 'careful', data: 'details', level: 'warn' });
    actions.log({ msg: 'broken', data: 'request', error: 'boom', level: 'error' });

    expect(mocks.logger.info).toHaveBeenCalledWith('[webview] hello');
    expect(mocks.logger.warn).toHaveBeenCalledWith('[webview] careful details');
    expect(mocks.logger.error).toHaveBeenCalledWith('[webview] broken request boom');
  });
});
