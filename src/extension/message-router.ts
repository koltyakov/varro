import type { ConnectionNoticeKind, ConnectionReport } from '../shared/connection-notices';
import type { SetupAction, WebviewMessage } from '../shared/protocol';
import type { DroppedContentDirectory } from '../shared/dropped-content-policy';
import { logger } from './logger';

type ApiRequestPayload = Extract<WebviewMessage, { type: 'api/request' }>['payload'];
type ApiCancelPayload = Extract<WebviewMessage, { type: 'api/cancel' }>['payload'];
type ConfigUpdatePayload = Extract<WebviewMessage, { type: 'config/update' }>['payload'];
type CommandStatePayload = Extract<WebviewMessage, { type: 'commands/state' }>['payload'];
export type CommandHistoryState = { canNavigateBack: boolean; canNavigateForward: boolean };
type DroppedContentFile = Extract<
  WebviewMessage,
  { type: 'files/drop-content' }
>['payload']['files'][number];
type LogPayload = Extract<WebviewMessage, { type: 'log' }>['payload'];
type OpenPathPayload = Extract<WebviewMessage, { type: 'vscode/open' }>['payload'];
type OpenTextPayload = Extract<WebviewMessage, { type: 'vscode/open-text' }>['payload'];
type QueuedMessagesPayload = Extract<WebviewMessage, { type: 'queued-messages/update' }>['payload'];
type PermissionModePayload = Extract<WebviewMessage, { type: 'permission-mode/update' }>['payload'];
type PermissionModesMigrationPayload = Extract<
  WebviewMessage,
  { type: 'permission-modes/migrate' }
>['payload'];
type SessionModelPayload = Extract<WebviewMessage, { type: 'session-model/update' }>['payload'];
type SessionModelsMigrationPayload = Extract<
  WebviewMessage,
  { type: 'session-models/migrate' }
>['payload'];
type SessionPlanStatePayload = Extract<
  WebviewMessage,
  { type: 'session-plan-state/update' }
>['payload'];
type SessionUnreadStatePayload = Extract<
  WebviewMessage,
  { type: 'session-unread-state/update' }
>['payload'];
type ModelPreferencesPayload = Extract<
  WebviewMessage,
  { type: 'model-preferences/update' }
>['payload'];
type ModelPreferencesMigrationPayload = Extract<
  WebviewMessage,
  { type: 'model-preferences/migrate' }
>['payload'];
type RalphMessage = Extract<
  WebviewMessage,
  {
    type:
      | 'ralph/start'
      | 'ralph/stop'
      | 'ralph/pause'
      | 'ralph/resume'
      | 'ralph/update-model'
      | 'ralph/sync';
  }
>;

export interface MessageRouterCallbacks {
  requestDictation(
    payload: Extract<WebviewMessage, { type: 'dictation/request' }>['payload']
  ): Promise<void>;
  ready(documentId?: number): Promise<void>;
  updateCommandState(
    canAbort: boolean,
    canSwitchSessions: boolean,
    model: CommandStatePayload['model'],
    sessionId?: string | null,
    modelVisible?: boolean,
    history?: CommandHistoryState
  ): void;
  acknowledgeSessionSeen(sessionId: string): void;
  updateSessionReadState(sessionId: string, seenAt: number): Promise<void>;
  setWebviewFocus(focused: boolean): void;
  revealPermission(permissionId: string): void;
  setProviderWatchActive(active: boolean): void;
  requestContext(): void;
  selectWorkspace(
    payload: Extract<WebviewMessage, { type: 'workspace/select' }>['payload']
  ): Promise<void>;
  refreshProviders(): Promise<void>;
  providerAuthChanged(): Promise<void>;
  clearTerminalSelection(): void;
  runInTerminal(command: string, title?: string): void | Promise<void>;
  openSessionInOpenCode(sessionId: string, directory?: string): void | Promise<void>;
  openSessionInEditor(
    sessionId: string,
    title?: string,
    model?: Extract<WebviewMessage, { type: 'session/open-in-editor' }>['payload']['model'],
    rootSessionId?: string,
    directory?: string,
    inWindow?: boolean
  ): void | Promise<void>;
  openSessionInSidebar(sessionId: string, directory?: string): void | Promise<void>;
  importLegacySession(sessionId: string, directory: string): Promise<void>;
  openNewEditor(): void | Promise<void>;
  openNewWindow(): void | Promise<void>;
  editorRouteChanged(
    route: Extract<WebviewMessage, { type: 'editor/route-changed' }>['payload']['route']
  ): void;
  reportConnection(report: ConnectionReport): void;
  dismissConnectionNotice(kind: ConnectionNoticeKind): void;
  exportSession(sessionId: string, directory?: string): Promise<void>;
  generateUsageReport(includeAllTime: boolean): Promise<void>;
  generateSessionUsageReport(sessionId: string, directory?: string): Promise<void>;
  reloadWebview(): Promise<void>;
  openFolder(
    payload?: Extract<WebviewMessage, { type: 'vscode/open-folder' }>['payload']
  ): Promise<void>;
  openTransferredSession?(sessionId: string): Promise<void>;
  openSettings(query?: string): Promise<void>;
  showOutput(): void;
  openSchedules(): Promise<void>;
  updateQuotaContinuation(
    update: Extract<WebviewMessage, { type: 'quota-continuation/update' }>['payload']
  ): Promise<void>;
  setMermaidPreviewOpen(open: boolean): void | Promise<void>;
  restartServer(force: boolean): Promise<void>;
  setupServer(action: SetupAction): Promise<void>;
  checkServerRestart(checkId: number): Promise<void>;
  handleDroppedPaths(paths: string[]): Promise<void>;
  handleDroppedContent(
    files: DroppedContentFile[],
    directory?: DroppedContentDirectory
  ): Promise<void>;
  storePdf(payload: Extract<WebviewMessage, { type: 'pdfs/store' }>['payload']): Promise<void>;
  storeImage(payload: Extract<WebviewMessage, { type: 'images/store' }>['payload']): Promise<void>;
  releaseImages(
    payload: Extract<WebviewMessage, { type: 'images/release' }>['payload']
  ): Promise<void>;
  removeContextFile(path: string, sentSessionId?: string): void;
  clearContextFiles(sentSessionId?: string): void;
  notifyContextFilesChanged(): void;
  pickFiles(): Promise<void>;
  searchFiles(requestId: number, query: string, limit?: number): void;
  readContextFile(path: string): Promise<void>;
  openPath(payload: OpenPathPayload): Promise<void>;
  openText(payload: OpenTextPayload): Promise<void>;
  openExternal(url: string): Promise<void>;
  updateConfig(payload: ConfigUpdatePayload): Promise<void>;
  handleApiRequest(payload: ApiRequestPayload): Promise<void>;
  cancelApiRequest(payload: ApiCancelPayload): void;
  trackPrompt(messageID: string, pending: boolean, previousMessageID?: string): void;
  handleRalphMessage(msg: RalphMessage): void;
  handlePromptCacheMessage(
    msg: Extract<WebviewMessage, { type: 'promptCache/sync' | 'promptCache/samples' }>
  ): void;
  updateQueuedMessages(payload: QueuedMessagesPayload): Promise<void>;
  claimQueuedMessage(
    payload: Extract<WebviewMessage, { type: 'queued-messages/claim' }>['payload']
  ): void;
  releaseQueuedMessage(
    payload: Extract<WebviewMessage, { type: 'queued-messages/release' }>['payload']
  ): void;
  acknowledgeInterruptedSessions(
    payload: Extract<WebviewMessage, { type: 'recovery/interrupted-sessions-ack' }>['payload']
  ): Promise<void>;
  updatePermissionMode(payload: PermissionModePayload): Promise<void>;
  migratePermissionModes(payload: PermissionModesMigrationPayload): Promise<void>;
  updateSessionModel(payload: SessionModelPayload): Promise<void>;
  migrateSessionModels(payload: SessionModelsMigrationPayload): Promise<void>;
  updateSessionPlanState(payload: SessionPlanStatePayload): Promise<void>;
  updateSessionUnreadState(payload: SessionUnreadStatePayload): void;
  updateModelPreferences(payload: ModelPreferencesPayload): Promise<void>;
  migrateModelPreferences(payload: ModelPreferencesMigrationPayload): Promise<void>;
  updateDraftImages(
    payload: Extract<WebviewMessage, { type: 'composer/images-update' }>['payload']
  ): Promise<void>;
  handleDraftMessage(
    message: Extract<WebviewMessage, { type: 'composer/draft-select' | 'composer/draft-commit' }>
  ): void;
  log(payload: LogPayload): void;
}

export class MessageRouter {
  constructor(private readonly callbacks: MessageRouterCallbacks) {}

  async handleMessage(msg: WebviewMessage) {
    try {
      switch (msg.type) {
        case 'dictation/request':
          await this.callbacks.requestDictation(msg.payload);
          break;
        case 'ready':
          await this.handleReadyMessage(msg);
          break;
        case 'queued-messages/update':
          await this.callbacks.updateQueuedMessages(msg.payload);
          break;
        case 'queued-messages/claim':
          this.callbacks.claimQueuedMessage(msg.payload);
          break;
        case 'queued-messages/release':
          this.callbacks.releaseQueuedMessage(msg.payload);
          break;
        case 'recovery/interrupted-sessions-ack':
          await this.callbacks.acknowledgeInterruptedSessions(msg.payload);
          break;
        case 'permission-mode/update':
          await this.callbacks.updatePermissionMode(msg.payload);
          break;
        case 'permission-modes/migrate':
          await this.callbacks.migratePermissionModes(msg.payload);
          break;
        case 'session-model/update':
          await this.callbacks.updateSessionModel(msg.payload);
          break;
        case 'session-models/migrate':
          await this.callbacks.migrateSessionModels(msg.payload);
          break;
        case 'session-plan-state/update':
          await this.callbacks.updateSessionPlanState(msg.payload);
          break;
        case 'session-unread-state/update':
          this.callbacks.updateSessionUnreadState(msg.payload);
          break;
        case 'model-preferences/update':
          await this.callbacks.updateModelPreferences(msg.payload);
          break;
        case 'model-preferences/migrate':
          await this.callbacks.migrateModelPreferences(msg.payload);
          break;
        case 'composer/draft-select':
        case 'composer/draft-commit':
          this.callbacks.handleDraftMessage(msg);
          break;
        case 'composer/images-update':
          await this.callbacks.updateDraftImages(msg.payload);
          break;
        case 'commands/state':
          this.callbacks.updateCommandState(
            msg.payload.canAbort,
            msg.payload.canSwitchSessions,
            msg.payload.model,
            msg.payload.sessionId,
            msg.payload.modelVisible,
            {
              canNavigateBack: msg.payload.canNavigateBack === true,
              canNavigateForward: msg.payload.canNavigateForward === true,
            }
          );
          break;
        case 'session/seen':
          this.callbacks.acknowledgeSessionSeen(msg.payload.sessionId);
          break;
        case 'session-read-state/update':
          await this.callbacks.updateSessionReadState(msg.payload.sessionId, msg.payload.seenAt);
          break;
        case 'webview/focus':
          this.handleWebviewFocusMessage(msg);
          break;
        case 'permission/reveal':
          this.callbacks.revealPermission(msg.payload.permissionId);
          break;
        case 'providers/watch':
          this.handleProvidersWatchMessage(msg);
          break;
        case 'context/request':
          this.handleContextRequestMessage();
          break;
        case 'workspace/select':
          await this.callbacks.selectWorkspace(msg.payload);
          break;
        case 'providers/refresh':
          await this.handleProvidersRefreshMessage();
          break;
        case 'providers/auth-changed':
          await this.callbacks.providerAuthChanged();
          break;
        case 'terminal-selection/clear':
          this.handleTerminalSelectionClearMessage();
          break;
        case 'terminal/run':
          await this.handleTerminalRunMessage(msg);
          break;
        case 'session/open-in-opencode':
          await (msg.payload.directory
            ? this.callbacks.openSessionInOpenCode(msg.payload.sessionId, msg.payload.directory)
            : this.callbacks.openSessionInOpenCode(msg.payload.sessionId));
          break;
        case 'session/open-in-editor':
          if (msg.payload.inWindow) {
            await this.callbacks.openSessionInEditor(
              msg.payload.sessionId,
              msg.payload.title,
              msg.payload.model,
              msg.payload.rootSessionId,
              msg.payload.directory,
              true
            );
            break;
          }
          await (msg.payload.directory
            ? this.callbacks.openSessionInEditor(
                msg.payload.sessionId,
                msg.payload.title,
                msg.payload.model,
                msg.payload.rootSessionId,
                msg.payload.directory
              )
            : this.callbacks.openSessionInEditor(
                msg.payload.sessionId,
                msg.payload.title,
                msg.payload.model,
                msg.payload.rootSessionId
              ));
          break;
        case 'session/open-in-sidebar':
          await (msg.payload.directory
            ? this.callbacks.openSessionInSidebar(msg.payload.sessionId, msg.payload.directory)
            : this.callbacks.openSessionInSidebar(msg.payload.sessionId));
          break;
        case 'session/import-v1':
          await this.callbacks.importLegacySession(msg.payload.sessionId, msg.payload.directory);
          break;
        case 'chat/new-editor':
          await this.callbacks.openNewEditor();
          break;
        case 'chat/new-window':
          await this.callbacks.openNewWindow();
          break;
        case 'editor/route-changed':
          this.callbacks.editorRouteChanged(msg.payload.route);
          break;
        case 'connection-notices/report':
          this.callbacks.reportConnection(msg.payload);
          break;
        case 'connection-notices/dismiss':
          this.callbacks.dismissConnectionNotice(msg.payload.kind);
          break;
        case 'session/export':
          await this.handleSessionExportMessage(msg);
          break;
        case 'usage/report':
          await this.callbacks.generateUsageReport(msg.payload.includeAllTime);
          break;
        case 'usage/session-report':
          await (msg.payload.directory
            ? this.callbacks.generateSessionUsageReport(
                msg.payload.sessionId,
                msg.payload.directory
              )
            : this.callbacks.generateSessionUsageReport(msg.payload.sessionId));
          break;
        case 'webview/reload':
          await this.callbacks.reloadWebview();
          break;
        case 'vscode/open-folder':
          if (msg.payload) await this.callbacks.openFolder(msg.payload);
          else await this.callbacks.openFolder();
          break;
        case 'session/open-transferred':
          await this.callbacks.openTransferredSession?.(msg.payload.sessionId);
          break;
        case 'vscode/open-settings':
          await this.handleOpenSettingsMessage(msg);
          break;
        case 'vscode/show-output':
          this.callbacks.showOutput();
          break;
        case 'quota-continuation/update':
          await this.callbacks.updateQuotaContinuation(msg.payload);
          break;
        case 'schedules/open':
          await this.callbacks.openSchedules();
          break;
        case 'vscode/mermaid-preview':
          await this.callbacks.setMermaidPreviewOpen(msg.payload.open);
          break;
        case 'server/setup':
          await this.callbacks.setupServer(msg.payload.action);
          break;
        case 'server/restart':
          await this.callbacks.restartServer(msg.payload?.force === true);
          break;
        case 'server/restart/check':
          await this.callbacks.checkServerRestart(msg.payload.checkId);
          break;
        case 'files/drop':
          await this.handleFilesDropMessage(msg);
          break;
        case 'files/drop-content':
          await this.handleFilesDropContentMessage(msg);
          break;
        case 'pdfs/store':
          await this.callbacks.storePdf(msg.payload);
          break;
        case 'images/store':
          await this.callbacks.storeImage(msg.payload);
          break;
        case 'images/release':
          await this.callbacks.releaseImages(msg.payload);
          break;
        case 'files/remove':
          this.handleFilesRemoveMessage(msg);
          break;
        case 'files/clear':
          this.handleFilesClearMessage(msg);
          break;
        case 'files/pick':
          await this.handleFilesPickMessage();
          break;
        case 'files/search':
          this.handleFilesSearchMessage(msg);
          break;
        case 'database/attach':
          // Database search entries are supplied and resolved by the JetBrains host.
          break;
        case 'file/read':
          await this.handleFileReadMessage(msg);
          break;
        case 'vscode/open':
          await this.handleOpenMessage(msg);
          break;
        case 'vscode/open-text':
          await this.handleOpenTextMessage(msg);
          break;
        case 'vscode/open-external':
          await this.handleOpenExternalMessage(msg);
          break;
        case 'config/update':
          await this.handleConfigUpdateMessage(msg);
          break;
        case 'api/request':
          await this.handleApiRequestMessage(msg);
          break;
        case 'session/send-pending':
          this.callbacks.trackPrompt(
            msg.payload.messageID,
            msg.payload.pending,
            msg.payload.previousMessageID
          );
          break;
        case 'api/cancel':
          this.callbacks.cancelApiRequest(msg.payload);
          break;
        case 'ralph/start':
        case 'ralph/stop':
        case 'ralph/pause':
        case 'ralph/resume':
        case 'ralph/update-model':
        case 'ralph/sync':
          this.callbacks.handleRalphMessage(msg);
          break;
        case 'promptCache/sync':
        case 'promptCache/samples':
          this.callbacks.handlePromptCacheMessage(msg);
          break;
        case 'log':
          this.handleLogMessage(msg);
          break;
      }
    } catch (err) {
      logger.error(
        `handleMessage(${msg.type}) failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleReadyMessage(msg: Extract<WebviewMessage, { type: 'ready' }>) {
    await this.callbacks.ready(msg.payload?.documentId);
  }

  private handleWebviewFocusMessage(msg: Extract<WebviewMessage, { type: 'webview/focus' }>) {
    this.callbacks.setWebviewFocus(msg.payload.focused);
  }

  private handleProvidersWatchMessage(msg: Extract<WebviewMessage, { type: 'providers/watch' }>) {
    this.callbacks.setProviderWatchActive(msg.payload.active);
  }

  private handleContextRequestMessage() {
    this.callbacks.requestContext();
  }

  private async handleProvidersRefreshMessage() {
    await this.callbacks.refreshProviders();
  }

  private handleTerminalSelectionClearMessage() {
    this.callbacks.clearTerminalSelection();
  }

  private async handleTerminalRunMessage(msg: Extract<WebviewMessage, { type: 'terminal/run' }>) {
    await this.callbacks.runInTerminal(msg.payload.command, msg.payload.title);
  }

  private async handleSessionExportMessage(
    msg: Extract<WebviewMessage, { type: 'session/export' }>
  ) {
    await (msg.payload.directory
      ? this.callbacks.exportSession(msg.payload.sessionId, msg.payload.directory)
      : this.callbacks.exportSession(msg.payload.sessionId));
  }

  private async handleOpenSettingsMessage(
    msg: Extract<WebviewMessage, { type: 'vscode/open-settings' }>
  ) {
    await this.callbacks.openSettings(msg.payload.query);
  }

  private async handleFilesDropMessage(msg: Extract<WebviewMessage, { type: 'files/drop' }>) {
    await this.callbacks.handleDroppedPaths(msg.payload.paths);
  }

  private async handleFilesDropContentMessage(
    msg: Extract<WebviewMessage, { type: 'files/drop-content' }>
  ) {
    if (msg.payload.directory) {
      await this.callbacks.handleDroppedContent(msg.payload.files, msg.payload.directory);
    } else {
      await this.callbacks.handleDroppedContent(msg.payload.files);
    }
  }

  private handleFilesRemoveMessage(msg: Extract<WebviewMessage, { type: 'files/remove' }>) {
    this.callbacks.removeContextFile(msg.payload.path, msg.payload.sentSessionId);
  }

  private handleFilesClearMessage(msg: Extract<WebviewMessage, { type: 'files/clear' }>) {
    this.callbacks.clearContextFiles(msg.payload?.sentSessionId);
    this.callbacks.notifyContextFilesChanged();
  }

  private async handleFilesPickMessage() {
    await this.callbacks.pickFiles();
  }

  private handleFilesSearchMessage(msg: Extract<WebviewMessage, { type: 'files/search' }>) {
    this.callbacks.searchFiles(msg.payload.requestId, msg.payload.query, msg.payload.limit);
  }

  private async handleFileReadMessage(msg: Extract<WebviewMessage, { type: 'file/read' }>) {
    await this.callbacks.readContextFile(msg.payload.path);
  }

  private async handleOpenMessage(msg: Extract<WebviewMessage, { type: 'vscode/open' }>) {
    await this.callbacks.openPath(msg.payload);
  }

  private async handleOpenTextMessage(msg: Extract<WebviewMessage, { type: 'vscode/open-text' }>) {
    await this.callbacks.openText(msg.payload);
  }

  private async handleOpenExternalMessage(
    msg: Extract<WebviewMessage, { type: 'vscode/open-external' }>
  ) {
    await this.callbacks.openExternal(msg.payload.url);
  }

  private async handleConfigUpdateMessage(msg: Extract<WebviewMessage, { type: 'config/update' }>) {
    await this.callbacks.updateConfig(msg.payload);
  }

  private async handleApiRequestMessage(msg: Extract<WebviewMessage, { type: 'api/request' }>) {
    await this.callbacks.handleApiRequest(msg.payload);
  }

  private handleLogMessage(msg: Extract<WebviewMessage, { type: 'log' }>) {
    this.callbacks.log(msg.payload);
  }
}
