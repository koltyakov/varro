/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Webview and OpenCode callbacks cross protocol boundaries and validate values before use. */
import * as vscode from 'vscode';
import type {
  BlockingRequestReplayOptions,
  BlockingRequestSnapshot,
  InterruptedSessionSnapshot,
  RecoverySnapshot,
  SessionStateManager,
} from './session-state-manager';
import type { ContextProvider } from './context-provider';
import type { CommandHistoryState } from './message-router';
import type { HiddenSessionManager } from './hidden-session-manager';
import type { SidebarProviderBridge } from './sidebar-provider-bridge';
import type { SidebarProviderContextFiles } from './sidebar-provider-context-files';
import type { SessionTrashManager } from './session-trash-manager';
import type { PinnedSessionManager } from './pinned-session-manager';
import { logger } from './logger';
import { readWindowChatTheme } from './window-chat-theme';
import { watchStarterContext } from './starter-context';
import { parseWebviewMessage } from './webview-host/message-decoder';
import { renderEditorWebviewPlaceholderHtml, renderWebviewLoadingHtml } from './webview-html';
import type {
  EditorTabsState,
  ExtensionMessage,
  InitialWebviewState,
  ServerStatus,
  WebviewMessage,
  WebviewInstanceContext,
} from '../shared/protocol';
import type { ExtensionConfigState } from '../shared/provider-limit-config';
import { isObject } from '../shared/type-utils';
import { isSameWorkspacePath } from '../shared/workspace-path';

export type WebviewHost = vscode.WebviewView | vscode.WebviewPanel;
const RELIABLE_DELIVERY_TIMEOUT_MS = 5_000;
const ENCODED_API_RESPONSE_MIN_LENGTH = 64 * 1024;
const NO_COMMAND_HISTORY: CommandHistoryState = {
  canNavigateBack: false,
  canNavigateForward: false,
};

type ApiResponsePayload = Extract<ExtensionMessage, { type: 'api/response' }>['payload'];

/**
 * VS Code serializes object messages with a per-value replacer, then parses them again on the
 * workbench thread before cloning them into the webview. Large responses go as JSON bytes, which
 * VS Code transfers as a buffer. Responses are JSON data, so the encoding preserves their values.
 */
function encodeLargeApiResponse(payload: ApiResponsePayload): ApiResponsePayload {
  if (!isObject(payload.data)) return payload;
  let json: string;
  try {
    json = JSON.stringify(payload.data);
  } catch {
    return payload;
  }
  if (json.length < ENCODED_API_RESPONSE_MIN_LENGTH) return payload;
  // A plain Uint8Array: VS Code serializes Node Buffers as JSON objects instead.
  const encoded: ApiResponsePayload = { ...payload, encodedData: new TextEncoder().encode(json) };
  delete encoded.data;
  return encoded;
}

type QueuedCommand = Extract<
  ExtensionMessage,
  {
    type:
      | 'command/new-session'
      | 'command/attach-problems'
      | 'command/abort'
      | 'command/toggle-dictation'
      | 'command/open-skill-settings'
      | 'command/open-mcp-settings'
      | 'command/switch-session'
      | 'command/navigate-history'
      | 'command/open-session'
      | 'command/highlight-session';
  }
>;

export class WebviewSession {
  public interruptedSessionsForWebview: InterruptedSessionSnapshot[] = [];
  public blockingRequestsForWebview: BlockingRequestSnapshot[] = [];
  private embeddedBlockingRequests: BlockingRequestSnapshot[] = [];
  private embeddedReads: InitialWebviewState['sessionReadState'];
  private embeddedWorkspacePath: string | null = null;
  /** Embedded requests that only catalog visibility (worktrees, moved conversations) admitted. */
  private embeddedThroughCatalog = new Set<string>();

  private webviewReady = false;
  private pendingInputFocus = false;
  private pendingSearchSessions = false;
  private pendingOpenAttentionSessions = false;
  private pendingOpenCompletedSessions = false;
  private pendingCommands: QueuedCommand[] = [];
  private commandStateReady = false;
  private commandState:
    | { canAbort: boolean; canSwitchSessions: boolean; history: CommandHistoryState }
    | undefined;
  private webviewLoadGeneration = 0;
  private webviewRenderGeneration = 0;
  private readyGeneration: number | null = null;
  private webviewInstanceId: string | undefined;
  private recoverySnapshotLoad?: Promise<RecoverySnapshot>;
  private recoverySnapshotLoaded = false;
  private themeDisposable?: vscode.Disposable;
  private messageDisposable?: vscode.Disposable;
  private webviewDisposables: vscode.Disposable[] = [];
  private starterWatch?: vscode.Disposable;

  constructor(
    private readonly bridge: SidebarProviderBridge,
    private readonly sessionState: Pick<
      SessionStateManager,
      | 'consumeRecoverySnapshot'
      | 'isSessionInWorkspace'
      | 'isSessionVisibleInWorkspace'
      | 'isSessionAttentionVisibleInWorkspace'
      | 'replayBlockingRequests'
    >,
    private readonly sessionTrash: Pick<
      SessionTrashManager,
      'hiddenSessionIds' | 'isHidden' | 'list'
    >,
    private readonly pinnedSessions: Pick<PinnedSessionManager, 'list'>,
    private readonly hiddenSessions: Pick<HiddenSessionManager, 'hiddenSessionIds' | 'isHidden'>,
    private readonly contextProvider: Pick<ContextProvider, 'context'>,
    private readonly contextFilesState: Pick<
      SidebarProviderContextFiles,
      'getContextFiles' | 'getTerminalSelection' | 'postContextFiles'
    > &
      Partial<Pick<SidebarProviderContextFiles, 'selectDraft'>>,
    private readonly deps: {
      handleMessage(message: WebviewMessage): Promise<void>;
      ensureServerStarted(): Promise<unknown>;
      readConfig(): ExtensionConfigState;
      currentTheme(): InitialWebviewState['theme'];
      renderStatus(): ServerStatus;
      handleReadySideEffects(): Promise<void>;
      handleRecoveryLoadedSideEffects(): void;
      handleVisibleSideEffects(): Promise<void>;
      updateStatusBarItem(): void;
      postThemeUpdate(): void;
      readWindowChatThemeReversed(): boolean;
      saveWindowChatThemeReversed(reversed: boolean): PromiseLike<void>;
      onHidden(): void;
      /** Sends the live text that a hidden view did not get. */
      replayMissedText(): void;
      resetStatusBarCache(): void;
      queuedMessages(): InitialWebviewState['queuedMessages'];
      sessionPermissionModes(): InitialWebviewState['sessionPermissionModes'];
      permissionModeRecoverySessionIds(): string[];
      sessionSelectedModels(): InitialWebviewState['sessionSelectedModels'];
      sessionPlanState(): InitialWebviewState['sessionPlanState'];
      sessionReadState(): InitialWebviewState['sessionReadState'];
      sessionPlanAgents(): Record<string, string>;
      todoSessionIds(): string[];
      sessionModelMigrationPending(): boolean;
      modelPreferences(): InitialWebviewState['modelPreferences'];
      modelPreferencesMigrationPending(): boolean;
      editorTabsState(): EditorTabsState;
      permissionAutomation(): NonNullable<InitialWebviewState['permissionAutomation']>;
      draftImages(): InitialWebviewState['clipboardImages'];
      flushPendingServerEvents(): void;
      cancelApiRequestsBeforeGeneration(generation: number): void;
      handleUnavailableSideEffects(): void;
      handleDisposedSideEffects(): void;
      editorContext?(): InitialWebviewState['editorContext'];
    },
    private readonly webviewContext?: WebviewInstanceContext,
    private readonly manageCommandContext = true
  ) {
    this.bridge.onDeliveryFailure(() => {
      if (this.deliveryRecoveryInProgress) return;
      const view = this.bridge.getView();
      if (!view) return;
      this.deliveryRecoveryInProgress = true;
      this.webviewReady = false;
      this.deps.handleUnavailableSideEffects();
      void this.resolve(view).catch((error: unknown) => {
        logger.error(
          `Webview delivery recovery failed: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    });
  }

  private getEditorContext() {
    return this.deps.editorContext?.() ?? this.contextProvider.context;
  }

  private deliveryRecoveryInProgress = false;
  private windowChat = false;
  private windowChatThemeReversed = false;

  enableWindowChatTheme() {
    if (!this.windowChat) this.windowChatThemeReversed = this.deps.readWindowChatThemeReversed();
    this.windowChat = true;
    this.postThemeUpdate();
  }

  postThemeUpdate() {
    this.bridge.post({
      type: 'theme/update',
      payload: {
        theme: this.deps.currentTheme(),
        windowChatTheme: this.windowChat
          ? { ...readWindowChatTheme(), reversed: this.windowChatThemeReversed }
          : undefined,
      },
    });
  }

  getRequestGeneration() {
    return this.webviewLoadGeneration;
  }

  get isReady() {
    return this.webviewReady;
  }

  setInitialRoute(route: WebviewInstanceContext['initialRoute']) {
    if (this.webviewContext?.surface === 'editor') this.webviewContext.initialRoute = route;
  }

  postApiResponse(
    payload: { id: number; data?: unknown; error?: string },
    requestGeneration: number
  ) {
    if (!this.bridge.getView() || requestGeneration !== this.webviewLoadGeneration) return;
    this.deps.flushPendingServerEvents();
    this.bridge.post({ type: 'api/response', payload: encodeLargeApiResponse(payload) });
  }

  requestInputFocus() {
    this.pendingInputFocus = true;
    this.flushPendingInputFocus();
  }

  searchSessions() {
    this.pendingSearchSessions = true;
    this.flushPendingSearchSessions();
  }

  openAttentionSessions() {
    this.pendingOpenAttentionSessions = true;
    this.flushPendingOpenAttentionSessions();
  }

  openCompletedSessions() {
    this.pendingOpenCompletedSessions = true;
    this.flushPendingOpenCompletedSessions();
  }

  queueCommand(message: QueuedCommand) {
    this.pendingCommands.push(message);
    this.flushPendingCommands();
  }

  get isActiveSessionWorking(): boolean {
    return this.commandState?.canAbort === true;
  }

  updateCommandState(
    canAbort: boolean,
    canSwitchSessions: boolean,
    history: CommandHistoryState = NO_COMMAND_HISTORY
  ) {
    this.commandStateReady = true;
    const previous = this.commandState;
    this.commandState = { canAbort, canSwitchSessions, history };
    if (this.manageCommandContext) {
      if (previous?.canAbort !== canAbort) {
        void vscode.commands.executeCommand('setContext', 'varro:canAbortSession', canAbort);
      }
      if (previous?.canSwitchSessions !== canSwitchSessions) {
        void vscode.commands.executeCommand(
          'setContext',
          'varro:canSwitchSessions',
          canSwitchSessions
        );
      }
      if (previous?.history.canNavigateBack !== history.canNavigateBack) {
        void vscode.commands.executeCommand(
          'setContext',
          'varro:canNavigateBack',
          history.canNavigateBack
        );
      }
      if (previous?.history.canNavigateForward !== history.canNavigateForward) {
        void vscode.commands.executeCommand(
          'setContext',
          'varro:canNavigateForward',
          history.canNavigateForward
        );
      }
    }
    this.flushPendingCommands();
  }

  async reload() {
    const view = this.bridge.getView();
    if (!view) return;
    await this.resolve(view);
  }

  suspend() {
    if (this.webviewContext?.surface !== 'editor') return;
    const view = this.bridge.getView();
    if (!view) return;
    const nextGeneration = ++this.webviewLoadGeneration;
    this.deps.cancelApiRequestsBeforeGeneration(nextGeneration);
    this.bridge.invalidatePendingDeliveries();
    this.disposeMessageListener();
    this.webviewReady = false;
    this.readyGeneration = null;
    this.resetCommandState();
  }

  async resolve(webviewView: WebviewHost) {
    this.deps.handleUnavailableSideEffects();
    this.bridge.setView(webviewView);
    this.webviewReady = false;
    this.readyGeneration = null;
    this.webviewInstanceId = undefined;
    this.resetCommandState();
    const webviewLoadGeneration = ++this.webviewLoadGeneration;
    const webviewRenderGeneration = ++this.webviewRenderGeneration;
    this.deps.cancelApiRequestsBeforeGeneration(webviewLoadGeneration);

    webviewView.webview.options = this.bridge.webviewOptions();
    const startupLogo = {
      logoUri: this.bridge.emptyStateLogoUri() || '',
      cspSource: webviewView.webview.cspSource,
    };
    webviewView.webview.html =
      this.webviewContext?.surface === 'editor'
        ? renderEditorWebviewPlaceholderHtml(startupLogo)
        : renderWebviewLoadingHtml(startupLogo);
    this.disposeWebviewDisposables();

    this.registerMessageListener(webviewView, webviewLoadGeneration);
    this.startRecoverySnapshotLoad();
    if (webviewView.visible) {
      void this.deps.ensureServerStarted().catch(() => {});
    }

    this.webviewDisposables.push(
      webviewView.onDidDispose(() => {
        if (this.bridge.getView() === webviewView) {
          const nextGeneration = ++this.webviewLoadGeneration;
          this.deps.cancelApiRequestsBeforeGeneration(nextGeneration);
          this.disposeMessageListener();
          this.bridge.setView(undefined);
          this.webviewReady = false;
          this.readyGeneration = null;
          this.resetCommandState();
          this.deps.handleDisposedSideEffects();
          this.deps.updateStatusBarItem();
        }
      })
    );

    void this.renderHtml(webviewRenderGeneration, webviewView)
      .then((html) => {
        if (
          html === undefined ||
          this.bridge.getView() !== webviewView ||
          webviewRenderGeneration !== this.webviewRenderGeneration
        ) {
          return;
        }
        webviewView.webview.html = html;
      })
      .catch((err) => {
        if (
          this.bridge.getView() !== webviewView ||
          webviewRenderGeneration !== this.webviewRenderGeneration
        ) {
          return;
        }
        logger.error(`getHtml failed: ${err instanceof Error ? err.message : String(err)}`);
        this.webviewReady = false;
        this.deps.handleUnavailableSideEffects();
        webviewView.webview.html = '<p>Failed to load Varro webview. Please reload.</p>';
      });

    let wasVisible = webviewView.visible;
    const onDidChangeVisibility =
      'onDidChangeVisibility' in webviewView
        ? webviewView.onDidChangeVisibility.bind(webviewView)
        : (listener: () => void) =>
            webviewView.onDidChangeViewState(() => {
              listener();
            });
    this.webviewDisposables.push(
      onDidChangeVisibility(() => {
        if (webviewView.visible === wasVisible) return;
        wasVisible = webviewView.visible;
        if (webviewView.visible) {
          this.handleVisible();
        } else {
          this.deps.onHidden();
          this.postAttention();
        }
        this.deps.updateStatusBarItem();
      })
    );

    this.themeDisposable?.dispose();
    this.themeDisposable = vscode.window.onDidChangeActiveColorTheme(() => {
      this.deps.postThemeUpdate();
    });
  }

  async handleReady(requestGeneration?: number): Promise<boolean> {
    const generation = this.webviewLoadGeneration;
    if (requestGeneration !== undefined && requestGeneration !== generation) return false;
    if (this.readyGeneration === generation) return true;
    this.bridge.markViewReady();
    const status = this.deps.renderStatus();
    this.webviewReady = true;
    this.readyGeneration = generation;
    this.deliveryRecoveryInProgress = false;
    try {
      this.postBootMessages(status, { clearResolvedEmbedded: true });
    } catch (error) {
      if (generation === this.webviewLoadGeneration) {
        this.webviewReady = false;
        this.readyGeneration = null;
        this.deps.handleUnavailableSideEffects();
      }
      throw error;
    }
    if (generation !== this.webviewLoadGeneration) return false;
    this.flushPendingCommands();
    this.handleInterruptedSessionNotification();
    void this.deps.handleReadySideEffects().catch((err) => {
      logger.error(
        `Webview ready side effects failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
    void this.deps.ensureServerStarted().catch(() => {});
    return true;
  }

  resume() {
    if (this.webviewContext?.surface !== 'editor') return;
    const view = this.bridge.getView();
    if (!view) return;
    this.registerMessageListener(view, this.webviewLoadGeneration);
  }

  async deliverInterruptedSessions(claimId: number, sessions: InterruptedSessionSnapshot[]) {
    if (sessions.length === 0 || !this.webviewReady) return false;
    const generation = this.webviewLoadGeneration;
    const message = {
      type: 'recovery/interrupted-sessions',
      payload: { claimId, sessionIds: sessions.map((session) => session.id) },
    } satisfies ExtensionMessage;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!this.webviewReady || this.webviewLoadGeneration !== generation) {
        return false;
      }
      const delivered = await resolveWithin(
        this.bridge.deliver(message),
        RELIABLE_DELIVERY_TIMEOUT_MS,
        false
      );
      if (!this.webviewReady || this.webviewLoadGeneration !== generation) return false;
      if (delivered) return true;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (this.webviewLoadGeneration === generation) {
      this.webviewReady = false;
      this.deps.handleUnavailableSideEffects();
    }
    return false;
  }

  /** Lets the view leave replies unread, and stop redundant polls, while nobody can see it. */
  postAttention() {
    if (!this.webviewReady) return;
    const { focused, active } = vscode.window.state;
    const visible = this.bridge.isVisible();
    this.bridge.post({
      type: 'view-attention/update',
      payload: { present: focused && visible, active, visible },
    });
  }

  handleVisible() {
    if (this.webviewReady) {
      // VS Code can hide a view without a `visibilitychange` event inside it, so the view cannot
      // tell that it missed output. A view that is still loading reads the transcript itself.
      this.bridge.post({ type: 'view/shown' });
      // Boot messages flush newer live text, which must come after the missed text.
      this.deps.replayMissedText();
    }
    const status = this.deps.renderStatus();
    // Showing the view does not read every chat. Per-session webview read events own that state.
    this.postBootMessages(status);
    void this.deps.handleVisibleSideEffects().catch((err) => {
      logger.error(
        `Webview visible side effects failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
    void this.deps.ensureServerStarted().catch(() => {});
  }

  async dispose() {
    if (this.bridge.getView()) {
      const nextGeneration = ++this.webviewLoadGeneration;
      this.deps.cancelApiRequestsBeforeGeneration(nextGeneration);
      this.webviewRenderGeneration += 1;
    }
    this.webviewReady = false;
    this.readyGeneration = null;
    this.resetCommandState();
    this.disposeMessageListener();
    this.disposeWebviewDisposables();
    this.themeDisposable?.dispose();
    this.themeDisposable = undefined;
    this.bridge.setView(undefined);
  }

  private async renderHtml(
    webviewRenderGeneration: number,
    webviewView: WebviewHost
  ): Promise<string | undefined> {
    await Promise.resolve();
    if (
      this.bridge.getView() !== webviewView ||
      webviewRenderGeneration !== this.webviewRenderGeneration
    ) {
      return undefined;
    }
    return await this.bridge.renderHtml(this.buildInitialState(this.deps.renderStatus()));
  }

  private startRecoverySnapshotLoad() {
    if (this.recoverySnapshotLoaded || this.recoverySnapshotLoad) return;
    const recoverySnapshotLoad = this.sessionState.consumeRecoverySnapshot();
    this.recoverySnapshotLoad = recoverySnapshotLoad;
    void recoverySnapshotLoad
      .then((snapshot) => {
        this.recoverySnapshotLoaded = true;
        this.commitRecoverySnapshot(snapshot);
        this.deps.updateStatusBarItem();
        if (!this.webviewReady) return;
        this.postBootMessages(this.deps.renderStatus(), { clearResolvedEmbedded: true });
        this.deps.handleRecoveryLoadedSideEffects();
      })
      .catch((err: unknown) => {
        logger.warn(
          `Failed to load webview recovery state: ${err instanceof Error ? err.message : String(err)}`
        );
      })
      .finally(() => {
        if (this.recoverySnapshotLoad === recoverySnapshotLoad) {
          this.recoverySnapshotLoad = undefined;
        }
      });
  }

  private buildInitialState(serverStatus: ServerStatus): InitialWebviewState {
    const config = this.deps.readConfig();
    if (config.draftScope !== 'perSession') this.contextFilesState.selectDraft?.(null);
    const editorContext = this.getEditorContext();
    const workspaceDirectoryIsOpenRoot = (editorContext.workspaceFolders ?? []).some((folder) =>
      isSameWorkspacePath(folder.path, editorContext.workspaceDirectory)
    );
    const isSessionInWorkspace = (sessionID: string) =>
      this.sessionState.isSessionAttentionVisibleInWorkspace(
        sessionID,
        editorContext.workspacePath,
        editorContext.workspaceDirectory,
        workspaceDirectoryIsOpenRoot
      );
    // Boot replay clears only prompts this HTML actually embedded. A pending request that was
    // filtered out here is not resolved, and a synthetic reply would tombstone it in the view.
    this.embeddedBlockingRequests = this.blockingRequestsForWebview.filter(
      (item) => !this.isHiddenSession(item.sessionID) && isSessionInWorkspace(item.sessionID)
    );
    this.embeddedWorkspacePath = editorContext.workspacePath ?? null;
    this.embeddedReads = this.deps.sessionReadState();
    this.embeddedThroughCatalog = new Set(
      this.embeddedBlockingRequests
        .filter(
          (item) =>
            !this.sessionState.isSessionVisibleInWorkspace(
              item.sessionID,
              editorContext.workspacePath,
              editorContext.workspaceDirectory,
              workspaceDirectoryIsOpenRoot
            )
        )
        .map((item) => item.id)
    );
    const tabs = this.deps.editorTabsState();
    return {
      webviewContext: this.webviewContext,
      // VS Code recreates hidden editors from the same HTML, even after requests are invalidated.
      documentId: this.webviewRenderGeneration,
      theme: this.deps.currentTheme(),
      windowChatTheme: this.windowChat
        ? { ...readWindowChatTheme(), reversed: this.windowChatThemeReversed }
        : undefined,
      serverStatus,
      editorContext,
      terminalSelection:
        config.draftScope === 'perSession' ? null : this.contextFilesState.getTerminalSelection(),
      droppedFiles:
        config.draftScope === 'perSession' ? [] : this.contextFilesState.getContextFiles(),
      clipboardImages: [],
      emptyStateLogoUri: this.bridge.emptyStateLogoUri() || '',
      remoteExtensionHost: Boolean(vscode.env?.remoteName),
      showFileDiffs: config.showFileDiffs,
      expandThinking: config.expandThinking,
      groupActiveEdits: config.groupActiveEdits,
      answerScrollGestures: config.answerScrollGestures,
      autoHideScrollbar: config.autoHideScrollbar,
      showChangedFiles: config.showChangedFiles,
      showAutoApproveDots: config.showAutoApproveDots,
      busySendMode: config.busySendMode,
      draftScope: config.draftScope,
      remoteImages: config.remoteImages,
      promptCompletionModel: config.promptCompletionModel,
      followupsEnabled: config.followupsEnabled,
      followupModel: config.followupModel,
      shellTitlesEnabled: config.shellTitlesEnabled,
      debugShowQuotaWarning: config.debugShowQuotaWarning,
      debugResetWarningDays: config.debugResetWarningDays,
      promptCacheWarningTokens: config.promptCacheWarningTokens,
      autoAttachProblems: config.autoAttachProblems,
      autoAttachActiveFile: config.autoAttachActiveFile,
      defaultOpenMode: config.defaultOpenMode,
      desktopSessionPaneSide: config.desktopSessionPaneSide,
      defaultPermissionMode: config.defaultPermissionMode,
      chatMaxWidth: config.chatMaxWidth,
      composerMaxWidth: config.composerMaxWidth,
      chatFontSize: config.chatFontSize,
      chatEditorFontSize: config.chatEditorFontSize,
      chatFontFamily: config.chatFontFamily,
      sessionPermissionModes: this.deps.sessionPermissionModes(),
      permissionModeRecoverySessionIds: this.deps.permissionModeRecoverySessionIds(),
      sessionSelectedModels: this.deps.sessionSelectedModels(),
      sessionPlanState: this.deps.sessionPlanState(),
      sessionReadState: this.embeddedReads,
      sessionModelMigrationPending: this.deps.sessionModelMigrationPending(),
      modelPreferences: this.deps.modelPreferences(),
      modelPreferencesMigrationPending: this.deps.modelPreferencesMigrationPending(),
      editorTabsOpen: tabs.open,
      editorSessionIds: tabs.sessionIds,
      openEditorSessionIds: tabs.openSessionIds,
      activeEditorSessionId: tabs.activeSessionId,
      permissionAutomation: this.deps.permissionAutomation(),
      interruptedSessionIds: [],
      pendingPermissions: this.embeddedBlockingRequests
        .filter((item) => item.kind === 'permission')
        .map((item) => item.props),
      pendingQuestions: this.embeddedBlockingRequests
        .filter((item) => item.kind === 'question')
        .map((item) => item.props),
      pinnedSessionIds: this.pinnedSessions.list(),
      todoSessionIds: this.deps.todoSessionIds(),
      queuedMessages: this.deps.queuedMessages(),
    };
  }

  private isHiddenSession(sessionID: string) {
    return this.sessionTrash.isHidden(sessionID) || this.hiddenSessions.isHidden(sessionID);
  }

  private postBootMessages(status: ServerStatus, options?: { clearResolvedEmbedded?: boolean }) {
    const editorContext = this.getEditorContext();
    const workspaceDirectoryIsOpenRoot = (editorContext.workspaceFolders ?? []).some((folder) =>
      isSameWorkspacePath(folder.path, editorContext.workspaceDirectory)
    );
    // In per-session mode the webview selects its restored route before requesting the tray.
    const config = this.deps.readConfig();
    if (config.draftScope !== 'perSession') {
      this.contextFilesState.selectDraft?.(null);
      this.bridge.post({
        type: 'composer/images-sync',
        payload: { images: this.deps.draftImages() ?? [] },
      });
    }
    this.bridge.post({ type: 'context/update', payload: editorContext });
    if (config.draftScope !== 'perSession') {
      this.bridge.post({
        type: 'terminal-selection/update',
        payload: this.contextFilesState.getTerminalSelection(),
      });
      this.contextFilesState.postContextFiles((message) => this.bridge.post(message));
    }
    this.bridge.post({
      type: 'config/update',
      payload: config,
    });
    this.bridge.post({ type: 'server/status', payload: status });
    this.postThemeUpdate();
    this.bridge.post({
      type: 'queued-messages/sync',
      payload: { messages: this.deps.queuedMessages() ?? [] },
    });
    const permissionModeRecoverySessionIds = this.deps.permissionModeRecoverySessionIds();
    const permissionModePayload: Extract<
      ExtensionMessage,
      { type: 'permission-modes/sync' }
    >['payload'] = {
      modes: this.deps.sessionPermissionModes() ?? {},
    };
    if (permissionModeRecoverySessionIds.length > 0) {
      permissionModePayload.recoveringSessionIds = permissionModeRecoverySessionIds;
    }
    this.bridge.post({
      type: 'permission-modes/sync',
      payload: permissionModePayload,
    });
    if (!this.deps.sessionModelMigrationPending()) {
      this.bridge.post({
        type: 'session-models/sync',
        payload: { models: this.deps.sessionSelectedModels() ?? {} },
      });
    }
    this.postAttention();
    // A read in another window may have landed since this view's HTML was generated.
    const reads = Object.entries(this.deps.sessionReadState() ?? {}).filter(
      ([id, seenAt]) => seenAt > (this.embeddedReads?.[id] ?? -1)
    );
    if (reads.length)
      this.bridge.post({
        type: 'session-read-state/sync',
        payload: { state: Object.fromEntries(reads) },
      });
    // Pins and ToDo marks can change in another window in the same interval.
    this.bridge.post({
      type: 'pinned-sessions/sync',
      payload: { sessionIds: this.pinnedSessions.list() },
    });
    this.bridge.post({
      type: 'todo-sessions/sync',
      payload: { sessionIds: this.deps.todoSessionIds() },
    });
    this.bridge.post({
      type: 'session-plan-state/sync',
      payload: {
        state: this.deps.sessionPlanState() ?? {},
        agents: this.deps.sessionPlanAgents(),
      },
    });
    if (!this.deps.modelPreferencesMigrationPending()) {
      const modelPreferences = this.deps.modelPreferences();
      if (modelPreferences) {
        this.bridge.post({ type: 'model-preferences/sync', payload: modelPreferences });
      }
    }
    this.bridge.post({ type: 'editor-tabs/state', payload: this.deps.editorTabsState() });
    this.bridge.post({
      type: 'permission-automation/update',
      payload: this.deps.permissionAutomation(),
    });
    // In the same workspace, a catalog-admitted prompt that briefly lost catalog visibility, as
    // during transfer re-verification, is not resolved while the host still has it pending; a
    // synthetic reply would tombstone it. Another workspace's stale prompts still clear.
    const sameWorkspace = isSameWorkspacePath(
      this.embeddedWorkspacePath,
      editorContext.workspacePath
    );
    const replayOptions: BlockingRequestReplayOptions = {
      previousRequests: this.embeddedBlockingRequests,
      clearResolvedEmbedded: options?.clearResolvedEmbedded,
      workspacePath: editorContext.workspacePath,
    };
    if (editorContext.workspaceDirectory) {
      replayOptions.workspaceDirectory = editorContext.workspaceDirectory;
      replayOptions.workspaceDirectoryIsOpenRoot = workspaceDirectoryIsOpenRoot;
    }
    if (sameWorkspace && this.embeddedThroughCatalog.size > 0) {
      replayOptions.keepPendingRequestIds = this.embeddedThroughCatalog;
    }
    this.sessionState.replayBlockingRequests(
      this.bridge.post.bind(this.bridge),
      new Set([...this.sessionTrash.hiddenSessionIds(), ...this.hiddenSessions.hiddenSessionIds()]),
      replayOptions
    );
    this.flushPendingInputFocus();
    this.flushPendingSearchSessions();
    this.flushPendingOpenAttentionSessions();
    this.flushPendingOpenCompletedSessions();
  }

  private commitRecoverySnapshot(snapshot: RecoverySnapshot) {
    this.interruptedSessionsForWebview = snapshot.interruptedSessions;
    this.blockingRequestsForWebview = snapshot.blockingRequests;
    this.deps.resetStatusBarCache();
  }

  private handleInterruptedSessionNotification() {
    if (this.interruptedSessionsForWebview.length === 0) return;
    this.interruptedSessionsForWebview = [];
  }

  private flushPendingInputFocus() {
    if (!this.pendingInputFocus || !this.bridge.isVisible() || !this.webviewReady) return;
    this.pendingInputFocus = false;
    this.bridge.post({ type: 'command/focus-input' });
  }

  private flushPendingOpenAttentionSessions() {
    if (!this.pendingOpenAttentionSessions || !this.bridge.isVisible() || !this.webviewReady)
      return;
    this.pendingOpenAttentionSessions = false;
    this.bridge.post({ type: 'command/open-attention-sessions' });
  }

  private flushPendingOpenCompletedSessions() {
    if (!this.pendingOpenCompletedSessions || !this.bridge.isVisible() || !this.webviewReady)
      return;
    this.pendingOpenCompletedSessions = false;
    this.bridge.post({ type: 'command/open-completed-sessions' });
  }

  private flushPendingSearchSessions() {
    if (!this.pendingSearchSessions || !this.bridge.isVisible() || !this.webviewReady) return;
    this.pendingSearchSessions = false;
    this.bridge.post({ type: 'command/search-sessions' });
  }

  private flushPendingCommands() {
    if (!this.bridge.getView() || !this.webviewReady || !this.commandStateReady) return;
    const commands = this.pendingCommands.splice(0);
    for (const command of commands) this.bridge.post(command);
  }

  private resetCommandState() {
    this.commandStateReady = false;
    this.commandState = undefined;
    if (!this.manageCommandContext) return;
    void vscode.commands.executeCommand('setContext', 'varro:canAbortSession', false);
    void vscode.commands.executeCommand('setContext', 'varro:canSwitchSessions', false);
    void vscode.commands.executeCommand('setContext', 'varro:canNavigateBack', false);
    void vscode.commands.executeCommand('setContext', 'varro:canNavigateForward', false);
  }

  private registerMessageListener(webviewView: WebviewHost, generation: number) {
    this.disposeMessageListener();
    this.messageDisposable = webviewView.webview.onDidReceiveMessage((raw: unknown) => {
      if (this.bridge.getView() !== webviewView || generation !== this.webviewLoadGeneration)
        return;
      const message = parseWebviewMessage(raw);
      if (!message) {
        logger.warn('Ignoring invalid webview message');
        return;
      }
      let requestGeneration = generation;
      if (message.type === 'starters/watch') {
        this.starterWatch?.dispose();
        const { path, filePath, watchId } = message.payload;
        this.starterWatch = path
          ? watchStarterContext(
              path,
              (payload) =>
                this.bridge.post({ type: 'starters/update', payload: { ...payload, watchId } }),
              filePath
            )
          : undefined;
        return;
      }
      if (message.type === 'window-chat-theme/set-reversed') {
        if (!this.windowChat) return;
        this.windowChatThemeReversed = message.payload.reversed;
        void Promise.resolve(this.deps.saveWindowChatThemeReversed(message.payload.reversed)).catch(
          (error: unknown) => {
            logger.error(
              `Failed to save window chat theme preference: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        );
        return;
      }
      if (message.type === 'ready') {
        const documentId = message.payload?.documentId;
        if (
          (documentId !== undefined && documentId !== this.webviewRenderGeneration) ||
          (this.deliveryRecoveryInProgress && documentId !== this.webviewRenderGeneration)
        ) {
          return;
        }
        const instanceId = message.payload?.instanceId;
        if (instanceId !== undefined) {
          if (this.webviewInstanceId !== undefined && instanceId !== this.webviewInstanceId) {
            // Moving between VS Code windows recreates the document from the same HTML
            // without necessarily changing the panel's visibility or rendered document ID.
            requestGeneration = ++this.webviewLoadGeneration;
            this.deps.cancelApiRequestsBeforeGeneration(requestGeneration);
            this.bridge.invalidatePendingDeliveries();
            this.webviewReady = false;
            this.readyGeneration = null;
            this.resetCommandState();
            this.deps.handleUnavailableSideEffects();
            this.registerMessageListener(webviewView, requestGeneration);
          }
          this.webviewInstanceId = instanceId;
        }
      }
      // Deferred ready handlers must still belong to this request generation after validation.
      const routedMessage: WebviewMessage =
        message.type === 'ready'
          ? { type: 'ready', payload: { documentId: requestGeneration } }
          : message;
      void this.deps.handleMessage(routedMessage);
    });
  }

  private disposeMessageListener() {
    this.starterWatch?.dispose();
    this.starterWatch = undefined;
    this.messageDisposable?.dispose();
    this.messageDisposable = undefined;
  }

  private disposeWebviewDisposables() {
    for (const disposable of this.webviewDisposables) disposable.dispose();
    this.webviewDisposables = [];
  }
}

function resolveWithin<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(fallback), timeoutMs);
    void promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      () => {
        clearTimeout(timeout);
        resolve(fallback);
      }
    );
  });
}
