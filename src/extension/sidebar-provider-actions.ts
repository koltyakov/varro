import { access, constants, stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import type {
  SetupAction,
  ChatModelSelection,
  ExtensionMessage,
  TerminalSelection,
  WebviewRoute,
} from '../shared/protocol';
import type { ContextProvider } from './context-provider';
import { readServerCommand } from './extension-config';
import { logger } from './logger';
import type { DictationIntegration } from './dictation-integration';
import type { CommandHistoryState, MessageRouterCallbacks } from './message-router';
import type { RestProxy } from './rest-proxy';
import type { SessionExportService } from './session-export-service';
import type { SidebarProviderContextFiles } from './sidebar-provider-context-files';
import type { SessionDiffDocumentProvider } from './session-diff-document-provider';
import type { ToolOutputDocumentProvider } from './tool-output-document-provider';
import type { OpenCodeServer } from './server';
import { assertSessionInCurrentWorkspace } from './session-workspace';
import type { UsageReportService } from './usage-report-service';
import { isAllowedExternalUrl } from './webview-host/external-url-policy';

type OpenPathPayload = Parameters<MessageRouterCallbacks['openPath']>[0];

export interface SidebarProviderActionDeps {
  viewId: string;
  dictationIntegration: DictationIntegration;
  contextProvider: ContextProvider;
  extensionId: string;
  webviewSession: {
    updateCommandState(
      canAbort: boolean,
      canSwitchSessions: boolean,
      history?: CommandHistoryState
    ): void;
    reload(): Promise<void>;
  };
  setProviderWatchActive(active: boolean): void;
  setActiveChatModel(model: ChatModelSelection | null, modelVisible: boolean): void;
  setActiveRoute(sessionId: string | null | undefined): void;
  acknowledgeSessionSeen(sessionId: string): void;
  updateSessionReadState(sessionId: string, seenAt: number): Promise<void>;
  setWebviewFocus(focused: boolean): void;
  revealPermission(permissionId: string): void;
  contextFilesState: SidebarProviderContextFiles;
  sessionExportService: SessionExportService;
  usageReportService: UsageReportService;
  restProxy: RestProxy;
  getWorkspaceDirectory(): string | undefined;
  sessionDiffProvider: Pick<SessionDiffDocumentProvider, 'open'>;
  toolOutputProvider: ToolOutputDocumentProvider;
  server: OpenCodeServer;
  sessionServer?: Pick<OpenCodeServer, 'getWorkspaceCwd' | 'request'>;
  post(message: ExtensionMessage): void;
  refreshProviders(): Promise<void>;
  providerAuthChanged(): Promise<void>;
  postContext(): void;
  selectWorkspace(path: string): Promise<void>;
  postTerminalSelection(selection: TerminalSelection | null): void;
  postConfigState(): void;
  handleReadyMessage(documentId?: number): Promise<void>;
  handleDroppedPaths(paths: string[]): Promise<void>;
  handleDroppedContent: MessageRouterCallbacks['handleDroppedContent'];
  storePdf: MessageRouterCallbacks['storePdf'];
  storeImage: MessageRouterCallbacks['storeImage'];
  releaseImages: MessageRouterCallbacks['releaseImages'];
  removeContextFile(path: string, sentSessionId?: string): void;
  clearContextFiles(sentSessionId?: string): void;
  pickFiles(): Promise<void>;
  searchFiles(requestId: number, query: string, limit?: number): void;
  runInTerminal(command: string, title?: string): void | Promise<void>;
  openSessionInTerminal(sessionId: string, directory?: string): void | Promise<void>;
  openSessionInEditor(
    sessionId: string,
    title?: string,
    model?: ChatModelSelection,
    rootSessionId?: string,
    directory?: string,
    inWindow?: boolean
  ): void | Promise<void>;
  openSessionInSidebar(sessionId: string, directory?: string): void | Promise<void>;
  openTransferredSession?(sessionId: string): Promise<void>;
  importLegacySession: MessageRouterCallbacks['importLegacySession'];
  openNewEditor(): void | Promise<void>;
  openNewWindow(): void | Promise<void>;
  editorRouteChanged(route: WebviewRoute): void;
  reportConnection: MessageRouterCallbacks['reportConnection'];
  dismissConnectionNotice: MessageRouterCallbacks['dismissConnectionNotice'];
  handleRalphMessage: MessageRouterCallbacks['handleRalphMessage'];
  handlePromptCacheMessage: MessageRouterCallbacks['handlePromptCacheMessage'];
  updateQueuedMessages: MessageRouterCallbacks['updateQueuedMessages'];
  updateQuotaContinuation: MessageRouterCallbacks['updateQuotaContinuation'];
  claimQueuedMessage: MessageRouterCallbacks['claimQueuedMessage'];
  releaseQueuedMessage: MessageRouterCallbacks['releaseQueuedMessage'];
  acknowledgeInterruptedSessions: MessageRouterCallbacks['acknowledgeInterruptedSessions'];
  updatePermissionMode: MessageRouterCallbacks['updatePermissionMode'];
  migratePermissionModes: MessageRouterCallbacks['migratePermissionModes'];
  updateSessionModel: MessageRouterCallbacks['updateSessionModel'];
  migrateSessionModels: MessageRouterCallbacks['migrateSessionModels'];
  updateSessionPlanState: MessageRouterCallbacks['updateSessionPlanState'];
  updateSessionUnreadState: MessageRouterCallbacks['updateSessionUnreadState'];
  updateModelPreferences: MessageRouterCallbacks['updateModelPreferences'];
  migrateModelPreferences: MessageRouterCallbacks['migrateModelPreferences'];
  updateDraftImages: MessageRouterCallbacks['updateDraftImages'];
  handleDraftMessage: MessageRouterCallbacks['handleDraftMessage'];
  setMermaidPreviewOpen: MessageRouterCallbacks['setMermaidPreviewOpen'];
}

/** Extensions cannot write Remote Settings, so the user saves the remote choice there. */
async function offerRemoteServerCommand(command: string) {
  try {
    const open = command ? 'Copy Path and Open Remote Settings' : 'Open Remote Settings';
    const choice = await vscode.window.showInformationMessage(
      command
        ? `Varro is using ${command} in this window. To keep it after a reload, paste it into varro.server.command in Remote Settings.`
        : 'Varro is searching for OpenCode automatically in this window. To keep this after a reload, set varro.server.command to "" in Remote Settings.',
      open
    );
    if (choice !== open) return;
    if (command) {
      await vscode.env.clipboard.writeText(command);
      await vscode.commands.executeCommand('workbench.action.openRemoteSettings', {
        query: '@id:varro.server.command',
      });
    } else {
      // VS Code inserts the empty default when the key is missing. Saving it there overrides a
      // path from local user settings in this remote only.
      await vscode.commands.executeCommand('workbench.action.openRemoteSettingsFile', {
        revealSetting: { key: 'varro.server.command', edit: true },
      });
    }
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Couldn't open Remote Settings: ${error instanceof Error ? error.message : String(error)}. Set varro.server.command there to keep this choice.`
    );
  }
}

async function setupServer(server: OpenCodeServer, action: SetupAction) {
  const status = server.status;
  if (
    server.isAttachOnly ||
    status.state !== 'error' ||
    (status.detail?.kind !== 'cli-missing' && status.detail?.kind !== 'cli-path-invalid')
  )
    return;
  if (action === 'show-terminal') {
    const terminal = vscode.window.terminals.findLast((item) => item.name === 'OpenCode Install');
    if (terminal) terminal.show(false);
    else
      await vscode.window.showInformationMessage(
        'The OpenCode Install terminal is closed. Check again or return to the install instructions.'
      );
    return;
  }
  if (action === 'choose' || action === 'automatic') {
    // In a remote window, a Global write goes to local user settings unless Remote Settings
    // already has this key. That would change native and other remote windows too.
    const remote = !!vscode.env.remoteName;
    let command = '';
    if (action === 'choose') {
      const [file] =
        (await vscode.window.showOpenDialog({
          title: 'Choose the OpenCode executable on this host',
          openLabel: 'Use this OpenCode file',
          canSelectMany: false,
          canSelectFiles: true,
          canSelectFolders: false,
        })) ?? [];
      if (!file) return;
      // Only a native picker can supply the executable. Never accept a path from the webview.
      command = file.fsPath;
      const validName =
        process.platform === 'win32' ? /^opencode2?\.(exe|cmd|bat)$/i : /^opencode2?$/;
      if (
        (file.scheme !== 'file' && !(vscode.env.remoteName && file.scheme === 'vscode-remote')) ||
        !isAbsolute(command) ||
        !validName.test(basename(command)) ||
        !(await stat(command)).isFile()
      ) {
        throw new Error(
          'Choose the opencode or opencode2 executable on the machine running Varro.'
        );
      }
      await access(command, constants.X_OK);
    } else {
      if (status.detail.kind !== 'cli-path-invalid') return;
      const confirm = remote ? 'Search automatically' : 'Clear path';
      const choice = await vscode.window.showWarningMessage(
        remote
          ? 'Search for OpenCode automatically in this window? Your saved path stays unchanged.'
          : 'Clear the saved OpenCode path and search for OpenCode automatically?',
        { modal: true },
        confirm
      );
      if (choice !== confirm) return;
    }
    if (server.status !== status || server.isAttachOnly) return;
    if (!remote) {
      await vscode.workspace
        .getConfiguration('varro')
        .update('server.command', command || undefined, vscode.ConfigurationTarget.Global);
    }
    const config = vscode.workspace.getConfiguration('varro');
    if (!remote && readServerCommand(config) !== command)
      throw new Error('Check the OpenCode path in your user or remote settings.');
    server.updateLaunchSettings({ command, autoStart: config.get('server.autoStart', true) });
    if (remote) void offerRemoteServerCommand(command);
  } else {
    // npm links the command before postinstall replaces its temporary executable.
    // A failed version probe during installation is retried by the next visible poll.
    const found = server.detectInstalledCli();
    const ready = found && (await server.readInstalledCliVersion().catch(() => null));
    if (!ready) {
      if (action === 'check' && server.status === status && !server.isAttachOnly)
        await vscode.window.showInformationMessage(
          found
            ? 'OpenCode is not ready yet. Check the OpenCode Install terminal for errors.'
            : 'OpenCode was not found yet. Check the terminal or choose the installed file.'
        );
      return;
    }
  }
  if (server.status === status && !server.isAttachOnly) {
    await vscode.commands.executeCommand('varro.server.restart');
  }
}

export function createSidebarProviderActions(
  deps: SidebarProviderActionDeps
): MessageRouterCallbacks {
  let checkingInstall = false;
  let restartCheckOperation: Promise<void> | null = null;
  const checkServerRestart = (checkId: number) => {
    if (restartCheckOperation) return restartCheckOperation;
    const operation = (async () => {
      if (deps.server.isAttachOnly) {
        await vscode.commands.executeCommand('varro.server.restart');
        return;
      }
      const blockers = await deps.server.readRestartBlockers();
      if (blockers.totalSessionCount > 0) {
        deps.post({ type: 'server/restart-blocked', payload: { ...blockers, checkId } });
        return;
      }
      await vscode.commands.executeCommand('varro.server.restart');
    })();
    restartCheckOperation = operation;
    const finish = () => {
      if (restartCheckOperation === operation) restartCheckOperation = null;
    };
    void operation.then(finish, finish);
    return operation;
  };
  const getAuthorizedSessionDirectory = async (sessionId: string, directory?: string) => {
    if (!directory) return undefined;
    if (!(await deps.restProxy.authorizeSessionDirectory(sessionId, directory))) {
      throw new Error('Session workspace folder is not open');
    }
    return directory;
  };

  return {
    requestDictation: async ({ requestId, action, provider, recordingId }) => {
      const payload = await deps.dictationIntegration.request(
        action,
        (status) => {
          deps.post({ type: 'dictation/result', payload: { requestId, ...status } });
        },
        provider,
        {
          viewId: deps.viewId,
          requestId,
          recordingId,
          onPhrase: (text) =>
            deps.post({ type: 'dictation/phrase', payload: { recordingId: requestId, text } }),
        }
      );
      deps.post({ type: 'dictation/result', payload: { requestId, ...payload } });
    },
    ready: (documentId) => deps.handleReadyMessage(documentId),
    updateCommandState: (canAbort, canSwitchSessions, model, sessionId, modelVisible, history) => {
      deps.webviewSession.updateCommandState(canAbort, canSwitchSessions, history);
      deps.setActiveChatModel(model, modelVisible !== false);
      deps.setActiveRoute(sessionId);
    },
    acknowledgeSessionSeen: (sessionId) => deps.acknowledgeSessionSeen(sessionId),
    updateSessionReadState: (sessionId, seenAt) => deps.updateSessionReadState(sessionId, seenAt),
    setWebviewFocus: (focused) => deps.setWebviewFocus(focused),
    revealPermission: (permissionId) => deps.revealPermission(permissionId),
    setMermaidPreviewOpen: (open) => deps.setMermaidPreviewOpen(open),
    setProviderWatchActive: (active) => {
      deps.setProviderWatchActive(active);
    },
    requestContext: () => {
      deps.postContext();
      deps.postTerminalSelection(deps.contextFilesState.getTerminalSelection());
    },
    selectWorkspace: async ({ path, requestId }) => {
      try {
        await deps.selectWorkspace(path);
      } catch (error) {
        deps.post({
          type: 'workspace/select-failed',
          payload: {
            requestId,
            path,
            error: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
    },
    refreshProviders: () => deps.refreshProviders(),
    providerAuthChanged: () => deps.providerAuthChanged(),
    clearTerminalSelection: () => {
      deps.contextFilesState.setTerminalSelection(null);
      deps.postTerminalSelection(null);
    },
    runInTerminal: (command, title) => deps.runInTerminal(command, title),
    openSessionInOpenCode: async (sessionId, requestedDirectory) => {
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await (directory
        ? deps.openSessionInTerminal(sessionId, directory)
        : deps.openSessionInTerminal(sessionId));
    },
    openSessionInEditor: async (
      sessionId,
      title,
      model,
      rootSessionId,
      requestedDirectory,
      inWindow
    ) => {
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      const validatedDirectory = await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await deps.openSessionInEditor(
        sessionId,
        title,
        model,
        rootSessionId,
        validatedDirectory,
        inWindow
      );
    },
    openSessionInSidebar: async (sessionId, requestedDirectory) => {
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      const validatedDirectory = await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await deps.openSessionInSidebar(sessionId, validatedDirectory);
    },
    importLegacySession: (sessionId, directory) => deps.importLegacySession(sessionId, directory),
    openTransferredSession: (sessionId) =>
      deps.openTransferredSession?.(sessionId) ?? Promise.resolve(),
    openNewEditor: () => deps.openNewEditor(),
    openNewWindow: () => deps.openNewWindow(),
    editorRouteChanged: (route) => deps.editorRouteChanged(route),
    reportConnection: (report) => deps.reportConnection(report),
    dismissConnectionNotice: (kind) => deps.dismissConnectionNotice(kind),
    handleRalphMessage: (msg) => deps.handleRalphMessage(msg),
    handlePromptCacheMessage: (msg) => deps.handlePromptCacheMessage(msg),
    updateQueuedMessages: (payload) => deps.updateQueuedMessages(payload),
    updateQuotaContinuation: (payload) => deps.updateQuotaContinuation(payload),
    claimQueuedMessage: (payload) => deps.claimQueuedMessage(payload),
    releaseQueuedMessage: (payload) => deps.releaseQueuedMessage(payload),
    acknowledgeInterruptedSessions: (payload) => deps.acknowledgeInterruptedSessions(payload),
    updatePermissionMode: (payload) => deps.updatePermissionMode(payload),
    migratePermissionModes: (payload) => deps.migratePermissionModes(payload),
    updateSessionModel: (payload) => deps.updateSessionModel(payload),
    migrateSessionModels: (payload) => deps.migrateSessionModels(payload),
    updateSessionPlanState: (payload) => deps.updateSessionPlanState(payload),
    updateSessionUnreadState: (payload) => deps.updateSessionUnreadState(payload),
    updateModelPreferences: (payload) => deps.updateModelPreferences(payload),
    migrateModelPreferences: (payload) => deps.migrateModelPreferences(payload),
    updateDraftImages: (payload) => deps.updateDraftImages(payload),
    handleDraftMessage: (message) => deps.handleDraftMessage(message),
    exportSession: async (sessionId, requestedDirectory) => {
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      const validatedDirectory = await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await (requestedDirectory
        ? deps.sessionExportService.exportSession(sessionId, validatedDirectory)
        : deps.sessionExportService.exportSession(sessionId));
    },
    generateUsageReport: (includeAllTime) => deps.usageReportService.openReport(includeAllTime),
    generateSessionUsageReport: async (sessionId, requestedDirectory) => {
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      const validatedDirectory = await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await deps.usageReportService.openSessionReport(sessionId, validatedDirectory);
    },
    reloadWebview: () => deps.webviewSession.reload(),
    openFolder: async (payload) => {
      if (payload) {
        const { sessionId, directory } = payload;
        if (!isAbsolute(directory)) throw new Error('Session folder must be an absolute path');
        if (!(await deps.restProxy.authorizeSessionDirectory(sessionId, directory))) {
          if (!deps.openTransferredSession) throw new Error('Session workspace folder is not open');
          await deps.openTransferredSession(sessionId);
          return;
        }
        const current = await assertSessionInCurrentWorkspace(
          deps.sessionServer ?? deps.server,
          sessionId,
          directory
        );
        if (!current) throw new Error('Session folder is unavailable');
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(current), true);
        return;
      }
      await vscode.commands.executeCommand('workbench.action.files.openFolder');
    },
    openSettings: async (query) => {
      await vscode.commands.executeCommand(
        'workbench.action.openSettings',
        query ?? `@ext:${deps.extensionId}`
      );
    },
    showOutput: () => logger.show(),
    openSchedules: async () => {
      // The chat's folder becomes the tab's Current project.
      await vscode.commands.executeCommand('varro.schedules.open', {
        directory: deps.getWorkspaceDirectory(),
      });
    },
    restartServer: async (force) => {
      await vscode.commands.executeCommand(
        'varro.server.restart',
        force ? { force: true } : undefined
      );
    },
    checkServerRestart,
    setupServer: async (action) => {
      const checking = action === 'detect' || action === 'check';
      if (checking && checkingInstall) return;
      if (checking) checkingInstall = true;
      try {
        await setupServer(deps.server, action);
      } catch (error) {
        await vscode.window.showErrorMessage(
          `OpenCode setup failed: ${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        if (checking) checkingInstall = false;
      }
    },
    handleDroppedPaths: (paths) => deps.handleDroppedPaths(paths),
    handleDroppedContent: (files, directory) =>
      directory ? deps.handleDroppedContent(files, directory) : deps.handleDroppedContent(files),
    storePdf: (payload) => deps.storePdf(payload),
    storeImage: (payload) => deps.storeImage(payload),
    releaseImages: (payload) => deps.releaseImages(payload),
    removeContextFile: (path, sentSessionId) => deps.removeContextFile(path, sentSessionId),
    clearContextFiles: (sentSessionId) => deps.clearContextFiles(sentSessionId),
    notifyContextFilesChanged: () => deps.contextFilesState.notifyContextFilesChanged(),
    pickFiles: () => deps.pickFiles(),
    searchFiles: (requestId, query, limit) => deps.searchFiles(requestId, query, limit),
    readContextFile: async (path) => {
      await deps.contextProvider.readFile(path);
      deps.postContext();
    },
    openPath: async (payload: OpenPathPayload) => {
      try {
        const workspaceDirectory = deps.getWorkspaceDirectory();
        let fallbackPath = payload.path;
        if (payload.view === 'diff' && payload.sessionID) {
          const result = await deps.sessionDiffProvider.open(
            payload.sessionID,
            payload.path,
            payload.directory
          );
          if (result !== 'unavailable') {
            if (payload.requestId !== undefined) {
              deps.post({
                type: 'vscode/open-result',
                payload: {
                  requestId: payload.requestId,
                  status: result === 'opened' ? 'opened' : 'unavailable',
                },
              });
            }
            return;
          }
        }
        const sessionDirectory =
          payload.sessionID && payload.directory
            ? await getAuthorizedSessionDirectory(payload.sessionID, payload.directory)
            : undefined;
        const workspaceView = payload.view === 'workspace-diff' ? 'diff' : payload.view;
        if (workspaceView === 'diff' && sessionDirectory && !isAbsolute(fallbackPath)) {
          fallbackPath = resolve(sessionDirectory, fallbackPath);
        }
        const status = await deps.contextProvider.openPath(fallbackPath, {
          line: payload.line,
          endLine: payload.endLine,
          fragment: payload.fragment,
          kind: payload.kind,
          view: workspaceView,
          workspaceDirectory,
          sessionDirectory,
          exact: payload.exact,
        });
        if (payload.requestId !== undefined) {
          deps.post({
            type: 'vscode/open-result',
            payload: { requestId: payload.requestId, status },
          });
        }
      } catch (error) {
        if (payload.requestId !== undefined) {
          deps.post({
            type: 'vscode/open-result',
            payload: { requestId: payload.requestId, status: 'unavailable' },
          });
        }
        throw error;
      }
    },
    openText: async (payload) => {
      if (payload.view !== 'markdown-preview') {
        await deps.toolOutputProvider.open(payload);
        return;
      }

      const uri = await deps.toolOutputProvider.open({
        content: payload.content,
        title: payload.title,
        language: 'markdown',
        show: false,
      });
      if (uri) {
        await vscode.commands.executeCommand(
          'vscode.openWith',
          uri,
          'vscode.markdown.preview.editor'
        );
      }
    },
    openExternal: async (url) => {
      if (!isAllowedExternalUrl(url)) {
        throw new Error('Unsupported external URL');
      }
      // VS Code supports this option at runtime, but its stable typings omit it.
      // The default opener bypasses integrated browsers and contributed URI openers.
      const openExternal: (
        target: vscode.Uri,
        options: { allowContributedOpeners: 'default' }
      ) => Thenable<boolean> = vscode.env.openExternal;
      await openExternal(vscode.Uri.parse(url), { allowContributedOpeners: 'default' });
    },
    updateConfig: async ({ desktopSessionPaneSide, defaultPermissionMode }) => {
      const config = vscode.workspace.getConfiguration('varro');
      const target =
        config.inspect('chat.sessionsPaneSide')?.workspaceValue !== undefined
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;
      try {
        await config.update('chat.sessionsPaneSide', desktopSessionPaneSide, target);
        if (defaultPermissionMode !== undefined) {
          await config.update(
            'permissions.defaultMode',
            defaultPermissionMode,
            vscode.ConfigurationTarget.Global
          );
        }
      } finally {
        // Reconcile the immediate layout change even if VS Code rejected the write.
        deps.postConfigState();
      }
    },
    handleApiRequest: (payload) =>
      deps.restProxy.handleRequest(payload, deps.getWorkspaceDirectory()),
    cancelApiRequest: (payload) => deps.restProxy.cancelRequest(payload),
    trackPrompt: (messageID, pending) => deps.restProxy.trackPrompt(messageID, pending),
    log: (payload) => {
      const level = payload.level || 'info';
      const line = `[webview] ${payload.msg} ${payload.data || ''} ${payload.error || ''}`.trim();
      if (level === 'error') logger.error(line);
      else if (level === 'warn') logger.warn(line);
      else logger.info(line);
    },
  };
}
