import { storePath } from '@solidjs/signals';

import { flush } from 'solid-js';
import { clearRemoteImagePreviews } from '../lib/remote-image-previews';
import { syncWindowChatTheme } from '../lib/window-chat-theme';
import type {
  EditorTabsState,
  ExtensionMessage,
  WebviewThemeKind,
  WorkspaceFolderContext,
} from '../../shared/protocol';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../../shared/workspace-path';
import { mergeContextFile } from '../../shared/context-files';
import { attachmentDraftKey, draftFilesKey } from '../lib/input-draft-persistence';
import { readWebviewInstanceContext } from '../lib/state-stored-values';
import { appStore } from '../lib/stores/app-store';
import { composerStore } from '../lib/stores/composer-store';
import { permissionsStore } from '../lib/stores/permissions-store';
import { ralphStore } from '../lib/stores/ralph-store';
import { acknowledgeVisibleChat, sessionStore } from '../lib/stores/session-store';
import { uiStore } from '../lib/stores/ui-store';
import { postMessage } from '../lib/bridge';
import { handleWorkspaceSelectionFailure } from '../lib/workspace-selection';
import { applyChatFontConfig } from '../lib/chat-font-config';
import { getWorkspaceStatusEventSummary } from '../lib/client';
import { isString } from '../lib/runtime-values';
import { STORAGE_KEYS, writeStored } from '../lib/state-storage';
import { isViewAttended, setHostAttention } from '../lib/view-attention';
import {
  applyModelPreferencesSnapshot,
  applySessionSelectedAgentUpdate,
  applySessionPlanStateUpdate,
  applySessionReadState,
  applySessionPermissionModesSnapshot,
  applySessionSelectedModelsSnapshot,
  syncSessionMarkersForWorkspace,
  setProviderLimit,
} from '../lib/state';
import {
  applyQueuedMessageClaimResult,
  applyQueuedMessagesSnapshot,
} from '../lib/state-queued-messages';
import { normalizeProjectPath } from './session/session-lifecycle';
import { reconcileStoreField } from '../lib/store-reconcile';

// A host reply can arrive after another selection, especially when restoring
// pasted images. Keep it with the draft that requested it.
function applyInactiveDraftUpdate(msg: ExtensionMessage) {
  if (
    msg.type !== 'composer/images-sync' &&
    msg.type !== 'terminal-selection/update' &&
    msg.type !== 'files/dropped' &&
    msg.type !== 'files/removed'
  )
    return false;
  if (!msg.draftKey && !readWebviewInstanceContext()) return false;
  const app = appStore.defaultAppState;
  if ((msg.draftKey ?? null) === attachmentDraftKey(app.currentDraftKey())) return false;
  const key = msg.draftKey ?? null;
  const tray = app.parkedDraft(key);
  if (!tray) return true;
  if (msg.type === 'composer/images-sync') {
    tray.clipboardImages = msg.payload.images;
  } else if (msg.type === 'terminal-selection/update') {
    tray.terminalSelection = msg.payload;
  } else {
    if (msg.type === 'files/dropped') {
      for (const file of msg.payload) {
        const index = tray.droppedFiles.findIndex((current) =>
          isSameWorkspacePath(current.path, file.path)
        );
        if (index === -1) tray.droppedFiles.push(file);
        else tray.droppedFiles[index] = mergeContextFile(tray.droppedFiles[index], file);
      }
    } else {
      tray.droppedFiles = tray.droppedFiles.filter(
        (file) => !isSameWorkspacePath(file.path, msg.payload.path)
      );
    }
    writeStored(draftFilesKey(key), tray.droppedFiles.length ? tray.droppedFiles : null);
  }
  return true;
}

export function createMountBridgeOperations(deps: {
  ensureConnectionInitialized(): void;
  reloadSessionCatalog?(): Promise<void>;
  getServerState(): Extract<ExtensionMessage, { type: 'server/status' }>['payload']['state'];
  invalidateConnection(): void;
  getCurrentWorkspacePath(): string | null | undefined;
  setCurrentWorkspacePath(path: string | null): void;
  resetWorkspaceForChange(options?: {
    workspaceMembershipChanged?: boolean;
    nextWorkspacePath?: string | null;
    executionDirectoryChanged?: boolean;
  }): void;
  reloadWorkspaceAfterChange(wasInitialized: boolean): void;
  isInitialized(): boolean;
  createSession(prefill?: string): void;
  openSession?(sessionId: string, directory?: string, preserveTranscript?: boolean): void;
  abortSession(): void;
  refreshMcps(): void;
  refreshLsps?(): void;
  refreshProviders(): void;
  revalidateProviderAuth?(): void;
  applyTheme(theme: WebviewThemeKind): void;
  setPermissionAutomation?(owner: boolean, lease: number): void;
  permissionModesSynced?(): void;
  revealPermission?(permissionId: string): void;
  viewShown?(): void;
  queueInterruptedSessionRecovery?(claimId: number, sessionIds: string[]): void;
}) {
  let visibleEditorSessionIds = appStore.state.editorSessionIds;
  const handleExtensionMessage = (msg: ExtensionMessage) => {
    if (applyInactiveDraftUpdate(msg)) return;
    handleExtensionMessageWithDependencies(
      {
        ...deps,
        setServerStatus: (payload) =>
          // storePath would merge, leaving an earlier status's optional fields behind.
          appStore.setState((draft) => {
            draft.serverStatus = payload;
          }),
        setServerReconnecting: (reconnecting) =>
          appStore.setState(storePath('serverReconnecting', reconnecting)),
        setRestartBlocked: (payload) => {
          if (payload?.checkId !== undefined && appStore.state.restartBlocked === null) return;
          appStore.setState(storePath('restartBlocked', payload));
        },
        clearError: () => uiStore.setError(null),
        sessionTransferred: ({ sessionId, directory, available }) => {
          appStore.setState((draft) => {
            const session = draft.sessions.find((entry) => entry.id === sessionId);
            if (session) {
              const directoryChanged = !isSameWorkspacePath(session.directory, directory);
              session.transfer = {
                originDirectory: session.transfer?.originDirectory ?? session.directory,
                available,
              };
              if (directoryChanged) delete session.isGitWorktree;
              session.directory = directory;
            }
            if (available) delete draft.transferredSessions[sessionId];
            else draft.transferredSessions[sessionId] = directory;
          });
          // Commit the move before reopening: selection reads the session's folder and availability.
          flush();
          void deps.reloadSessionCatalog?.();
          if (appStore.state.activeSessionId !== sessionId) return;
          // Refresh in place without clearing the transcript or draft.
          uiStore.setError(null);
          deps.openSession?.(sessionId, directory, true);
        },
        clearProvidersState: () => {
          appStore.setState(storePath('providersLoaded', false));
          appStore.setState((draft) => reconcileStoreField(draft, 'providerLimits', {}));
        },
        setTheme: (payload) => {
          const theme = syncWindowChatTheme(payload);
          uiStore.setTheme(theme);
          deps.applyTheme(theme);
        },
        setConfig: (payload) => {
          applyChatFontConfig(payload);
          const { dataset } = document.documentElement;
          if (payload.chatMaxWidth && dataset.chatMaxWidth !== payload.chatMaxWidth) {
            dataset.chatMaxWidth = payload.chatMaxWidth;
          }
          if (payload.composerMaxWidth && dataset.composerMaxWidth !== payload.composerMaxWidth) {
            dataset.composerMaxWidth = payload.composerMaxWidth;
          }
          if (payload.autoAttachProblems !== undefined) {
            appStore.setState(storePath('autoAttachProblems', payload.autoAttachProblems));
          }
          if (payload.autoAttachActiveFile !== undefined) {
            appStore.setState(storePath('autoAttachActiveFile', payload.autoAttachActiveFile));
          }
          if (payload.showFileDiffs !== undefined) {
            uiStore.setShowFileDiffs(payload.showFileDiffs);
          }
          if (payload.expandThinking !== undefined) {
            uiStore.setExpandThinking(payload.expandThinking);
          }
          if (payload.groupActiveEdits !== undefined) {
            uiStore.setGroupActiveEdits(payload.groupActiveEdits);
          }
          if (payload.answerScrollGestures !== undefined) {
            appStore.setState(storePath('answerScrollGestures', payload.answerScrollGestures));
          }
          if (payload.autoHideScrollbar !== undefined) {
            appStore.setState(storePath('autoHideScrollbar', payload.autoHideScrollbar));
          }
          if (payload.showChangedFiles !== undefined) {
            uiStore.setShowChangedFiles(payload.showChangedFiles);
          }
          if (payload.showAutoApproveDots !== undefined) {
            appStore.setState(storePath('showAutoApproveDots', payload.showAutoApproveDots));
          }
          if (payload.busySendMode !== undefined) {
            appStore.setState(storePath('busySendMode', payload.busySendMode));
          }
          if (payload.draftScope !== undefined) {
            appStore.setState(storePath('draftScope', payload.draftScope));
          }
          if (payload.defaultOpenMode !== undefined) {
            appStore.setState(storePath('defaultOpenMode', payload.defaultOpenMode));
          }
          if (payload.remoteImages !== undefined) {
            if (payload.remoteImages === 'off') clearRemoteImagePreviews();
            appStore.setState(storePath('remoteImages', payload.remoteImages));
          }
          if (payload.promptCompletionModel !== undefined) {
            appStore.setState(storePath('promptCompletionModel', payload.promptCompletionModel));
          }
          if (payload.followupsEnabled !== undefined) {
            appStore.setState(storePath('followupsEnabled', payload.followupsEnabled));
          }
          if (payload.shellTitlesEnabled !== undefined) {
            appStore.setState(storePath('shellTitlesEnabled', payload.shellTitlesEnabled));
          }
          if (payload.followupModel !== undefined) {
            appStore.setState(storePath('followupModel', payload.followupModel));
          }
          if (payload.debugShowQuotaWarning !== undefined) {
            appStore.setState(storePath('debugShowQuotaWarning', payload.debugShowQuotaWarning));
          }
          if (payload.debugResetWarningDays !== undefined) {
            appStore.setState(storePath('debugResetWarningDays', payload.debugResetWarningDays));
          }
          if (payload.promptCacheWarningTokens !== undefined) {
            appStore.setState(
              storePath('promptCacheWarningTokens', payload.promptCacheWarningTokens)
            );
          }
          uiStore.setDesktopSessionPaneSide(payload.desktopSessionPaneSide);
          permissionsStore.setDefaultPermissionModePreference(payload.defaultPermissionMode);
        },
        getPreviousActiveFilePath: () => appStore.state.editorContext.activeFile?.path ?? null,
        getCurrentWorkspaceFolders: () => appStore.state.editorContext.workspaceFolders ?? [],
        persistWorkspacePath: (path) => writeStored(STORAGE_KEYS.workspacePath, path),
        setEditorContext: composerStore.setEditorContext,
        workspaceSelectionFailed: handleWorkspaceSelectionFailure,
        acknowledgeWorkspaceSelection: (path) => {
          if (isSameWorkspacePath(path, appStore.state.pendingWorkspaceSelectionPath)) {
            // Keep the request ID: persisting the host selection can fail after the endpoint switches.
            appStore.setState(storePath('pendingWorkspaceSelectionPath', null));
          }
        },
        rememberCurrentDocumentNavigation: composerStore.rememberCurrentDocumentNavigation,
        syncWorkspaceState: (path) => {
          sessionStore.syncWorkspaceState(path);
          composerStore.syncCurrentDocumentForWorkspace(path);
          syncSessionMarkersForWorkspace(
            path,
            (appStore.state.editorContext.workspaceFolders ?? []).map((folder) => folder.path)
          );
        },
        setTerminalSelection: composerStore.setTerminalSelection,
        syncClipboardImages: composerStore.syncClipboardImages,
        addContextFiles: composerStore.addContextFiles,
        removeContextFile: composerStore.removeContextFile,
        requestComposerFocus: uiStore.requestComposerFocus,
        requestOpenAttentionSessions: uiStore.requestOpenAttentionSessions,
        requestOpenCompletedSessions: uiStore.requestOpenCompletedSessions,
        requestSessionSearchFocus: uiStore.requestSessionSearchFocus,
        setProviderRefreshPending: (pending) =>
          appStore.setState(storePath('providerRefreshPending', pending)),
        openExternal: (url) => postMessage({ type: 'vscode/open-external', payload: { url } }),
        setWorkspaceStatusSummary: (summary) =>
          appStore.setState(storePath('workspaceStatusSummary', summary)),
        setWorkspaceStatuses: (entries) =>
          appStore.setState(storePath('workspaceStatuses', entries)),
        setEditorTabsState: ({ open, sessionIds, openSessionIds, activeSessionId }) => {
          const active = activeSessionId ?? null;
          const focusChanged = appStore.state.activeEditorSessionId !== active;
          const visibilityChanged =
            sessionIds.length !== visibleEditorSessionIds.length ||
            sessionIds.some((id, index) => id !== visibleEditorSessionIds[index]);
          // A focus switch between visible splits must not acknowledge either conversation.
          // The host republishes this during a turn, so a visible tab alone does not mean it was read.
          if (isViewAttended() && (!focusChanged || visibilityChanged)) {
            const seenSessionIds = new Set([...visibleEditorSessionIds, ...sessionIds]);
            for (const rootSessionId of seenSessionIds) {
              for (const sessionId of sessionStore.getSessionTreeIds(rootSessionId)) {
                sessionStore.markSessionSeen(sessionId);
              }
            }
          }
          visibleEditorSessionIds = sessionIds;
          appStore.setState((draft) => {
            draft.editorTabsOpen = open;
            draft.activeEditorSessionId = active;
            if (visibilityChanged) draft.editorSessionIds = sessionIds;
            reconcileStoreField(draft, 'openEditorSessionIds', openSessionIds);
          });
        },
        setSiblingWorkspaceAlerts: (alerts) =>
          appStore.setState(storePath('siblingWorkspaceAlerts', alerts)),
        setConnectionNotices: (notices) =>
          appStore.setState(storePath('connectionNotices', notices)),
        setSchedulesSummary: (summary) => appStore.setState(storePath('schedulesSummary', summary)),
        setQuotaContinuations: (entries) =>
          appStore.setState(storePath('quotaContinuations', entries)),
      },
      msg
    );
  };

  return { handleExtensionMessage };
}

export function handleExtensionMessageWithDependencies(
  deps: {
    setServerStatus(payload: Extract<ExtensionMessage, { type: 'server/status' }>['payload']): void;
    setServerReconnecting?(reconnecting: boolean): void;
    setRestartBlocked?(
      payload: Extract<ExtensionMessage, { type: 'server/restart-blocked' }>['payload'] | null
    ): void;
    clearError(): void;
    ensureConnectionInitialized(): void;
    reloadSessionCatalog?(): Promise<void>;
    getServerState(): Extract<ExtensionMessage, { type: 'server/status' }>['payload']['state'];
    invalidateConnection(): void;
    clearProvidersState(): void;
    setTheme(payload: Extract<ExtensionMessage, { type: 'theme/update' }>['payload']): void;
    setConfig(payload: Extract<ExtensionMessage, { type: 'config/update' }>['payload']): void;
    getPreviousActiveFilePath(): string | null;
    getCurrentWorkspacePath(): string | null | undefined;
    setCurrentWorkspacePath(path: string | null): void;
    persistWorkspacePath?(path: string | null): void;
    setEditorContext(
      payload: Extract<ExtensionMessage, { type: 'context/update' }>['payload']
    ): void;
    acknowledgeWorkspaceSelection?(path: string | null): void;
    workspaceSelectionFailed?(
      payload: Extract<ExtensionMessage, { type: 'workspace/select-failed' }>['payload']
    ): void;
    rememberCurrentDocumentNavigation(previousPath: string | null, nextPath: string | null): void;
    syncWorkspaceState(path: string | null): void;
    getCurrentWorkspaceFolders?(): readonly WorkspaceFolderContext[];
    resetWorkspaceForChange(options?: {
      workspaceMembershipChanged?: boolean;
      nextWorkspacePath?: string | null;
      executionDirectoryChanged?: boolean;
    }): void;
    reloadWorkspaceAfterChange(wasInitialized: boolean): void;
    isInitialized(): boolean;
    setTerminalSelection(
      payload: Extract<ExtensionMessage, { type: 'terminal-selection/update' }>['payload']
    ): void;
    syncClipboardImages?(
      images: Extract<ExtensionMessage, { type: 'composer/images-sync' }>['payload']['images']
    ): void;
    addContextFiles(payload: Extract<ExtensionMessage, { type: 'files/dropped' }>['payload']): void;
    removeContextFile(path: string): void;
    createSession(prefill?: string): void;
    openSession?(sessionId: string, directory?: string): void;
    sessionTransferred?(
      payload: Extract<ExtensionMessage, { type: 'session/transferred' }>['payload']
    ): void;
    requestComposerFocus(): void;
    requestOpenAttentionSessions(): void;
    requestOpenCompletedSessions(): void;
    requestSessionSearchFocus?(): void;
    abortSession(): void;
    refreshMcps(): void;
    refreshLsps?(): void;
    refreshProviders(): void;
    setProviderRefreshPending?(pending: boolean): void;
    revalidateProviderAuth?(): void;
    openExternal?(url: string): void;
    setWorkspaceStatusSummary(summary: ReturnType<typeof getWorkspaceStatusEventSummary>): void;
    setWorkspaceStatuses(
      payload: {
        workspaceID: string;
        status: 'connected' | 'connecting' | 'disconnected' | 'error';
      }[]
    ): void;
    setEditorTabsState?(tabs: EditorTabsState): void;
    setSiblingWorkspaceAlerts?(
      alerts: Extract<ExtensionMessage, { type: 'sibling-workspace-alerts/update' }>['payload']
    ): void;
    setConnectionNotices?(
      notices: Extract<ExtensionMessage, { type: 'connection-notices/update' }>['payload']
    ): void;
    setPermissionAutomation?(owner: boolean, lease: number): void;
    setSchedulesSummary?(
      summary: Extract<ExtensionMessage, { type: 'schedules/summary' }>['payload']
    ): void;
    setQuotaContinuations?(
      entries: Extract<ExtensionMessage, { type: 'quota-continuations/sync' }>['payload']
    ): void;
    permissionModesSynced?(): void;
    revealPermission?(permissionId: string): void;
    viewShown?(): void;
    queueInterruptedSessionRecovery?(claimId: number, sessionIds: string[]): void;
  },
  msg: ExtensionMessage
) {
  switch (msg.type) {
    case 'server/status': {
      const previousServerState = deps.getServerState();
      if (previousServerState === 'running' && msg.payload.state === 'starting') {
        deps.setServerReconnecting?.(true);
      } else if (msg.payload.state === 'stopped' || msg.payload.state === 'error') {
        deps.setServerReconnecting?.(false);
      }
      deps.setServerStatus(msg.payload);
      if (msg.payload.state === 'starting' || msg.payload.state === 'running') {
        deps.setRestartBlocked?.(null);
      }
      if (msg.payload.state === 'running') {
        deps.ensureConnectionInitialized();
        // OpenCode's own warming config, which pauses learning, is read from a running server.
        if (previousServerState !== 'running') postMessage({ type: 'promptCache/sync' });
      } else {
        if (previousServerState === 'running') deps.invalidateConnection();
        deps.clearProvidersState();
        deps.clearError();
      }
      break;
    }
    case 'server/restart-blocked':
      deps.setRestartBlocked?.(msg.payload);
      break;
    case 'theme/update':
      deps.setTheme(msg.payload);
      break;
    case 'config/update':
      deps.setConfig(msg.payload);
      break;
    case 'session/catalog-invalidated':
      void deps.reloadSessionCatalog?.();
      break;
    case 'session/transferred':
      deps.sessionTransferred?.(msg.payload);
      break;
    case 'workspace/select-failed':
      deps.workspaceSelectionFailed?.(msg.payload);
      break;
    case 'context/update': {
      const previousActiveFilePath = deps.getPreviousActiveFilePath();
      const previousWorkspaceFolders = deps.getCurrentWorkspaceFolders?.() ?? [];
      const nextWorkspacePath = normalizeProjectPath(msg.payload.workspacePath);
      const previousWorkspacePath = deps.getCurrentWorkspacePath();
      const initialWorkspaceContext = previousWorkspacePath === undefined;
      const workspaceChanged =
        !initialWorkspaceContext &&
        nextWorkspacePath !== previousWorkspacePath &&
        !isSameWorkspacePath(nextWorkspacePath, previousWorkspacePath);
      const workspaceMembershipChanged = !haveSameWorkspaceRoots(
        previousWorkspaceFolders,
        msg.payload.workspaceFolders ?? []
      );
      deps.setCurrentWorkspacePath(nextWorkspacePath);
      deps.persistWorkspacePath?.(nextWorkspacePath);
      deps.setEditorContext(msg.payload);
      deps.acknowledgeWorkspaceSelection?.(nextWorkspacePath);
      if (initialWorkspaceContext || workspaceChanged || workspaceMembershipChanged) {
        deps.syncWorkspaceState(nextWorkspacePath);
      }
      deps.rememberCurrentDocumentNavigation(
        previousActiveFilePath,
        msg.payload.activeFile?.path ?? null
      );
      if (workspaceChanged || (!initialWorkspaceContext && workspaceMembershipChanged)) {
        const wasInitialized = deps.isInitialized();
        deps.resetWorkspaceForChange({
          workspaceMembershipChanged,
          nextWorkspacePath,
          executionDirectoryChanged: workspaceChanged,
        });
        deps.reloadWorkspaceAfterChange(wasInitialized);
      }
      break;
    }
    case 'terminal-selection/update':
      deps.setTerminalSelection(msg.payload);
      break;
    case 'composer/images-sync':
      deps.syncClipboardImages?.(msg.payload.images);
      break;
    case 'files/dropped':
      deps.addContextFiles(msg.payload);
      break;
    case 'files/removed':
      deps.removeContextFile(msg.payload.path);
      break;
    case 'command/new-session':
      deps.createSession(msg.payload?.prefill);
      break;
    case 'command/open-session':
      deps.openSession?.(msg.payload.sessionId, msg.payload.directory);
      break;
    case 'command/focus-input':
      deps.requestComposerFocus();
      break;
    case 'command/open-attention-sessions':
      deps.requestOpenAttentionSessions();
      break;
    case 'command/open-completed-sessions':
      deps.requestOpenCompletedSessions();
      break;
    case 'command/search-sessions':
      deps.requestSessionSearchFocus?.();
      break;
    case 'command/abort':
      deps.abortSession();
      break;
    case 'server/event':
      if (
        msg.payload.type === 'workspace.ready' ||
        msg.payload.type === 'workspace.failed' ||
        msg.payload.type === 'workspace.status'
      ) {
        const summary = getWorkspaceStatusEventSummary();
        deps.setWorkspaceStatusSummary(summary);
        deps.setWorkspaceStatuses(summary.entries);
      }
      if (
        msg.payload.type === 'mcp.tools.changed' ||
        msg.payload.type === 'mcp.browser.open.failed'
      ) {
        deps.refreshMcps();
      }
      if (msg.payload.type === 'lsp.updated') {
        deps.refreshLsps?.();
      }
      if (msg.payload.type === 'mcp.browser.open.failed' && isString(msg.payload.properties?.url)) {
        deps.openExternal?.(msg.payload.properties.url);
      }
      if (
        msg.payload.type === 'catalog.updated' ||
        msg.payload.type === 'models-dev.refreshed' ||
        msg.payload.type === 'plugin.added' ||
        msg.payload.type === 'integration.updated' ||
        msg.payload.type === 'integration.connection.updated'
      ) {
        deps.refreshProviders();
      }
      if (
        msg.payload.type === 'integration.updated' ||
        msg.payload.type === 'integration.connection.updated'
      ) {
        deps.revalidateProviderAuth?.();
      }
      break;
    case 'provider-limit/updated':
      if (
        msg.payload.directory === null
          ? deps.getCurrentWorkspacePath() === null
          : isSameWorkspacePath(msg.payload.directory, deps.getCurrentWorkspacePath())
      ) {
        const status = msg.payload.status;
        setProviderLimit(status.providerID, status.modelID, status);
      }
      break;
    case 'providers/refresh':
      deps.refreshProviders();
      if (msg.payload?.revalidateAuth) deps.revalidateProviderAuth?.();
      break;
    case 'providers/status':
      deps.setProviderRefreshPending?.(msg.payload.pending);
      break;
    case 'pinned-sessions/sync':
      appStore.applyPinnedSessionsSync(msg.payload.sessionIds);
      break;
    case 'todo-sessions/sync':
      appStore.setState(storePath('todoSessionIds', [...msg.payload.sessionIds]));
      break;
    case 'queued-messages/sync':
      applyQueuedMessagesSnapshot(msg.payload.messages, msg.payload.mutationId);
      break;
    case 'queued-messages/claim-result':
      applyQueuedMessageClaimResult(msg.payload);
      break;
    case 'permission-modes/sync':
      applySessionPermissionModesSnapshot(
        msg.payload.modes,
        msg.payload.recoveringSessionIds ?? []
      );
      deps.permissionModesSynced?.();
      break;
    case 'session-models/sync':
      applySessionSelectedModelsSnapshot(msg.payload.models, msg.payload.acknowledgement);
      break;
    case 'session-read-state/sync':
      applySessionReadState(msg.payload.state);
      break;
    case 'view-attention/update':
      setHostAttention(msg.payload);
      acknowledgeVisibleChat();
      break;
    case 'view/shown':
      deps.viewShown?.();
      break;
    case 'session-plan-state/sync':
      for (const [sessionId, skippedAt] of Object.entries(msg.payload.state)) {
        applySessionPlanStateUpdate(sessionId, skippedAt);
      }
      for (const [sessionId, agent] of Object.entries(msg.payload.agents)) {
        applySessionSelectedAgentUpdate(sessionId, agent);
      }
      break;
    case 'session-plan-state/update':
      if (msg.payload.skippedAt !== undefined) {
        applySessionPlanStateUpdate(msg.payload.sessionId, msg.payload.skippedAt);
      }
      if (msg.payload.agent !== undefined || msg.payload.selectionId !== undefined) {
        applySessionSelectedAgentUpdate(
          msg.payload.sessionId,
          msg.payload.agent,
          msg.payload.selectionId
        );
      }
      break;
    case 'model-preferences/sync':
      applyModelPreferencesSnapshot(msg.payload);
      break;
    case 'editor-tabs/state':
      deps.setEditorTabsState?.(msg.payload);
      break;
    case 'connection-notices/update':
      deps.setConnectionNotices?.(msg.payload);
      break;
    case 'sibling-workspace-alerts/update':
      deps.setSiblingWorkspaceAlerts?.(msg.payload);
      break;
    case 'quota-continuations/sync':
      deps.setQuotaContinuations?.(msg.payload);
      break;
    case 'schedules/summary':
      deps.setSchedulesSummary?.(msg.payload);
      break;
    case 'permission-automation/update':
      deps.setPermissionAutomation?.(msg.payload.owner, msg.payload.lease);
      break;
    case 'permission/actionable':
      deps.revealPermission?.(msg.payload.permissionId);
      break;
    case 'recovery/interrupted-sessions':
      deps.queueInterruptedSessionRecovery?.(msg.payload.claimId, msg.payload.sessionIds);
      break;
    case 'ralph/state':
      ralphStore.applyHostState(msg.payload.runs, msg.payload.activeIds);
      break;
    case 'promptCache/learned':
      appStore.setState(storePath('promptCacheLearned', msg.payload.learned));
      break;
  }
}

function workspaceRootIdentities(folders: readonly WorkspaceFolderContext[]) {
  return new Set(
    folders
      .map((folder) => normalizeWorkspaceIdentity(folder.path))
      .filter((identity): identity is string => identity !== null)
  );
}

function haveSameWorkspaceRoots(
  left: readonly WorkspaceFolderContext[],
  right: readonly WorkspaceFolderContext[]
) {
  const leftIdentities = workspaceRootIdentities(left);
  const rightIdentities = workspaceRootIdentities(right);
  return (
    leftIdentities.size === rightIdentities.size &&
    [...leftIdentities].every((identity) => rightIdentities.has(identity))
  );
}

export function postFocusStateWithDependencies(deps: {
  sendMessage(message: { type: 'webview/focus'; payload: { focused: boolean } }): void;
  isVisible(): boolean;
  hasFocus(): boolean;
}) {
  deps.sendMessage({
    type: 'webview/focus',
    payload: { focused: deps.isVisible() && deps.hasFocus() },
  });
}

/** Clicking between the editor and the chat must not reload every catalog each time. */
const RETURN_REFRESH_INTERVAL_MS = 10_000;

export function registerFocusStateTracking(deps: {
  setDocumentVisible(visible: boolean): void;
  postFocusState(): void;
  isLoading(): boolean;
  getActiveSessionId(): string | null;
  recheckSessionStatus(sessionId: string): void;
  syncSessionMessages(sessionId: string): void;
  refreshProviders(): void;
}) {
  let refreshedAt = Number.NEGATIVE_INFINITY;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshOnReturn = () => {
    refreshedAt = Date.now();
    deps.refreshProviders();
  };
  // A return soon after another refreshes at the end of the interval, so no change is missed.
  const handleReturn = () => {
    if (refreshTimer !== undefined) return;
    const wait = refreshedAt + RETURN_REFRESH_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      refreshOnReturn();
      return;
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      // Showing the page again is another return.
      if (document.visibilityState === 'visible') refreshOnReturn();
    }, wait);
  };
  const handleVisibilityChange = () => {
    const visible = document.visibilityState === 'visible';
    deps.setDocumentVisible(visible);
    deps.postFocusState();
    if (visible) handleReturn();

    const sessionId = deps.getActiveSessionId();
    if (visible && sessionId) {
      if (deps.isLoading()) deps.recheckSessionStatus(sessionId);
      deps.syncSessionMessages(sessionId);
    }
  };

  const handleFocus = () => {
    deps.postFocusState();
    handleReturn();
  };
  const handleBlur = () => deps.postFocusState();

  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('focus', handleFocus);
  window.addEventListener('blur', handleBlur);

  return () => {
    clearTimeout(refreshTimer);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('blur', handleBlur);
  };
}
