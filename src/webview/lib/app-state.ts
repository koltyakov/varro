import { storePath } from '@solidjs/signals';
import {
  createSignal,
  untrack,
  createStore,
  reconcile,
  snapshot,
  type Accessor,
  type Setter,
  type StoreSetter,
  type Store,
} from 'solid-js';

import type {
  Session,
  Permission,
  QuestionRequest,
  NormalizedTodo,
  SessionStatus,
  FileDiff,
  Agent,
  Command,
  Provider,
  MessageEntry,
} from '../types';
import type {
  AttachedDiagnostics,
  ClipboardImage,
  NativePdfAttachment,
  ModelVariantSelections,
  QueuedMessage,
  SelectedModel,
  SessionSelectedAgents,
  SessionSelectedMcps,
  SessionSelectedModels,
} from './app-state-types';
import type {
  AutoApproveActivity,
  SchedulesSummary,
  QuotaContinuation,
  BusySendMode,
  DraftScope,
  DesktopSessionPaneSide,
  EditorContext,
  InlineProblemAttachment,
  DroppedFile,
  LspStatus,
  McpDefaults,
  McpStatus,
  PermissionMode,
  ProviderLimitStatus,
  RecycleBinEntry,
  RestartBlockedState,
  SessionLookup,
  ServerStatus,
  SiblingWorkspaceAlert,
  WebviewThemeKind,
  WorkspaceStatusEventSummary,
} from '../../shared/protocol';
import { isPermissionMode } from '../../shared/protocol';
import type { ConnectionNotices } from '../../shared/connection-notices';
import type { LearnedPromptCacheLifetimes } from '../../shared/prompt-cache-lifetime';
import { DEFAULT_PROMPT_CACHE_WARNING_TOKENS } from '../../shared/provider-limit-config';
import { parseRemoteImageMode } from '../../shared/remote-images';
import type { RemoteImageMode } from '../../shared/remote-images';
import { isInlineProblem } from './editor-problems';
import { mergeContextFile } from '../../shared/context-files';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../../shared/workspace-path';
import type {
  ProviderAuthMethodsByProvider,
  WorkspaceStatusEntry,
} from '../../shared/opencode-types';
import type { UsageLimitNotice } from './usage-limit';
import {
  resetAttachmentOrderState,
  seedClipboardImageAttachmentSequences,
  seedContextFileAttachmentSequences,
  seedNativePdfAttachmentSequences,
} from './attachment-order';
import { postMessage } from './bridge';
import { createMessageIndex } from './message-index';
import {
  adoptSessionInputDraft,
  attachmentDraftKey,
  composerDraftKey,
  draftFilesKey,
  draftProblemsKey,
  inputDraftKey,
  parkDraftMarkers,
  readInputDraft,
  restoreDraftText,
  writeInputDraft,
} from './input-draft-persistence';
import { moveSendingDrafts } from './sending-drafts';
import { asRecord, isFunction, isString } from './runtime-values';

import {
  activePermissionReconciliations,
  finishPermissionReconciliation,
  normalizeInitialPermissions,
  normalizeInitialQuestions,
} from './permission-grouping';
import {
  getSessionMarkerWorkspaceScope,
  readInitialSessionMarkerScope,
} from './state-session-markers';
import { createSessionTreeIndex } from './session-tree-index';
import { STORAGE_KEYS, readStored, writeStored } from './state-storage';
import {
  readDesktopSessionPaneSide,
  readInitialWebviewState,
  readShowThinking,
  readStoredBooleanRecord,
  normalizeStoredClipboardImage,
  readStoredDroppedFiles,
  queuedEditKey,
  readStoredQueuedMessageEdit,
  readStoredQueuedMessages,
  readStoredNullableStringRecord,
  readStoredSelectedModel,
  readStoredSelectedModelForWorkspace,
  readStoredSelectedModels,
  readStoredStringArray,
  readStoredStringArrayRecord,
  readStoredStringRecord,
  resolveInitialDraftMode,
} from './state-stored-values';
import { createStreamingDeltaQueue, flushPendingStreamingDeltasFor } from './streaming-deltas';

function isWebviewThemeKind<T>(value: T): value is T & WebviewThemeKind {
  return (
    isString(value) &&
    (value === 'light' ||
      value === 'dark' ||
      value === 'high-contrast' ||
      value === 'high-contrast-light')
  );
}

export interface AppState {
  serverStatus: ServerStatus;
  serverReconnecting: boolean;
  restartBlocked: RestartBlockedState | null;
  providersLoaded: boolean;
  providersRefreshing: boolean;
  workspaceCatalogReloadPending: boolean;
  agentsLoaded: boolean;
  commandsLoaded: boolean;
  pendingWorkspaceSelectionPath: string | null;
  workspaceSelectionRequestId: number | null;
  providerRefreshPending: boolean;
  editorContext: EditorContext;
  terminalSelection: { text: string; terminalName: string } | null;
  attachedDiagnostics: AttachedDiagnostics | null;
  inlineProblems: InlineProblemAttachment[];
  emptyStateLogoUri: string;
  currentDocumentEnabled: boolean;
  issuesEnabled: boolean;
  autoAttachProblems: boolean;
  autoAttachActiveFile: boolean;
  busySendMode: BusySendMode;
  draftScope: DraftScope;
  promptCompletionModel: string;
  followupsEnabled: boolean;
  shellTitlesEnabled: boolean;
  showAutoApproveDots: boolean;
  answerScrollGestures: boolean;
  autoHideScrollbar: boolean;
  followupModel: string;
  remoteImages: RemoteImageMode;
  debugShowQuotaWarning: boolean;
  debugResetWarningDays?: number;
  promptCacheWarningTokens: number;
  /** Prompt-cache lifetimes the host learned for this user; `null` until the host reports them. */
  promptCacheLearned: LearnedPromptCacheLifetimes | null;
  draftCurrentDocumentEnabled: boolean | null;
  droppedFiles: DroppedFile[];
  clipboardImages: ClipboardImage[];
  nativePdfs: NativePdfAttachment[];
  sessions: Session[];
  sessionLookups: Record<string, SessionLookup>;
  sessionsLoadError: string | null;
  sessionsHasMore: boolean;
  sessionsLoadingMore: boolean;
  sessionsPaginationError: string | null;
  recycleBinLoadError: string | null;
  messagesLoading: boolean;
  pendingSessionSelectionId: string | null;
  pinnedSessionIds: string[];
  /** Sessions marked to come back to; the host clears a marker on the session's next prompt. */
  todoSessionIds: string[];
  recycleBinEntries: RecycleBinEntry[];
  activeSessionId: string | null;
  transferredSessions: Record<string, string>;
  editorTabsOpen: boolean;
  /** Root session ids currently visible in editor tabs. */
  editorSessionIds: string[];
  /** Root session ids open in editor tabs, including hidden tabs. */
  openEditorSessionIds: string[];
  activeEditorSessionId: string | null;
  siblingWorkspaceAlerts: SiblingWorkspaceAlert[];
  connectionNotices: ConnectionNotices;
  /** Unfinished OpenCode V2 schedules in this view's folder; null hides the composer count. */
  schedulesSummary: SchedulesSummary | null;
  /** Null until the host confirms support. */
  quotaContinuations: QuotaContinuation[] | null;
  currentDocumentEnabledBySession: Record<string, boolean>;
  sessionStatus: Record<string, SessionStatus>;
  /** Process lifetime is independent of optimistic chat-turn status. Zero is authoritative cleanup. */
  sessionBackgroundServices: Record<string, number>;
  messages: MessageEntry[];
  todos: NormalizedTodo[];
  permissions: Permission[];
  questions: QuestionRequest[];
  questionResponsePendingSessionIds: string[];
  diffs: FileDiff[];
  streamingPartId: string | null;
  streamingText: string;
  /**
   * A text part whose stream a history merge interrupted while its reply was unfinished.
   * Its next delta, a full update of the part, or the end of its message clears it.
   */
  interruptedStreamingPartId: string | null;
  agents: Agent[];
  allAgents: Agent[];
  commands: Command[];
  providers: Provider[];
  providerLimits: Record<string, ProviderLimitStatus | null>;
  mcpStatus: Record<string, McpStatus>;
  editorMcpName: string | null;
  mcpDefaults: McpDefaults | null;
  lspStatus: LspStatus[];
  providerDefaults: Record<string, string>;
  sessionPermissionModes: Record<string, PermissionMode>;
  permissionModeRecoverySessionIds: string[];
  sessionAutoPermissionCounts: Record<
    string,
    { inFlight: number; approved: number; rejected: number }
  >;
  sessionAutoPermissionActivity: Record<string, AutoApproveActivity[]>;
  autoPermissionCountsSince: number;
  selectedAgent: string | null;
  sessionSelectedAgents: SessionSelectedAgents;
  selectedModel: SelectedModel | null;
  lastSelectedModel: SelectedModel | null;
  sessionSelectedModels: SessionSelectedModels;
  modelVariantSelections: ModelVariantSelections;
  providerOrder: string[];
  providerLimitPins: Record<string, string>;
  modelOrder: string[];
  sessionSelectedMcps: SessionSelectedMcps;
  draftSelectedMcps: string[] | null;
  hiddenMcps: string[];
  hiddenSkills: string[];
  hiddenProviders: string[];
  hiddenModels: string[];
  addedModels: string[];
  removedModels: string[];
  pinnedModels: string[];
  pinnedAgents: string[];
  modelDisplayNames: Record<string, string>;
  lastSeenSessions: Record<string, number>;
  followupOpening: { sessionId: string; seenAt: number } | null;
  completedSessionResponses: Record<string, number>;
  interruptedSessionResponses: Record<string, number>;
  skippedPlanSessions: Record<string, number>;
  compactingSessionIds: string[];
  queuedMessages: QueuedMessage[];
  queuedMessageDispatchingId: string | null;
  failedQueuedMessageIds: string[];
  queuedMessageEdit: { id: string; sessionId: string } | null;
  failedSessionIds: string[];
  failedSessionUpdatedAt: Record<string, number>;
  sessionMessageCounts: Record<string, number>;
  sessionUsageLimits: Record<string, UsageLimitNotice | null>;
  interruptedSessionIds: string[];
  providerAuthMethods: ProviderAuthMethodsByProvider;
  workspaceStatuses: WorkspaceStatusEntry[];
  workspaceStatusSummary: WorkspaceStatusEventSummary;
}

const defaultEditorContext: EditorContext = {
  workspacePath: null,
  activeFile: null,
  selection: null,
  diagnostics: [],
};

type SessionTreeIndex = ReturnType<typeof createSessionTreeIndex>;
type MessageIndex = ReturnType<typeof createMessageIndex>;
type StreamingDeltaQueue = ReturnType<typeof createStreamingDeltaQueue>;

export interface AppStateInstance {
  state: Store<AppState>;
  setState: StoreSetter<AppState>;
  showThinking: Accessor<boolean>;
  setShowThinking: Setter<boolean>;
  showFileDiffs: Accessor<boolean>;
  setShowFileDiffs: Setter<boolean>;
  onBeforeShowFileDiffsPreferenceChange(listener: () => void): () => void;
  expandThinking: Accessor<boolean>;
  setExpandThinking: Setter<boolean>;
  groupActiveEdits: Accessor<boolean>;
  setGroupActiveEdits: Setter<boolean>;
  /** Runs before the edit grouping preference changes, with its next value. */
  onBeforeGroupActiveEditsPreferenceChange(listener: (next: boolean) => void): () => void;
  showChangedFiles: Accessor<boolean>;
  setShowChangedFiles: Setter<boolean>;
  desktopSessionPaneSide: Accessor<DesktopSessionPaneSide>;
  setDesktopSessionPaneSide: Setter<DesktopSessionPaneSide>;
  inputText: Accessor<string>;
  readLatestDraftText: () => string;
  setInputText: (value: string | ((current: string) => string)) => string;
  inputTextMutationVersion: Accessor<number>;
  currentDraftKey: () => string;
  currentDraftOwner: () => Readonly<{ key: string; sessionId: string | null }>;
  activateCreatedSession: (id: string) => void;
  parkedDraft: (key: string | null) => DraftAttachments | undefined;
  draftSessionId: Accessor<string | null>;
  writeOwnedDraft: (key: string, value: string) => void;
  clearDraftForSend: (key: string) => (failedText?: string, stopped?: boolean) => boolean;
  /** True while the composer shows a prompt that failed to send, until it is edited. */
  isFailedDraft: () => boolean;
  onBeforeDraftSwitch: (listener: () => void) => () => void;
  finishNewChatDraft: (sourceKey: string, craftedText: string) => void;
  nextPastedImageIndex: Accessor<number>;
  setNextPastedImageIndex: Setter<number>;
  isLoading: Accessor<boolean>;
  setIsLoading: Setter<boolean>;
  loadingStartedAt: Accessor<number | null>;
  setLoadingStartedAt: Setter<number | null>;
  loadingLastActivityAt: Accessor<number | null>;
  setLoadingLastActivityAt: Setter<number | null>;
  error: Accessor<string | null>;
  setError: Setter<string | null>;
  errorRetry: Accessor<(() => void) | null>;
  setErrorRetry(action: (() => void) | null): void;
  connectionInitialized: Accessor<boolean>;
  setConnectionInitialized: Setter<boolean>;
  startupWaitingForPlugins: Accessor<boolean>;
  setStartupWaitingForPlugins: Setter<boolean>;
  startupAddonWarning: Accessor<string | null>;
  setStartupAddonWarning: Setter<string | null>;
  showSessionPicker: Accessor<boolean>;
  setShowSessionPicker: Setter<boolean>;
  /** True when the visible composer belongs to the session list's new chat. */
  sessionListOwnsComposer: Accessor<boolean>;
  /** Desktop layouts and editor tabs keep the chat visible while the list is open. */
  setSessionListCovered: (covered: boolean) => void;
  manualWorkspaceSelection: Accessor<boolean>;
  setManualWorkspaceSelection: Setter<boolean>;
  showModelPicker: Accessor<boolean>;
  setShowModelPicker: Setter<boolean>;
  showModels: Accessor<boolean>;
  setShowModels: Setter<boolean>;
  showPermissionSettings: Accessor<boolean>;
  setShowPermissionSettings: Setter<boolean>;
  showSkillSettings: Accessor<boolean>;
  setShowSkillSettings: Setter<boolean>;
  showMcpSettings: Accessor<boolean>;
  setShowMcpSettings: Setter<boolean>;
  composerFocusKey: Accessor<number>;
  setComposerFocusKey: Setter<number>;
  openAttentionSessionsKey: Accessor<number>;
  setOpenAttentionSessionsKey: Setter<number>;
  openCompletedSessionsKey: Accessor<number>;
  setOpenCompletedSessionsKey: Setter<number>;
  sessionSearchFocusKey: Accessor<number>;
  setSessionSearchFocusKey: Setter<number>;
  messageListScrollRequestKey: Accessor<number>;
  setMessageListScrollRequestKey: Setter<number>;
  messageListScrollTargetMessageId: Accessor<string | null>;
  setMessageListScrollTargetMessageId: Setter<string | null>;
  messageStructureVersion: Accessor<number>;
  setMessageStructureVersion: Setter<number>;
  messageInfoVersion: Accessor<number>;
  setMessageInfoVersion: Setter<number>;
  sessionUsageLimitVersion: Accessor<number>;
  setSessionUsageLimitVersion: Setter<number>;
  defaultPermissionMode: Accessor<PermissionMode>;
  setDefaultPermissionMode: Setter<PermissionMode>;
  draftPermissionMode: Accessor<PermissionMode>;
  setDraftPermissionMode: Setter<PermissionMode>;
  theme: Accessor<WebviewThemeKind>;
  setTheme: Setter<WebviewThemeKind>;
  sessionMarkerWorkspaceScope: string;
  permissionWorkspace: string | null;
  sessionTreeIndex: SessionTreeIndex;
  messageIndex: MessageIndex;
  streamingDeltaQueue: StreamingDeltaQueue;
}

export type DraftAttachments = Pick<
  AppState,
  | 'droppedFiles'
  | 'clipboardImages'
  | 'nativePdfs'
  | 'terminalSelection'
  | 'attachedDiagnostics'
  | 'inlineProblems'
>;

function readDraftAttachments(key: string | null): DraftAttachments {
  const problems = readStored<unknown>(draftProblemsKey(key));
  return {
    droppedFiles: readStoredDroppedFiles(draftFilesKey(key)),
    inlineProblems: Array.isArray(problems) ? problems.filter(isInlineProblem) : [],
    clipboardImages: [],
    nativePdfs: [],
    attachedDiagnostics: null,
    terminalSelection: null,
  };
}

export function createAppState(): AppStateInstance {
  const initialWebviewState = readInitialWebviewState();
  let workspace = initialWebviewState.editorContext?.workspacePath ?? null;
  const context = initialWebviewState.webviewContext;
  let scope: DraftScope = initialWebviewState.draftScope === 'perSession' ? 'perSession' : 'shared';
  const persistedRoute = asRecord(
    readStored<unknown>(
      context?.surface === 'sidebar' && workspace
        ? `${STORAGE_KEYS.lastOpenedView}:${normalizeWorkspaceIdentity(workspace)}`
        : STORAGE_KEYS.lastOpenedView
    )
  );
  // The sidebar's default New Chat route is not a restored user selection.
  const route = context?.surface === 'editor' ? context.initialRoute : persistedRoute;
  const initialQueuedMessages = readStoredQueuedMessages(initialWebviewState.queuedMessages);
  const storedQueuedMessageEdit = readStoredQueuedMessageEdit(scope);
  const initialQueuedMessageEdit =
    storedQueuedMessageEdit &&
    (!route ||
      (route.type === 'session' && route.sessionId === storedQueuedMessageEdit.sessionId)) &&
    initialQueuedMessages.some((message) => message.id === storedQueuedMessageEdit.id)
      ? storedQueuedMessageEdit
      : null;
  const discardQueuedEditDraft = storedQueuedMessageEdit !== null && !initialQueuedMessageEdit;
  let bootstrapId =
    route?.type === 'session' && isString(route.sessionId)
      ? route.sessionId
      : route
        ? null
        : (initialQueuedMessageEdit?.sessionId ?? null);
  let key = composerDraftKey(scope, workspace, bootstrapId);
  if (discardQueuedEditDraft && storedQueuedMessageEdit) {
    const discardedKey = composerDraftKey(scope, workspace, storedQueuedMessageEdit.sessionId);
    writeStored(queuedEditKey(scope), null);
    writeInputDraft('', discardedKey);
    writeStored(draftFilesKey(discardedKey), null);
    writeStored(draftProblemsKey(discardedKey), null);
    if (scope === 'shared') {
      writeInputDraft('');
      writeInputDraft('', inputDraftKey(workspace, storedQueuedMessageEdit.sessionId));
    }
  }
  const initialTray = readDraftAttachments(key);
  const restoreHostTray = !discardQueuedEditDraft && scope === 'shared';
  const initialDroppedFiles = mergeInitialDroppedFiles(
    initialTray.droppedFiles,
    restoreHostTray ? (initialWebviewState.droppedFiles ?? []) : []
  );
  const initialClipboardImages = !restoreHostTray
    ? []
    : (initialWebviewState.clipboardImages ?? [])
        .slice(0, 5)
        .map(normalizeStoredClipboardImage)
        .filter((image): image is ClipboardImage => image !== null);
  const currentDocumentWorkspace =
    initialWebviewState.editorContext?.workspacePath?.replace(/\\/g, '/').replace(/\/+$/, '') ||
    null;
  const projectCurrentDocumentEnabled = readStoredBooleanRecord(
    STORAGE_KEYS.projectCurrentDocumentEnabled
  );
  resetAttachmentOrderState();
  seedContextFileAttachmentSequences(initialDroppedFiles);
  seedClipboardImageAttachmentSequences(initialClipboardImages);
  writeStored(draftFilesKey(key), initialDroppedFiles.length > 0 ? initialDroppedFiles : null);
  const sessionMarkerWorkspaceScope = getSessionMarkerWorkspaceScope(
    initialWebviewState.editorContext?.workspacePath
  );
  const sessionMarkerStorage = { readStored, writeStored };
  const initialLastSeenSessions = readInitialSessionMarkerScope(
    sessionMarkerStorage,
    STORAGE_KEYS.lastSeenSessions,
    sessionMarkerWorkspaceScope
  );
  const initialSkippedPlanSessions = readInitialSessionMarkerScope(
    sessionMarkerStorage,
    STORAGE_KEYS.skippedPlanSessions,
    sessionMarkerWorkspaceScope
  );
  for (const [sessionId, skippedAt] of Object.entries(initialWebviewState.sessionPlanState ?? {})) {
    if (skippedAt === null) delete initialSkippedPlanSessions[sessionId];
    else initialSkippedPlanSessions[sessionId] = skippedAt;
  }
  const initialCompletedSessionResponses = readInitialSessionMarkerScope(
    sessionMarkerStorage,
    STORAGE_KEYS.completedSessionResponses,
    sessionMarkerWorkspaceScope
  );
  const modelPreferences = initialWebviewState.modelPreferences;
  const initialInterruptedSessionResponses = readInitialSessionMarkerScope(
    sessionMarkerStorage,
    STORAGE_KEYS.interruptedSessionResponses,
    sessionMarkerWorkspaceScope
  );

  const [state, updateState] = createStore<AppState>({
    serverStatus: initialWebviewState.serverStatus ?? { state: 'stopped' },
    serverReconnecting: false,
    restartBlocked: null,
    providersLoaded: false,
    providersRefreshing: false,
    workspaceCatalogReloadPending: false,
    agentsLoaded: false,
    commandsLoaded: false,
    pendingWorkspaceSelectionPath: null,
    workspaceSelectionRequestId: null,
    providerRefreshPending: false,
    editorContext: initialWebviewState.editorContext ?? {
      ...defaultEditorContext,
      diagnostics: [],
    },
    terminalSelection: restoreHostTray ? (initialWebviewState.terminalSelection ?? null) : null,
    attachedDiagnostics: null,
    inlineProblems: initialTray.inlineProblems,
    draftScope: scope,
    autoAttachProblems: initialWebviewState.autoAttachProblems ?? false,
    autoAttachActiveFile: initialWebviewState.autoAttachActiveFile ?? true,
    busySendMode: initialWebviewState.busySendMode === 'steer' ? 'steer' : 'queue',
    promptCompletionModel: initialWebviewState.promptCompletionModel ?? '',
    followupsEnabled: initialWebviewState.followupsEnabled ?? true,
    shellTitlesEnabled: initialWebviewState.shellTitlesEnabled ?? true,
    showAutoApproveDots: initialWebviewState.showAutoApproveDots ?? false,
    answerScrollGestures: initialWebviewState.answerScrollGestures ?? true,
    autoHideScrollbar: initialWebviewState.autoHideScrollbar ?? false,
    followupModel: initialWebviewState.followupModel ?? '',
    remoteImages: parseRemoteImageMode(initialWebviewState.remoteImages),
    debugShowQuotaWarning: initialWebviewState.debugShowQuotaWarning ?? false,
    debugResetWarningDays: initialWebviewState.debugResetWarningDays,
    promptCacheWarningTokens:
      initialWebviewState.promptCacheWarningTokens ?? DEFAULT_PROMPT_CACHE_WARNING_TOKENS,
    promptCacheLearned: null,
    emptyStateLogoUri: initialWebviewState.emptyStateLogoUri ?? '',
    currentDocumentEnabled: currentDocumentWorkspace
      ? (projectCurrentDocumentEnabled[currentDocumentWorkspace] ?? true)
      : true,
    draftCurrentDocumentEnabled: null,
    issuesEnabled: currentDocumentWorkspace
      ? (readStoredBooleanRecord(STORAGE_KEYS.projectIssuesEnabled)[currentDocumentWorkspace] ??
        true)
      : true,
    droppedFiles: initialDroppedFiles,
    clipboardImages: initialClipboardImages,
    nativePdfs: [],
    sessions: [],
    sessionLookups: {},
    sessionsLoadError: null,
    sessionsHasMore: false,
    sessionsLoadingMore: false,
    sessionsPaginationError: null,
    recycleBinLoadError: null,
    messagesLoading: false,
    transferredSessions: {},
    pendingSessionSelectionId: null,
    pinnedSessionIds: initialWebviewState.pinnedSessionIds ?? [],
    todoSessionIds: initialWebviewState.todoSessionIds ?? [],
    recycleBinEntries: initialWebviewState.recycleBinEntries ?? [],
    activeSessionId: null,
    editorTabsOpen: initialWebviewState.editorTabsOpen ?? false,
    editorSessionIds: initialWebviewState.editorSessionIds ?? [],
    openEditorSessionIds: initialWebviewState.openEditorSessionIds ?? [],
    activeEditorSessionId: initialWebviewState.activeEditorSessionId ?? null,
    siblingWorkspaceAlerts: initialWebviewState.siblingWorkspaceAlerts ?? [],
    connectionNotices: {
      shownInSidebar: false,
      reconnecting: false,
      slowRequests: [],
      dismissed: [],
    },
    schedulesSummary: null,
    quotaContinuations: null,
    currentDocumentEnabledBySession: {},
    sessionStatus: {},
    sessionBackgroundServices: {},
    messages: [],
    todos: [],
    permissions: normalizeInitialPermissions(initialWebviewState.pendingPermissions),
    questions: normalizeInitialQuestions(initialWebviewState.pendingQuestions),
    questionResponsePendingSessionIds: [],
    diffs: [],
    streamingPartId: null,
    streamingText: '',
    interruptedStreamingPartId: null,
    agents: [],
    allAgents: [],
    commands: [],
    providers: [],
    providerLimits: {},
    mcpStatus: {},
    editorMcpName: null,
    mcpDefaults: null,
    lspStatus: [],
    providerDefaults: {},
    sessionPermissionModes: initialWebviewState.sessionPermissionModes ?? {},
    permissionModeRecoverySessionIds: initialWebviewState.permissionModeRecoverySessionIds ?? [],
    sessionAutoPermissionCounts: {},
    sessionAutoPermissionActivity: {},
    autoPermissionCountsSince: Date.now(),
    selectedAgent: null,
    sessionSelectedAgents: readStoredStringRecord(STORAGE_KEYS.sessionSelectedAgents),
    selectedModel: readStoredSelectedModelForWorkspace(
      initialWebviewState.editorContext?.workspacePath
    ),
    lastSelectedModel: modelPreferences
      ? (modelPreferences.lastSelectedModel ?? null)
      : readStoredSelectedModel(STORAGE_KEYS.lastSelectedModel),
    sessionSelectedModels:
      initialWebviewState.webviewContext?.surface === 'editor'
        ? (initialWebviewState.sessionSelectedModels ?? {})
        : {
            ...readStoredSelectedModels(STORAGE_KEYS.sessionSelectedModels),
            ...initialWebviewState.sessionSelectedModels,
          },
    modelVariantSelections:
      modelPreferences?.modelVariantSelections ??
      readStoredNullableStringRecord(STORAGE_KEYS.modelVariantSelections),
    providerOrder:
      modelPreferences?.providerOrder ?? readStoredStringArray(STORAGE_KEYS.providerOrder),
    providerLimitPins: modelPreferences
      ? (modelPreferences.providerLimitPins ?? {})
      : readStoredStringRecord(STORAGE_KEYS.providerLimitPins),
    modelOrder: modelPreferences?.modelOrder ?? readStoredStringArray(STORAGE_KEYS.modelOrder),
    sessionSelectedMcps: readStoredStringArrayRecord(STORAGE_KEYS.sessionSelectedMcps),
    draftSelectedMcps: null,
    hiddenMcps: readStoredStringArray(STORAGE_KEYS.mcpSettingsHidden),
    hiddenSkills: readStoredStringArray(STORAGE_KEYS.skillSettingsHidden),
    hiddenProviders:
      modelPreferences?.hiddenProviders ?? readStoredStringArray(STORAGE_KEYS.hiddenProviders),
    hiddenModels:
      modelPreferences?.hiddenModels ?? readStoredStringArray(STORAGE_KEYS.hiddenModels),
    addedModels: modelPreferences?.addedModels ?? readStoredStringArray(STORAGE_KEYS.addedModels),
    removedModels: modelPreferences
      ? (modelPreferences.removedModels ?? [])
      : readStoredStringArray(STORAGE_KEYS.removedModels),
    pinnedModels:
      modelPreferences?.pinnedModels ?? readStoredStringArray(STORAGE_KEYS.pinnedModels),
    pinnedAgents: modelPreferences
      ? (modelPreferences.pinnedAgents ?? [])
      : readStoredStringArray(STORAGE_KEYS.pinnedAgents),
    modelDisplayNames:
      modelPreferences?.modelDisplayNames ?? readStoredStringRecord(STORAGE_KEYS.modelDisplayNames),
    lastSeenSessions: initialLastSeenSessions,
    followupOpening: null,
    completedSessionResponses: initialCompletedSessionResponses,
    interruptedSessionResponses: initialInterruptedSessionResponses,
    skippedPlanSessions: initialSkippedPlanSessions,
    compactingSessionIds: [],
    queuedMessages: initialQueuedMessages,
    queuedMessageDispatchingId: null,
    failedQueuedMessageIds: [],
    queuedMessageEdit: initialQueuedMessageEdit,
    failedSessionIds: [],
    failedSessionUpdatedAt: {},
    sessionMessageCounts: {},
    sessionUsageLimits: {},
    interruptedSessionIds: initialWebviewState.interruptedSessionIds ?? [],
    providerAuthMethods: {},
    workspaceStatuses: [],
    workspaceStatusSummary: { entries: [] },
  });

  const [showThinking, setShowThinking] = createSignal(readShowThinking());
  const [showFileDiffs, writeShowFileDiffs] = createSignal(
    initialWebviewState.showFileDiffs ?? false
  );
  const beforeShowFileDiffsPreferenceChangeListeners = new Set<() => void>();
  const onBeforeShowFileDiffsPreferenceChange = (listener: () => void) => {
    beforeShowFileDiffsPreferenceChangeListeners.add(listener);
    return () => {
      beforeShowFileDiffsPreferenceChangeListeners.delete(listener);
    };
  };
  const setShowFileDiffs: Setter<boolean> = (value) =>
    writeShowFileDiffs((current) => {
      const next = isFunction(value) ? value(current) : value;
      if (next !== current) {
        for (const listener of beforeShowFileDiffsPreferenceChangeListeners) untrack(listener);
      }
      return next;
    });
  const [expandThinking, setExpandThinking] = createSignal(
    initialWebviewState.expandThinking ?? false
  );
  const [groupActiveEdits, writeGroupActiveEdits] = createSignal(
    initialWebviewState.groupActiveEdits ?? false
  );
  const beforeGroupActiveEditsPreferenceChangeListeners = new Set<(next: boolean) => void>();
  const onBeforeGroupActiveEditsPreferenceChange = (listener: (next: boolean) => void) => {
    beforeGroupActiveEditsPreferenceChangeListeners.add(listener);
    return () => {
      beforeGroupActiveEditsPreferenceChangeListeners.delete(listener);
    };
  };
  const setGroupActiveEdits: Setter<boolean> = (value) =>
    writeGroupActiveEdits((current) => {
      const next = isFunction(value) ? value(current) : value;
      if (next !== current) {
        for (const listener of beforeGroupActiveEditsPreferenceChangeListeners)
          untrack(() => listener(next));
      }
      return next;
    });
  const [showChangedFiles, setShowChangedFiles] = createSignal(
    initialWebviewState.showChangedFiles ?? false
  );
  const [desktopSessionPaneSide, setDesktopSessionPaneSide] = createSignal<DesktopSessionPaneSide>(
    readDesktopSessionPaneSide(initialWebviewState)
  );
  let activeId: string | null = null;
  let picker = false;
  // A covered list leaves the visible chat's composer in charge of sends.
  let listCovered = false;
  let pendingFolder: string | null = null;
  let typedForFolder: string | null = null;
  const [readDraftSession, publishDraftSession] = createSignal<string | null>(bootstrapId);
  let sessionId = bootstrapId;
  // Pending sends retain this object. Only lazy creation continues the same draft
  // under a new session ID; ordinary navigation selects a different owner.
  let draftOwner = { key, sessionId };
  const legacy = readInputDraft();
  if (legacy) {
    const legacyKey = inputDraftKey(workspace, null);
    if (!readInputDraft(legacyKey)) {
      writeInputDraft(legacy, legacyKey);
    } else if (readInputDraft(legacyKey) !== legacy) {
      // Both survive an interrupted migration; don't try the legacy value
      // against another conversation the next time this view opens.
      writeStored(`${legacyKey}:legacy`, legacy);
    }
    writeInputDraft('');
  }
  let text =
    scope === 'shared'
      ? adoptSessionInputDraft(workspace, sessionId, key, restoreDraftText(key, state), state)
      : (readInputDraft(key) ?? '');
  const [publishedText, setPublishedText] = createSignal(text);
  let selection = 0;
  let restoredText = text;
  const [publishedSelection, setPublishedSelection] = createSignal(selection);
  // Never show the previous owner's signal while a route change awaits flush.
  // Within one selection, edits use Solid's normal publication boundary.
  const inputText = () => (publishedSelection() === selection ? publishedText() : restoredText);
  const draftSessionId = () => {
    readDraftSession();
    return sessionId;
  };
  // Rollback/paste ownership captures this token at the setter boundary, before
  // Solid publishes the draft. Retain reactive invalidation for pending paste UI.
  let currentInputTextMutationVersion = 0;
  const [readInputTextMutationVersion, setInputTextMutationVersion] = createSignal(0);
  const inputTextMutationVersion = () => {
    readInputTextMutationVersion();
    return currentInputTextMutationVersion;
  };
  function publishText(next: string) {
    setInputTextMutationVersion(++currentInputTextMutationVersion);
    if (text !== next) {
      text = next;
      setPublishedText(next);
    }
    return next;
  }
  const pendingSends = new Map<string, symbol>();
  const latestDraftSend = new WeakMap<object, symbol>();
  const [failedDraftKey, setFailedDraftKey] = createSignal<string | null>(null);
  const isFailedDraft = () => {
    publishedSelection();
    return failedDraftKey() === key;
  };
  function writeOwnedDraft(owner: string, next: string) {
    pendingSends.delete(owner);
    setFailedDraftKey((failed) => (failed === owner ? null : failed));
    if (owner === key) publishText(next);
    writeInputDraft(next, owner);
  }
  function clearDraftForSend(owner: string) {
    writeOwnedDraft(owner, '');
    const source = owner === key ? draftOwner : { key: owner };
    const token = Symbol();
    pendingSends.set(owner, token);
    latestDraftSend.set(source, token);
    return (failedText?: string, stopped = false) => {
      if (pendingSends.get(source.key) !== token) {
        // Only merge into a draft edited since this exact submission. Never
        // resurrect text after a newer send, an explicit erase or a route change.
        if (
          stopped &&
          failedText &&
          source === draftOwner &&
          latestDraftSend.get(source) === token &&
          text
        ) {
          writeOwnedDraft(source.key, `${failedText}\n\n${text}`);
          return true;
        }
        return false;
      }
      pendingSends.delete(source.key);
      // A route change can publish a different draft without editing this one.
      // A legacy draft may also have been adopted when returning to shared mode.
      if (!failedText || readInputDraft(source.key)) return false;
      writeOwnedDraft(source.key, failedText);
      if (!stopped) setFailedDraftKey(source.key);
      return source.key === key;
    };
  }
  const setInputText: AppStateInstance['setInputText'] = (value) => {
    const next = isFunction(value) ? value(text) : value;
    typedForFolder = sessionId === null && next ? pendingFolder : null;
    writeOwnedDraft(key, next);
    return next;
  };
  const draftSwitchListeners = new Set<() => void>();
  // A null entry remembers that this draft already requested its host attachments.
  // Replaying on every visit could resurrect a file while its send is pending.
  const parked = new Map<string | null, (DraftAttachments & { imageIndex: number }) | null>();
  function parkedDraft(owner: string | null) {
    const id = attachmentDraftKey(owner);
    const saved = parked.get(id);
    if (saved !== null) return saved;
    const empty = { ...readDraftAttachments(id), imageIndex: 1 };
    parked.set(id, empty);
    return empty;
  }
  const [nextPastedImageIndex, setNextPastedImageIndex] = createSignal(1);
  let switching = false;
  function selectDraft(
    nextId: string | null,
    nextWorkspace: string | null,
    tray: AppState,
    created = false
  ) {
    const workspaceChanged =
      normalizeWorkspaceIdentity(workspace) !== normalizeWorkspaceIdentity(nextWorkspace);
    if (workspaceChanged) pendingSends.delete(inputDraftKey(workspace, null));
    if (nextId !== activeId || nextWorkspace !== workspace || picker) bootstrapId = null;
    activeId = nextId;
    workspace = nextWorkspace;
    const nextSession = picker && !listCovered ? null : (activeId ?? bootstrapId);
    const nextKey = composerDraftKey(tray.draftScope, workspace, nextSession);
    const keyChanged = key !== nextKey;
    if (!keyChanged && sessionId === nextSession) return;
    switching = true;
    try {
      for (const listener of draftSwitchListeners) untrack(listener);
    } finally {
      switching = false;
    }
    // Switching modes preserves the whole tray. Only workspace navigation can
    // rebind shared file and image markers to unrelated attachments.
    if (keyChanged && scope === 'shared' && workspaceChanged) parkDraftMarkers(key, text, tray);
    const owner = attachmentDraftKey(key);
    const nextOwner = attachmentDraftKey(nextKey);
    const adopting =
      created &&
      !sessionId &&
      nextSession &&
      !workspaceChanged &&
      (!keyChanged || (!readInputDraft(nextKey) && !parked.has(nextOwner)));
    if (adopting) {
      draftOwner.key = nextKey;
      draftOwner.sessionId = nextSession;
    } else {
      draftOwner = { key: nextKey, sessionId: nextSession };
    }
    if (adopting && owner && nextOwner) {
      // Keep both edits made during creation and the pending rollback token.
      // A newer edit already invalidated that token, even if it was erased.
      const token = pendingSends.get(key);
      pendingSends.delete(key);
      if (token) pendingSends.set(nextKey, token);
      moveSendingDrafts(key, nextKey);
      writeInputDraft(text, nextKey);
      writeInputDraft('', key);
      writeStored(draftFilesKey(key), null);
      writeStored(draftProblemsKey(key), null);
      if (tray.droppedFiles.length)
        writeStored(draftFilesKey(nextKey), snapshot(tray.droppedFiles));
      if (tray.inlineProblems.length)
        writeStored(draftProblemsKey(nextKey), snapshot(tray.inlineProblems));
      if (tray.clipboardImages.length) {
        postMessage({
          type: 'composer/images-update',
          payload: { key: nextOwner, images: tray.clipboardImages },
        });
        postMessage({ type: 'composer/images-update', payload: { key: owner, images: [] } });
      }
      postMessage({
        type: 'composer/draft-select',
        payload: { key: nextOwner, restore: false, adoptFrom: owner },
      });
    } else if (owner !== nextOwner) {
      // Retain the actual attachment identities for sends still waiting on admission.
      const imageIndex = untrack(nextPastedImageIndex);
      const hasAttachments =
        tray.droppedFiles.length ||
        tray.clipboardImages.length ||
        tray.nativePdfs.length ||
        tray.terminalSelection ||
        tray.attachedDiagnostics ||
        tray.inlineProblems.length ||
        imageIndex !== 1;
      parked.set(
        owner,
        hasAttachments
          ? {
              droppedFiles: [...tray.droppedFiles],
              clipboardImages: [...tray.clipboardImages],
              nativePdfs: [...tray.nativePdfs],
              terminalSelection: tray.terminalSelection,
              attachedDiagnostics: tray.attachedDiagnostics,
              inlineProblems: [...tray.inlineProblems],
              imageIndex,
            }
          : null
      );
      const saved = parked.get(nextOwner);
      parked.delete(nextOwner);
      const next = saved ?? readDraftAttachments(nextKey);
      tray.droppedFiles = next.droppedFiles;
      tray.clipboardImages = next.clipboardImages;
      tray.nativePdfs = next.nativePdfs;
      tray.terminalSelection = next.terminalSelection;
      tray.attachedDiagnostics = next.attachedDiagnostics;
      tray.inlineProblems = next.inlineProblems;
      resetAttachmentOrderState();
      seedContextFileAttachmentSequences(next.droppedFiles);
      seedClipboardImageAttachmentSequences(next.clipboardImages);
      seedNativePdfAttachmentSequences(next.nativePdfs);
      setNextPastedImageIndex(saved?.imageIndex ?? 1);
      postMessage({
        type: 'composer/draft-select',
        payload: { key: nextOwner, restore: saved === undefined },
      });
    }
    scope = tray.draftScope;
    key = nextKey;
    sessionId = nextSession;
    publishDraftSession(nextSession);
    restoredText =
      scope === 'perSession'
        ? adopting
          ? text
          : (readInputDraft(key) ?? '')
        : adoptSessionInputDraft(
            workspace,
            nextSession,
            key,
            keyChanged ? restoreDraftText(key, tray) : text,
            tray
          );
    setPublishedSelection(++selection);
    if (text !== restoredText || owner !== nextOwner) publishText(restoredText);
  }
  const refreshDraft = () => updateState((draft) => selectDraft(activeId, workspace, draft));
  // Solid publishes store reads on flush. Switch the draft in the route-writing
  // transaction so input or Enter in this tick sees the destination composer.
  const setState: StoreSetter<AppState> = (change) =>
    updateState((draft) => {
      const replacement = change(draft);
      const next = replacement ?? draft;
      pendingFolder = next.pendingWorkspaceSelectionPath;
      const targetWorkspace = next.editorContext.workspacePath;
      if (
        !switching &&
        (next.activeSessionId !== activeId ||
          targetWorkspace !== workspace ||
          next.draftScope !== scope)
      ) {
        const from = key;
        const transfer =
          next.draftScope === scope &&
          next.activeSessionId === null &&
          sessionId === null &&
          isSameWorkspacePath(typedForFolder, targetWorkspace)
            ? text
            : '';
        typedForFolder = null;
        selectDraft(next.activeSessionId, targetWorkspace, next);
        if (transfer && from !== key && !text) {
          writeOwnedDraft(from, '');
          writeOwnedDraft(key, transfer);
        }
      }
      if (!pendingFolder) typedForFolder = null;
      return replacement;
    });
  const [isLoading, setIsLoading] = createSignal(false);
  const [loadingStartedAt, setLoadingStartedAt] = createSignal<number | null>(null);
  const [loadingLastActivityAt, setLoadingLastActivityAt] = createSignal<number | null>(null);
  const [error, setErrorSignal] = createSignal<string | null>(null);
  const [errorRetry, setErrorRetrySignal] = createSignal<(() => void) | null>(null);
  const setError: Setter<string | null> = (value) => {
    setErrorRetrySignal(null);
    return setErrorSignal(value);
  };
  const setErrorRetry = (action: (() => void) | null) => {
    setErrorRetrySignal(() => action);
  };
  const [connectionInitialized, setConnectionInitialized] = createSignal(false);
  const [startupWaitingForPlugins, setStartupWaitingForPlugins] = createSignal(false);
  const [startupAddonWarning, setStartupAddonWarning] = createSignal<string | null>(null);
  const [showSessionPicker, publishSessionPicker] = createSignal(false);
  const setShowSessionPicker: Setter<boolean> = (value) => {
    picker = isFunction(value) ? value(picker) : value;
    refreshDraft();
    return publishSessionPicker(picker);
  };
  const [readListCovered, publishListCovered] = createSignal(false);
  const sessionListOwnsComposer = () => {
    showSessionPicker();
    readListCovered();
    return picker && !listCovered;
  };
  const setSessionListCovered = (covered: boolean) => {
    if (listCovered === covered) return;
    listCovered = covered;
    refreshDraft();
    publishListCovered(covered);
  };
  const storedWorkspacePath = readStored<unknown>(STORAGE_KEYS.workspacePath);
  const initialManualWorkspaceSelection =
    readStored<unknown>(STORAGE_KEYS.manualWorkspaceSelection) === true &&
    isString(storedWorkspacePath) &&
    isSameWorkspacePath(storedWorkspacePath, initialWebviewState.editorContext?.workspacePath);
  const [manualWorkspaceSelection, setManualWorkspaceSelectionSignal] = createSignal(
    initialManualWorkspaceSelection
  );
  const setManualWorkspaceSelection: Setter<boolean> = (value) => {
    const nextValue = setManualWorkspaceSelectionSignal(value);
    writeStored(STORAGE_KEYS.manualWorkspaceSelection, nextValue || null);
    return nextValue;
  };
  const [showModelPicker, setShowModelPicker] = createSignal(false);
  const [showModels, setShowModels] = createSignal(false);
  const [showPermissionSettings, setShowPermissionSettings] = createSignal(false);
  const [showSkillSettings, setShowSkillSettings] = createSignal(false);
  const [showMcpSettings, setShowMcpSettings] = createSignal(false);
  const [composerFocusKey, setComposerFocusKey] = createSignal(0);
  const [openAttentionSessionsKey, setOpenAttentionSessionsKey] = createSignal(0);
  const [openCompletedSessionsKey, setOpenCompletedSessionsKey] = createSignal(0);
  const [sessionSearchFocusKey, setSessionSearchFocusKey] = createSignal(0);
  const [messageListScrollRequestKey, setMessageListScrollRequestKey] = createSignal(0);
  const [messageListScrollTargetMessageId, setMessageListScrollTargetMessageId] = createSignal<
    string | null
  >(null);
  const [messageStructureVersion, setMessageStructureVersion] = createSignal(0);
  const [messageInfoVersion, setMessageInfoVersion] = createSignal(0);
  const [sessionUsageLimitVersion, setSessionUsageLimitVersion] = createSignal(0);
  const sessionTreeIndex = createSessionTreeIndex();
  const messageIndex = createMessageIndex({
    onInfoChange: (layoutChanged) => {
      if (layoutChanged) setMessageStructureVersion((value) => value + 1);
      setMessageInfoVersion((value) => value + 1);
    },
    onInvalidate: () => {
      setMessageStructureVersion((value) => value + 1);
      setMessageInfoVersion((value) => value + 1);
    },
    onPartChange: () => {
      setMessageStructureVersion((value) => value + 1);
    },
  });
  const permissionWorkspace: string | null =
    initialWebviewState.editorContext?.workspacePath ?? null;
  const [defaultPermissionMode, setDefaultPermissionMode] = createSignal<PermissionMode>(
    isPermissionMode(initialWebviewState.defaultPermissionMode)
      ? initialWebviewState.defaultPermissionMode
      : 'default'
  );
  const [draftPermissionMode, setDraftPermissionMode] = createSignal<PermissionMode>(
    resolveInitialDraftMode(permissionWorkspace, defaultPermissionMode())
  );
  const startupTheme = asRecord(window)?.__initialTheme;
  const initialTheme: WebviewThemeKind = isWebviewThemeKind(startupTheme) ? startupTheme : 'dark';
  const [theme, setTheme] = createSignal<WebviewThemeKind>(
    initialWebviewState.theme || initialTheme
  );
  const streamingDeltaQueue = createStreamingDeltaQueue(() => {
    flushPendingStreamingDeltasFor(appState);
  });

  const appState = {
    state,
    setState,
    showThinking,
    setShowThinking,
    showFileDiffs,
    setShowFileDiffs,
    onBeforeShowFileDiffsPreferenceChange,
    expandThinking,
    setExpandThinking,
    groupActiveEdits,
    setGroupActiveEdits,
    onBeforeGroupActiveEditsPreferenceChange,
    showChangedFiles,
    setShowChangedFiles,
    desktopSessionPaneSide,
    setDesktopSessionPaneSide,
    inputText,
    readLatestDraftText: () => text,
    setInputText,
    inputTextMutationVersion,
    currentDraftKey: () => key,
    currentDraftOwner: () => draftOwner,
    activateCreatedSession: (id: string) => {
      updateState((draft) => {
        draft.activeSessionId = id;
        selectDraft(id, draft.editorContext.workspacePath, draft, true);
      });
    },
    parkedDraft,
    finishNewChatDraft: (sourceKey: string, craftedText: string) => {
      bootstrapId = null;
      refreshDraft();
      if (scope === 'shared' && craftedText && sourceKey !== key) {
        writeOwnedDraft(sourceKey, '');
        setInputText(craftedText);
      }
    },
    draftSessionId,
    writeOwnedDraft,
    clearDraftForSend,
    isFailedDraft,
    onBeforeDraftSwitch: (listener: () => void) => {
      draftSwitchListeners.add(listener);
      return () => draftSwitchListeners.delete(listener);
    },
    nextPastedImageIndex,
    setNextPastedImageIndex,
    isLoading,
    setIsLoading,
    loadingStartedAt,
    setLoadingStartedAt,
    loadingLastActivityAt,
    setLoadingLastActivityAt,
    error,
    setError,
    errorRetry,
    setErrorRetry,
    connectionInitialized,
    setConnectionInitialized,
    startupWaitingForPlugins,
    setStartupWaitingForPlugins,
    startupAddonWarning,
    setStartupAddonWarning,
    showSessionPicker,
    setShowSessionPicker,
    sessionListOwnsComposer,
    setSessionListCovered,
    manualWorkspaceSelection,
    setManualWorkspaceSelection,
    showModelPicker,
    setShowModelPicker,
    showModels,
    setShowModels,
    showPermissionSettings,
    setShowPermissionSettings,
    showSkillSettings,
    setShowSkillSettings,
    showMcpSettings,
    setShowMcpSettings,
    composerFocusKey,
    setComposerFocusKey,
    openAttentionSessionsKey,
    setOpenAttentionSessionsKey,
    openCompletedSessionsKey,
    setOpenCompletedSessionsKey,
    sessionSearchFocusKey,
    setSessionSearchFocusKey,
    messageListScrollRequestKey,
    setMessageListScrollRequestKey,
    messageListScrollTargetMessageId,
    setMessageListScrollTargetMessageId,
    messageStructureVersion,
    setMessageStructureVersion,
    messageInfoVersion,
    setMessageInfoVersion,
    sessionUsageLimitVersion,
    setSessionUsageLimitVersion,
    defaultPermissionMode,
    setDefaultPermissionMode,
    draftPermissionMode,
    setDraftPermissionMode,
    theme,
    setTheme,
    sessionMarkerWorkspaceScope,
    permissionWorkspace,
    sessionTreeIndex,
    messageIndex,
    streamingDeltaQueue,
  } satisfies AppStateInstance;

  return appState;
}

function mergeInitialDroppedFiles(
  storedFiles: DroppedFile[],
  hostFiles: DroppedFile[]
): DroppedFile[] {
  const files = storedFiles.map((file) => ({ ...file }));
  for (const file of hostFiles) {
    const index = files.findIndex((item) => item.path === file.path);
    if (index === -1) {
      files.push({ ...file });
      continue;
    }
    files[index] = mergeContextFile(files[index], file);
  }
  return files;
}

export const defaultAppState = createAppState();

export const state = defaultAppState.state;
export const setState = defaultAppState.setState;

let pinnedSessionsSyncRevision = 0;

/** Apply the host's authoritative pin order, which supersedes any in-flight local change. */
export function applyPinnedSessionsSync(sessionIds: readonly string[]) {
  pinnedSessionsSyncRevision += 1;
  setState(storePath('pinnedSessionIds', [...sessionIds]));
}

export function getPinnedSessionsSyncRevision() {
  return pinnedSessionsSyncRevision;
}

/** Store reads return the committed value until flush; a draft also sees this tick's writes. */
export function readLatestActiveSessionId(): string | null {
  let sessionId = state.activeSessionId;
  setState((draft) => {
    sessionId = draft.activeSessionId;
  });
  return sessionId;
}

export const showThinking = defaultAppState.showThinking;
export const setShowThinking = defaultAppState.setShowThinking;
export const showFileDiffs = defaultAppState.showFileDiffs;
export const setShowFileDiffs = defaultAppState.setShowFileDiffs;
export const onBeforeShowFileDiffsPreferenceChange =
  defaultAppState.onBeforeShowFileDiffsPreferenceChange;
export const expandThinking = defaultAppState.expandThinking;
export const setExpandThinking = defaultAppState.setExpandThinking;
export const groupActiveEdits = defaultAppState.groupActiveEdits;
export const setGroupActiveEdits = defaultAppState.setGroupActiveEdits;
export const onBeforeGroupActiveEditsPreferenceChange =
  defaultAppState.onBeforeGroupActiveEditsPreferenceChange;
export const showChangedFiles = defaultAppState.showChangedFiles;
export const setShowChangedFiles = defaultAppState.setShowChangedFiles;
export const desktopSessionPaneSide = defaultAppState.desktopSessionPaneSide;
export const setDesktopSessionPaneSide = defaultAppState.setDesktopSessionPaneSide;
export const inputText = defaultAppState.inputText;
export const readLatestDraftText = defaultAppState.readLatestDraftText;
export const setInputText = defaultAppState.setInputText;
export const inputTextMutationVersion = defaultAppState.inputTextMutationVersion;
export const currentDraftKey = defaultAppState.currentDraftKey;
export const finishNewChatDraft = defaultAppState.finishNewChatDraft;
export const draftSessionId = defaultAppState.draftSessionId;
export const writeOwnedDraft = defaultAppState.writeOwnedDraft;
export const clearDraftForSend = defaultAppState.clearDraftForSend;
export const isFailedDraft = defaultAppState.isFailedDraft;
export const onBeforeDraftSwitch = defaultAppState.onBeforeDraftSwitch;
export const nextPastedImageIndex = defaultAppState.nextPastedImageIndex;
export const setNextPastedImageIndex = defaultAppState.setNextPastedImageIndex;
export const isLoading = defaultAppState.isLoading;
export const setIsLoading = defaultAppState.setIsLoading;
export const loadingStartedAt = defaultAppState.loadingStartedAt;
export const setLoadingStartedAt = defaultAppState.setLoadingStartedAt;
export const loadingLastActivityAt = defaultAppState.loadingLastActivityAt;
export const setLoadingLastActivityAt = defaultAppState.setLoadingLastActivityAt;
export const error = defaultAppState.error;
export const setError = defaultAppState.setError;
export const errorRetry = defaultAppState.errorRetry;
export const setErrorRetry = defaultAppState.setErrorRetry;
export const connectionInitialized = defaultAppState.connectionInitialized;
export const setConnectionInitialized = defaultAppState.setConnectionInitialized;
export const startupWaitingForPlugins = defaultAppState.startupWaitingForPlugins;
export const setStartupWaitingForPlugins = defaultAppState.setStartupWaitingForPlugins;
export const startupAddonWarning = defaultAppState.startupAddonWarning;
export const setStartupAddonWarning = defaultAppState.setStartupAddonWarning;
export const showSessionPicker = defaultAppState.showSessionPicker;
export const setShowSessionPicker = defaultAppState.setShowSessionPicker;
export const sessionListOwnsComposer = defaultAppState.sessionListOwnsComposer;
export const setSessionListCovered = defaultAppState.setSessionListCovered;
export const manualWorkspaceSelection = defaultAppState.manualWorkspaceSelection;
export const setManualWorkspaceSelection = defaultAppState.setManualWorkspaceSelection;

export const showModelPicker = defaultAppState.showModelPicker;
export const setShowModelPicker = defaultAppState.setShowModelPicker;
export const showModels = defaultAppState.showModels;
export const setShowModels = defaultAppState.setShowModels;
export const showPermissionSettings = defaultAppState.showPermissionSettings;
export const setShowPermissionSettings = defaultAppState.setShowPermissionSettings;
export const showSkillSettings = defaultAppState.showSkillSettings;
export const setShowSkillSettings = defaultAppState.setShowSkillSettings;
export const showMcpSettings = defaultAppState.showMcpSettings;
export const setShowMcpSettings = defaultAppState.setShowMcpSettings;
export const composerFocusKey = defaultAppState.composerFocusKey;
export const setComposerFocusKey = defaultAppState.setComposerFocusKey;
export const openAttentionSessionsKey = defaultAppState.openAttentionSessionsKey;
export const setOpenAttentionSessionsKey = defaultAppState.setOpenAttentionSessionsKey;
export const openCompletedSessionsKey = defaultAppState.openCompletedSessionsKey;
export const setOpenCompletedSessionsKey = defaultAppState.setOpenCompletedSessionsKey;
export const sessionSearchFocusKey = defaultAppState.sessionSearchFocusKey;
export const setSessionSearchFocusKey = defaultAppState.setSessionSearchFocusKey;
export const messageListScrollRequestKey = defaultAppState.messageListScrollRequestKey;
export const setMessageListScrollRequestKey = defaultAppState.setMessageListScrollRequestKey;
export const messageListScrollTargetMessageId = defaultAppState.messageListScrollTargetMessageId;
export const setMessageListScrollTargetMessageId =
  defaultAppState.setMessageListScrollTargetMessageId;
export const messageStructureVersion = defaultAppState.messageStructureVersion;
export const setMessageStructureVersion = defaultAppState.setMessageStructureVersion;
export const messageInfoVersion = defaultAppState.messageInfoVersion;
export const setMessageInfoVersion = defaultAppState.setMessageInfoVersion;
export const sessionUsageLimitVersion = defaultAppState.sessionUsageLimitVersion;
export const setSessionUsageLimitVersion = defaultAppState.setSessionUsageLimitVersion;
export const defaultPermissionMode = defaultAppState.defaultPermissionMode;
export const setDefaultPermissionModeSignal = defaultAppState.setDefaultPermissionMode;
export const draftPermissionMode = defaultAppState.draftPermissionMode;
export const setDraftPermissionMode = defaultAppState.setDraftPermissionMode;
export const theme = defaultAppState.theme;
export const setTheme = defaultAppState.setTheme;

export const sessionTreeIndex = defaultAppState.sessionTreeIndex;
export const messageIndex = defaultAppState.messageIndex;
export const streamingDeltaQueue = defaultAppState.streamingDeltaQueue;

export function resetDefaultAppState() {
  for (const reconciliation of activePermissionReconciliations) {
    finishPermissionReconciliation(reconciliation);
  }
  const next = createAppState();
  setState(reconcile(next.state));
  setShowThinking(next.showThinking());
  setShowFileDiffs(next.showFileDiffs());
  setExpandThinking(next.expandThinking());
  setGroupActiveEdits(next.groupActiveEdits());
  setShowChangedFiles(next.showChangedFiles());
  setDesktopSessionPaneSide(next.desktopSessionPaneSide());
  setNextPastedImageIndex(next.nextPastedImageIndex());
  setIsLoading(next.isLoading());
  setLoadingStartedAt(next.loadingStartedAt());
  setLoadingLastActivityAt(next.loadingLastActivityAt());
  setError(next.error());
  setConnectionInitialized(next.connectionInitialized());
  setStartupWaitingForPlugins(next.startupWaitingForPlugins());
  setStartupAddonWarning(next.startupAddonWarning());
  setShowSessionPicker(next.showSessionPicker());
  setSessionListCovered(false);
  if (next.currentDraftKey() === currentDraftKey()) setInputText(next.inputText());
  setManualWorkspaceSelection(next.manualWorkspaceSelection());
  setShowModelPicker(next.showModelPicker());
  setShowModels(next.showModels());
  setShowPermissionSettings(next.showPermissionSettings());
  setShowSkillSettings(next.showSkillSettings());
  setShowMcpSettings(next.showMcpSettings());
  setComposerFocusKey(next.composerFocusKey());
  setOpenAttentionSessionsKey(next.openAttentionSessionsKey());
  setOpenCompletedSessionsKey(next.openCompletedSessionsKey());
  setSessionSearchFocusKey(next.sessionSearchFocusKey());
  setMessageListScrollRequestKey(next.messageListScrollRequestKey());
  setMessageListScrollTargetMessageId(next.messageListScrollTargetMessageId());
  setMessageStructureVersion(next.messageStructureVersion());
  setMessageInfoVersion(next.messageInfoVersion());
  setSessionUsageLimitVersion((value) => value + 1);
  setDefaultPermissionModeSignal(next.defaultPermissionMode());
  setDraftPermissionMode(next.draftPermissionMode());
  setTheme(next.theme());
  defaultAppState.sessionMarkerWorkspaceScope = next.sessionMarkerWorkspaceScope;
  defaultAppState.permissionWorkspace = next.permissionWorkspace;
  sessionTreeIndex.invalidate();
  messageIndex.invalidate();
  streamingDeltaQueue.reset();
}

export function getSessionMarkerWorkspaceScopeValue() {
  return defaultAppState.sessionMarkerWorkspaceScope;
}

export function setSessionMarkerWorkspaceScopeValue(value: string) {
  defaultAppState.sessionMarkerWorkspaceScope = value;
}

export function getPermissionWorkspaceValue() {
  return defaultAppState.permissionWorkspace;
}

export function setPermissionWorkspaceValue(value: string | null) {
  defaultAppState.permissionWorkspace = value;
}
