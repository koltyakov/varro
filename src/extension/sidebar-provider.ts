/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- VS Code and OpenCode boundary values are validated before provider actions. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Provider responses are parsed before command-specific use. */
import { isAutomaticMessageID } from '../shared/opencode-id';
import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join } from 'node:path';
import { replacesOpenCodeBinary } from '../shared/opencode-install';
import { MAX_NATIVE_PDF_TOTAL_BYTES } from '../shared/native-pdf';
import {
  mergeVarroSessionMetadata,
  readSessionAgentMetadata,
  readSessionModelMetadata,
} from '../shared/session-selection-metadata';
import type { SessionSelectionMetadata } from '../shared/session-selection-metadata';
import type { OpenCodeModelRouting, PermissionRule, Session } from '../shared/opencode-types';
import {
  getSafeDefaultPermissionRules,
  getSessionPermissionRulesForMode,
  isSamePermissionRule,
  mergeLatestPermissionRules,
  readPermissionRules,
  splitSessionPermissionRules,
} from '../shared/permission-rules';
import type { SessionPermissionLayers } from '../shared/permission-rules';
import type {
  ChatModelSelection,
  DroppedFile,
  EditorContext,
  EditorDiagnostic,
  EditorTabsState,
  ExtensionMessage,
  QuotaContinuation,
  QueuedMessageSnapshot,
  PermissionMode,
  ServerEvent,
  WebviewInstanceContext,
  WebviewMessage,
  WebviewRoute,
  SiblingWorkspaceAlert,
  TerminalSelection,
} from '../shared/protocol';
import { isSafePersistedSessionId, parseServerEvent } from '../shared/protocol';
import { compactSlowRequests, NO_CONNECTION_REPORT } from '../shared/connection-notices';
import type {
  ConnectionNoticeKind,
  ConnectionNotices,
  ConnectionReport,
} from '../shared/connection-notices';
import { isPlaceholderSessionTitle } from '../shared/session-title';
import { asRecord } from '../shared/type-utils';
import type { UnknownRecord } from '../shared/type-utils';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../shared/workspace-path';

/** Sessions an older Varro kept warm; removed once now that Varro no longer warms caches. */
const LEGACY_WARM_SESSIONS_KEY = 'varro.promptCacheWarming.sessions';
/** How long a Stop may wait to reach the other Varro apps before it interrupts the agent. */
const STOP_SHARE_MS = 250;
/** How long a message waits for a running turn. The webview gives up on a request after 35 s. */
const V1_RULES_WAIT_MS = 10_000;
const V1_RULES_RETRY_MS = 500;
const CHAT_FOCUSED_CONTEXT = 'varro:chatFocused';
const FOCUSED_CHAT_SURFACE_CONTEXT = 'varro:focusedChatSurface';
const WORKSPACE_CATALOG_EVENT_TYPES = new Set<ServerEvent['type']>([
  'session.created',
  'session.updated',
  'session.deleted',
  'session.status',
  'session.idle',
]);
const WORKSPACE_ATTENTION_EVENT_TYPES = new Set<ServerEvent['type']>([
  'permission.updated',
  'permission.asked',
  'permission.replied',
  'permission.v2.asked',
  'permission.v2.replied',
  'question.asked',
  'question.replied',
  'question.rejected',
  'question.v2.asked',
  'question.v2.replied',
  'question.v2.rejected',
]);
const TRANSCRIPT_EVENT_TYPE =
  /^(?:message\.|session\.next\.(?:text\.|reasoning\.|tool\.|step\.|shell\.|prompted$|synthetic$|compaction\.|retried$|agent\.switched$|model\.switched$))/;
const ATTENTION_ASK_EVENT_TYPES = new Set<ServerEvent['type']>([
  'permission.updated',
  'permission.asked',
  'permission.v2.asked',
  'question.asked',
  'question.v2.asked',
]);
const WORKSPACE_INDEPENDENT_EVENT_TYPES = new Set<ServerEvent['type']>([
  'server.connected',
  'server.heartbeat',
  'server.instance.disposed',
  'global.disposed',
  'catalog.updated',
  'models-dev.refreshed',
  'plugin.added',
  'installation.updated',
  'installation.update-available',
  'workspace.ready',
  'workspace.failed',
  'workspace.status',
]);
const EDITOR_TITLE_EVENT_TYPES = new Set<ServerEvent['type']>([
  'session.created',
  'session.updated',
  'session.deleted',
]);
const UNSEQUENCED_TRANSCRIPT_DELTA_EVENT_TYPES = new Set<ServerEvent['type']>([
  'message.part.delta',
  'session.next.text.delta',
  'session.next.reasoning.delta',
  'session.next.tool.input.delta',
  'session.next.compaction.delta',
]);
import { AutoApproveJudge } from './auto-approve-judge';
import { AttentionNotifications } from './attention-notifications';
import { NativeNotifications } from './native-notifications';
import { NotificationClickRelay } from './notification-click-relay';
import { NotificationWindows } from './notification-windows';
import { SessionOpenRequests } from './session-open-requests';
import { MacOSTray, projectTraySessions } from './macos-tray';
import type { TrayProject, TraySession } from './macos-tray';
import { DecisionProviders } from './decision-providers';
import { JevClient, JevDecisions } from './jev-decisions';
import { NativeDecisions } from './native-decisions';
import {
  getSessionApprovalRules,
  getSessionDenials,
  overridesSessionDenial,
  withoutAgentRules,
} from './native-permission-rules';
import {
  finishV1RuleReplacement,
  leavesInheritedV1Rules,
  replaceV1SessionRules,
  settleV1SessionRules,
} from './v1-session-rules';
import type { SessionSend, V1RuleServer } from './v1-session-rules';
import { CommitMessageService } from './commit-message-service';
import type { ContextProvider } from './context-provider';
import { DroppedFilesService } from './dropped-files-service';
import { DraftImageStore } from './draft-image-store';
import {
  readAutoApproveDecisionModel,
  readAutoApproveModel,
  readDefaultPermissionMode,
  readExternalPermissionMode,
  readExtensionConfigState,
  readShellTitlesEnabled,
} from './extension-config';
import { readMaximumTestedOpenCodeVersion } from './extension-manifest';
import { runWindowsCliUpdate } from './util/windows-cli-update';
import { FileSearchService } from './file-search-service';
import { GeneratedDependencyTreeGuard } from './generated-dependency-tree-guard';
import { HiddenSessionManager } from './hidden-session-manager';
import { HostPersistence } from './host-persistence';
import { ServerMemoryPermissionStore } from './server-memory-permission-store';
import { SessionTransferCatalog } from './session-transfer-catalog';
import { MissedStreamText } from './missed-stream-text';
import { StreamingTextCache } from './streaming-text-cache';
import { ExternalSessionWatcher } from './external-session-watcher';
import type { StoredSessionSequence } from './session-sequence-reader';
import { readLocalSessionSummary } from './local-session-summary';
import { readLocalSessionStepRecords } from './session-step-files';
import { OpenCodeV2SessionState } from './opencode/v2/session-state';
import { logger } from './logger';
import { openCodeApiVersion } from './opencode-connection';
import { MessageRouter } from './message-router';
import { ModelPreferencesStore } from './model-preferences-store';
import { SessionReadStateStore } from './session-read-state-store';
import {
  nodeProviderSignatureFileSystem,
  ProviderFileRefreshController,
} from './provider-file-refresh-controller';
import type { ProviderSignatureFileSystem } from './provider-file-refresh-controller';
import { nextReadOrder } from './read-order';
import { ProviderLimitService } from './provider-limits/service';
import { DailyUsageStatusBar } from './daily-usage-status-bar';
import { ProviderLimitStatusBar } from './provider-limits/status-bar';
import { PinnedSessionManager } from './pinned-session-manager';
import { TodoSessionManager } from './todo-session-manager';
import { QueuedMessageStore } from './queued-message-store';
import { PromptCacheLearner } from './prompt-cache-learning';
import { PromptCacheObserver } from './prompt-cache-observer';
import { SchedulesPanel } from './schedules-panel';
import { SchedulesService } from './schedules-service';
import { ContinuationPool, heldSince } from './continuation-pool';
import { setTimeout as sleep } from 'node:timers/promises';
import { QuotaContinuations } from './quota-continuations';
import { WalkthroughService } from './walkthrough-service';
import { RalphHost } from './ralph-host';
import { InternalHelperCleanupCoordinator } from './rest-proxy/helper-cleanup';
import { buildScopedSessionPath } from './rest-proxy/request-parsers';
import { isNotFoundError } from './rest-proxy/session-utils';
import { RestProxy } from './rest-proxy';
import type { OpenCodeServer } from './server';
import { ServerEventBridge } from './server-event-bridge';
import { compareVersions, extractVersion } from './server-utils';
import { SessionExportService } from './session-export-service';
import { SessionDiffDocumentProvider } from './session-diff-document-provider';
import { ToolOutputDocumentProvider } from './tool-output-document-provider';
import { SessionStateManager } from './session-state-manager';
import { SessionPermissionModeStore } from './session-permission-mode-store';
import { SessionModelSelectionStore } from './session-model-selection-store';
import { SessionPlanStateStore } from './session-plan-state-store';
import { SessionHistoryScopeStore } from './session-history-scope-store';
import { SessionTitleFallback } from './session-title-fallback';
import { SessionTrashManager } from './session-trash-manager';
import { createSidebarProviderActions } from './sidebar-provider-actions';
import { DictationIntegration } from './dictation-integration';
import { DictationPolishService } from './dictation-polish-service';
import { ShellTitleService } from './shell-title-service';
import { LegacySessionImport } from './legacy-session-import';
import { SidebarProviderBridge } from './sidebar-provider-bridge';
import { SidebarProviderContextFiles } from './sidebar-provider-context-files';
import { SidebarProviderRuntime } from './sidebar-provider-runtime';
import { WebviewSession } from './webview-session';
import { PromptAdmissions } from './prompt-admissions';
import {
  raceAgainstAbort,
  WorkspaceSessionStatusCoordinator,
} from './workspace-session-status-coordinator';
import { UsageReportService } from './usage-report-service';
import { ContextInspector } from './context-inspector';
import { EditorMcp } from './editor-mcp';
import { SessionCleanupService } from './session-cleanup-service';
import { getWorkspaceSessionIdsForEvent } from './sidebar-provider-utils';
import { resolveServerLaunch } from './util/server-launch';
import { WorktreeFilesView } from './worktree-files-view';
import { showWorktreeChanges } from './worktree-changes';

function differsByMajorOrMinor(left: string, right: string) {
  const [leftMajor, leftMinor] = left.split('.').map(Number);
  const [rightMajor, rightMinor] = right.split('.').map(Number);
  return leftMajor !== rightMajor || leftMinor !== rightMinor;
}

function formatServerUptime(startedAt: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - startedAt) / 60_000));
  const units = [
    { singular: 'week', plural: 'weeks', minutes: 7 * 24 * 60 },
    { singular: 'day', plural: 'days', minutes: 24 * 60 },
    { singular: 'hr', plural: 'hrs', minutes: 60 },
    { singular: 'min', plural: 'min', minutes: 1 },
  ];
  const index = units.findIndex((unit) => minutes >= unit.minutes);
  if (index < 0) return 'less than a min';
  let remaining = minutes;
  return units
    .slice(index, index + 2)
    .flatMap((unit) => {
      const value = Math.floor(remaining / unit.minutes);
      remaining %= unit.minutes;
      return value > 0 ? [`${value} ${value === 1 ? unit.singular : unit.plural}`] : [];
    })
    .join(' ');
}

interface WebviewEndpoint {
  bridge: SidebarProviderBridge;
  contextFilesState: SidebarProviderContextFiles;
  fileSearch: FileSearchService;
  messageRouter: MessageRouter;
  restProxy: RestProxy;
  webviewSession: WebviewSession;
  viewId: string;
  surface: WebviewInstanceContext['surface'];
  route: WebviewRoute;
  workspacePath: string | null;
  siblingAlertsKey: string;
  connectionNoticesKey: string;
  /** What the loaded document last said about its own connection trouble. */
  connectionReport: ConnectionReport;
  schedulesKey: string;
  ready: boolean;
  focused: boolean;
  selectedProviderID?: string;
  /** Set while a loaded view is hidden, for the chat it showed when it was hidden. */
  missedText?: { chat: string; text: MissedStreamText };
}

interface EditorEndpoint extends WebviewEndpoint {
  key: string;
  panel: vscode.WebviewPanel;
  route: WebviewRoute;
  restoringSessionId?: string;
  panelDisposables: vscode.Disposable[];
}

/** Event data can omit the parent, metadata or rules. Check the canonical session too. */
function isUnconfiguredRoot(session: UnknownRecord) {
  const metadata = asRecord(session.metadata);
  return (
    session.parentID == null &&
    session.fork == null &&
    !asRecord(session.time)?.archived &&
    (session.metadata == null ||
      (metadata !== null && metadata.varro == null && metadata.varroInternal == null)) &&
    [session.permission, session.permissions].every(
      (rules) => rules == null || (Array.isArray(rules) && rules.length === 0)
    )
  );
}

interface EndpointRef {
  restProxy?: RestProxy;
}

type PersistedEditorState = Record<string, unknown> | null | undefined;
type StatusBarState =
  | { visible: false; action: 'focus' }
  | {
      visible: true;
      action: 'focus' | 'attention' | 'sibling';
      text: string;
      tooltip: string;
      backgroundColor?: vscode.ThemeColor;
    };

export class SidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'varro.chat';
  public static readonly editorViewType = 'varro.editor';
  private static readonly EXPORT_TIMEOUT_MS = 30_000;
  private static readonly RECYCLE_BIN_CLEANUP_INTERVAL_MS = 60_000;
  private static readonly NOTIFICATION_SESSION_TIMEOUT_MS = 2_000;
  private static readonly SESSION_RECONCILE_INTERVAL_MS = 10_000;
  private static readonly QUEUE_RECONCILE_INTERVAL_MS = 1_000;
  private static readonly SESSION_RECONCILE_GRACE_MS = 10_000;
  private static readonly QUEUE_OWNER_RECONCILE_MAX_ATTEMPTS = 3;
  private static readonly PERMISSION_MODE_FALLBACK_RETRY_INITIAL_MS = 5_000;
  private static readonly PERMISSION_MODE_FALLBACK_RETRY_MAX_MS = 5 * 60_000;
  private static readonly MAX_DEFERRED_WORKSPACE_EVENTS = 1_000;

  private lastStatusBarStateKey = '';
  private attentionStatusBarItemVisible = false;
  private hiddenStatusBarState: Extract<StatusBarState, { visible: true }> | null = null;
  private openCodeVersionCheck: 'idle' | 'checking' | 'checked' = 'idle';
  private openCodeVersionGeneration = 0;
  private openCodeUpdateAvailable = false;
  private openCodeCliVersion: string | null = null;
  private openCodeServerVersion: string | null = null;
  private openCodeServerStartedAt: number | null = null;
  private openCodeServerProcessId: number | null = null;
  private openCodeUptimeTimer: ReturnType<typeof setInterval> | null = null;
  private readonly extensionVersion: string;
  private readonly dictationIntegration = new DictationIntegration();
  private activeChatModel: ChatModelSelection | null = null;
  private readonly fileSearch: FileSearchService;
  private readonly sessionState: SessionStateManager;
  private readonly attentionNotifications: AttentionNotifications;
  private readonly macOSTray: MacOSTray | undefined;
  private readonly notificationUriHandler: vscode.Disposable;
  private readonly notificationClickRelay?: NotificationClickRelay;
  private readonly notificationWindows?: NotificationWindows;
  private readonly sessionOpenRequests?: SessionOpenRequests;
  private readonly notificationOrigin = randomUUID();
  private nativeNotificationErrorShown = false;
  private readonly sessionTrash: SessionTrashManager;
  private readonly pinnedSessions: PinnedSessionManager;
  private readonly todoSessions: TodoSessionManager;
  private readonly queuedMessages: QueuedMessageStore;
  private readonly sessionPermissionModes: SessionPermissionModeStore;
  private readonly sessionSelectedModels: SessionModelSelectionStore;
  private readonly sessionPlanState: SessionPlanStateStore;
  private readonly sessionHistoryScopes: SessionHistoryScopeStore;
  private readonly modelPreferences: ModelPreferencesStore;
  private readonly sessionReadState: SessionReadStateStore;
  private readonly draftImages: DraftImageStore;
  private readonly hiddenSessions: HiddenSessionManager;
  private readonly dictationPolish: DictationPolishService;
  private readonly shellTitles: ShellTitleService;
  private readonly internalHelperCleanupCoordinator = new InternalHelperCleanupCoordinator();
  private readonly autoApproveJudge: AutoApproveJudge;
  private readonly decisionProviders: DecisionProviders;
  private readonly jevDecisions: JevDecisions;
  private readonly commitMessageService: CommitMessageService;
  private readonly walkthroughService: WalkthroughService;
  private readonly sessionTitleFallback: SessionTitleFallback;
  private readonly ralphHost: RalphHost;
  private readonly promptCacheObserver: PromptCacheObserver;
  private readonly schedules: SchedulesService;
  private readonly continuations: ContinuationPool;
  private readonly quotaContinuations: QuotaContinuations;
  private readonly schedulesPanel: SchedulesPanel;
  private schedulesUnsupportedContext: boolean | undefined;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Raw server events are parsed by parseServerEvent.
  private readonly promptCacheEvents: (event: unknown) => void;
  private readonly messageRouter: MessageRouter;
  private readonly restProxy: RestProxy;
  public readonly sessionExportService: SessionExportService;
  private readonly usageReportService: UsageReportService;
  private readonly contextInspector: ContextInspector;
  private readonly editorMcp: EditorMcp;
  private worktreeFilesView: WorktreeFilesView | null = null;
  private readonly contextFilesState: SidebarProviderContextFiles;
  private readonly bridge: SidebarProviderBridge;
  private readonly runtime: SidebarProviderRuntime;
  private readonly providerLimitService: ProviderLimitService;
  private readonly providerLimitStatusBar: ProviderLimitStatusBar;
  private readonly dailyUsageStatusBar: DailyUsageStatusBar;
  private readonly externalSessions: ExternalSessionWatcher;
  private readonly webviewSession: WebviewSession;
  private readonly serverEventBridge: ServerEventBridge;
  private readonly streamingText: StreamingTextCache;
  private readonly droppedFilesService: DroppedFilesService;
  private readonly providerFileRefresh: ProviderFileRefreshController;
  private readonly sessionDiffProvider: SessionDiffDocumentProvider;
  private readonly toolOutputProvider: ToolOutputDocumentProvider;
  private readonly configDisposable: vscode.Disposable;
  private readonly windowStateDisposable: vscode.Disposable;
  private sessionReconcileTimer: ReturnType<typeof setInterval> | null = null;
  private readonly observedQueuedMessagePersistences = new Set<Promise<void>>();
  private queuedPdfCleanupRequested = false;
  private queuedPdfCleanup: Promise<void> | null = null;
  private sessionReconcileIntervalMs = 0;
  private sessionReconcileInFlight: Promise<void> | null = null;
  private sessionReconcileRerunRequested = false;
  private mermaidPreviewMaximized = false;
  private mermaidPreviewLayoutQueue: Promise<void> = Promise.resolve();
  private readonly contextProvider: ContextProvider;
  private readonly legacyFollowupPersistence: HostPersistence;
  private readonly generatedDependencyTreeGuard: GeneratedDependencyTreeGuard;
  private readonly workspaceSessionStatusCoordinator = new WorkspaceSessionStatusCoordinator();
  private readonly promptAdmissions = new PromptAdmissions();
  private readonly endpoints = new Set<WebviewEndpoint>();
  private readonly serverMemoryPermissions: ServerMemoryPermissionStore;
  private readonly editorPanels = new Map<string, EditorEndpoint>();
  private connectionNoticesBroadcast = 0;
  /** Notices the user closed, until the trouble behind them ends in every view. */
  private readonly dismissedConnectionNotices = new Set<ConnectionNoticeKind>();
  private lastPostedActiveEditorSessionId: string | undefined;
  private lastFocusedContextViewId: string | null = null;
  private focusedChatSurface: WebviewInstanceContext['surface'] | null = null;
  private readonly permissionModeQueues = new Map<string, Promise<unknown>>();
  private readonly pendingSessionCreations = new Set<Promise<unknown>>();
  /** V1 sessions whose list still has removed rules that new subagents would inherit. */
  private readonly sessionsWithRemovedRules = new Set<string>();
  private readonly sessionSelectionUpdatedAt = new Map<string, number>();
  private readonly sessionSelectionOrder = new Map<string, number>();
  private readonly sessionTransfers = new Map<
    string,
    { directory: string; viewIds: Set<string> }
  >();
  private readonly sessionTransferCatalog: SessionTransferCatalog;
  private permissionModeFallbackReconciliation: Promise<void> | null = null;
  private permissionModeFallbackReconciliationRequested = false;
  private permissionModeFallbackRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private permissionModeFallbackRetryMs = SidebarProvider.PERMISSION_MODE_FALLBACK_RETRY_INITIAL_MS;
  private readonly deferredWorkspaceEvents: ServerEvent[] = [];
  private readonly permissionAutomationOwnerViewIds = new Set<string>();
  private readonly permissionAutomationOwnerWorkspaces = new Map<string, string>();
  private readonly permissionAutomationLeases = new Map<string, number>();
  private nextPermissionAutomationLease = 0;
  private readonly unownedPermissionActionables = new Set<string>();
  private interruptedRecoveryClaim: {
    claimId: number;
    sessionIds: string[];
    viewId: string;
    workspacePath: string | null;
  } | null = null;
  private readonly deferredInterruptedRecoveryOwners = new Map<string, string>();
  private sessionDirectoryReconciliationScheduled = false;
  private lastWorkspaceStructureKey: string | null = null;
  private nextInterruptedRecoveryClaimId = 0;
  private nextEditorId = 0;
  private disposing = false;

  get view() {
    return this.bridge.getView();
  }

  set view(value) {
    this.bridge.setView(value);
  }

  get blockingRequestsForWebview() {
    return this.webviewSession.blockingRequestsForWebview;
  }

  set blockingRequestsForWebview(value) {
    this.webviewSession.blockingRequestsForWebview = value;
  }

  get interruptedSessionsForWebview() {
    return this.webviewSession.interruptedSessionsForWebview;
  }

  set interruptedSessionsForWebview(value) {
    this.webviewSession.interruptedSessionsForWebview = value;
  }

  constructor(
    private readonly extensionUri: vscode.Uri,
    workspaceState: vscode.Memento,
    private readonly globalState: vscode.Memento,
    contextProvider: ContextProvider,
    private readonly server: OpenCodeServer,
    private readonly extensionId: string,
    private readonly simulateNoProviders = false,
    providerSignatureFileSystem: ProviderSignatureFileSystem = nodeProviderSignatureFileSystem,
    secrets?: vscode.SecretStorage,
    globalStorageUri?: vscode.Uri
  ) {
    this.contextProvider = contextProvider;
    this.contextInspector = new ContextInspector(server, extensionUri);
    const persistence = new HostPersistence(workspaceState);
    this.editorMcp = new EditorMcp(
      server,
      () => {
        // This window's inventory changed. Each view reloads its own workspace's MCPs.
        for (const endpoint of this.endpoints) {
          endpoint.bridge.post({
            type: 'server/event',
            payload: { type: 'mcp.tools.changed', properties: {} },
          });
        }
      },
      persistence
    );
    const extensionPackageJson: unknown = vscode.extensions.getExtension(extensionId)?.packageJSON;
    this.extensionVersion =
      extensionPackageJson &&
      typeof extensionPackageJson === 'object' &&
      typeof (extensionPackageJson as { version?: unknown }).version === 'string'
        ? (extensionPackageJson as { version: string }).version
        : 'unknown';
    this.legacyFollowupPersistence = persistence;
    this.serverMemoryPermissions = new ServerMemoryPermissionStore(persistence);
    this.sessionTransferCatalog = new SessionTransferCatalog(persistence);
    this.streamingText = new StreamingTextCache(persistence);
    const globalPersistence = new HostPersistence(globalState);
    this.droppedFilesService = new DroppedFilesService(contextProvider);
    this.fileSearch = new FileSearchService();
    this.providerLimitService = new ProviderLimitService(
      server,
      undefined,
      undefined,
      (payload) => {
        this.providerLimitStatusBar.acceptUpdate(payload);
        this.post({ type: 'provider-limit/updated', payload });
      }
    );
    const isOpenAIPro = async () => {
      const status = await this.providerLimitService.get('openai', null);
      if (status.status !== 'available') return false;
      const planName = status.planName?.trim().toLowerCase();
      return planName === 'pro 5x' || planName === 'pro 20x';
    };
    this.bridge = new SidebarProviderBridge(extensionUri);
    this.sessionTrash = new SessionTrashManager(
      persistence,
      async (root) => {
        try {
          return await server.request('GET', buildScopedSessionPath(root.id, root.directory));
        } catch (error) {
          if (isNotFoundError(error)) return null;
          throw error;
        }
      },
      (newlyHiddenIds) => {
        if (this.disposing) return;
        this.sessionState.removeSessions(newlyHiddenIds);
        this.invalidateRecycleBinViews();
      }
    );
    this.pinnedSessions = new PinnedSessionManager(persistence, (sessionIds) => {
      // A timed-out RPC can still finish persisting. Keep every view authoritative
      // independently of whether its original response is still being awaited.
      this.post({ type: 'pinned-sessions/sync', payload: { sessionIds } });
    });
    this.todoSessions = new TodoSessionManager(persistence, (sessionIds) => {
      this.post({ type: 'todo-sessions/sync', payload: { sessionIds } });
    });
    this.continuations = new ContinuationPool({
      persistence,
      onChange: (previous, current) => {
        const scheduled = (state: typeof current) => JSON.stringify([...state.scheduled.values()]);
        if (scheduled(previous) !== scheduled(current)) this.quotaContinuations.poolChanged();
        for (const [sessionId, stop] of current.stopped)
          if (previous.stopped.get(sessionId)?.at !== stop.at)
            this.quotaContinuations.stopSession(sessionId);
        this.holdStoppedSessions(heldSince(previous.stopped, current.stopped));
      },
    });
    this.queuedMessages = new QueuedMessageStore(persistence);
    this.sessionPermissionModes = new SessionPermissionModeStore(persistence);
    this.sessionSelectedModels = new SessionModelSelectionStore(persistence);
    this.sessionPlanState = new SessionPlanStateStore(persistence);
    this.sessionHistoryScopes = new SessionHistoryScopeStore(persistence);
    this.modelPreferences = new ModelPreferencesStore(globalPersistence, persistence);
    this.providerLimitStatusBar = new ProviderLimitStatusBar(
      server,
      this.providerLimitService,
      () => this.modelPreferences.get()
    );
    this.dailyUsageStatusBar = new DailyUsageStatusBar(server);
    this.externalSessions = new ExternalSessionWatcher(server, {
      isChatVisible: () => this.isAnyChatVisible(),
      openSessionIDs: () =>
        [...this.endpoints].map((endpoint) => this.openChat(endpoint)).filter(Boolean),
      isBusy: (sessionID) => this.sessionState.busy.has(sessionID),
      onChange: (session) => {
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection boundary.
        void this.refreshExternallyChangedSession(session).catch((error: unknown) =>
          logger.warn(`Could not refresh externally changed session ${session.id}`, error)
        );
      },
    });
    this.sessionReadState = new SessionReadStateStore(
      globalPersistence,
      globalStorageUri?.scheme === 'file' || globalStorageUri?.scheme === 'vscode-userdata'
        ? globalStorageUri.fsPath
        : undefined,
      (state) => {
        if (this.disposing) return;
        for (const id of this.sessionState.completed) {
          const seenAt = state[id];
          if (seenAt === undefined) continue;
          if (this.sessionState.isPlanSession(id))
            this.sessionState.acknowledgePlanSession(id, seenAt);
          else this.sessionState.acknowledgeCompletedSession(id, seenAt);
        }
        this.post({ type: 'session-read-state/sync', payload: { state } });
        this.macOSTray?.update();
      }
    );
    this.draftImages = new DraftImageStore(persistence);
    this.hiddenSessions = new HiddenSessionManager();
    const nativeDecisions = new NativeDecisions(server, () => readAutoApproveDecisionModel());
    this.decisionProviders = new DecisionProviders(secrets, undefined, nativeDecisions);
    this.jevDecisions = new JevDecisions(
      new JevClient(this.decisionProviders.getApiKey),
      this.decisionProviders.readSettings,
      this.decisionProviders.hasApiKey
    );
    this.autoApproveJudge = new AutoApproveJudge(
      server,
      this.hiddenSessions,
      isOpenAIPro,
      () => readAutoApproveModel(),
      undefined,
      this.jevDecisions,
      nativeDecisions,
      this.editorMcp
    );
    this.sessionTitleFallback = new SessionTitleFallback(
      server,
      this.hiddenSessions,
      () => vscode.workspace.getConfiguration('varro').get<boolean>('chat.fallbackTitle', true),
      isOpenAIPro
    );
    this.generatedDependencyTreeGuard = new GeneratedDependencyTreeGuard();
    this.sessionState = new SessionStateManager(
      persistence,
      {
        onStatusChange: () => {
          this.updateStatusBarItem();
          this.attentionNotifications?.update();
        },
        onSessionCompleted: (sessionID, kind) =>
          this.attentionNotifications.complete(sessionID, kind),
        sessionReadAt: (sessionID) => this.sessionReadState.seenAt(sessionID),
        onSessionMetadata: (session, readOrder) => {
          if (typeof session.id !== 'string' || this.permissionModeQueues.has(session.id)) return;
          if (this.sessionPermissionModes.restoreSessionMetadata(session))
            this.postPermissionModes();
          const updatedAt = asRecord(session.time)?.updated;
          this.restoreSessionSelections(
            session.id,
            asRecord(session.metadata) ?? undefined,
            typeof updatedAt === 'number' ? updatedAt : undefined,
            readOrder
          );
        },
        onOpenSession: (sessionID) => void this.openNotificationSession(sessionID),
        readSession: async (sessionID, directory) => {
          const signal = AbortSignal.timeout(SidebarProvider.NOTIFICATION_SESSION_TIMEOUT_MS);
          // A request can wait for a server restart before it observes the signal.
          const session = asRecord(
            await raceAgainstAbort(
              server.request('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
                directory,
                signal,
              }),
              signal
            )
          );
          return session?.id === sessionID ? session : undefined;
        },
        onSessionDirectoryChange: () => this.scheduleSessionDirectoryReconciliation(),
        isCatalogSessionInWorkspace: (sessionID, workspacePath) =>
          this.isCatalogSessionInWorkspace(sessionID, workspacePath),
      },
      {
        shouldShow: (sessionID) =>
          (this.sessionState.getSessionWorkspaceMatch(
            sessionID,
            this.contextProvider.context.workspacePath
          ) !== false ||
            this.isCatalogSessionInWorkspace(
              sessionID,
              this.contextProvider.context.workspacePath
            )) &&
          !this.isAnyChatVisible(),
      }
    );
    this.attentionNotifications = new AttentionNotifications(
      {
        getPending: () => this.sessionState.pendingForUser,
        completionRevisionFor: (sessionID) => {
          if (
            this.sessionState.busy.has(sessionID) ||
            this.sessionState.failed.has(sessionID) ||
            this.sessionState.rootSessionIdFor(sessionID) !== sessionID ||
            [...this.sessionState.pending.values()].some(
              (request) => this.sessionState.rootSessionIdFor(request.sessionID) === sessionID
            )
          )
            return undefined;
          // Unread acknowledgements from a visible webview must not cancel a background alert.
          return this.sessionState.busyEvidenceRevisionFor(sessionID);
        },
        getSettings: () => this.notificationSettings(),
        isFocused: () => vscode.window.state.focused,
        isInScope: (sessionID) => {
          const rootID = this.sessionState.rootSessionIdFor(sessionID);
          if (
            vscode.env.remoteName ||
            this.sessionTrash.isHidden(sessionID) ||
            this.sessionTrash.isHidden(rootID) ||
            this.hiddenSessions.isHidden(sessionID) ||
            this.hiddenSessions.isHidden(rootID)
          )
            return false;
          // Explicit history access can authorize a hidden link. It must stay silent
          // in that origin, including for requests from the moved chat's children.
          if (this.notificationTransfer(sessionID)?.hidden) return false;
          const workspace = this.contextProvider.context.workspacePath;
          return (
            this.sessionState.getSessionWorkspaceMatch(sessionID, workspace) !== false ||
            this.isCatalogSessionInWorkspace(sessionID, workspace)
          );
        },
        loadWindowFilter: (sessions) => {
          const destination = (id: string) => this.notificationTransfer(id)?.directory;
          if (!this.notificationWindows || ![...sessions].some(destination)) return undefined;
          return this.notificationWindows.deliveryFilter(this.server.url, destination);
        },
        titleFor: (sessionID) => this.sessionState.titleFor(sessionID),
        loadTitle: (sessionID) => this.sessionState.loadTitle(sessionID),
        loadParent: (sessionID) => this.sessionState.loadParent(sessionID),
        projectNameFor: (sessionID) => {
          const directory =
            this.sessionState.directoryFor(sessionID) ?? this.contextProvider.context.workspacePath;
          if (!directory) return undefined;
          const root = this.contextProvider.getOpenWorkspaceRoot(directory) ?? directory;
          return (
            this.contextProvider.context.workspaceFolders?.find((folder) => folder.path === root)
              ?.name ?? basename(root)
          );
        },
        reportError: (channel, error) => {
          logger.warn(`Varro ${channel} notification failed`, error);
          if (channel !== 'native' || this.nativeNotificationErrorShown) return;
          this.nativeNotificationErrorShown = true;
          void vscode.window
            .showWarningMessage(
              `Varro could not show a system notification: ${error.message}`,
              'Show Output'
            )
            .then((action) => {
              if (action === 'Show Output') logger.show();
            });
        },
      },
      new NativeNotifications(
        join(this.extensionUri.fsPath, 'dist', 'extension', 'notification.wav'),
        vscode.env.appName === 'VSCodium'
          ? 'VSCodium.VSCodium'
          : vscode.env.appName?.includes('Insiders')
            ? 'Microsoft.VisualStudioCode.Insiders'
            : 'Microsoft.VisualStudioCode',
        undefined,
        undefined,
        globalStorageUri?.fsPath,
        (sessionID) => this.notificationWindowUrl(sessionID)
      )
    );
    // Desktop VS Code can expose the same local storage used by the helper as vscode-userdata.
    if (
      globalStorageUri &&
      (globalStorageUri.scheme === 'file' || globalStorageUri.scheme === 'vscode-userdata') &&
      !vscode.env.remoteName
    ) {
      this.notificationClickRelay = new NotificationClickRelay(globalStorageUri.fsPath, (uri) =>
        this.openNotificationUri(uri, true)
      );
      this.notificationWindows = new NotificationWindows(globalStorageUri.fsPath);
      this.updateNotificationWindow();
    }
    this.notificationUriHandler = vscode.window.registerUriHandler({
      handleUri: (uri) => this.openNotificationUri(uri),
    });
    if (
      process.platform === 'darwin' &&
      !vscode.env.remoteName &&
      !process.env.VARRO_TEST_STATE_ROOT &&
      !process.env.VITEST
    ) {
      this.macOSTray = new MacOSTray(
        () => this.traySessions(),
        undefined,
        () => this.serverEventBridge.getStatus().state === 'running',
        () => this.trayProjects()
      );
    }
    for (const [sessionId, agent] of Object.entries(this.sessionPlanState.listAgents())) {
      this.sessionState.setSessionAgent(sessionId, agent);
    }
    this.contextFilesState = new SidebarProviderContextFiles(this.droppedFilesService);
    this.sessionExportService = new SessionExportService(server, SidebarProvider.EXPORT_TIMEOUT_MS);
    this.sessionDiffProvider = new SessionDiffDocumentProvider(server);
    this.toolOutputProvider = new ToolOutputDocumentProvider();
    this.usageReportService = new UsageReportService(
      server,
      () => this.runtime.ensureServerStarted({ askAgain: true }),
      undefined,
      async (content, title) => {
        const uri = await this.openMarkdownDocument(content, title, false);
        if (!uri) throw new Error('Could not open the generated usage report.');
        return uri;
      }
    );
    this.runtime = new SidebarProviderRuntime(
      server,
      this.sessionState,
      this.sessionTrash,
      SidebarProvider.RECYCLE_BIN_CLEANUP_INTERVAL_MS,
      () => this.isAnyChatVisible()
    );
    this.commitMessageService = new CommitMessageService(
      server,
      this.hiddenSessions,
      () => this.runtime.ensureServerStarted({ askAgain: true }),
      () => this.contextProvider.context.workspacePath || undefined,
      () => this.activeChatModel,
      isOpenAIPro,
      () => vscode.workspace.getConfiguration('varro').get<string>('commitMessage.model', ''),
      (repository) =>
        vscode.workspace
          .getConfiguration('varro', repository)
          .get<string>('commitMessage.rules', '')
    );
    this.dictationPolish = new DictationPolishService(
      server,
      this.hiddenSessions,
      () => this.runtime.ensureServerStarted(),
      isOpenAIPro
    );
    this.shellTitles = new ShellTitleService(server, () => readShellTitlesEnabled(), isOpenAIPro);
    this.walkthroughService = new WalkthroughService(
      server,
      () => this.runtime.ensureServerStarted({ askAgain: true }),
      () => this.contextProvider.context.workspacePath || undefined,
      () => this.activeChatModel,
      () => vscode.workspace.getConfiguration('varro').get<string>('walkthrough.model', ''),
      async (content, title) => {
        const uri = await this.openMarkdownDocument(content, title, false);
        if (!uri) throw new Error('Could not open the generated walkthrough.');
        return uri;
      }
    );

    this.serverEventBridge = new ServerEventBridge(
      server,
      this.sessionState,
      {
        isHidden: (sessionID) =>
          this.sessionTrash.isHidden(sessionID) || this.hiddenSessions.isHidden(sessionID),
        observeEvent: (event) => {
          this.hiddenSessions.observeEvent(event);
          // Events of binned chats go no further, but their marks are shared and must not outlive them.
          if (event.type === 'session.deleted') {
            this.clearTodoSessionForEvent(event);
            const id = event.properties?.info?.id || event.properties?.sessionID;
            if (id && this.pinnedSessions.list().includes(id))
              // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection reasons are only logged here.
              void this.pinnedSessions.setPinned(id, false).catch((error: unknown) => {
                logger.warn(`Failed to unpin deleted session ${id}`, error);
              });
          }
        },
      },
      this.providerLimitService,
      (message) => this.post(message),
      () => this.updateStatusBarItem(),
      this.streamingText
    );

    this.ralphHost = new RalphHost({
      server,
      contextProvider,
      persistence,
      ensureServerStarted: () => this.runtime.ensureServerStarted(),
      broadcastState: (payload) => this.post({ type: 'ralph/state', payload }),
      settleSessionRules: (sessionID, directory, send) =>
        this.settleSessionRules(sessionID, directory, send),
    });

    this.providerFileRefresh = new ProviderFileRefreshController(
      {
        server,
        persistence,
        clearProviderLimitCache: () => this.providerLimitService.clearCache(),
        postRefresh: (options) => {
          void this.providerLimitStatusBar.refresh();
          this.post(
            options?.revalidateAuth
              ? { type: 'providers/refresh', payload: { revalidateAuth: true } }
              : { type: 'providers/refresh' }
          );
        },
        postPendingStatus: (pending) =>
          this.post({ type: 'providers/status', payload: { pending } }),
        getWorkspaceDirectories: () => {
          const serverWorkspace = this.server.getWorkspaceCwd();
          return [
            ...(this.contextProvider.context.workspaceFolders ?? []).map((folder) => folder.path),
            ...[...this.endpoints]
              .map((endpoint) => endpoint.workspacePath)
              .filter((workspacePath): workspacePath is string => workspacePath !== null),
            ...(serverWorkspace ? [serverWorkspace] : []),
          ];
        },
      },
      providerSignatureFileSystem
    );

    const sidebarEndpoint = this.createEndpoint(this.bridge, this.generatedDependencyTreeGuard, {
      viewId: 'sidebar',
      surface: 'sidebar',
      initialRoute: { type: 'new-session' },
    });
    this.webviewSession = sidebarEndpoint.webviewSession;
    this.restProxy = sidebarEndpoint.restProxy;
    this.messageRouter = sidebarEndpoint.messageRouter;

    // Varro no longer keeps sessions warm; drop the sessions an older version kept warm here.
    if (persistence.get<unknown>(LEGACY_WARM_SESSIONS_KEY) !== undefined) {
      void Promise.resolve(persistence.remove(LEGACY_WARM_SESSIONS_KEY)).catch(() => undefined);
    }
    this.promptCacheObserver = new PromptCacheObserver({
      isAvailable: () => this.server.apiVersion === 2 && this.server.status.state === 'running',
      readOpenCodeWarming: async () => {
        const config = asRecord(await this.server.request('GET', '/config'));
        const warming = config?.warming;
        return warming === true || asRecord(warming) !== null;
      },
      learner: new PromptCacheLearner(globalPersistence),
      post: (payload) => this.post({ type: 'promptCache/learned', payload }),
    });
    this.promptCacheEvents = (event) => {
      const parsed = parseServerEvent(event);
      if (!parsed) return;
      this.promptCacheObserver.handleServerEvent(parsed);
      this.contextInspector.onEvent(parsed);
      this.dailyUsageStatusBar.handleServerEvent(parsed);
      this.externalSessions.handleServerEvent(parsed);
      if (!parsed.properties) return;
      if (
        parsed.type === 'session.status' &&
        ['busy', 'retry'].includes(parsed.properties.status?.type)
      )
        this.quotaContinuations.cancelSession(parsed.properties.sessionID);
      if (parsed.type === 'message.updated' && parsed.properties.info?.role === 'user')
        this.quotaContinuations.cancelSession(parsed.properties.info.sessionID);
      this.updateContinuations(parsed);
    };

    this.refreshSharedSessionState();
    if (globalStorageUri?.fsPath) {
      this.sessionOpenRequests = new SessionOpenRequests(globalStorageUri.fsPath);
      if (vscode.window.state.focused) void this.claimSessionOpen();
    }
    this.windowStateDisposable = vscode.window.onDidChangeWindowState(() => {
      this.quotaContinuations.wake();
      this.updateStatusBarItem();
      this.attentionNotifications.update();
      for (const endpoint of this.endpoints) endpoint.webviewSession.postAttention();
      // Worktrees removed outside OpenCode are reconciled when the user returns.
      if (vscode.window.state.focused) {
        void this.claimSessionOpen();
        this.refreshSharedSessionState();
        for (const endpoint of this.endpoints)
          void endpoint.restProxy.refreshOpenProjectWorktrees();
      }
    });
    this.configDisposable = vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration('varro.vscodeMcp.enableIntegration') ||
        event.affectsConfiguration('varro.vscodeMcp.enableBrowser')
      )
        this.editorMcp.configurationChanged();
      if (event.affectsConfiguration('varro.notifications')) {
        this.updateNotificationWindow();
        this.attentionNotifications.update();
      }
      if (event.affectsConfiguration('varro.providerLimits.statusBar')) {
        this.providerLimitStatusBar.configurationChanged();
      }
      if (event.affectsConfiguration('varro.usageReports.statusBar')) {
        this.dailyUsageStatusBar.update();
      }
      // VS Code can announce the theme kind before it updates the configured theme name.
      // Also refresh the per-view counterpart after the name changes, including same-kind switches.
      if (
        event.affectsConfiguration('workbench.colorTheme') ||
        event.affectsConfiguration('workbench.preferredLightColorTheme') ||
        event.affectsConfiguration('workbench.preferredDarkColorTheme') ||
        event.affectsConfiguration('workbench.preferredHighContrastColorTheme') ||
        event.affectsConfiguration('workbench.preferredHighContrastLightColorTheme')
      ) {
        for (const endpoint of this.endpoints) endpoint.webviewSession.postThemeUpdate();
      }
      if (event.affectsConfiguration('varro.server.autoUpdate')) {
        this.updateStatusBarItem();
      }
      if (event.affectsConfiguration('varro.server.autoStart')) {
        // Activation's configuration listener applies launch settings after this listener.
        queueMicrotask(() => {
          if (this.disposing) return;
          this.providerLimitService.clearCache();
          this.providerFileRefresh.setActive(!this.server.isAttachOnly);
          this.openCodeVersionGeneration += 1;
          this.openCodeVersionCheck = 'idle';
          this.updateStatusBarItem();
        });
      }
      if (
        event.affectsConfiguration('varro.chat.showFileDiffs') ||
        event.affectsConfiguration('varro.chat.expandThinking') ||
        event.affectsConfiguration('varro.chat.groupActiveEdits') ||
        event.affectsConfiguration('varro.chat.answerScrollGestures') ||
        event.affectsConfiguration('varro.chat.autoHideScrollbar') ||
        event.affectsConfiguration('varro.chat.maxWidth') ||
        event.affectsConfiguration('varro.chat.inputMaxWidth') ||
        event.affectsConfiguration('varro.chat.fontSize') ||
        event.affectsConfiguration('varro.chat.showChangedFiles') ||
        event.affectsConfiguration('varro.chat.busySendMode') ||
        event.affectsConfiguration('varro.chat.draftScope') ||
        event.affectsConfiguration('varro.chat.cacheWarningTokens') ||
        event.affectsConfiguration('varro.chat.remoteImages') ||
        event.affectsConfiguration('varro.permissions.showAutoApproveDots') ||
        event.affectsConfiguration('varro.promptCompletion.model') ||
        event.affectsConfiguration('varro.permissions.decisionModel') ||
        event.affectsConfiguration('varro.followups.enabled') ||
        event.affectsConfiguration('varro.followups.model') ||
        event.affectsConfiguration('varro.shellTitles.enabled') ||
        event.affectsConfiguration('varro.debug.showQuotaWarning') ||
        event.affectsConfiguration('varro.debug.showDecisionModels') ||
        event.affectsConfiguration('varro.debug.resetWarningDays') ||
        event.affectsConfiguration('varro.chat.autoAttachProblems') ||
        event.affectsConfiguration('varro.chat.autoAttachActiveFile') ||
        event.affectsConfiguration('varro.chat.sessionsPaneSide') ||
        event.affectsConfiguration('varro.chat.defaultOpenMode') ||
        event.affectsConfiguration('varro.permissions.defaultMode') ||
        event.affectsConfiguration('chat.fontSize') ||
        event.affectsConfiguration('chat.editor.fontSize') ||
        event.affectsConfiguration('chat.fontFamily')
      ) {
        this.postConfigState();
      }
    });

    this.quotaContinuations = new QuotaContinuations(this.continuations, {
      owns: (entry) => this.getOpenSessionDirectory(entry.directory) !== null,
      connected: () =>
        server.status.state === 'running' && server.status.eventStream !== 'degraded',
      prepare: (entry, signal) => this.restProxy.prepareQuotaContinuation(entry, signal),
      changed: (entries) => this.post(this.scheduledContinuesMessage(entries)),
      report: (message) => {
        void vscode.window.showWarningMessage(`Scheduled Continue: ${message}`);
      },
    });
    server.on('status', this.quotaContinuations.wake);
    server.setStopCheck((sessionId) => !!this.continuations.stopSince(sessionId, 0));
    // Stopped in another app while this one was closed.
    this.holdStoppedSessions(this.continuations.held());
    this.schedules = new SchedulesService(server, { isChatVisible: () => this.isAnyChatVisible() });
    this.schedulesPanel = new SchedulesPanel({
      extensionUri: this.extensionUri,
      service: this.schedules,
      workspaceFolders: () => this.contextProvider.context.workspaceFolders ?? [],
      openSession: (sessionId, directory) => this.openSession(sessionId, directory),
    });
    this.schedules.onDidChange((snapshot) => {
      this.postScheduleSummaries();
      // Hide the command on V1 and on servers without automations.
      if (snapshot.unsupported === this.schedulesUnsupportedContext) return;
      this.schedulesUnsupportedContext = snapshot.unsupported;
      void vscode.commands.executeCommand(
        'setContext',
        'varro:schedulesUnsupported',
        snapshot.unsupported
      );
    });

    this.serverEventBridge.attach();
    server.on('event', this.promptCacheEvents);
  }

  private createEndpoint(
    bridge: SidebarProviderBridge,
    generatedDependencyTreeGuard: GeneratedDependencyTreeGuard,
    webviewContext: WebviewInstanceContext,
    contextFilesState = this.contextFilesState,
    restoredWorkspacePath?: string | null
  ): WebviewEndpoint {
    const endpointRef: EndpointRef & { endpoint?: WebviewEndpoint } = {};
    const sidebarWorkspacePath = [...this.endpoints].find(
      (endpoint) => endpoint.surface === 'sidebar'
    )?.workspacePath;
    const sessionWorkspacePath =
      webviewContext.initialRoute.type === 'session'
        ? (webviewContext.initialRoute.directory ??
          this.sessionState.directoryFor(webviewContext.initialRoute.sessionId))
        : undefined;
    let initialWorkspacePath =
      webviewContext.surface === 'editor' && sessionWorkspacePath
        ? this.getOpenSessionDirectory(sessionWorkspacePath)
          ? sessionWorkspacePath
          : (restoredWorkspacePath ?? sessionWorkspacePath)
        : (restoredWorkspacePath ??
          (webviewContext.surface === 'editor'
            ? (sidebarWorkspacePath ?? this.contextProvider.context.workspacePath)
            : this.contextProvider.context.workspacePath));
    const getEndpointContext = () =>
      this.withWorkspacePath(
        this.contextProvider.context,
        endpointRef.endpoint ? endpointRef.endpoint.workspacePath : initialWorkspacePath
      );
    const post = (message: ExtensionMessage) => bridge.post(message);
    const imageOwner = () =>
      this.draftImages.owner(webviewContext.viewId, contextFilesState.draftKey);
    const fileSearch =
      webviewContext.surface === 'sidebar' ? this.fileSearch : new FileSearchService();
    const markEndpointNotReady = () => {
      if (endpointRef.endpoint) {
        endpointRef.endpoint.selectedProviderID = undefined;
        endpointRef.endpoint.connectionReport = NO_CONNECTION_REPORT;
        this.setEndpointReady(endpointRef.endpoint, false);
      }
      this.updateProviderLimitExclusions();
    };

    const webviewSession = new WebviewSession(
      bridge,
      this.sessionState,
      this.sessionTrash,
      this.pinnedSessions,
      this.hiddenSessions,
      this.contextProvider,
      contextFilesState,
      {
        handleMessage: (message) => messageRouter.handleMessage(message),
        ensureServerStarted: () => this.runtime.ensureServerStarted(),
        readConfig: () => this.readConfig(),
        currentTheme: () => this.currentTheme(),
        readWindowChatThemeReversed: () =>
          this.globalState.get('varro.windowChatThemeReversed', false),
        saveWindowChatThemeReversed: (reversed) =>
          this.globalState.update('varro.windowChatThemeReversed', reversed),
        renderStatus: () => this.serverEventBridge.getStatus(),
        handleReadySideEffects: () => {
          // A view that loaded while hidden read its transcript after the text it missed.
          if (endpointRef.endpoint) endpointRef.endpoint.missedText = undefined;
          return this.cleanupExpiredRecycleBin();
        },
        handleRecoveryLoadedSideEffects: () => this.reconcilePermissionAutomationOwners(true),
        handleVisibleSideEffects: () => {
          this.postConnectionNotices();
          return this.cleanupExpiredRecycleBin();
        },
        updateStatusBarItem: () => this.updateStatusBarItem(),
        postThemeUpdate: () => webviewSession.postThemeUpdate(),
        onHidden: () => {
          this.dictationIntegration.release(webviewContext.viewId);
          this.postConnectionNotices();
          const endpoint = endpointRef.endpoint;
          if (endpoint?.webviewSession.isReady)
            endpoint.missedText = { chat: this.openChat(endpoint), text: new MissedStreamText() };
        },
        replayMissedText: () => {
          const endpoint = endpointRef.endpoint;
          if (!endpoint) return;
          const missed = endpoint.missedText;
          endpoint.missedText = undefined;
          // Opening another chat read that chat's transcript, including text collected here.
          if (!missed || missed.chat !== this.openChat(endpoint)) return;
          for (const payload of missed.text.events()) {
            const message = this.projectEventForEndpoint(
              { type: 'server/event', payload },
              endpoint
            );
            if (message) endpoint.bridge.post(message);
          }
        },
        resetStatusBarCache: () => {
          this.lastStatusBarStateKey = '';
        },
        queuedMessages: () => this.queuedMessagesFor(webviewContext.viewId),
        sessionPermissionModes: () => this.sessionPermissionModes.list(),
        permissionModeRecoverySessionIds: () =>
          this.sessionPermissionModes.pendingSafeFallbackSessionIds(),
        sessionSelectedModels: () => this.sessionSelectedModels.list(),
        sessionPlanState: () => this.sessionPlanState.list(),
        sessionReadState: () => this.sessionReadState.list(),
        sessionPlanAgents: () => this.sessionPlanState.listAgents(),
        todoSessionIds: () => this.todoSessions.list(),
        sessionModelMigrationPending: () => this.sessionSelectedModels.needsMigration(),
        modelPreferences: () =>
          this.modelPreferences.needsMigration() ? undefined : this.modelPreferences.get(),
        modelPreferencesMigrationPending: () => this.modelPreferences.needsMigration(),
        editorTabsState: () => this.editorTabsState(),
        permissionAutomation: () => this.permissionAutomationFor(webviewContext.viewId),
        draftImages: () => this.draftImages.list(webviewContext.viewId),
        flushPendingServerEvents: () => this.serverEventBridge.flushPendingEvents(),
        cancelApiRequestsBeforeGeneration: (generation) =>
          endpointRef.restProxy?.cancelRequestsBeforeGeneration(generation),
        handleDisposedSideEffects: markEndpointNotReady,
        handleUnavailableSideEffects: markEndpointNotReady,
        editorContext: getEndpointContext,
      },
      webviewContext,
      webviewContext.surface === 'sidebar'
    );

    const server = this.server;
    const endpointServer = {
      get apiVersion() {
        return server.apiVersion;
      },
      get isAttachOnly() {
        return server.isAttachOnly;
      },
      get sessionListRevision() {
        return server.sessionListRevision;
      },
      editorDirectory: (directory: string) => server.editorDirectory(directory),
      workspaceDirectory: (directory: string) => server.workspaceDirectory(directory),
      savedDirectories: (directory: string) => server.savedDirectories(directory),
      learnLoadedDirectories: (signal?: AbortSignal) => server.learnLoadedDirectories(signal),
      getWorkspaceCwd: () =>
        endpointRef.endpoint
          ? (endpointRef.endpoint.workspacePath ?? undefined)
          : (initialWorkspacePath ?? undefined),
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- RestProxy validates each route before forwarding its opaque request body.
      request: (method: string, path: string, body?: unknown, options?: { directory?: string }) =>
        server.request(method, path, body, {
          ...options,
          directory:
            options?.directory ??
            (endpointRef.endpoint
              ? (endpointRef.endpoint.workspacePath ?? undefined)
              : (initialWorkspacePath ?? undefined)),
        }),
    };
    const restProxy = new RestProxy({
      editorMcp: this.editorMcp,
      openContextInspector: (id, directory) =>
        this.contextInspector.open({
          id,
          directory,
          authorize: () => restProxy.authorizeSessionDirectory(id, directory),
        }),
      restoreStreamingText: (info, parts) => this.streamingText.restore(info, parts),
      server: endpointServer,
      legacyFollowupPersistence: this.legacyFollowupPersistence,
      workspaceSessionStatusCoordinator: this.workspaceSessionStatusCoordinator,
      promptAdmissions: this.promptAdmissions,
      contextProvider: this.contextProvider,
      providerLimitService: this.providerLimitService,
      sessionState: this.sessionState,
      sessionTrash: this.sessionTrash,
      pinnedSessions: this.pinnedSessions,
      todoSessions: this.todoSessions,
      continuations: this.continuations,
      hiddenSessions: this.hiddenSessions,
      internalHelperCleanupCoordinator: this.internalHelperCleanupCoordinator,
      autoApproveJudge: this.autoApproveJudge,
      decisionProviders: this.decisionProviders,
      dictationPolish: this.dictationPolish,
      shellTitles: this.shellTitles,
      sessionTitleFallback: this.sessionTitleFallback,
      readLocalSessionSummary: (sessionId) =>
        this.server.isAttachOnly
          ? Promise.resolve(null)
          : readLocalSessionSummary(
              sessionId,
              undefined,
              this.server.apiVersion,
              new OpenCodeV2SessionState()
            ),
      readLocalSessionStepRecords: (sessionId) =>
        this.server.isAttachOnly
          ? Promise.resolve(null)
          : readLocalSessionStepRecords(sessionId, undefined, this.server.apiVersion),
      simulateNoProviders: this.simulateNoProviders,
      getRequestGeneration: () => webviewSession.getRequestGeneration(),
      getStatus: () => this.serverEventBridge.getStatus(),
      showWorktreeFiles: (directory) => {
        this.worktreeFilesView ??= new WorktreeFilesView();
        return this.worktreeFilesView.show(directory);
      },
      showWorktreeChanges,
      closeWorktreeFiles: async (directory) => {
        await this.worktreeFilesView?.closeWithin(directory);
      },
      getSessionHistoryScope: (root) => this.sessionHistoryScopes.getForRoot(root),
      getSessionHistoryScopeByKey: (key) => this.sessionHistoryScopes.get(key),
      associateSessionHistoryScope: (root, key) => this.sessionHistoryScopes.associate(root, key),
      updateSessionHistoryScope: async (key, scope) => {
        await this.sessionHistoryScopes.set(key, scope);
        this.workspaceSessionStatusCoordinator.clearCatalogs();
        for (const endpoint of this.endpoints)
          endpoint.restProxy.invalidateSessionCatalog({ scopeChanged: true });
        this.post({ type: 'session/catalog-invalidated' });
      },
      sessionHistoryRestored: () =>
        endpointRef.endpoint?.bridge.post({ type: 'session/catalog-invalidated' }),
      getWorkspacePath: () => endpointRef.endpoint?.workspacePath ?? initialWorkspacePath,
      resolvePendingAttentionRequest: (requestID) => {
        const pending = this.sessionState.pending.get(requestID);
        if (!pending) return undefined;
        return {
          sessionID: pending.sessionID,
          directory: this.sessionState.directoryFor(pending.sessionID),
        };
      },
      shouldAbortSessionBeforeRecycle: (sessionID) =>
        this.sessionState.busy.has(sessionID) ||
        [...this.sessionState.pending.values()].some((request) => request.sessionID === sessionID),
      ensureServerStarted: () => this.runtime.ensureServerStarted(),
      confirmPromptAdmission: (workspacePath) =>
        generatedDependencyTreeGuard.confirmPromptAdmission(workspacePath),
      onPromptRequested: (sessionId) => this.quotaContinuations.cancelSession(sessionId),
      onPromptAdmitted: (sessionId, messageId, requestedAt) => {
        // Another app may have stopped the chat before this one noticed.
        this.continuations.sync();
        this.saveContinuations(this.continuations.prompted(sessionId, messageId, requestedAt));
      },
      onStopRequested: (sessionId, hold) => this.stopContinuations(sessionId, hold),
      trackSessionCreation: (request) => {
        this.pendingSessionCreations.add(request);
        return () => this.pendingSessionCreations.delete(request);
      },
      refreshOpenCodeConfig: (previousRouting, currentRouting, workspacePath) =>
        this.refreshOpenCodeWorkspaceState(previousRouting, currentRouting, workspacePath),
      refreshOpenCodeGlobalConfig: () => this.providerFileRefresh.refreshState(),
      cleanupExpiredRecycleBin: () => this.cleanupExpiredRecycleBin(),
      removeSessionImages: (sessionIds) =>
        this.droppedFilesService.removeSessionOwnedFiles(sessionIds),
      rememberServerMemoryPermissions: (rules) =>
        this.serverMemoryPermissions.remember(`${server.apiVersion}:${server.url}`, rules),
      forgetServerMemoryPermission: (rule) =>
        this.serverMemoryPermissions.forget(`${server.apiVersion}:${server.url}`, rule),
      getServerMemoryPermissions: (projectID) =>
        this.serverMemoryPermissions.get(`${server.apiVersion}:${server.url}`, projectID),
      postApiResponse: (requestGeneration, payload) =>
        webviewSession.postApiResponse(payload, requestGeneration),
      isPermissionAutomationLeaseCurrent: (lease, request) => {
        const workspace = this.permissionAutomationOwnerWorkspaces.get(webviewContext.viewId);
        if (
          !workspace ||
          !this.permissionAutomationOwnerViewIds.has(webviewContext.viewId) ||
          this.permissionAutomationLeases.get(workspace) !== lease
        ) {
          return false;
        }
        const pendingSessionID = request.permissionID
          ? this.sessionState.pending.get(request.permissionID)?.sessionID
          : undefined;
        if (request.sessionID && pendingSessionID && request.sessionID !== pendingSessionID) {
          return false;
        }
        const sessionID = pendingSessionID ?? request.sessionID;
        const recoveringSessionIDs = new Set(
          this.sessionPermissionModes.pendingSafeFallbackSessionIds()
        );
        if (
          sessionID &&
          this.sessionState
            .sessionLineageFor(sessionID)
            .some((candidate) => recoveringSessionIDs.has(candidate))
        ) {
          return false;
        }
        const directory = sessionID ? this.sessionState.directoryFor(sessionID) : undefined;
        // Same owning-root order as permissionAutomationOwnerForSession: an exact open root
        // wins over a catalog root that also contains the session, as with nested roots.
        const exactWorkspace = directory ? this.getOpenSessionDirectory(directory) : null;
        const permissionWorkspace = exactWorkspace ?? request.workspaceDirectory;
        return normalizeWorkspaceIdentity(permissionWorkspace) === workspace;
      },
      beginQueuedMessageDispatchClaim: async (sessionId, itemId, lease, requestId, messageId) =>
        endpointRef.endpoint?.ready === true &&
        (await this.queuedMessages.beginDispatchAdmission(
          webviewContext.viewId,
          sessionId,
          itemId,
          lease,
          requestId,
          messageId
        )),
      isQueuedMessageDispatchClaimCurrent: (sessionId, itemId, lease, requestId) => {
        // Revokes the claim if another app stopped the chat since.
        this.continuations.sync();
        return (
          endpointRef.endpoint?.ready === true &&
          !this.queuedMessages.isDispatchRevoked(sessionId) &&
          this.queuedMessages.isDispatchAdmissionCurrent(
            webviewContext.viewId,
            sessionId,
            itemId,
            lease,
            requestId
          )
        );
      },
      completeQueuedMessageDispatchClaim: async (sessionId, itemId, lease, requestId) => {
        const queuedPdfPaths = (this.queuedMessages.list() ?? [])
          .find((message) => message.sessionId === sessionId && message.id === itemId)
          ?.nativePdfs?.flatMap((pdf) => (pdf.contextFile ? [pdf.contextFile.path] : []));
        const persistence = this.queuedMessages.completeDispatchAdmission(
          webviewContext.viewId,
          sessionId,
          itemId,
          lease,
          requestId
        );
        if (!persistence) return false;
        for (const path of queuedPdfPaths ?? []) {
          this.droppedFilesService.deferOwnedFileRemoval(path, sessionId);
        }
        this.postQueuedSessionStatusFor(sessionId, 'busy');
        this.postQueuedMessageSnapshots();
        this.updateSessionReconcileTimer();
        this.queuedPdfCleanupRequested = true;
        this.scheduleQueuedPdfCleanup();
        await persistence;
        return true;
      },
      releaseQueuedMessageDispatchClaim: (sessionId, itemId, lease, requestId) =>
        this.queuedMessages.releaseDispatchAdmission(
          webviewContext.viewId,
          sessionId,
          itemId,
          lease,
          requestId
        ),
      updatePermissionMode: (sessionID, mode, directory, preconfigured, defaultPermission) =>
        preconfigured
          ? this.persistPreconfiguredPermissionMode(
              sessionID,
              mode,
              directory ?? endpointServer.getWorkspaceCwd(),
              true
            )
          : this.updateConfirmedPermissionMode(
              sessionID,
              mode,
              directory ?? endpointServer.getWorkspaceCwd(),
              { defaultPermission }
            ),
      allowPermissionForSession: (sessionID, permission, patterns, directory) =>
        this.allowPermissionForSession(
          sessionID,
          permission,
          patterns,
          directory ?? endpointServer.getWorkspaceCwd()
        ),
      limitV1ApprovalToSession: (sessionID, permission, patterns, directory) =>
        this.limitV1ApprovalToSession(
          sessionID,
          permission,
          patterns,
          directory ?? endpointServer.getWorkspaceCwd()
        ),
      settleSessionRules: (sessionID, directory, send) =>
        this.settleSessionRules(sessionID, directory ?? endpointServer.getWorkspaceCwd(), send),
      updatePermissionRulesForSession: (sessionID, rules, directory, agentRules) =>
        this.updatePermissionRulesForSession(
          sessionID,
          rules,
          directory ?? endpointServer.getWorkspaceCwd(),
          agentRules
        ),
      openReferencedSession: async (session) => {
        if (this.disposing) return;
        if (session.reveal && !session.external) {
          await this.openSession(session.id, session.directory);
          return;
        }
        const cancel = session.reveal
          ? await this.sessionOpenRequests?.publish(session.directory, session.id)
          : undefined;
        try {
          await vscode.commands.executeCommand(
            'vscode.openFolder',
            vscode.Uri.file(session.directory),
            {
              forceNewWindow: true,
            }
          );
        } catch (error) {
          await cancel?.();
          throw error;
        }
      },
      activateSession: async (sessionID, directory, catalogRoot, signal) => {
        const workspacePath = this.getOpenSessionDirectory(catalogRoot);
        if (!workspacePath) throw new Error('Session workspace folder is not open');
        const session = asRecord(
          await this.server.request('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
            directory,
            signal,
          })
        );
        signal?.throwIfAborted();
        const currentWorkspacePath = this.getOpenSessionDirectory(workspacePath);
        if (!currentWorkspacePath) throw new Error('Session workspace folder is not open');
        if (
          session?.id !== sessionID ||
          typeof session.directory !== 'string' ||
          !isSameWorkspacePath(session.directory, directory)
        ) {
          if (session?.id === sessionID && typeof session.directory === 'string') {
            await this.handleSessionTransfer(sessionID, session.directory);
            throw new Error(`Conversation moved to ${session.directory}. Try again.`);
          }
          throw new Error('404 Session not found');
        }
        initialWorkspacePath = currentWorkspacePath;
        if (endpointRef.endpoint) {
          this.setEndpointWorkspace(endpointRef.endpoint, currentWorkspacePath);
        }
        this.reconcilePermissionAutomationOwners();
        if (
          webviewContext.surface === 'sidebar' &&
          this.contextProvider.getOpenWorkspaceRoot(currentWorkspacePath)
        ) {
          await this.contextProvider.selectWorkspace(currentWorkspacePath);
        }
        post({ type: 'context/update', payload: getEndpointContext() });
        this.postSiblingWorkspaceAlerts();
        return session;
      },
      sessionTransferred: (sessionID, directory, originDirectory) =>
        this.handleSessionTransfer(sessionID, directory, undefined, originDirectory),
      hiddenTransferIds: (root) =>
        new Set(
          this.sessionTransferCatalog
            .list(this.server.url ?? '', [root], { includeHidden: true })
            .filter((session) => session.transfer?.hidden)
            .map((session) => session.id)
        ),
      getTransferredSessions: (roots, options) =>
        this.sessionTransferCatalog.list(this.server.url ?? '', roots, options).map((session) => ({
          ...session,
          transfer: {
            ...session.transfer!,
            available: Boolean(
              this.getOpenSessionDirectory(session.directory) ||
              endpointRef.restProxy?.isSessionCatalogEventAuthorized(session.id, session.directory)
            ),
          },
        })),
      hideTransferredSession: async (sessionID, roots) => {
        const hidden = await this.sessionTransferCatalog.hide(
          this.server.url ?? '',
          roots,
          sessionID
        );
        if (hidden) {
          for (const endpoint of this.endpoints) endpoint.restProxy.invalidateSessionCatalog();
          this.post({ type: 'session/catalog-invalidated' });
        }
        return hidden;
      },
    });
    endpointRef.restProxy = restProxy;

    const messageRouter = new MessageRouter(
      createSidebarProviderActions({
        viewId: webviewContext.viewId,
        dictationIntegration: this.dictationIntegration,
        contextProvider: this.contextProvider,
        extensionId: this.extensionId,
        webviewSession,
        setProviderWatchActive: (active) => this.setProviderWatchActive(active),
        setActiveChatModel: (model, modelVisible) => {
          if (webviewContext.surface === 'sidebar') this.activeChatModel = model;
          if (endpointRef.endpoint) {
            endpointRef.endpoint.selectedProviderID = modelVisible ? model?.providerID : undefined;
          }
          this.updateProviderLimitExclusions();
        },
        acknowledgeSessionSeen: (sessionId) => {
          // Legacy seen events have no turn timestamp and may arrive after a newer completion.
          // Only acknowledge the persisted read marker, never whichever turn is current now.
          const seenAt = this.sessionReadState.list()[sessionId];
          if (seenAt !== undefined)
            this.sessionState.acknowledgeCompletedSession(sessionId, seenAt);
        },
        updateSessionReadState: async (sessionId, seenAt) => {
          this.sessionState.acknowledgeCompletedSession(sessionId, seenAt);
          this.sessionState.acknowledgePlanSession(sessionId, seenAt);
          await this.sessionReadState.set(sessionId, seenAt);
        },
        setWebviewFocus: (focused) => {
          if (focused) this.lastFocusedContextViewId = webviewContext.viewId;
          if (endpointRef.endpoint) endpointRef.endpoint.focused = focused;
          if (focused) {
            for (const endpoint of this.endpoints) {
              if (endpoint !== endpointRef.endpoint) endpoint.focused = false;
            }
          }
          this.syncChatFocusContext();
          this.attentionNotifications.update();
        },
        revealPermission: (permissionId) => this.revealPermission(permissionId),
        contextFilesState,
        sessionExportService:
          webviewContext.surface === 'sidebar'
            ? this.sessionExportService
            : new SessionExportService(
                {
                  ...endpointServer,
                  resolveCommand: () => this.server.resolveCommand(),
                  get apiVersion() {
                    return server.apiVersion;
                  },
                  get isAttachOnly() {
                    return server.isAttachOnly;
                  },
                },
                SidebarProvider.EXPORT_TIMEOUT_MS
              ),
        usageReportService: this.usageReportService,
        restProxy,
        getWorkspaceDirectory: () => endpointServer.getWorkspaceCwd(),
        sessionDiffProvider: {
          open: (sessionID, path, directory) =>
            this.sessionDiffProvider.open(
              sessionID,
              path,
              directory,
              endpointServer,
              (candidateSessionID, candidateDirectory) =>
                restProxy.authorizeSessionDirectory(candidateSessionID, candidateDirectory)
            ),
        },
        toolOutputProvider: this.toolOutputProvider,
        server: this.server,
        sessionServer: endpointServer,
        post,
        refreshProviders: () => this.refreshProviderCatalog(),
        providerAuthChanged: () => this.providerAuthChanged(),
        postContext: () => post({ type: 'context/update', payload: getEndpointContext() }),
        selectWorkspace: async (path) => {
          const workspacePath = this.contextProvider.getOpenWorkspaceRoot(path);
          if (!workspacePath) throw new Error('Selected workspace folder is not open');
          initialWorkspacePath = workspacePath;
          if (endpointRef.endpoint) this.setEndpointWorkspace(endpointRef.endpoint, workspacePath);
          this.reconcilePermissionAutomationOwners();
          try {
            if (webviewContext.surface === 'sidebar') {
              await this.contextProvider.selectWorkspace(workspacePath);
            }
          } finally {
            // The endpoint has switched even if persisting the global selection fails.
            post({ type: 'context/update', payload: getEndpointContext() });
          }
          this.postSiblingWorkspaceAlerts();
        },
        postTerminalSelection: (selection) =>
          post({
            type: 'terminal-selection/update',
            payload: selection,
            ...contextFilesState.draftTag,
          }),
        postConfigState: () => this.postConfigState(),
        handleReadyMessage: async (documentId) => {
          try {
            const ready = await webviewSession.handleReady(documentId);
            if (!ready) return;
            post(this.scheduledContinuesMessage(this.quotaContinuations.list()));
            if (endpointRef.endpoint) {
              this.setEndpointReady(
                endpointRef.endpoint,
                endpointRef.endpoint.surface !== 'editor' || bridge.isVisible()
              );
              if (endpointRef.endpoint.surface === 'editor') {
                const editorEndpoint = endpointRef.endpoint as EditorEndpoint;
                editorEndpoint.restoringSessionId = undefined;
              }
            }
          } catch (err) {
            if (endpointRef.endpoint) this.setEndpointReady(endpointRef.endpoint, false);
            throw err;
          }
          this.providerFileRefresh.postStatus();
          void this.recoverPendingPermissionModeFallbacks();
          void endpointRef.restProxy?.refreshOpenProjectWorktrees();
        },
        handleDroppedPaths: (paths) =>
          contextFilesState.handleDroppedPaths(paths, (message) => post(message)),
        handleDroppedContent: (files, directory) =>
          contextFilesState.handleDroppedContent(files, (message) => post(message), directory),
        storePdf: (payload) => {
          const generation = webviewSession.getRequestGeneration();
          const tag = contextFilesState.draftTag;
          return this.storePdf(
            payload,
            (message) => post({ ...message, ...tag }),
            () => this.isEndpointGenerationAvailable(endpointRef.endpoint, generation)
          );
        },
        storeImage: (payload) => {
          const generation = webviewSession.getRequestGeneration();
          const owner = imageOwner();
          const tag = contextFilesState.draftTag;
          return this.storeImage(
            payload,
            (message) => post({ ...message, ...tag }),
            () => this.isEndpointGenerationAvailable(endpointRef.endpoint, generation),
            (contextFile) => this.draftImages.setContextFile(payload.id, contextFile, owner)
          );
        },
        releaseImages: (payload) => this.releaseImages(payload),
        removeContextFile: (path, sentSessionId) =>
          contextFilesState.removeContextFile(path, (message) => post(message), sentSessionId),
        clearContextFiles: (sentSessionId) => contextFilesState.clearContextFiles(sentSessionId),
        pickFiles: () => contextFilesState.pickFiles((message) => post(message)),
        searchFiles: (requestId, query, limit) => {
          const generation = webviewSession.getRequestGeneration();
          const workspaceDirectory = endpointServer.getWorkspaceCwd();
          this.searchFiles(
            requestId,
            query,
            limit,
            workspaceDirectory,
            post,
            fileSearch,
            () =>
              this.isEndpointGenerationAvailable(endpointRef.endpoint, generation) &&
              isSameWorkspacePath(
                endpointRef.endpoint?.workspacePath ?? initialWorkspacePath,
                workspaceDirectory
              )
          );
        },
        runInTerminal: (command, title) =>
          this.runInTerminal(command, title, endpointServer.getWorkspaceCwd()),
        openSessionInTerminal: (sessionId, directory) =>
          this.openSessionInTerminal(sessionId, directory ?? endpointServer.getWorkspaceCwd()),
        openSessionInEditor: (sessionId, title, model, rootSessionId, directory, inWindow) =>
          this.openSessionInEditor(sessionId, title, model, rootSessionId, directory, inWindow),
        openSessionInSidebar: (sessionId, directory) =>
          this.openSessionInSidebar(sessionId, directory),
        openTransferredSession: (sessionId) =>
          this.openTransferredSession(sessionId, webviewContext.viewId),
        importLegacySession: async (sessionId, directory) => {
          try {
            if (this.server.isAttachOnly) {
              await vscode.window.showInformationMessage(
                'Importing local v1 history is not supported in attach-only mode. Import the history on the OpenCode server host.'
              );
              return;
            }
            const workspacePath = this.contextProvider.getOpenWorkspaceRoot(directory);
            if (!workspacePath) throw new Error('Session workspace folder is not open');
            const importer = new LegacySessionImport((method, path, body) =>
              endpointServer.request(method, path, body)
            );
            const importedSessionId = await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: 'Importing v1 conversation into v2',
              },
              () => importer.importCopy({ id: sessionId, title: 'Untitled', directory })
            );
            post({
              type: 'command/open-session',
              payload: { sessionId: importedSessionId, directory },
            });
          } catch (error) {
            void vscode.window.showErrorMessage(
              `Could not import v1 history: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        },
        openNewEditor: () => this.openNewEditor(),
        openNewWindow: () => this.openNewWindow(),
        editorRouteChanged: (route) => this.editorRouteChanged(webviewContext.viewId, route),
        reportConnection: (report) => {
          if (!endpointRef.endpoint) return;
          endpointRef.endpoint.connectionReport = report;
          this.postConnectionNotices();
        },
        dismissConnectionNotice: (kind) => {
          this.dismissedConnectionNotices.add(kind);
          this.postConnectionNotices();
        },
        handleRalphMessage: (msg) => {
          // Otherwise the next start of Varro would still find the chat stopped and end the run.
          if (msg.type === 'ralph/start')
            this.saveContinuations(
              this.continuations.prompted(msg.payload.config.managerSessionId)
            );
          else if (msg.type === 'ralph/resume')
            this.saveContinuations(this.continuations.prompted(msg.payload.managerSessionId));
          this.ralphHost.handleMessage(msg);
        },
        handlePromptCacheMessage: (msg) => {
          if (msg.type === 'promptCache/samples') {
            this.promptCacheObserver.recordHistory(msg.payload.sessionId, msg.payload.samples);
          } else this.promptCacheObserver.sync();
        },
        updateQuotaContinuation: async (update) => {
          try {
            if (
              update.resetAt !== null &&
              !isSameWorkspacePath(
                update.directory,
                this.sessionState.directoryFor(update.sessionId) ?? endpointServer.getWorkspaceCwd()
              )
            )
              throw new Error('The session directory has changed.');
            await this.quotaContinuations.update(update);
          } catch (error) {
            void vscode.window.showWarningMessage(
              `Scheduled Continue: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        },
        updateQueuedMessages: ({ messages, mutationId }) =>
          this.updateQueuedMessages(webviewContext.viewId, messages, mutationId),
        claimQueuedMessage: (payload) => {
          void this.claimQueuedMessage(webviewContext.viewId, payload);
        },
        releaseQueuedMessage: (payload) =>
          this.queuedMessages.releaseDispatchClaim(
            webviewContext.viewId,
            payload.sessionId,
            payload.itemId,
            payload.lease
          ),
        acknowledgeInterruptedSessions: ({ claimId, consumedSessionIds }) =>
          this.acknowledgeInterruptedSessions(webviewContext.viewId, claimId, consumedSessionIds),
        updatePermissionMode: async ({ sessionId, mode }) => {
          if (mode === null) {
            const modes = await this.sessionPermissionModes.set(sessionId, null);
            this.postPermissionModes(modes);
            return;
          }
          await this.persistPreconfiguredPermissionMode(
            sessionId,
            mode,
            this.sessionState.directoryFor(sessionId) ?? endpointServer.getWorkspaceCwd()
          );
        },
        migratePermissionModes: async ({ modes: legacyModes }) => {
          // Browser storage is shared across workspaces. Import local selections only;
          // opening a workspace must never backfill metadata or rules into session history.
          this.postPermissionModes(await this.sessionPermissionModes.setIfAbsent(legacyModes));
        },
        updateSessionModel: async ({ sessionId, model, selectionId }) => {
          if (model) {
            await this.updateSessionSelections(
              sessionId,
              { model },
              this.sessionState.directoryFor(sessionId) ?? endpointServer.getWorkspaceCwd(),
              selectionId
            );
            return;
          }
          const models = await this.sessionSelectedModels.set(sessionId, model);
          this.post({
            type: 'session-models/sync',
            payload: {
              models,
              acknowledgement: selectionId ? { sessionId, selectionId } : undefined,
            },
          });
        },
        migrateSessionModels: async ({ models }) => {
          const migrated = await this.sessionSelectedModels.migrateLegacy(models);
          this.post({ type: 'session-models/sync', payload: { models: migrated } });
        },
        updateSessionPlanState: async (payload) => {
          if (payload.agent) {
            try {
              await this.updateSessionSelections(
                payload.sessionId,
                { agent: payload.agent },
                this.sessionState.directoryFor(payload.sessionId) ??
                  endpointServer.getWorkspaceCwd(),
                payload.selectionId
              );
            } catch (error) {
              // Settle the originating selection even when persistence fails.
              if (payload.selectionId) {
                this.post({
                  type: 'session-plan-state/update',
                  payload: { sessionId: payload.sessionId, selectionId: payload.selectionId },
                });
              }
              throw error;
            }
          }
          if (payload.skippedAt !== undefined) {
            await this.sessionPlanState.set(payload.sessionId, payload.skippedAt);
          }
          if (typeof payload.skippedAt === 'number') {
            this.sessionState.acknowledgePlanSession(payload.sessionId);
          }
          if (payload.skippedAt !== undefined) {
            const update: Extract<
              ExtensionMessage,
              { type: 'session-plan-state/update' }
            >['payload'] = { sessionId: payload.sessionId };
            if (payload.skippedAt !== undefined) update.skippedAt = payload.skippedAt;
            this.post({
              type: 'session-plan-state/update',
              payload: update,
            });
          }
        },
        updateSessionUnreadState: ({ sessionId, directory, kind, unread, markerAt }) => {
          const workspacePath = directory
            ? this.contextProvider.getOpenWorkspaceRoot(directory)
            : endpointRef.endpoint?.workspacePath;
          if (directory && !workspacePath) return;
          if (
            workspacePath &&
            this.sessionState.getSessionWorkspaceMatch(sessionId, workspacePath) === false
          ) {
            return;
          }
          this.sessionState.setSessionUnreadState(
            sessionId,
            kind,
            unread,
            workspacePath ?? undefined,
            markerAt
          );
        },
        updateModelPreferences: async ({ base, preferences }) => {
          const updated = await this.modelPreferences.update(base, preferences);
          this.providerLimitStatusBar.preferencesChanged();
          this.post({ type: 'model-preferences/sync', payload: updated });
        },
        migrateModelPreferences: async (preferences) => {
          const migrated = await this.modelPreferences.migrateLegacy(preferences);
          this.providerLimitStatusBar.preferencesChanged();
          this.post({ type: 'model-preferences/sync', payload: migrated });
        },
        updateDraftImages: ({ images, key }) =>
          this.draftImages.update(
            images,
            key === undefined ? imageOwner() : this.draftImages.owner(webviewContext.viewId, key)
          ),
        handleDraftMessage: (message) => {
          if (message.type === 'composer/draft-commit') {
            contextFilesState.commitDraft(message.payload);
            return;
          }
          contextFilesState.selectDraft(message.payload.key, message.payload.adoptFrom);
          if (!message.payload.restore) return;
          const images = this.draftImages.list(imageOwner());
          if (images.length)
            post({
              type: 'composer/images-sync',
              payload: { images },
              ...contextFilesState.draftTag,
            });
          const terminal = contextFilesState.getTerminalSelection();
          if (terminal)
            post({
              type: 'terminal-selection/update',
              payload: terminal,
              ...contextFilesState.draftTag,
            });
          contextFilesState.postContextFiles(post);
        },
        setMermaidPreviewOpen: (open) => this.setMermaidPreviewOpen(open),
        setActiveRoute: (sessionId) => {
          this.macOSTray?.update();
          const endpoint = endpointRef.endpoint;
          if (!endpoint || sessionId === undefined) return;
          if (endpoint.surface === 'editor') {
            const editorEndpoint = endpoint as EditorEndpoint;
            if (sessionId && editorEndpoint?.restoringSessionId === sessionId) {
              editorEndpoint.restoringSessionId = undefined;
            }
            return;
          }
          if (
            (sessionId === null && endpoint.route.type === 'new-session') ||
            (sessionId !== null &&
              endpoint.route.type === 'session' &&
              endpoint.route.sessionId === sessionId)
          ) {
            return;
          }
          endpoint.route = sessionId
            ? {
                type: 'session',
                sessionId,
                directory:
                  this.sessionState.directoryFor(sessionId) ?? endpoint.workspacePath ?? undefined,
              }
            : { type: 'new-session' };
          this.attentionNotifications.update();
          this.updateStatusBarItem();
        },
      })
    );
    const endpoint = {
      bridge,
      contextFilesState,
      fileSearch,
      messageRouter,
      restProxy,
      webviewSession,
      viewId: webviewContext.viewId,
      surface: webviewContext.surface,
      route: webviewContext.initialRoute,
      workspacePath: initialWorkspacePath,
      siblingAlertsKey: '',
      connectionNoticesKey: '',
      connectionReport: NO_CONNECTION_REPORT,
      schedulesKey: '',
      ready: false,
      focused: false,
    };
    endpointRef.endpoint = endpoint;
    this.endpoints.add(endpoint);
    return endpoint;
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    if (this.disposing) return Promise.resolve();
    return this.webviewSession.resolve(webviewView).catch((err) => {
      logger.error(
        `resolveWebviewView failed: ${err instanceof Error ? err.message : String(err)}`
      );
      if (this.bridge.getView() === webviewView) {
        webviewView.webview.html = '<p>Failed to load Varro webview. Please reload.</p>';
      }
    });
  }

  // Webview focus never reaches VS Code's focusedView or auxiliaryBarFocus keys, so keybindings
  // need Varro's own keys to tell whether a chat has focus.
  private syncChatFocusContext() {
    const surface = [...this.endpoints].find((endpoint) => endpoint.focused)?.surface ?? null;
    if (surface === this.focusedChatSurface) return;
    this.focusedChatSurface = surface;
    void vscode.commands.executeCommand('setContext', CHAT_FOCUSED_CONTEXT, surface !== null);
    void vscode.commands.executeCommand(
      'setContext',
      FOCUSED_CHAT_SURFACE_CONTEXT,
      surface ?? undefined
    );
  }

  private notificationSettings() {
    const config = vscode.workspace.getConfiguration('varro.notifications');
    const configuredSound = config.get<unknown>('sound');
    const sound = asRecord(configuredSound);
    const legacyEnabled = configuredSound === true;
    return {
      native: config.get<boolean>('native', false),
      sound: {
        permission: legacyEnabled || sound?.permission === true,
        question: legacyEnabled || sound?.question === true,
        completed: legacyEnabled || sound?.completed === true,
        'plan-ready': legacyEnabled || sound?.planReady === true,
        'background-stuck': legacyEnabled || sound?.backgroundStuck === true,
      },
    };
  }

  private updateNotificationWindow() {
    if (!this.notificationWindows || this.disposing) return;
    const settings = this.notificationSettings();
    const status = this.server.status;
    const enabled =
      status.state === 'running' &&
      status.eventStream !== 'degraded' &&
      (settings.native || Object.values(settings.sound).some(Boolean));
    void this.notificationWindows.select(
      this.server.url,
      enabled ? this.contextProvider.context.workspacePath : undefined
    );
  }

  private notificationTransfer(sessionID: string) {
    const origin = this.contextProvider.context.workspacePath;
    const directory = this.sessionState.directoryFor(sessionID);
    if (!origin || isSameWorkspacePath(directory, origin)) return undefined;
    const link = this.sessionTransferCatalog.findOriginLink(
      this.server.url,
      origin,
      this.sessionState.sessionLineageFor(sessionID)
    );
    // A move recorded for an ancestor in a different directory doesn't own this chat.
    return !directory || isSameWorkspacePath(directory, link?.directory) ? link : undefined;
  }

  private async notificationWindowUrl(sessionID: string): Promise<string> {
    const selected = this.contextProvider.context.workspacePath ?? undefined;
    const savedWorkspace = vscode.workspace.workspaceFile;
    const hasProject =
      savedWorkspace?.scheme === 'file' || Boolean(vscode.workspace.workspaceFolders?.length);
    const project = hasProject ? this.projectWindowTarget(selected) : undefined;
    const root = this.sessionState.rootSessionIdFor(sessionID);
    const directory = hasProject
      ? (this.sessionState.directoryFor(sessionID) ??
        this.sessionState.directoryFor(root) ??
        selected)
      : selected;
    const query = new URLSearchParams({
      session: sessionID,
      root,
      origin: this.notificationOrigin,
    });
    if (directory) query.set('directory', directory);
    if (project) query.set('project', project.fsPath);
    const uri = vscode.Uri.from({
      scheme: vscode.env.uriScheme,
      authority: this.extensionId,
      path: '/notification',
      query: query.toString(),
    });
    try {
      const url = (await vscode.env.asExternalUri(uri)).toString();
      const key = await this.notificationClickRelay?.remember(uri);
      // The macOS helper can contact the sender before VS Code's URL router gets involved.
      return key && process.platform === 'darwin' && !url.includes('#') ? `${url}#${key}` : url;
    } catch (error) {
      // Without a window callback, retain the old project-only link. Never open scratch as a folder.
      if (!project) throw error;
      logger.warn(
        'Could not route notification to its chat; using the project window instead',
        error
      );
      return `${this.projectWindowUrl(project)}?windowId=_blank`;
    }
  }

  private traySessions(): TraySession[] {
    return projectTraySessions({
      state: this.sessionState,
      serverIdentity: this.server.url,
      readState: this.sessionReadState.list(),
      // A restored webview can know a turn is running before the host sees a busy SSE event.
      // Use the same working indicator as its Stop button, including between-step settling.
      runningSessionIDs: [...this.endpoints].flatMap((endpoint) =>
        endpoint.ready &&
        endpoint.route.type === 'session' &&
        endpoint.webviewSession.isActiveSessionWorking
          ? [endpoint.route.sessionId]
          : []
      ),
      includes: (sessionID) => {
        const directory = this.sessionState.directoryFor(sessionID);
        return (
          Boolean(directory && this.contextProvider.getOpenWorkspaceRoot(directory)) &&
          !this.sessionTrash.isHidden(sessionID) &&
          !this.hiddenSessions.isHidden(sessionID)
        );
      },
      projectFor: (sessionID) => {
        const directory =
          this.sessionState.directoryFor(sessionID) ?? this.contextProvider.context.workspacePath;
        const root = directory
          ? (this.contextProvider.getOpenWorkspaceRoot(directory) ?? directory)
          : '';
        return this.trayProject(root);
      },
    });
  }

  private trayProject(root: string): TrayProject {
    return {
      id: normalizeWorkspaceIdentity(root) ?? root,
      name: (
        vscode.workspace.workspaceFolders?.find((folder) => folder.uri.fsPath === root)?.name ??
        basename(root)
      ).slice(0, 180),
      url: this.projectWindowUrl(this.projectWindowTarget(root)),
    };
  }

  private trayProjects(): TrayProject[] {
    // The editor owns the project catalog, independently of chat context and backend readiness.
    const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    return [...new Set(roots)]
      .map((root) => this.trayProject(root))
      .filter((project) => Boolean(project.url));
  }

  private projectWindowTarget(directory?: string): vscode.Uri | undefined {
    const workspace = vscode.workspace.workspaceFile;
    // A saved multi-root workspace identifies its existing window; one of its folders may not.
    return workspace?.scheme === 'file'
      ? workspace
      : directory
        ? vscode.Uri.file(directory)
        : undefined;
  }

  private projectWindowUrl(target?: vscode.Uri): string {
    if (!target) return '';
    // The built-in file route finds the project window without activating an extension URI handler.
    return vscode.Uri.from({
      scheme: vscode.env.uriScheme,
      authority: 'file',
      path: target.path,
    }).toString();
  }

  private async openNotificationUri(uri: vscode.Uri, forwarded = false): Promise<void> {
    if (this.disposing || uri.authority !== this.extensionId || uri.path !== '/notification')
      return;
    const query = new URLSearchParams(uri.query);
    const sessionID = query.get('session');
    const rootID =
      query.get('root') || (sessionID ? this.sessionState.rootSessionIdFor(sessionID) : '');
    const directory = query.get('directory') || undefined;
    if (
      !sessionID ||
      sessionID.length > 256 ||
      rootID.length > 256 ||
      /\p{Cc}/u.test(sessionID + rootID) ||
      (directory && (directory.length > 4096 || /\p{Cc}/u.test(directory)))
    )
      return;
    try {
      const origin = query.get('origin');
      if (origin && origin !== this.notificationOrigin) {
        // VS Code can route a callback to the active window even while the sender is open.
        if ((await this.notificationClickRelay?.forward(query)) || this.disposing) return;
        const project = query.get('project');
        if (
          vscode.env.remoteName ||
          !project ||
          project.length > 4096 ||
          /\p{Cc}/u.test(project) ||
          !isAbsolute(project)
        ) {
          void vscode.window.showWarningMessage(
            'The Varro window that sent this notification is no longer available.'
          );
          return;
        }
        // An external caller can construct this URI. Show the exact destination before opening it.
        const action = 'Open Project in New Window';
        const choice = await vscode.window.showWarningMessage(
          'The Varro window that sent this notification is no longer available.',
          { modal: true, detail: project },
          action
        );
        if (choice === action) {
          await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(project), {
            forceNewWindow: true,
          });
        }
        return;
      }
      if (forwarded) await vscode.commands.executeCommand('workbench.action.focusWindow');
      await this.retryDeclinedConnection();
      const owner = origin ? await this.findCatalogOwningRoot(sessionID, directory) : undefined;
      await this.revealSession(sessionID, rootID, directory, owner);
    } catch (error: unknown) {
      this.reportNotificationOpenFailure(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Opens the chat an in-app notification is about, wherever that session is shown. */
  private async openNotificationSession(sessionID: string): Promise<void> {
    if (this.disposing) return;
    const directory = this.sessionState.directoryFor(sessionID);
    try {
      await this.retryDeclinedConnection();
      const owner = await this.findCatalogOwningRoot(sessionID, directory);
      await this.revealSession(
        sessionID,
        this.sessionState.rootSessionIdFor(sessionID),
        directory,
        owner
      );
    } catch (error: unknown) {
      this.reportNotificationOpenFailure(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Opening a notification is an explicit action, so it can ask about a refused connection again.
   * In any other state the chat opens at once and shows the server's progress itself.
   */
  private async retryDeclinedConnection(): Promise<void> {
    if (this.server.isConnectionDeclined)
      await this.runtime.ensureServerStarted({ askAgain: true });
  }

  /** Worktrees and nested session directories can belong to an open root through its catalog. */
  private async findCatalogOwningRoot(
    sessionID: string,
    directory: string | undefined
  ): Promise<string | undefined> {
    if (!directory || this.contextProvider.getOpenWorkspaceRoot(directory)) return undefined;
    if (!(await this.restProxy.authorizeSessionDirectory(sessionID, directory))) return undefined;
    return this.restProxy.getAuthorizedSessionOwningRoot(sessionID);
  }

  private reportNotificationOpenFailure(error: Error): void {
    logger.warn('Could not open notification chat', error);
    void vscode.window.showWarningMessage(
      `Varro could not open the notification chat: ${error.message}`
    );
  }

  private async claimSessionOpen() {
    if (!this.sessionOpenRequests || this.disposing) return;
    const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    try {
      const request = await this.sessionOpenRequests.claim(roots);
      if (!request || this.disposing) return;
      if (this.sessionTrash.isHidden(request.id) || this.hiddenSessions.isHidden(request.id))
        return;
      await this.openSession(request.id, request.directory);
    } catch (error) {
      logger.warn('Could not open the sending session', error);
    }
  }

  async openSession(sessionId: string, directory?: string): Promise<void> {
    if (directory && !this.contextProvider.getOpenWorkspaceRoot(directory)) {
      throw new Error('The chat workspace folder is not open in this window.');
    }
    await this.runtime.ensureServerStarted({ askAgain: true });
    const session = asRecord(
      await this.server.request('GET', `/session/${encodeURIComponent(sessionId)}`, undefined, {
        directory,
      })
    );
    if (session?.id !== sessionId || typeof session.directory !== 'string' || !session.directory) {
      throw new Error(`Could not resolve the workspace folder for session ${sessionId}.`);
    }
    if (directory && !isSameWorkspacePath(directory, session.directory)) {
      throw new Error('The chat does not belong to the requested directory.');
    }
    const rootId = this.sessionState.rootSessionIdFor(
      typeof session.parentID === 'string' && session.parentID ? session.parentID : sessionId
    );
    await this.revealSession(sessionId, rootId, session.directory);
  }

  private async revealSession(
    sessionId: string,
    rootId: string,
    directory?: string,
    owningRoot?: string
  ): Promise<void> {
    const workspace = owningRoot ?? directory;
    if (workspace && !this.contextProvider.getOpenWorkspaceRoot(workspace)) {
      throw new Error('The chat workspace folder is not open in this window.');
    }
    if (this.editorPanels.has(this.sessionEditorKey(rootId, directory))) {
      await this.openSessionInEditor(
        sessionId,
        this.sessionState.titleFor(sessionId),
        undefined,
        rootId,
        directory
      );
    } else {
      await this.openSessionInSidebar(sessionId, directory, workspace);
    }
  }

  async openSessionInEditor(
    sessionId: string,
    title?: string,
    model?: ChatModelSelection,
    rootSessionId?: string,
    directory?: string,
    inWindow?: boolean
  ) {
    if (this.disposing) return;
    if (model) {
      try {
        const models = await this.sessionSelectedModels.setIfAbsent(sessionId, model);
        this.post({ type: 'session-models/sync', payload: { models } });
      } catch (err) {
        logger.warn(
          `Failed to persist editor session model: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (this.disposing) return;
    const rootId = rootSessionId || this.sessionState.rootSessionIdFor(sessionId);
    const workspacePath = directory ?? this.sessionState.directoryFor(sessionId);
    const key = this.sessionEditorKey(rootId, workspacePath);
    const existing = this.editorPanels.get(key);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn, false);
      if (existing.route.type !== 'session' || existing.route.sessionId !== sessionId) {
        const nextRoute: WebviewRoute = {
          type: 'session',
          sessionId,
          directory: workspacePath,
          rootSessionId: rootId,
          title,
        };
        existing.route = nextRoute;
        existing.webviewSession.setInitialRoute(nextRoute);
        existing.panel.title = this.editorTitle(nextRoute);
        existing.webviewSession.queueCommand({
          type: 'command/open-session',
          payload: workspacePath ? { sessionId, directory: workspacePath } : { sessionId },
        });
        this.reconcileQueuedMessageOwners();
      } else {
        existing.webviewSession.queueCommand({ type: 'command/highlight-session' });
      }
      existing.webviewSession.requestInputFocus();
      if (inWindow) await this.moveEditorToCompactWindow(existing.panel);
      return;
    }
    const panel = await this.openEditorPanel({
      type: 'session',
      sessionId,
      directory: workspacePath,
      rootSessionId: rootId,
      title,
    });
    if (inWindow && panel) await this.moveEditorToCompactWindow(panel);
  }

  async openSessionInSidebar(sessionId: string, directory?: string, owningRoot = directory) {
    await vscode.commands.executeCommand('varro.chat.focusInput');
    const sidebarEndpoint = [...this.endpoints].find((endpoint) => endpoint.surface === 'sidebar');
    if (owningRoot) {
      const workspacePath = this.contextProvider.getOpenWorkspaceRoot(owningRoot);
      if (!workspacePath) throw new Error('Session workspace folder is not open');
      if (sidebarEndpoint) this.setEndpointWorkspace(sidebarEndpoint, workspacePath);
      this.reconcilePermissionAutomationOwners();
      await this.contextProvider.selectWorkspace(workspacePath);
      this.postSiblingWorkspaceAlerts();
    }
    const rootId = this.sessionState.rootSessionIdFor(sessionId);
    this.editorPanels.get(this.sessionEditorKey(rootId, directory))?.panel.dispose();
    this.webviewSession.queueCommand({
      type: 'command/open-session',
      payload: directory ? { sessionId, directory } : { sessionId },
    });
  }

  async openNewEditor() {
    if (this.disposing) return;
    await this.openEditorPanel({ type: 'new-session' });
  }

  async openNewWindow() {
    if (this.disposing) return;
    const panel = await this.openEditorPanel({ type: 'new-session' });
    if (panel) await this.moveEditorToCompactWindow(panel);
  }

  private async moveEditorToCompactWindow(panel: vscode.WebviewPanel) {
    if (this.disposing) return;
    panel.reveal(panel.viewColumn, false);
    // The move command focuses the auxiliary window before it resolves.
    await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
    await vscode.commands.executeCommand('workbench.action.enableCompactAuxiliaryWindow');
    const endpoint = [...this.editorPanels.values()].find((item) => item.panel === panel);
    endpoint?.webviewSession.enableWindowChatTheme();
  }

  openNewTerminalEditor() {
    const terminal = vscode.window.createTerminal({
      cwd: this.contextProvider.context.workspacePath || undefined,
      location: vscode.TerminalLocation.Editor,
    });
    terminal.show(false);
  }

  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: PersistedEditorState) {
    if (this.disposing) return;
    const route = this.readPersistedEditorRoute(state);
    const viewId = this.readPersistedEditorViewId(state);
    const workspacePath = this.readPersistedEditorWorkspacePath(state);
    await this.attachEditorPanel(
      panel,
      route,
      viewId ?? `editor-${Date.now()}-${++this.nextEditorId}`,
      workspacePath
    );
  }

  private async openEditorPanel(route: WebviewRoute) {
    if (this.disposing) return;
    const panel = vscode.window.createWebviewPanel(
      SidebarProvider.editorViewType,
      this.editorTitle(route),
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true }
    );
    const endpoint = await this.attachEditorPanel(
      panel,
      route,
      `editor-${Date.now()}-${++this.nextEditorId}`
    );
    if (route.type === 'session') endpoint?.webviewSession.requestInputFocus();
    return panel;
  }

  private async attachEditorPanel(
    panel: vscode.WebviewPanel,
    route: WebviewRoute,
    viewId: string,
    restoredWorkspacePath?: string | null
  ) {
    if (this.disposing) return;
    const key = this.editorKey(route, viewId);
    const existing = this.editorPanels.get(key);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn, false);
      panel.dispose();
      return;
    }
    const existingView = [...this.editorPanels.values()].find(
      (endpoint) => endpoint.viewId === viewId
    );
    if (existingView) {
      existingView.panel.reveal(existingView.panel.viewColumn, false);
      panel.dispose();
      return;
    }

    panel.title = this.editorTitle(route);
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'assets', 'icon.png');
    const bridge = new SidebarProviderBridge(this.extensionUri);
    const endpoint = this.createEndpoint(
      bridge,
      this.generatedDependencyTreeGuard,
      {
        viewId,
        surface: 'editor',
        initialRoute: route,
      },
      new SidebarProviderContextFiles(this.droppedFilesService),
      restoredWorkspacePath
    );
    const editorEndpoint: EditorEndpoint = Object.assign(endpoint, {
      key,
      panel,
      route,
      restoringSessionId: route.type === 'session' ? route.sessionId : undefined,
      panelDisposables: [] as vscode.Disposable[],
    });
    this.editorPanels.set(key, editorEndpoint);
    this.postEditorTabsState();
    const retainsContext = panel.options.retainContextWhenHidden === true;
    let wasVisible = panel.visible;
    let wasActive = panel.active;
    const viewStateDisposable = panel.onDidChangeViewState(({ webviewPanel }) => {
      if (this.disposing) return;
      const activeChanged = webviewPanel.active !== wasActive;
      wasActive = webviewPanel.active;
      if (webviewPanel.visible === wasVisible) {
        // Switching splits changes two panels' active flags without changing visibility.
        // Read both flags after VS Code has finished delivering the view-state events.
        if (activeChanged)
          queueMicrotask(() => {
            if (!this.disposing) this.postEditorTabsState(true);
          });
        return;
      }
      wasVisible = webviewPanel.visible;
      if (retainsContext) {
        // Hidden editors retain their document and requests, but hand off automation and queues.
        this.setEndpointReady(endpoint, webviewPanel.visible && endpoint.webviewSession.isReady);
      } else if (webviewPanel.visible) {
        // VS Code restores older tabs with their original, immutable panel options.
        endpoint.webviewSession.resume();
      } else {
        // The document is gone, and with it the requests it was waiting on.
        endpoint.connectionReport = NO_CONNECTION_REPORT;
        this.setEndpointReady(endpoint, false);
        endpoint.webviewSession.suspend();
      }
      this.postEditorTabsState();
    });
    const disposeDisposable = panel.onDidDispose(() => {
      if (this.disposing) return;
      let removed = false;
      for (const [registeredKey, registeredEndpoint] of this.editorPanels) {
        if (registeredEndpoint !== editorEndpoint) continue;
        this.editorPanels.delete(registeredKey);
        removed = true;
      }
      if (removed) this.postEditorTabsState();
      this.endpoints.delete(endpoint);
      this.syncChatFocusContext();
      this.updateProviderLimitExclusions();
      this.setEndpointReady(endpoint, false);
      endpoint.contextFilesState.clearAllDrafts();
      endpoint.fileSearch.dispose();
      endpoint.restProxy.dispose();
      void endpoint.webviewSession.dispose();
      for (const disposable of editorEndpoint.panelDisposables) disposable.dispose();
      editorEndpoint.panelDisposables = [];
      void this.transferEditorDraftState(viewId).catch((err) => {
        logger.warn(
          `Failed to release editor draft attachments: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    });
    editorEndpoint.panelDisposables.push(viewStateDisposable, disposeDisposable);
    await endpoint.webviewSession.resolve(panel);
    if (!retainsContext && !panel.visible) endpoint.webviewSession.suspend();
    return editorEndpoint;
  }

  private editorRouteChanged(viewId: string, route: WebviewRoute) {
    const endpoint = [...this.editorPanels.values()].find((item) => item.viewId === viewId);
    if (!endpoint) return;
    if (route.type === 'session' && !route.rootSessionId) {
      route = {
        ...route,
        rootSessionId: this.sessionState.rootSessionIdFor(route.sessionId),
      };
    }
    if (endpoint.restoringSessionId) {
      if (route.type === 'session' && route.sessionId === endpoint.restoringSessionId) {
        endpoint.restoringSessionId = undefined;
      } else {
        endpoint.bridge.post({
          type: 'command/open-session',
          payload:
            endpoint.route.type === 'session' && endpoint.route.directory
              ? { sessionId: endpoint.restoringSessionId, directory: endpoint.route.directory }
              : { sessionId: endpoint.restoringSessionId },
        });
        return;
      }
    }
    if (
      route.type === 'session' &&
      endpoint.route.type === 'session' &&
      route.sessionId === endpoint.route.sessionId &&
      isPlaceholderSessionTitle(route.title) &&
      !isPlaceholderSessionTitle(endpoint.route.title)
    ) {
      route = { ...route, title: endpoint.route.title };
    }
    const nextKey = this.editorKey(route, viewId);
    if (nextKey !== endpoint.key) {
      if (this.editorPanels.get(endpoint.key) === endpoint) this.editorPanels.delete(endpoint.key);
      const existing = this.editorPanels.get(nextKey);
      if (existing && existing !== endpoint) {
        existing.panel.reveal(existing.panel.viewColumn, false);
        endpoint.panel.dispose();
        return;
      }
      endpoint.key = nextKey;
      this.editorPanels.set(nextKey, endpoint);
    }
    endpoint.panel.title = this.editorTitle(route);
    endpoint.route = route;
    this.attentionNotifications.update();
    endpoint.webviewSession.setInitialRoute(route);
    this.reconcileQueuedMessageOwners();
    this.postEditorTabsState();
    this.updateStatusBarItem();
  }

  private postEditorTabsState(focusOnly = false) {
    const payload = this.editorTabsState();
    if (focusOnly && payload.activeSessionId === this.lastPostedActiveEditorSessionId) return;
    this.lastPostedActiveEditorSessionId = payload.activeSessionId;
    this.post({ type: 'editor-tabs/state', payload });
  }

  private editorKey(route: WebviewRoute, viewId: string) {
    return route.type === 'session'
      ? this.sessionEditorKey(route.rootSessionId || route.sessionId, route.directory)
      : `draft:${viewId}`;
  }

  private sessionEditorKey(rootSessionId: string, directory?: string | null) {
    return `session:${normalizeWorkspaceIdentity(directory) ?? '*'}:${rootSessionId}`;
  }

  private editorTitle(route: WebviewRoute) {
    if (route.type === 'new-session') return 'Varro: New Session';
    return this.editorSessionTitle(route) || 'Varro: Session';
  }

  private editorSessionTitle(route: Extract<WebviewRoute, { type: 'session' }>) {
    const routeTitle = route.title?.trim();
    const stateTitle = this.sessionState.titleFor(route.sessionId)?.trim();
    if (stateTitle && !isPlaceholderSessionTitle(stateTitle)) return stateTitle;
    if (routeTitle && !isPlaceholderSessionTitle(routeTitle)) return routeTitle;
    return stateTitle || routeTitle;
  }

  private readPersistedEditorRoute(state: PersistedEditorState): WebviewRoute {
    if (!state) return { type: 'new-session' };
    const persisted = state['varro.lastOpenedView'];
    if (!persisted || typeof persisted !== 'object') return { type: 'new-session' };
    const route = persisted as Record<string, unknown>;
    if (
      route.type !== 'session' ||
      typeof route.sessionId !== 'string' ||
      this.sessionTrash.isHidden(route.sessionId) ||
      this.hiddenSessions.isHidden(route.sessionId)
    ) {
      return { type: 'new-session' };
    }
    const restoredRoute: WebviewRoute = {
      type: 'session',
      sessionId: route.sessionId,
      rootSessionId: this.sessionState.rootSessionIdFor(route.sessionId),
    };
    if (typeof route.directory === 'string') {
      const directory = this.getOpenSessionDirectory(route.directory);
      if (directory) restoredRoute.directory = directory;
    }
    return restoredRoute;
  }

  private readPersistedEditorViewId(state: PersistedEditorState) {
    const value = state?.['varro.editorViewId'];
    return typeof value === 'string' && /^editor-[A-Za-z0-9-]+$/.test(value) ? value : null;
  }

  private readPersistedEditorWorkspacePath(state: PersistedEditorState) {
    const value = state?.['varro.workspacePath'];
    return typeof value === 'string' ? this.getOpenSessionDirectory(value) : null;
  }

  async initializeProviderFileSignature() {
    await this.providerFileRefresh.initializeSignature();
  }

  startProviderFileObservation() {
    this.providerFileRefresh.setActive(true);
  }

  async handleMessage(msg: WebviewMessage) {
    await this.messageRouter.handleMessage(msg);
  }

  /** The background process judge reviews with the auto-approve chat reviewer model. */
  resolveBackgroundJudgeModel(
    sessionModel: ChatModelSelection | null,
    directory: string | undefined
  ): Promise<ChatModelSelection | null> {
    return this.autoApproveJudge.resolveChatModel(sessionModel ?? undefined, directory);
  }

  post(msg: ExtensionMessage) {
    if (
      msg.type === 'config/update' ||
      msg.type === 'providers/refresh' ||
      msg.type === 'server/status'
    ) {
      for (const endpoint of this.endpoints) endpoint.restProxy.invalidatePromptCompletion();
    }
    let workspaceStructureChanged = false;
    if (msg.type === 'server/event' && msg.payload.type === 'session.next.moved') {
      const sessionId = msg.payload.properties?.sessionID;
      const directory = asRecord(msg.payload.properties?.location)?.directory;
      if (sessionId && typeof directory === 'string') {
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection boundary.
        void this.handleSessionTransfer(sessionId, directory, msg.payload).catch((error: unknown) =>
          logger.warn('Could not follow transferred conversation', error)
        );
      }
      return;
    }
    if (msg.type === 'server/status') {
      this.updateNotificationWindow();
      this.editorMcp.prune();
      if (msg.payload.state !== 'running') this.contextInspector.dispose();
    }
    if (
      msg.type === 'server/event' &&
      msg.payload.type === 'session.deleted' &&
      msg.payload.properties
    )
      this.editorMcp.forget(msg.payload.properties.info.id);
    if (msg.type === 'server/status' && msg.payload.state === 'running') {
      void this.recoverPendingPermissionModeFallbacks();
    }
    if (msg.type === 'server/event') this.postQueuedSessionStatus(msg.payload);
    if (msg.type === 'server/event' && msg.payload.type === 'session.status') {
      const sessionId = msg.payload.properties?.sessionID;
      const status = msg.payload.properties?.status;
      if (sessionId && status)
        this.attentionNotifications.backgroundStuck(
          sessionId,
          status.type === 'busy' && status.background === true && !!status.backgroundStuck
        );
    }
    if (msg.type === 'server/event') this.clearTodoSessionForEvent(msg.payload);
    if (msg.type === 'server/event') this.releaseDeletedEditorRestorations(msg.payload);
    if (msg.type === 'server/event') this.removeDeletedSessionPersistence(msg.payload);
    if (msg.type === 'server/event' && this.shouldDeferWorkspaceEvent(msg.payload)) {
      this.deferredWorkspaceEvents.push(msg.payload);
      if (this.deferredWorkspaceEvents.length > SidebarProvider.MAX_DEFERRED_WORKSPACE_EVENTS) {
        this.deferredWorkspaceEvents.shift();
        logger.warn('Dropped oldest deferred workspace event after reaching the queue limit');
      }
      if (EDITOR_TITLE_EVENT_TYPES.has(msg.payload.type)) this.updateEditorPanelTitles();
      return;
    }
    if (msg.type === 'server/event') this.flushDeferredWorkspaceEvents();
    if (msg.type === 'context/update') {
      const structureKey = this.workspaceStructureKey(msg.payload);
      workspaceStructureChanged = structureKey !== this.lastWorkspaceStructureKey;
      if (workspaceStructureChanged) {
        this.lastWorkspaceStructureKey = structureKey;
        this.updateNotificationWindow();
        this.reconcileWorkspaceMembership(msg.payload);
      }
    }
    this.postToEndpoints(msg);
    if (msg.type === 'server/event' && EDITOR_TITLE_EVENT_TYPES.has(msg.payload.type)) {
      this.updateEditorPanelTitles();
    }
    if (msg.type === 'context/update' && workspaceStructureChanged) {
      this.macOSTray?.update();
      this.postSiblingWorkspaceAlerts();
    }
  }

  private workspaceStructureKey(context: EditorContext) {
    return JSON.stringify([
      normalizeWorkspaceIdentity(context.workspacePath),
      normalizeWorkspaceIdentity(context.workspaceDirectory),
      (context.workspaceFolders ?? []).map((folder) => [
        folder.name,
        normalizeWorkspaceIdentity(folder.path),
      ]),
    ]);
  }

  private sessionTransferRoots() {
    const roots = (this.contextProvider.context.workspaceFolders ?? []).map(
      (folder) => folder.path
    );
    const workspacePath = this.contextProvider.context.workspacePath;
    if (!roots.length && workspacePath) roots.push(workspacePath);
    const workspaceDirectory = this.contextProvider.context.workspaceDirectory;
    if (
      workspaceDirectory &&
      this.getOpenSessionDirectory(workspaceDirectory) &&
      !roots.some((root) => isSameWorkspacePath(root, workspaceDirectory))
    )
      roots.push(workspaceDirectory);
    return roots;
  }

  private async handleSessionTransfer(
    sessionId: string,
    directory: string,
    event?: ServerEvent,
    ownerOriginDirectory?: string
  ) {
    if (
      this.disposing ||
      !isAbsolute(directory) ||
      directory.length > 4096 ||
      /\p{Cc}/u.test(directory)
    )
      return;
    const sourceDirectory = [
      ownerOriginDirectory,
      event?.workspaceDirectory,
      this.sessionState.directoryFor(sessionId),
    ].find(
      (candidate) =>
        candidate &&
        !isSameWorkspacePath(candidate, directory) &&
        this.getOpenSessionDirectory(candidate)
    );
    const affected = [...this.endpoints].filter((endpoint) => {
      const knownOrigin =
        sourceDirectory ||
        (ownerOriginDirectory &&
          this.getOpenSessionDirectory(ownerOriginDirectory) &&
          isSameWorkspacePath(ownerOriginDirectory, endpoint.workspacePath)) ||
        endpoint.restProxy.isSessionCatalogInventoryAuthorized(sessionId) ||
        this.sessionTransferCatalog.get(
          this.server.url ?? '',
          this.sessionTransferRoots(),
          sessionId
        ) ||
        this.sessionState.isSessionInWorkspace(sessionId, endpoint.workspacePath) ||
        (event && this.isEventInEndpointWorkspace(event, endpoint));
      // A webview route alone is not proof that this workspace previously owned the session.
      return Boolean(knownOrigin);
    });
    if (!affected.length) return;
    if (event?.seq !== undefined) {
      for (const endpoint of affected) {
        endpoint.bridge.post({
          type: 'server/event',
          payload: {
            type: 'session.next.moved',
            properties: { sessionID: sessionId },
            seq: event.seq,
            sequenceOnly: true,
          },
        });
      }
    }
    const previousTransfer = this.sessionTransfers.get(sessionId);
    if (
      isSameWorkspacePath(previousTransfer?.directory, directory) &&
      affected.every((endpoint) => previousTransfer?.viewIds.has(endpoint.viewId))
    )
      return;
    const transfer = { directory, viewIds: new Set(affected.map((endpoint) => endpoint.viewId)) };
    this.sessionTransfers.set(sessionId, transfer);
    while (this.sessionTransfers.size > 512)
      this.sessionTransfers.delete(this.sessionTransfers.keys().next().value!);
    // A replayed move must not send a view back to an obsolete location.
    const readOrder = nextReadOrder();
    const session = asRecord(
      await this.server
        .request('GET', `/session/${encodeURIComponent(sessionId)}`)
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection boundary.
        .catch((error: unknown) => {
          if (this.sessionTransfers.get(sessionId) === transfer)
            this.sessionTransfers.delete(sessionId);
          throw error;
        })
    );
    if (
      this.disposing ||
      session?.id !== sessionId ||
      typeof session.directory !== 'string' ||
      !isSameWorkspacePath(session.directory, directory) ||
      this.sessionTransfers.get(sessionId) !== transfer
    ) {
      if (this.sessionTransfers.get(sessionId) === transfer)
        this.sessionTransfers.delete(sessionId);
      return;
    }
    const originEndpoint = affected.find((endpoint) => endpoint.route.type === 'session');
    const previousDirectory = [
      sourceDirectory,
      ownerOriginDirectory,
      event?.workspaceDirectory,
      originEndpoint?.route.type === 'session' ? originEndpoint.route.directory : undefined,
      this.sessionState.directoryFor(sessionId),
    ].find(
      (candidate) =>
        candidate &&
        !isSameWorkspacePath(candidate, directory) &&
        this.getOpenSessionDirectory(candidate)
    );
    const originDirectory = previousDirectory ?? affected[0]!.workspacePath;
    if (originDirectory) {
      await this.sessionTransferCatalog.remember(this.server.url ?? '', session, originDirectory, [
        originDirectory,
      ]);
    }
    if (this.disposing || this.sessionTransfers.get(sessionId) !== transfer) return;
    this.sessionState.handleServerEvent(
      { type: 'session.updated', properties: { info: session } },
      readOrder
    );
    for (const endpoint of affected) {
      if (!this.endpoints.has(endpoint)) continue;
      endpoint.restProxy.invalidateSessionCatalog({ movedSessionID: sessionId });
      const available = await endpoint.restProxy.authorizeSessionDirectory(sessionId, directory);
      if (
        this.disposing ||
        !this.endpoints.has(endpoint) ||
        this.sessionTransfers.get(sessionId) !== transfer
      )
        continue;
      endpoint.bridge.post({
        type: 'session/transferred',
        payload: { sessionId, directory, available },
      });
    }
  }

  /** Show what another OpenCode process did to a session that this window lists or has open. */
  private async refreshExternallyChangedSession(changed: StoredSessionSequence) {
    const { id } = changed;
    const directory = this.server.workspaceDirectory(changed.directory);
    const listed =
      this.isOpenSessionDirectory(directory) ||
      [...this.endpoints].some((endpoint) =>
        endpoint.restProxy.isSessionCatalogEventAuthorized(id, directory)
      );
    if (!listed || this.hiddenSessions.isHidden(id) || this.sessionTrash.isHidden(id)) return;
    const session = asRecord(
      await this.server.request('GET', `/session/${encodeURIComponent(id)}`, undefined, {
        directory,
      })
    );
    if (this.disposing || session?.id !== id) return;
    const event = parseServerEvent({
      type: 'session.updated',
      properties: { info: session },
      transcriptStale: true,
    });
    if (event) this.serverEventBridge.acceptParsedEvent(event);
  }

  private async openTransferredSession(sessionId: string, viewId: string) {
    const transfer = this.sessionTransfers.get(sessionId);
    const endpoint = [...this.endpoints].find((entry) => entry.viewId === viewId);
    if (!endpoint || this.disposing) return;
    const saved = this.sessionTransferCatalog
      .list(this.server.url ?? '', this.sessionTransferRoots())
      .find((session) => session.id === sessionId);
    const directory = transfer?.viewIds.has(viewId) ? transfer.directory : saved?.directory;
    if (!directory) return;
    const session = asRecord(
      await this.server.request('GET', `/session/${encodeURIComponent(sessionId)}`)
    );
    if (this.disposing || session?.id !== sessionId) return;
    if (typeof session.directory !== 'string' || !isSameWorkspacePath(session.directory, directory))
      throw new Error('The conversation moved again. Refresh the session list to find it.');
    // Only an explicit button click can open a folder outside this window's workspace.
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(directory), true);
  }

  private reconcileWorkspaceMembership(context: EditorContext) {
    this.editorMcp.prune();
    const workspaceDirectories = [
      ...(context.workspaceFolders ?? []).map((folder) => folder.path),
      context.workspaceDirectory,
    ].filter((path): path is string => Boolean(path));
    for (const endpoint of this.endpoints) {
      endpoint.restProxy.cancelRequestsOutsideDirectories(workspaceDirectories);
    }
    this.sessionState.removeSessionsOutsideWorkspaceDirectories(workspaceDirectories, (sessionID) =>
      [...this.endpoints].some((endpoint) => {
        const catalogRoot = endpoint.restProxy.getAuthorizedSessionOwningRoot(sessionID);
        return Boolean(
          catalogRoot && workspaceDirectories.some((root) => isSameWorkspacePath(root, catalogRoot))
        );
      })
    );
    const fallbackWorkspacePath = context.workspacePath
      ? this.contextProvider.getOpenWorkspaceRoot(context.workspacePath)
      : workspaceDirectories[0];

    for (const endpoint of this.endpoints) {
      if (!endpoint.workspacePath || this.getOpenSessionDirectory(endpoint.workspacePath)) {
        continue;
      }
      endpoint.restProxy.cancelAllRequests('Workspace folder was removed');
      if (endpoint.surface === 'editor') {
        const editorEndpoint = endpoint as EditorEndpoint;
        editorEndpoint.panel.dispose();
        continue;
      }
      endpoint.workspacePath = fallbackWorkspacePath ?? null;
      endpoint.route = { type: 'new-session' };
      endpoint.contextFilesState.clearContextFiles();
      endpoint.contextFilesState.setTerminalSelection(null);
    }
    this.reconcilePermissionAutomationOwners(true);
    this.reconcileQueuedMessageOwners();
    this.postScheduleSummaries();
  }

  private postToEndpoints(msg: ExtensionMessage) {
    for (const endpoint of this.endpoints) {
      if (msg.type === 'server/event' && msg.payload.type === 'session.created') {
        const info = msg.payload.properties?.info;
        if (
          info?.directory &&
          !info.parentID &&
          endpoint.restProxy.invalidateHistoryOptionsForCreation(info.directory, info.projectID)
        ) {
          // Discovery can change before the session is authorized for this view.
          endpoint.bridge.post({ type: 'session/history-options-invalidated' });
        }
      }
      if (msg.type === 'server/event' && msg.payload.type === 'worktree.updated') {
        const projectID = msg.payload.properties?.projectID;
        // Reload only lists that showed this project's worktree labels.
        if (projectID && endpoint.restProxy.invalidateProjectWorktreeLabels(projectID))
          endpoint.bridge.post({ type: 'session/catalog-invalidated' });
      }
      if (msg.type === 'server/event' && endpoint.missedText) {
        if (endpoint.missedText.chat === this.openChat(endpoint))
          endpoint.missedText.text.observe(msg.payload);
        else endpoint.missedText = undefined;
      }
      if (
        msg.type === 'server/event' &&
        msg.payload.seq === undefined &&
        UNSEQUENCED_TRANSCRIPT_DELTA_EVENT_TYPES.has(msg.payload.type) &&
        !endpoint.bridge.isVisible()
      ) {
        continue;
      }
      if (
        endpoint.surface === 'editor' &&
        !endpoint.webviewSession.isReady &&
        !endpoint.bridge.isVisible() &&
        (msg.type === 'server/event' || msg.type === 'context/update')
      ) {
        continue;
      }
      const endpointMessage =
        msg.type === 'server/event'
          ? this.projectEventForEndpoint(msg, endpoint)
          : msg.type === 'context/update'
            ? { ...msg, payload: this.withWorkspacePath(msg.payload, endpoint.workspacePath) }
            : msg;
      if (endpointMessage) this.postEndpointMessage(endpoint, endpointMessage, msg);
      else if (msg.type === 'server/event') this.refreshCatalogEventForEndpoint(msg, endpoint);
    }
  }

  private postEndpointMessage(
    endpoint: WebviewEndpoint,
    message: ExtensionMessage,
    original: ExtensionMessage
  ) {
    // Catalog projections omit metadata, rules and sequence-only markers.
    if (
      original.type === 'server/event' &&
      original.payload.type === 'session.created' &&
      !original.payload.sequenceOnly &&
      this.permissionAutomationOwnerViewIds.has(endpoint.viewId)
    ) {
      const info = original.payload.properties?.info;
      if (info && isSafePersistedSessionId(info.id) && isUnconfiguredRoot(info)) {
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejections are logged at this boundary.
        void this.initializeExternalPermissionMode(endpoint, info.id).catch((err: unknown) =>
          logger.warn(`Could not set permissions for external session ${info.id}`, err)
        );
      }
    }
    endpoint.bridge.post(message);
  }

  private openChat(endpoint: WebviewEndpoint) {
    return endpoint.route.type === 'session' ? endpoint.route.sessionId : '';
  }

  private projectEventForEndpoint(
    msg: Extract<ExtensionMessage, { type: 'server/event' }>,
    endpoint: WebviewEndpoint
  ): Extract<ExtensionMessage, { type: 'server/event' }> | null {
    if (this.isEventInEndpointWorkspace(msg.payload, endpoint)) return msg;
    const sessionIDs = getWorkspaceSessionIdsForEvent(msg.payload);
    const transcriptEvent = TRANSCRIPT_EVENT_TYPE.test(msg.payload.type);
    if (
      transcriptEvent ||
      msg.payload.type === 'session.status' ||
      msg.payload.type === 'session.updated' ||
      msg.payload.type === 'session.deleted'
    ) {
      if (
        sessionIDs.length &&
        sessionIDs.every((id) =>
          this.sessionTransferCatalog.get(this.server.url ?? '', this.sessionTransferRoots(), id)
        )
      )
        return msg;
    }
    const directory = this.getEventDirectory(msg.payload, sessionIDs);
    const catalogEvent = WORKSPACE_CATALOG_EVENT_TYPES.has(msg.payload.type);
    const attentionEvent = WORKSPACE_ATTENTION_EVENT_TYPES.has(msg.payload.type);
    // Attention and transcript events follow the session's catalog root, as pending snapshots
    // do; another root's view would show a prompt and then drop it on its next snapshot.
    const ownedByCatalogRoot =
      sessionIDs.length > 0 &&
      sessionIDs.every(
        (sessionID) =>
          endpoint.restProxy.isSessionCatalogInventoryAuthorized(sessionID, directory) &&
          (!endpoint.workspacePath ||
            isSameWorkspacePath(
              endpoint.restProxy.getAuthorizedSessionOwningRoot(sessionID),
              endpoint.workspacePath
            ))
      );
    // Nested folders, project worktrees, and subagents of moved conversations stream into the
    // view that lists them.
    if (transcriptEvent) return ownedByCatalogRoot ? msg : null;
    const catalogAuthorized = attentionEvent
      ? ownedByCatalogRoot
      : sessionIDs.length > 0 &&
        sessionIDs.every((sessionID) =>
          endpoint.restProxy.isSessionCatalogEventAuthorized(sessionID, directory)
        );
    if (
      (!catalogEvent && !attentionEvent) ||
      (attentionEvent && !catalogAuthorized) ||
      (catalogEvent && !this.isEventInOpenWorkspace(msg.payload) && !catalogAuthorized)
    ) {
      return null;
    }

    if (attentionEvent) return msg;

    const projected = projectWorkspaceCatalogEvent(msg.payload);
    const { seq: _seq, sequenceOnly: _sequenceOnly, ...event } = projected;
    return { type: 'server/event', payload: event as ServerEvent };
  }

  private refreshCatalogEventForEndpoint(
    msg: Extract<ExtensionMessage, { type: 'server/event' }>,
    endpoint: WebviewEndpoint
  ) {
    if (
      !WORKSPACE_CATALOG_EVENT_TYPES.has(msg.payload.type) &&
      !WORKSPACE_ATTENTION_EVENT_TYPES.has(msg.payload.type)
    ) {
      return;
    }
    const sessionIDs = getWorkspaceSessionIdsForEvent(msg.payload);
    if (sessionIDs.length === 0) return;
    const directory = this.getEventDirectory(msg.payload, sessionIDs);
    void endpoint.restProxy
      .refreshSessionCatalogEventAuthorization(sessionIDs, directory)
      .then((authorized) => {
        if (!authorized || !this.endpoints.has(endpoint)) return;
        // Authorization can finish after the request was answered; a late ask must not
        // resurrect a prompt whose reply already reached this view.
        if (this.isResolvedAttentionAsk(msg.payload)) return;
        // Verification can identify an internal helper or recycled session that the bridge
        // could not suppress when the event arrived.
        if (
          sessionIDs.some((sessionID) =>
            [sessionID, this.sessionState.rootSessionIdFor(sessionID)].some(
              (id) => this.sessionTrash.isHidden(id) || this.hiddenSessions.isHidden(id)
            )
          )
        )
          return;
        const projected = this.projectEventForEndpoint(msg, endpoint);
        if (projected) this.postEndpointMessage(endpoint, projected, msg);
      })
      .catch(() => undefined);
  }

  private isResolvedAttentionAsk(event: ServerEvent) {
    if (!ATTENTION_ASK_EVENT_TYPES.has(event.type)) return false;
    const properties = asRecord(event.properties);
    const props = asRecord(properties?.info) ?? properties;
    const id = [props?.id, props?.requestID, props?.permissionID].find(
      (value): value is string => typeof value === 'string' && value.length > 0
    );
    return Boolean(id && !this.sessionState.pending.has(id));
  }

  private getEventDirectory(event: ServerEvent, sessionIDs: readonly string[]) {
    if (event.workspaceDirectory) return event.workspaceDirectory;
    if (event.type === 'session.created' || event.type === 'session.updated') {
      const info = asRecord(event.properties?.info);
      if (typeof info?.directory === 'string') return info.directory;
    }
    for (const sessionID of sessionIDs) {
      const directory = this.sessionState.directoryFor(sessionID);
      if (directory) return directory;
    }
    return undefined;
  }

  private isEventInOpenWorkspace(event: ServerEvent) {
    if (event.workspaceDirectory) {
      return this.isOpenSessionDirectory(event.workspaceDirectory);
    }
    return getWorkspaceSessionIdsForEvent(event).some((sessionID) => {
      const directory = this.sessionState.directoryFor(sessionID);
      return Boolean(directory && this.isOpenSessionDirectory(directory));
    });
  }

  private releaseDeletedEditorRestorations(event: ServerEvent) {
    if (event.type !== 'session.deleted') return;
    const deletedSessionId = event.properties?.info?.id || event.properties?.sessionID;
    if (!deletedSessionId) return;
    for (const endpoint of this.editorPanels.values()) {
      const restoringSessionId = endpoint.restoringSessionId;
      if (
        restoringSessionId &&
        (restoringSessionId === deletedSessionId ||
          this.sessionState.rootSessionIdFor(restoringSessionId) === deletedSessionId)
      ) {
        endpoint.restoringSessionId = undefined;
      }
    }
  }

  private removeDeletedSessionPersistence(event: ServerEvent) {
    if (event.type !== 'session.deleted') return;
    const sessionId = event.properties?.info?.id || event.properties?.sessionID;
    if (!sessionId) return;
    this.sessionSelectionUpdatedAt.delete(sessionId);
    this.sessionSelectionOrder.delete(sessionId);
    const cleanup = Promise.all([
      this.sessionPermissionModes.removeSession(sessionId),
      this.sessionSelectedModels.removeSession(sessionId),
      this.sessionPlanState.removeSession(sessionId),
      Promise.resolve().then(() =>
        this.sessionTransferCatalog.remove(this.server.url ?? '', sessionId)
      ),
    ]);
    void cleanup.catch(
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection reasons are normalized for logging at this boundary.
      (error: unknown) => {
        logger.warn(
          `Failed to remove persisted state for deleted session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    );
  }

  /** A todo marker lasts until the next prompt reaches the session, or the session is deleted. */
  private clearTodoSessionForEvent(event: ServerEvent) {
    let pending: Promise<string[]> | undefined;
    if (event.type === 'session.deleted') {
      const sessionId = event.properties?.info?.id || event.properties?.sessionID;
      if (sessionId) pending = this.todoSessions.remove(sessionId);
    } else if (event.type === 'session.next.prompt.admitted') {
      const sessionId = event.properties?.sessionID;
      const timestamp = event.properties?.timestamp;
      if (sessionId) {
        pending = this.todoSessions.clearForPrompt(
          sessionId,
          typeof timestamp === 'number' ? timestamp : Date.now()
        );
      }
    } else if (event.type === 'message.updated') {
      const info = asRecord(event.properties?.info);
      const created = asRecord(info?.time)?.created;
      if (
        info?.role === 'user' &&
        typeof info.sessionID === 'string' &&
        typeof created === 'number'
      ) {
        pending = this.todoSessions.clearForPrompt(info.sessionID, created);
      }
    }
    void pending?.catch(
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection reasons are normalized for logging at this boundary.
      (error: unknown) => {
        logger.warn(
          `Failed to update todo session marker: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    );
  }

  private postQueuedSessionStatus(event: ServerEvent) {
    let sessionId: string | undefined;
    let status: 'busy' | 'idle' | undefined;
    if (event.type === 'session.status') {
      sessionId = event.properties?.sessionID;
      const statusType = event.properties?.status?.type;
      if (statusType === 'busy' || statusType === 'idle') status = statusType;
      else if (statusType === 'retry') status = 'busy';
    } else if (event.type === 'session.idle') {
      sessionId = event.properties?.sessionID;
      status = 'idle';
    } else if (event.type === 'message.updated') {
      const info = asRecord(event.properties?.info);
      const time = asRecord(info?.time);
      if (
        info?.role === 'assistant' &&
        typeof time?.completed === 'number' &&
        typeof info.sessionID === 'string' &&
        !this.sessionState.busy.has(info.sessionID)
      ) {
        sessionId = info.sessionID;
        status = 'idle';
      }
    }
    if (!sessionId || !status) return;
    this.postQueuedSessionStatusFor(sessionId, status);
  }

  private postQueuedSessionStatusFor(sessionId: string, status: 'busy' | 'idle') {
    if (!(this.queuedMessages.list() ?? []).some((message) => message.sessionId === sessionId)) {
      return;
    }
    const currentStatus =
      status === 'idle' && this.sessionState.busy.has(sessionId) ? 'busy' : status;
    for (const endpoint of this.endpoints) {
      if (!endpoint.ready) continue;
      endpoint.bridge.post({
        type: 'queued-messages/session-status',
        payload: { sessionId, status: currentStatus },
      });
    }
  }

  private shouldDeferWorkspaceEvent(event: ServerEvent) {
    if (event.workspaceDirectory) return false;
    if (WORKSPACE_CATALOG_EVENT_TYPES.has(event.type)) return false;
    const sessionIDs = getWorkspaceSessionIdsForEvent(event);
    return sessionIDs.some((sessionID) => !this.sessionState.directoryFor(sessionID));
  }

  private flushDeferredWorkspaceEvents() {
    if (this.deferredWorkspaceEvents.length === 0) return;
    const ready: ServerEvent[] = [];
    const pending: ServerEvent[] = [];
    for (const event of this.deferredWorkspaceEvents) {
      (this.shouldDeferWorkspaceEvent(event) ? pending : ready).push(event);
    }
    this.deferredWorkspaceEvents.splice(0, this.deferredWorkspaceEvents.length, ...pending);
    for (const event of ready) {
      this.postToEndpoints({ type: 'server/event', payload: event });
      if (EDITOR_TITLE_EVENT_TYPES.has(event.type)) this.updateEditorPanelTitles();
    }
  }

  private scheduleSessionDirectoryReconciliation() {
    if (this.sessionDirectoryReconciliationScheduled) return;
    this.sessionDirectoryReconciliationScheduled = true;
    queueMicrotask(() => {
      this.sessionDirectoryReconciliationScheduled = false;
      if (this.disposing) return;
      this.flushDeferredWorkspaceEvents();
      this.reconcilePermissionAutomationOwners(true);
      void this.recoverPendingPermissionModeFallbacks();
    });
  }

  private isEventInEndpointWorkspace(event: ServerEvent, endpoint: WebviewEndpoint) {
    if (!endpoint.workspacePath) return true;
    const workspaceDirectory = this.contextProvider.context.workspaceDirectory;
    const workspaceDirectoryIsOpenRoot = Boolean(
      workspaceDirectory && this.contextProvider.getOpenWorkspaceRoot(workspaceDirectory)
    );
    const sessionIDs = getWorkspaceSessionIdsForEvent(event);
    if (event.workspaceDirectory) {
      if (
        workspaceDirectory &&
        isSameWorkspacePath(event.workspaceDirectory, workspaceDirectory) &&
        (!workspaceDirectoryIsOpenRoot ||
          (sessionIDs.length > 0 &&
            sessionIDs.every(
              (sessionID) => this.sessionState.workspaceScopeFor(sessionID) === 'workspace'
            )))
      ) {
        return true;
      }
      return isSameWorkspacePath(event.workspaceDirectory, endpoint.workspacePath);
    }
    if (sessionIDs.length === 0) return WORKSPACE_INDEPENDENT_EVENT_TYPES.has(event.type);
    let knownMatch = false;
    for (const sessionID of sessionIDs) {
      const directory = this.sessionState.directoryFor(sessionID);
      if (
        workspaceDirectory &&
        isSameWorkspacePath(directory, workspaceDirectory) &&
        (!workspaceDirectoryIsOpenRoot ||
          this.sessionState.workspaceScopeFor(sessionID) === 'workspace')
      ) {
        knownMatch = true;
        continue;
      }
      const match = this.sessionState.getSessionWorkspaceMatch(sessionID, endpoint.workspacePath);
      if (match === false) return false;
      if (match === true) knownMatch = true;
    }
    return knownMatch;
  }

  private isOpenSessionDirectory(directory: string) {
    return Boolean(this.getOpenSessionDirectory(directory));
  }

  private getOpenSessionDirectory(directory: string): string | null {
    const workspaceRoot = this.contextProvider.getOpenWorkspaceRoot(directory);
    if (workspaceRoot) return workspaceRoot;
    const workspaceDirectory = this.contextProvider.context.workspaceDirectory;
    return workspaceDirectory && isSameWorkspacePath(directory, workspaceDirectory)
      ? workspaceDirectory
      : null;
  }

  private permissionAutomationFor(viewId: string) {
    const workspace =
      this.permissionAutomationOwnerWorkspaces.get(viewId) ??
      normalizeWorkspaceIdentity(
        [...this.endpoints].find((endpoint) => endpoint.viewId === viewId)?.workspacePath
      ) ??
      '*';
    return {
      owner: this.permissionAutomationOwnerViewIds.has(viewId),
      lease: this.permissionAutomationLeases.get(workspace) ?? 0,
    };
  }

  private setEndpointReady(endpoint: WebviewEndpoint, ready: boolean) {
    if (!ready) this.dictationIntegration.release(endpoint.viewId);
    if (endpoint.ready === ready) return;
    endpoint.ready = ready;
    if (!ready) endpoint.siblingAlertsKey = '';
    if (!ready) endpoint.connectionNoticesKey = '';
    if (!ready) endpoint.schedulesKey = '';
    if (!ready) {
      for (const [sessionId, viewId] of this.deferredInterruptedRecoveryOwners) {
        if (viewId === endpoint.viewId) this.deferredInterruptedRecoveryOwners.delete(sessionId);
      }
    }
    if (!ready) this.queuedMessages.releaseDispatchClaimsForView(endpoint.viewId);
    if (!this.disposing) this.reconcileQueuedMessageOwners();
    this.reconcilePermissionAutomationOwners();
    this.postSiblingWorkspaceAlerts();
    this.postConnectionNotices();
    this.postScheduleSummaries();
    if (ready && !this.disposing) this.schedules.wake();
  }

  private reconcilePermissionAutomationOwners(resendActionable = false) {
    const owners: WebviewEndpoint[] = [];
    const workspaceGroups = new Map<string, WebviewEndpoint[]>();
    for (const endpoint of this.endpoints) {
      if (!endpoint.ready) continue;
      const key = normalizeWorkspaceIdentity(endpoint.workspacePath) ?? '*';
      const group = workspaceGroups.get(key) ?? [];
      group.push(endpoint);
      workspaceGroups.set(key, group);
    }
    for (const group of workspaceGroups.values()) {
      const current = group.find((endpoint) =>
        this.permissionAutomationOwnerViewIds.has(endpoint.viewId)
      );
      owners.push(group.find((endpoint) => endpoint.surface === 'sidebar') ?? current ?? group[0]!);
    }
    const nextOwnerViewIds = new Set(owners.map((endpoint) => endpoint.viewId));
    const nextOwnerWorkspaces = new Map(
      owners.map((endpoint) => [
        endpoint.viewId,
        normalizeWorkspaceIdentity(endpoint.workspacePath) ?? '*',
      ])
    );
    const previousOwnerByWorkspace = new Map(
      [...this.permissionAutomationOwnerWorkspaces].map(([viewId, workspace]) => [
        workspace,
        viewId,
      ])
    );
    const nextOwnerByWorkspace = new Map(
      [...nextOwnerWorkspaces].map(([viewId, workspace]) => [workspace, viewId])
    );
    if (
      nextOwnerViewIds.size === this.permissionAutomationOwnerViewIds.size &&
      [...nextOwnerViewIds].every(
        (viewId) =>
          this.permissionAutomationOwnerViewIds.has(viewId) &&
          this.permissionAutomationOwnerWorkspaces.get(viewId) === nextOwnerWorkspaces.get(viewId)
      )
    ) {
      if (resendActionable) this.postPendingPermissionActionables();
      this.reconcileInterruptedRecoveryOwners(owners);
      return;
    }
    for (const workspace of new Set([
      ...previousOwnerByWorkspace.keys(),
      ...nextOwnerByWorkspace.keys(),
    ])) {
      if (previousOwnerByWorkspace.get(workspace) === nextOwnerByWorkspace.get(workspace)) continue;
      if (nextOwnerByWorkspace.has(workspace)) {
        this.permissionAutomationLeases.set(workspace, ++this.nextPermissionAutomationLease);
      } else {
        this.permissionAutomationLeases.delete(workspace);
      }
    }
    this.permissionAutomationOwnerViewIds.clear();
    this.permissionAutomationOwnerWorkspaces.clear();
    for (const viewId of nextOwnerViewIds) this.permissionAutomationOwnerViewIds.add(viewId);
    for (const [viewId, workspace] of nextOwnerWorkspaces) {
      this.permissionAutomationOwnerWorkspaces.set(viewId, workspace);
    }
    for (const endpoint of this.endpoints) {
      if (!endpoint.webviewSession.isReady) continue;
      endpoint.bridge.post({
        type: 'permission-automation/update',
        payload: this.permissionAutomationFor(endpoint.viewId),
      });
    }
    this.postPendingPermissionActionables();
    this.reconcileInterruptedRecoveryOwners(owners);
  }

  private postPendingPermissionActionables() {
    for (const permissionId of this.unownedPermissionActionables) {
      if (!this.sessionState.pending.has(permissionId)) {
        this.unownedPermissionActionables.delete(permissionId);
      }
    }
    for (const [permissionId, request] of this.sessionState.pending) {
      if (request.kind !== 'permission') continue;
      const owner = this.permissionAutomationOwnerForSession(request.sessionID);
      if (!owner) {
        const directory = this.sessionState.directoryFor(request.sessionID);
        // Requests from other windows' folders have no owner here by design. Log
        // each one once so a missing prompt stays diagnosable without log noise.
        if (directory && !this.unownedPermissionActionables.has(permissionId)) {
          this.unownedPermissionActionables.add(permissionId);
          logger.info(
            `Permission ${permissionId} for session ${request.sessionID} in ${directory} ` +
              'has no permission owner view in this window'
          );
        }
        continue;
      }
      this.unownedPermissionActionables.delete(permissionId);
      owner.bridge.post({
        type: 'permission/actionable',
        payload: { permissionId },
      });
    }
  }

  private permissionAutomationOwnerForSession(sessionID: string) {
    const directory = this.sessionState.directoryFor(sessionID);
    const owners = [...this.endpoints].filter(
      (endpoint) => endpoint.ready && this.permissionAutomationOwnerViewIds.has(endpoint.viewId)
    );
    // The lease check resolves the same owning root: an exact open root, else the catalog root.
    // A session in an open root belongs only to that root, even while no view there is ready.
    const exactRoot = directory ? this.getOpenSessionDirectory(directory) : null;
    if (exactRoot) {
      return owners.find((endpoint) => isSameWorkspacePath(endpoint.workspacePath, exactRoot));
    }
    // Nested folders, project worktrees, and moved conversations belong to the open root
    // whose session catalog authorizes them.
    return owners.find((endpoint) => {
      const catalogRoot = endpoint.restProxy.getAuthorizedSessionOwningRoot(sessionID);
      return Boolean(catalogRoot && isSameWorkspacePath(catalogRoot, endpoint.workspacePath));
    });
  }

  private currentChatPermissionMode(owner: WebviewEndpoint): PermissionMode | undefined {
    const focused = this.resolveContextEndpoint(this.lastFocusedContextViewId);
    const current =
      focused.ready &&
      focused.bridge.isVisible() &&
      isSameWorkspacePath(focused.workspacePath, owner.workspacePath)
        ? focused
        : owner;
    const active = this.openChat(current);
    if (!active) return undefined;
    if (this.permissionAutomationOwnerForSession(active) !== owner) return 'default';
    for (const id of this.sessionState.sessionLineageFor(active)) {
      if (this.permissionModeQueues.has(id)) return 'default';
      const mode = this.sessionPermissionModes.get(id);
      if (mode) return mode;
    }
    return 'default';
  }

  private async initializeExternalPermissionMode(owner: WebviewEndpoint, sessionID: string) {
    const setting = readExternalPermissionMode();
    if (setting === 'default' || !owner.workspacePath) return;
    const directory = this.sessionState.directoryFor(sessionID);
    const lease = this.permissionAutomationFor(owner.viewId).lease;
    const serverURL = this.server.url;
    const isCurrent = () =>
      !this.disposing &&
      this.server.url === serverURL &&
      this.permissionAutomationFor(owner.viewId).lease === lease &&
      this.permissionAutomationOwnerForSession(sessionID) === owner &&
      isSameWorkspacePath(directory, this.sessionState.directoryFor(sessionID)) &&
      !this.hiddenSessions.isHidden(sessionID) &&
      !this.sessionTrash.isHidden(sessionID) &&
      readExternalPermissionMode() === setting;
    if (!directory || this.sessionPermissionModes.get(sessionID) || !isCurrent()) return;

    // Snapshot the source before any reads. Switching tabs must not change a handoff's mode.
    const mode =
      setting === 'inherit'
        ? (this.currentChatPermissionMode(owner) ??
          readDefaultPermissionMode(
            vscode.workspace.getConfiguration('varro', vscode.Uri.file(owner.workspacePath))
          ))
        : setting;
    if (mode === 'default' || this.permissionModeQueues.has(sessionID)) return;

    const signal = AbortSignal.timeout(5_000);
    // Creation can arrive before the POST response, especially for an unmarked V1 fork.
    if (this.pendingSessionCreations.size) {
      const created = await raceAgainstAbort(Promise.all(this.pendingSessionCreations), signal);
      if (created.some((session) => asRecord(session)?.id === sessionID) || !isCurrent()) return;
    }
    const session = asRecord(
      await raceAgainstAbort(
        this.server.request('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
          directory,
          signal,
        }),
        signal
      )
    );
    if (
      session?.id !== sessionID ||
      typeof session.directory !== 'string' ||
      !isSameWorkspacePath(session.directory, directory) ||
      this.sessionPermissionModes.get(sessionID) ||
      this.permissionModeQueues.has(sessionID) ||
      !isCurrent()
    )
      return;
    if (this.sessionPermissionModes.restoreSessionMetadata(session)) this.postPermissionModes();
    if (!isUnconfiguredRoot(session)) return;
    await this.updateConfirmedPermissionMode(sessionID, mode, directory, {
      external: { session, isCurrent },
    });
  }

  private reconcileInterruptedRecoveryOwners(owners: WebviewEndpoint[]) {
    const activeClaim = this.interruptedRecoveryClaim;
    if (activeClaim) {
      const owner = owners.find((candidate) => candidate.viewId === activeClaim.viewId);
      if (!owner || !isSameWorkspacePath(owner.workspacePath, activeClaim.workspacePath)) {
        this.interruptedRecoveryClaim = null;
      }
    }
    if (this.interruptedRecoveryClaim) return;
    const candidates = this.sessionState
      .claimInterruptedSessions()
      .filter((session) => !this.deferredInterruptedRecoveryOwners.has(session.id));
    const owner = owners.find((candidate) =>
      candidates.some((session) => {
        const directory = session.directory ?? this.sessionState.directoryFor(session.id);
        return directory ? isSameWorkspacePath(directory, candidate.workspacePath) : false;
      })
    );
    if (!owner) return;
    const sessions = candidates.filter((session) => {
      const directory = session.directory ?? this.sessionState.directoryFor(session.id);
      return directory ? isSameWorkspacePath(directory, owner.workspacePath) : false;
    });
    if (sessions.length === 0) return;
    const claim = {
      claimId: ++this.nextInterruptedRecoveryClaimId,
      sessionIds: sessions.map((session) => session.id),
      viewId: owner.viewId,
      workspacePath: owner.workspacePath,
    };
    this.interruptedRecoveryClaim = claim;
    void owner.webviewSession.deliverInterruptedSessions(claim.claimId, sessions);
  }

  private async acknowledgeInterruptedSessions(
    viewId: string,
    claimId: number,
    consumedSessionIds: readonly string[]
  ) {
    const claim = this.interruptedRecoveryClaim;
    if (!claim || claim.viewId !== viewId || claim.claimId !== claimId) return;
    const claimSessionIds = new Set(claim.sessionIds);
    const consumed = [...new Set(consumedSessionIds)].filter((id) => claimSessionIds.has(id));
    const consumedSet = new Set(consumed);
    await this.sessionState.acknowledgeInterruptedSessions(consumed);
    this.interruptedRecoveryClaim = null;
    for (const sessionId of claim.sessionIds) {
      if (consumedSet.has(sessionId)) this.deferredInterruptedRecoveryOwners.delete(sessionId);
      else this.deferredInterruptedRecoveryOwners.set(sessionId, claim.viewId);
    }
    const owners = [...this.endpoints].filter(
      (endpoint) => endpoint.ready && this.permissionAutomationOwnerViewIds.has(endpoint.viewId)
    );
    this.reconcileInterruptedRecoveryOwners(owners);
  }

  private async claimQueuedMessage(
    viewId: string,
    payload: Extract<WebviewMessage, { type: 'queued-messages/claim' }>['payload']
  ) {
    // A chat that another Varro app just stopped also becomes idle. Pick up its Stop first.
    if (payload.mode !== 'steer') await this.continuations.refresh();
    const endpoint = [...this.endpoints].find((item) => item.viewId === viewId);
    const claim = endpoint?.ready
      ? this.queuedMessages.claimDispatch(
          viewId,
          payload.sessionId,
          payload.itemId,
          (candidateViewId) => this.isQueueViewEligible(candidateViewId),
          payload.mode
        )
      : null;
    const result: Extract<ExtensionMessage, { type: 'queued-messages/claim-result' }>['payload'] = {
      ...payload,
      granted: claim !== null,
    };
    if (claim) result.lease = claim.lease;
    else if (endpoint?.ready && !this.queuedMessages.has(payload.sessionId, payload.itemId)) {
      result.deniedReason = 'missing';
    }
    endpoint?.bridge.post({
      type: 'queued-messages/claim-result',
      payload: result,
    });
  }

  private isQueueViewEligible(viewId: string) {
    return [...this.endpoints].some((endpoint) => endpoint.viewId === viewId && endpoint.ready);
  }

  private revealPermission(permissionId: string) {
    this.sessionState.revealPermission(permissionId);
    this.reconcilePermissionAutomationOwners();
    const sessionID = this.sessionState.pending.get(permissionId)?.sessionID;
    const owner = sessionID ? this.permissionAutomationOwnerForSession(sessionID) : undefined;
    owner?.bridge.post({ type: 'permission/actionable', payload: { permissionId } });
  }

  private postPermissionModes(modes = this.sessionPermissionModes.list()) {
    const recoveringSessionIds = this.sessionPermissionModes.pendingSafeFallbackSessionIds();
    const payload: Extract<ExtensionMessage, { type: 'permission-modes/sync' }>['payload'] = {
      modes,
    };
    if (recoveringSessionIds.length > 0) payload.recoveringSessionIds = recoveringSessionIds;
    this.post({
      type: 'permission-modes/sync',
      payload,
    });
  }

  private recoverPendingPermissionModeFallbacks(): Promise<void> {
    if (this.permissionModeFallbackRetryTimer) {
      clearTimeout(this.permissionModeFallbackRetryTimer);
      this.permissionModeFallbackRetryTimer = null;
    }
    if (this.permissionModeFallbackReconciliation) {
      this.permissionModeFallbackReconciliationRequested = true;
      return this.permissionModeFallbackReconciliation;
    }
    this.permissionModeFallbackReconciliationRequested = false;
    const operation = this.runPermissionModeFallbackRecovery();
    this.permissionModeFallbackReconciliation = operation;
    const clear = () => {
      if (this.permissionModeFallbackReconciliation === operation) {
        this.permissionModeFallbackReconciliation = null;
        if (this.permissionModeFallbackReconciliationRequested && !this.disposing) {
          this.permissionModeFallbackReconciliationRequested = false;
          void this.recoverPendingPermissionModeFallbacks();
        } else if (this.sessionPermissionModes.pendingSafeFallbackSessionIds().length > 0) {
          this.schedulePermissionModeFallbackRecovery();
        } else if (this.permissionModeFallbackRetryTimer) {
          clearTimeout(this.permissionModeFallbackRetryTimer);
          this.permissionModeFallbackRetryTimer = null;
          this.resetPermissionModeFallbackBackoff();
        } else {
          this.resetPermissionModeFallbackBackoff();
        }
      }
    };
    void operation.then(clear, clear);
    return operation;
  }

  private schedulePermissionModeFallbackRecovery() {
    if (this.disposing || this.permissionModeFallbackRetryTimer) return;
    const delay = this.permissionModeFallbackRetryMs;
    this.permissionModeFallbackRetryMs = Math.min(
      delay * 2,
      SidebarProvider.PERMISSION_MODE_FALLBACK_RETRY_MAX_MS
    );
    this.permissionModeFallbackRetryTimer = setTimeout(() => {
      this.permissionModeFallbackRetryTimer = null;
      void this.recoverPendingPermissionModeFallbacks();
    }, delay);
  }

  private resetPermissionModeFallbackBackoff() {
    this.permissionModeFallbackRetryMs = SidebarProvider.PERMISSION_MODE_FALLBACK_RETRY_INITIAL_MS;
  }

  private async runPermissionModeFallbackRecovery() {
    const pendingSessionIDs = this.sessionPermissionModes.pendingSafeFallbackSessionIds();
    if (pendingSessionIDs.length === 0) {
      this.resetPermissionModeFallbackBackoff();
      return;
    }
    try {
      await this.runtime.ensureServerStarted();
    } catch (err) {
      logger.warn(
        `Could not recover pending permission modes: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    const recover = async (directoriesBySessionID: ReadonlyMap<string, string>) => {
      const sessionIDs = [...directoriesBySessionID.keys()];
      const results = await Promise.allSettled(
        sessionIDs.map((sessionID) =>
          this.updateConfirmedPermissionMode(
            sessionID,
            'default',
            directoriesBySessionID.get(sessionID),
            { recoverFallback: true }
          )
        )
      );
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        if (result?.status !== 'rejected') continue;
        logger.warn(
          `Could not recover pending permission mode for ${sessionIDs[index]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
        );
      }
    };

    const knownDirectories = new Map<string, string>();
    for (const sessionID of pendingSessionIDs) {
      const directory = this.sessionState.directoryFor(sessionID);
      if (directory) knownDirectories.set(sessionID, directory);
    }
    await recover(knownDirectories);

    if (this.sessionPermissionModes.pendingSafeFallbackSessionIds().length === 0) {
      this.resetPermissionModeFallbackBackoff();
      return;
    }

    const unresolvedSessionIDs = new Set(
      this.sessionPermissionModes
        .pendingSafeFallbackSessionIds()
        .filter((sessionID) => !this.sessionState.directoryFor(sessionID))
    );
    if (unresolvedSessionIDs.size === 0) return;
    const catalog = await this.restProxy.loadPermissionModeRecoveryCatalog();
    const discoveredDirectories = new Map<string, string>();
    const catalogSessionIDs = new Set<string>();
    for (const session of catalog.sessions) {
      catalogSessionIDs.add(session.id);
      if (unresolvedSessionIDs.has(session.id)) {
        discoveredDirectories.set(session.id, session.directory);
      }
    }
    await recover(discoveredDirectories);

    if (catalog.complete) {
      const absentSessionIDs = this.sessionPermissionModes
        .pendingSafeFallbackSessionIds()
        .filter(
          (sessionID) => unresolvedSessionIDs.has(sessionID) && !catalogSessionIDs.has(sessionID)
        );
      const removals = await Promise.allSettled(
        absentSessionIDs.map((sessionID) => this.sessionPermissionModes.removeSession(sessionID))
      );
      for (let index = 0; index < removals.length; index += 1) {
        const result = removals[index];
        if (result?.status !== 'rejected') continue;
        logger.warn(
          `Could not clear absent permission mode ${absentSessionIDs[index]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
        );
      }
      if (absentSessionIDs.length > 0) this.postPermissionModes();
    }

    if (this.sessionPermissionModes.pendingSafeFallbackSessionIds().length === 0) {
      this.resetPermissionModeFallbackBackoff();
    }
  }

  /** Serializes session permission writes; a failed predecessor does not block the next one. */
  private enqueuePermissionModeOperation<T>(sessionID: string, run: () => Promise<T>): Promise<T> {
    const previous = this.permissionModeQueues.get(sessionID) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(run);
    this.permissionModeQueues.set(sessionID, operation);
    const clearQueue = () => {
      if (this.permissionModeQueues.get(sessionID) === operation) {
        this.permissionModeQueues.delete(sessionID);
      }
    };
    void operation.then(clearQueue, clearQueue);
    return operation;
  }

  private updateConfirmedPermissionMode(
    sessionID: string,
    mode: PermissionMode,
    directory?: string,
    {
      recoverFallback = false,
      defaultPermission,
      external,
    }: {
      recoverFallback?: boolean;
      defaultPermission?: PermissionRule[];
      external?: { session: UnknownRecord; isCurrent(): boolean };
    } = {}
  ) {
    return this.enqueuePermissionModeOperation(sessionID, async () => {
      if (
        recoverFallback &&
        !this.sessionPermissionModes.pendingSafeFallbackSessionIds().includes(sessionID)
      ) {
        return;
      }
      if (external && (!external.isCurrent() || this.sessionPermissionModes.get(sessionID))) return;
      try {
        await this.sessionPermissionModes.stageSafeFallback(sessionID);
      } catch (err) {
        this.postPermissionModes();
        this.schedulePermissionModeFallbackRecovery();
        throw err;
      }
      this.postPermissionModes();
      let session: unknown;
      try {
        if (external && !external.isCurrent()) {
          this.postPermissionModes(await this.sessionPermissionModes.set(sessionID, null));
          return;
        }
        const permission =
          mode === 'default'
            ? this.getDefaultModeRules(defaultPermission)
            : getSessionPermissionRulesForMode(mode, 'update');
        session = await this.patchSessionPermissionMode(
          sessionID,
          mode,
          directory,
          permission,
          recoverFallback,
          external?.session
        );
        if (external) {
          const updated = asRecord(session);
          if (
            updated?.id !== sessionID ||
            asRecord(asRecord(updated.metadata)?.varro)?.permissionMode !== mode ||
            splitSessionPermissionRules(updated).mode !== mode
          )
            throw new Error('OpenCode did not confirm the external session permission mode');
        }
      } catch (err) {
        this.postPermissionModes();
        this.schedulePermissionModeFallbackRecovery();
        throw err;
      }
      try {
        const modes = await this.sessionPermissionModes.set(
          sessionID,
          mode,
          asRecord(session) ?? undefined
        );
        this.postPermissionModes(modes);
      } catch (err) {
        logger.warn(
          `Failed to persist confirmed permission mode: ${err instanceof Error ? err.message : String(err)}`
        );
        this.postPermissionModes();
        try {
          const recovered = await this.patchSessionPermissionMode(
            sessionID,
            'default',
            directory,
            getSafeDefaultPermissionRules(),
            recoverFallback
          );
          await this.sessionPermissionModes.set(
            sessionID,
            'default',
            asRecord(recovered) ?? undefined
          );
          this.postPermissionModes();
        } catch (recoveryError) {
          logger.warn(
            `Could not immediately restore safe permission rules: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`
          );
          this.schedulePermissionModeFallbackRecovery();
        }
        throw new Error('Permission mode was not saved; safe default recovery is in progress', {
          cause: err,
        });
      }
      return session;
    });
  }

  private restoreSessionSelections(
    sessionId: string,
    metadata: Session['metadata'],
    updatedAt?: number,
    readOrder?: number
  ) {
    const model = readSessionModelMetadata(metadata);
    const agent = readSessionAgentMetadata(metadata);
    if (!model && !agent) return;
    // A read older than the current selection can arrive late or be replayed from a cache. That
    // selection was confirmed here, or restored from a newer read of another client's change.
    // `updated` can match in both, so compare order.
    const currentOrder = this.sessionSelectionOrder.get(sessionId);
    if (readOrder !== undefined && currentOrder !== undefined && readOrder < currentOrder) return;
    const confirmedAt = this.sessionSelectionUpdatedAt.get(sessionId);
    if (updatedAt !== undefined && Number.isFinite(updatedAt)) {
      if (confirmedAt !== undefined && updatedAt < confirmedAt) return;
      this.sessionSelectionUpdatedAt.set(sessionId, updatedAt);
    }
    if (readOrder !== undefined) this.sessionSelectionOrder.set(sessionId, readOrder);
    if (model && this.sessionSelectedModels.restore(sessionId, model)) {
      this.post({
        type: 'session-models/sync',
        payload: { models: this.sessionSelectedModels.list() },
      });
    }
    if (agent && this.sessionPlanState.restoreAgent(sessionId, agent)) {
      this.post({ type: 'session-plan-state/update', payload: { sessionId, agent } });
    }
  }

  /** Other hosts' chats and folders stay private to them. */
  private scheduledContinuesMessage(entries: QuotaContinuation[]): ExtensionMessage {
    return {
      type: 'quota-continuations/sync',
      payload: entries.filter((entry) => this.getOpenSessionDirectory(entry.directory) !== null),
    };
  }

  /** Keeps the shared retry budget in step with what OpenCode reports. */
  private updateContinuations(event: ServerEvent) {
    const info = asRecord(asRecord(event.properties)?.info);
    if (event.type === 'session.deleted' && typeof info?.id === 'string')
      return this.saveContinuations(this.continuations.forget(info.id));
    const admitted =
      event.type === 'session.next.prompt.admitted' ? asRecord(event.properties) : null;
    // OpenCode v2 also admits its own messages, such as the result of a background command.
    if (admitted && asRecord(admitted.item)?.type === 'user')
      this.personPrompted(admitted.sessionID, admitted.messageID, admitted.timestamp);
    else if (event.type === 'message.updated' && info?.role === 'user')
      this.personPrompted(info.sessionID, info.id, asRecord(info.time)?.created);
  }

  private personPrompted<T>(sessionId: T, messageId: T, sentAt: T) {
    if (
      typeof sessionId === 'string' &&
      typeof messageId === 'string' &&
      // Whoever sent it by itself checks for a Stop. Its arrival must not end that Stop.
      !isAutomaticMessageID(messageId) &&
      typeof sentAt === 'number'
    )
      this.saveContinuations(this.continuations.prompted(sessionId, messageId, sentAt));
  }

  private saveContinuations(saved: Promise<void>) {
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection reasons are only logged here.
    void saved.catch((error: unknown) => {
      if (!this.disposing) logger.warn('Could not update automatic continuations', error);
    });
  }

  /** The chat's Stop button, for hosts that offer it without an open view. */
  async stopSession(sessionId: string, directory?: string): Promise<void> {
    const results = await Promise.allSettled(
      this.sessionState.runningTree(sessionId).map(async (id) => {
        const known = this.sessionState.directoryFor(id);
        await this.restProxy.stopSession(
          id,
          id === sessionId ? (directory ?? known) : (known ?? directory)
        );
      })
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  /** Nothing may continue this chat by itself any more, here or in another Varro app. */
  private async stopContinuations(sessionId: string, hold: boolean): Promise<void> {
    this.quotaContinuations.stopSession(sessionId);
    const at = Date.now();
    if (hold) this.holdStoppedSessions(new Map([[sessionId, at]]));
    const saved = this.continuations.stop(sessionId, hold, at);
    this.saveContinuations(saved);
    // Other hosts learn it before the chat goes idle, but a busy file must not delay the interrupt.
    await Promise.race([
      saved.catch(() => undefined),
      sleep(STOP_SHARE_MS, undefined, { ref: false }),
    ]);
  }

  private holdStoppedSessions(stops: ReadonlyMap<string, number>) {
    if (stops.size === 0 || this.disposing) return;
    this.ralphHost.stopRunsOf(new Set(stops.keys()));
    const paused = this.queuedMessages.pauseSessions(stops);
    if (!paused) return;
    this.postQueuedMessageSnapshots();
    this.observeQueuedMessagePersistence(paused);
  }

  private updateSessionSelections(
    sessionId: string,
    selection: SessionSelectionMetadata,
    directory?: string,
    selectionId?: string
  ): Promise<void> {
    const scheduled = this.quotaContinuations.list().find((entry) => entry.sessionId === sessionId);
    if (
      scheduled &&
      ((selection.model &&
        (selection.model.providerID !== scheduled.model.providerID ||
          selection.model.modelID !== scheduled.model.modelID ||
          selection.model.variant !== scheduled.model.variant)) ||
        (selection.agent && selection.agent !== scheduled.agent))
    )
      this.quotaContinuations.cancelSession(sessionId);
    // Share the permission update queue so concurrent selections cannot overwrite each other's metadata.
    return this.enqueuePermissionModeOperation(sessionId, async () => {
      const path = `/session/${encodeURIComponent(sessionId)}`;
      const session = asRecord(await this.server.request('GET', path, undefined, { directory }));
      if (session?.id !== sessionId) throw new Error('Cannot verify session selection metadata');
      const metadata = mergeVarroSessionMetadata(session.metadata, selection);
      const currentModel = readSessionModelMetadata(session.metadata);
      const model = selection.model;
      const modelChanged =
        model &&
        (currentModel?.providerID !== model.providerID ||
          currentModel.modelID !== model.modelID ||
          currentModel.variant !== model.variant);
      const agentChanged =
        selection.agent && readSessionAgentMetadata(session.metadata) !== selection.agent;
      let updatedAt = asRecord(session.time)?.updated;
      if (modelChanged || agentChanged) {
        const updatedSession = asRecord(
          await this.server.request('PATCH', path, { metadata }, { directory })
        );
        updatedAt = asRecord(updatedSession?.time)?.updated ?? updatedAt;
      }
      this.sessionSelectionOrder.set(sessionId, nextReadOrder());
      if (selection.model) {
        await this.sessionSelectedModels.set(sessionId, selection.model);
        this.post({
          type: 'session-models/sync',
          payload: {
            models: this.sessionSelectedModels.list(),
            acknowledgement: selectionId ? { sessionId, selectionId } : undefined,
          },
        });
      }
      if (selection.agent) {
        await this.sessionPlanState.setAgent(sessionId, selection.agent);
        this.sessionState.setSessionAgent(sessionId, selection.agent);
        const update: Extract<ExtensionMessage, { type: 'session-plan-state/update' }> = {
          type: 'session-plan-state/update',
          payload: { sessionId, agent: selection.agent },
        };
        if (selectionId) update.payload.selectionId = selectionId;
        this.post(update);
      }
      this.restoreSessionSelections(
        sessionId,
        metadata,
        typeof updatedAt === 'number' ? updatedAt : undefined
      );
    });
  }

  private async patchSessionPermissionMode(
    sessionID: string,
    mode: PermissionMode,
    directory?: string,
    permission?: PermissionRule[],
    readOnly = false,
    verifiedSession?: UnknownRecord
  ) {
    const path = `/session/${encodeURIComponent(sessionID)}`;
    const stored =
      verifiedSession ?? asRecord(await this.server.request('GET', path, undefined, { directory }));
    if (stored?.id !== sessionID) throw new Error('Cannot verify session permission metadata');
    const session: UnknownRecord = await this.finishRuleReplacement(
      { ...stored, id: sessionID },
      directory
    );
    const metadata = asRecord(session.metadata) ?? {};
    const layers = splitSessionPermissionRules(session);
    if (readOnly) {
      // The user's denials only narrow the fallback. Any other rule needs an explicit selection.
      if (layers.mode !== mode || layers.own.some((rule) => rule.action !== 'deny')) {
        throw new Error('Select a permission mode to resolve the pending session rules');
      }
      return session;
    }
    if (!permission) {
      if (asRecord(metadata.varro)?.permissionMode === mode) return session;
      return this.server.request(
        'PATCH',
        path,
        { metadata: mergeVarroSessionMetadata(metadata, { permissionMode: mode }) },
        { directory }
      );
    }
    const body: Pick<Session, 'metadata' | 'permission'> = {
      metadata: mergeVarroSessionMetadata(metadata, {
        permissionMode: mode,
        permissionRulesStart: {
          sessionID,
          index: this.permissionPatchOffset(session) + permission.length,
        },
      }),
      permission: [...permission, ...(await this.loadSessionDenials(layers, directory))],
    };
    return this.server.request('PATCH', path, body, { directory });
  }

  private async loadSessionDenials(layers: SessionPermissionLayers, directory?: string) {
    if (layers.exact) return getSessionDenials(layers.own);
    let agentRules: PermissionRule[][] = [];
    try {
      const agents = await this.server.request('GET', '/agent', undefined, { directory });
      if (Array.isArray(agents))
        agentRules = agents.map((agent) => readPermissionRules(asRecord(agent)?.permission));
    } catch (err) {
      // Every denial is then kept: too strict is visible and can be undone, a lost one is not.
      logger.warn(
        `Could not separate agent rules from session rules: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return getSessionDenials(withoutAgentRules(layers.own, agentRules));
  }

  /** V1 appends the rules of an update to the session's list. V2 replaces the list. */
  private permissionPatchOffset(session: { permission?: unknown }): number {
    return this.server.apiVersion === 1 ? readPermissionRules(session.permission).length : 0;
  }

  /**
   * V1 cannot remove the rules of an earlier mode, so the agent's own rules have to follow them. V2
   * applies those rules itself once the session list is empty.
   */
  private getDefaultModeRules(agentRules: PermissionRule[] | undefined): PermissionRule[] {
    if (this.server.apiVersion === 2 && agentRules) return [];
    // An empty V1 update changes nothing and would leave the earlier mode in force.
    return agentRules?.length ? agentRules : getSafeDefaultPermissionRules();
  }

  private async loadSessionPermissionLayers(sessionID: string, directory?: string) {
    const stored = asRecord(
      await this.server.request('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
        directory,
      })
    );
    if (stored?.id !== sessionID) throw new Error('404 Session not found');
    const session = await this.finishRuleReplacement({ ...stored, id: sessionID }, directory);
    return {
      session,
      rules: readPermissionRules(session.permission),
      layers: splitSessionPermissionRules(session),
    };
  }

  /** V1 keeps the state of running turns under the session's own directory. */
  private v1RuleServer(session: UnknownRecord, directory?: string): V1RuleServer {
    const options = {
      directory: typeof session.directory === 'string' ? session.directory : directory,
    };
    return {
      request: (method, path, body) => this.server.request(method, path, body, options),
      onTurnStopped: () =>
        void vscode.window.showWarningMessage(
          'Varro stopped a turn that started while the rules of its session were being replaced. Send the message again.'
        ),
    };
  }

  /** A rule change must not start from the empty list that an interrupted V1 replacement leaves. */
  private async finishRuleReplacement(
    session: UnknownRecord & { id: string },
    directory?: string
  ): Promise<UnknownRecord & { id: string }> {
    if (this.server.apiVersion !== 1) return session;
    return finishV1RuleReplacement(this.v1RuleServer(session, directory), session);
  }

  private replaceV1SessionRules(
    session: UnknownRecord & { id: string },
    mode: PermissionMode | null,
    ownRules: readonly PermissionRule[],
    directory?: string
  ): Promise<boolean> {
    // V1 can take seconds to report the turn of a message that it already accepted.
    if (this.sessionState.busy.has(session.id)) return Promise.resolve(false);
    return replaceV1SessionRules(this.v1RuleServer(session, directory), session, mode, ownRules);
  }

  /**
   * Waits until the V1 rules of a session are complete, before a message can start a turn. Also
   * finishes a rule removal that had to wait for a running turn, because new subagents inherit it.
   * Agent rules from a change to Default are removed too, or they would apply to any other agent.
   *
   * On V2, saving the Auto rules again makes the adapter add the denials that are configured now.
   *
   * Returns true if the message waited for another turn. It then needs a new ID: V1 before 1.18.15
   * does not answer a message whose ID is older than the last reply.
   */
  private async settleSessionRules(
    sessionID: string,
    directory?: string,
    send?: SessionSend
  ): Promise<boolean> {
    if (this.server.apiVersion === 2) {
      await this.enqueuePermissionModeOperation(sessionID, async () => {
        const { rules, layers } = await this.loadSessionPermissionLayers(sessionID, directory);
        if (layers.mode !== 'auto') return;
        await this.server.request(
          'PATCH',
          `/session/${encodeURIComponent(sessionID)}`,
          { permission: rules },
          { directory }
        );
      });
      return false;
    }
    if (this.server.apiVersion !== 1) return false;
    const deadline = Date.now() + V1_RULES_WAIT_MS;
    for (let wasHeld = false; ; wasHeld = true) {
      const result = await this.enqueuePermissionModeOperation(sessionID, async () => {
        const { session } = await this.loadSessionPermissionLayers(sessionID, directory);
        const settled = await settleV1SessionRules(this.v1RuleServer(session, directory), session, {
          // V1 can take seconds to report the turn of a message that it already accepted.
          isBusy: this.sessionState.busy.has(sessionID),
          hasRemovedRules: this.sessionsWithRemovedRules.has(sessionID),
          send,
        });
        if (settled === 'replaced') this.sessionsWithRemovedRules.delete(sessionID);
        return settled;
      });
      if (result !== 'blocked') return wasHeld;
      if (Date.now() >= deadline)
        throw new Error(
          'This chat still has permission rules of another agent, and Varro cannot remove them now. If a response is running, wait for it to finish or stop it. Then send again.'
        );
      // Outside the queue, so the running turn can still get its approvals.
      await sleep(V1_RULES_RETRY_MS, undefined, { signal: send?.signal });
    }
  }

  /**
   * V1 checks its server-wide approvals after all session rules, so one can override a denial in any
   * chat of the folder. Adds such an approval to the asking session instead and returns true. The
   * request then needs a single approval.
   */
  private async limitV1ApprovalToSession(
    sessionID: string,
    permission: string,
    patterns: string[],
    directory?: string
  ): Promise<boolean> {
    const { session, layers } = await this.enqueuePermissionModeOperation(sessionID, () =>
      this.loadSessionPermissionLayers(sessionID, directory)
    );
    const path = '/session?roots=true&limit=1000000';
    const listed = await this.server.request('GET', path, undefined, { directory });
    if (!Array.isArray(listed)) throw new Error('Cannot check the deny rules of other sessions');
    const own = await this.loadSessionDenials(layers, directory);
    const owner: UnknownRecord | undefined = overridesSessionDenial(own, permission, patterns)
      ? session
      : listed
          .map((item) => asRecord(item) ?? {})
          .find((other) => {
            // Nobody can open a binned chat to run it or to change its rules.
            if (this.sessionTrash.isHidden(String(other.id))) return false;
            const { own: rules, exact } = splitSessionPermissionRules(other);
            return exact && overridesSessionDenial(getSessionDenials(rules), permission, patterns);
          });
    if (!owner) return false;
    await this.allowPermissionForSession(sessionID, permission, patterns, directory);
    const source =
      owner.id === sessionID ? 'this session' : `the session "${String(owner.title ?? owner.id)}"`;
    void vscode.window.showInformationMessage(
      `Allowed in this session. Other sessions still ask, because a deny rule in ${source} covers part of this approval and OpenCode v1 would ignore it.`
    );
    return true;
  }

  /** An approval that V1 already holds for the whole server cannot be removed or overridden. */
  private warnAboutOverriddenDenials(projectID: string, denials: readonly PermissionRule[]) {
    const approval = this.serverMemoryPermissions
      .get(`${this.server.apiVersion}:${this.server.url}`, projectID)
      .find((rule) => overridesSessionDenial(denials, rule.permission, [rule.pattern]));
    if (!approval) return;
    void vscode.window.showWarningMessage(
      `The approval "${approval.permission} ${approval.pattern}" overrides the new deny rule until the OpenCode server restarts.`
    );
  }

  private allowPermissionForSession(
    sessionID: string,
    permission: string,
    patterns: string[],
    directory?: string
  ): Promise<void> {
    return this.enqueuePermissionModeOperation(sessionID, async () => {
      const { rules, layers } = await this.loadSessionPermissionLayers(sessionID, directory);
      const additions = getSessionApprovalRules(rules, layers.own, permission, patterns);
      if (additions.length === 0) return;
      await this.server.request(
        'PATCH',
        `/session/${encodeURIComponent(sessionID)}`,
        {
          permission:
            this.server.apiVersion === 1
              ? additions
              : [
                  ...rules.slice(0, layers.start),
                  ...mergeLatestPermissionRules([...layers.own, ...additions]),
                ],
        },
        { directory }
      );
    });
  }

  /** Replaces the user's own session rules and returns the ones now in force. */
  private updatePermissionRulesForSession(
    sessionID: string,
    requested: PermissionRule[],
    directory?: string,
    agentRules?: PermissionRule[]
  ): Promise<PermissionRule[]> {
    return this.enqueuePermissionModeOperation(sessionID, async () => {
      const loaded = await this.loadSessionPermissionLayers(sessionID, directory);
      const next = mergeLatestPermissionRules(requested);
      if (this.server.apiVersion === 1) {
        this.warnAboutOverriddenDenials(
          String(loaded.session.projectID),
          next.filter((rule) => !loaded.layers.own.some((item) => isSamePermissionRule(item, rule)))
        );
        if (loaded.layers.exact && leavesInheritedV1Rules(loaded.layers.own, next)) {
          const { mode } = loaded.layers;
          if (await this.replaceV1SessionRules(loaded.session, mode, next, directory)) {
            this.sessionsWithRemovedRules.delete(sessionID);
            return next;
          }
          this.sessionsWithRemovedRules.add(sessionID);
        }
      }
      const { session, rules, layers } = loaded;
      const own = mergeLatestPermissionRules(layers.own);
      let permission = [...rules.slice(0, layers.start), ...next];
      // Without an exact boundary, recording one would claim older agent rules as the user's own.
      let start = layers.exact ? layers.start : undefined;
      if (this.server.apiVersion === 1) {
        const hasScope = (rule: PermissionRule) => (candidate: PermissionRule | undefined) =>
          candidate?.permission === rule.permission && candidate.pattern === rule.pattern;
        const changed = own.findIndex(
          (rule, index) => !hasScope(rule)(next[index]) || next[index]?.action !== rule.action
        );
        const unchanged = changed < 0 ? own.length : changed;
        permission = next.slice(unchanged);
        if (own.slice(unchanged).some((rule) => !permission.some(hasScope(rule)))) {
          // V1 keeps every rule, so install the mode again to override the ones being removed.
          const modeRules =
            layers.mode && layers.mode !== 'default'
              ? getSessionPermissionRulesForMode(layers.mode, 'update')
              : this.getDefaultModeRules(layers.mode ? undefined : agentRules);
          permission = [...modeRules, ...next];
          start = rules.length + modeRules.length;
        }
        if (permission.length === 0) return next;
      }
      const body: Pick<Session, 'metadata' | 'permission'> = { permission };
      if (start !== undefined)
        body.metadata = mergeVarroSessionMetadata(session.metadata, {
          permissionRulesStart: { sessionID, index: start },
        });
      const updated = asRecord(
        await this.server.request('PATCH', `/session/${encodeURIComponent(sessionID)}`, body, {
          directory,
        })
      );
      return updated?.id === sessionID
        ? mergeLatestPermissionRules(splitSessionPermissionRules(updated).own)
        : next;
    });
  }

  private persistPreconfiguredPermissionMode(
    sessionID: string,
    mode: PermissionMode,
    directory?: string,
    ifAbsent = false
  ): Promise<void> {
    return this.enqueuePermissionModeOperation(sessionID, async () => {
      if (ifAbsent && Object.hasOwn(this.sessionPermissionModes.list(), sessionID)) return;
      if (ifAbsent) {
        const session = asRecord(
          await this.server.request('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
            directory,
          })
        );
        if (session?.id !== sessionID) throw new Error('Cannot verify session permission metadata');
        if (this.sessionPermissionModes.restoreSessionMetadata(session)) {
          this.postPermissionModes();
          return;
        }
      }
      try {
        await this.sessionPermissionModes.stageSafeFallback(sessionID);
      } catch (err) {
        this.postPermissionModes();
        try {
          await this.patchSessionPermissionMode(
            sessionID,
            'default',
            directory,
            getSafeDefaultPermissionRules()
          );
        } catch (recoveryError) {
          logger.warn(
            `Could not restore safe rules after fallback persistence failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`
          );
        }
        this.schedulePermissionModeFallbackRecovery();
        throw err;
      }
      this.postPermissionModes();
      try {
        const session = await this.patchSessionPermissionMode(sessionID, mode, directory);
        const modes = await this.sessionPermissionModes.set(
          sessionID,
          mode,
          asRecord(session) ?? undefined
        );
        this.postPermissionModes(modes);
      } catch (err) {
        this.postPermissionModes();
        this.schedulePermissionModeFallbackRecovery();
        throw new Error('Permission mode was not saved; safe default recovery is in progress', {
          cause: err,
        });
      }
    });
  }

  private updateEditorPanelTitles() {
    for (const endpoint of this.editorPanels.values()) {
      if (endpoint.route.type !== 'session') continue;
      const title = this.editorSessionTitle(endpoint.route);
      if (endpoint.route.title !== title) endpoint.route = { ...endpoint.route, title };
      const panelTitle = this.editorTitle(endpoint.route);
      if (endpoint.panel.title !== panelTitle) endpoint.panel.title = panelTitle;
    }
  }

  private isSessionAttentionVisible(sessionId: string) {
    const rootSessionId = this.sessionState.rootSessionIdFor(sessionId);
    return [...this.endpoints].some(
      (endpoint) =>
        endpoint.ready &&
        endpoint.bridge.isVisible() &&
        endpoint.route.type === 'session' &&
        (endpoint.route.rootSessionId ||
          this.sessionState.rootSessionIdFor(endpoint.route.sessionId)) === rootSessionId
    );
  }

  private isSessionOpen(rootSessionID: string, workspacePath: string) {
    const routeMatches = (route: WebviewRoute, endpointWorkspacePath: string | null) =>
      (!endpointWorkspacePath || isSameWorkspacePath(endpointWorkspacePath, workspacePath)) &&
      route.type === 'session' &&
      (route.rootSessionId || this.sessionState.rootSessionIdFor(route.sessionId)) ===
        rootSessionID;
    return (
      [...this.endpoints].some(
        (endpoint) =>
          endpoint.surface === 'sidebar' && routeMatches(endpoint.route, endpoint.workspacePath)
      ) ||
      [...this.editorPanels.values()].some((editor) =>
        routeMatches(
          editor.route,
          [...this.endpoints].find((endpoint) => endpoint.viewId === editor.viewId)
            ?.workspacePath ?? editor.workspacePath
        )
      )
    );
  }

  private siblingWorkspaceAlertsFor(endpoint: WebviewEndpoint): SiblingWorkspaceAlert[] {
    const folders = this.contextProvider.context.workspaceFolders ?? [];
    const alerts = new Map<
      string,
      {
        name: string;
        path: string;
        kinds: Set<SiblingWorkspaceAlert['kinds'][number]>;
        count: number;
      }
    >();

    for (const candidate of this.sessionState.getSiblingAlertCandidates()) {
      const kinds = candidate.kinds.filter((kind) => kind !== 'completed');
      if (kinds.length === 0) continue;
      if (
        this.isSessionOpen(candidate.rootSessionID, candidate.directory) ||
        this.sessionTrash.isHidden(candidate.sessionID) ||
        this.sessionTrash.isHidden(candidate.rootSessionID) ||
        this.hiddenSessions.isHidden(candidate.sessionID) ||
        this.hiddenSessions.isHidden(candidate.rootSessionID)
      ) {
        continue;
      }
      const folder = folders.find((item) => isSameWorkspacePath(item.path, candidate.directory));
      if (!folder || isSameWorkspacePath(folder.path, endpoint.workspacePath)) continue;
      const existing = alerts.get(folder.path);
      if (existing) {
        existing.count += kinds.length;
        for (const kind of kinds) existing.kinds.add(kind);
      } else {
        alerts.set(folder.path, {
          name: folder.name,
          path: folder.path,
          kinds: new Set(kinds),
          count: kinds.length,
        });
      }
    }

    return [...alerts.values()]
      .map((alert) => ({ ...alert, kinds: [...alert.kinds].toSorted() }))
      .toSorted((left, right) => left.name.localeCompare(right.name));
  }

  private postSiblingWorkspaceAlerts() {
    for (const endpoint of this.endpoints) {
      if (!endpoint.ready) continue;
      const payload = this.siblingWorkspaceAlertsFor(endpoint);
      const key = JSON.stringify(payload);
      if (key === endpoint.siblingAlertsKey) continue;
      endpoint.siblingAlertsKey = key;
      endpoint.bridge.post({ type: 'sibling-workspace-alerts/update', payload });
    }
  }

  /**
   * While the sidebar can display notices it shows connection trouble for every view, so editor
   * tabs beside it do not repeat the same notice.
   */
  private postConnectionNotices() {
    const reports = [...this.endpoints].map((endpoint) => endpoint.connectionReport);
    if (!reports.some((report) => report.reconnecting))
      this.dismissedConnectionNotices.delete('reconnecting');
    if (!reports.some((report) => report.slowRequests.length > 0))
      this.dismissedConnectionNotices.delete('slow');
    const dismissed = [...this.dismissedConnectionNotices];
    const onScreen = [...this.endpoints].filter(
      (endpoint) => endpoint.ready && endpoint.bridge.isVisible()
    );
    const shownInSidebar = onScreen.some(
      (endpoint) => endpoint.surface === 'sidebar' && endpoint.connectionReport.canShow
    );
    const reconnecting = onScreen.some((endpoint) => endpoint.connectionReport.reconnecting);
    const editorRequests = compactSlowRequests(
      onScreen
        .filter((endpoint) => endpoint.surface === 'editor')
        .flatMap((endpoint) => endpoint.connectionReport.slowRequests)
    );
    const broadcast = ++this.connectionNoticesBroadcast;
    for (const endpoint of onScreen) {
      const payload: ConnectionNotices = {
        shownInSidebar,
        reconnecting,
        slowRequests: endpoint.surface === 'sidebar' ? editorRequests : [],
        dismissed,
      };
      const key = JSON.stringify(payload);
      if (key === endpoint.connectionNoticesKey) continue;
      endpoint.connectionNoticesKey = key;
      endpoint.bridge.post({ type: 'connection-notices/update', payload });
      // A failed post marks its view not ready, which already sent everyone newer notices.
      if (broadcast !== this.connectionNoticesBroadcast) return;
    }
  }

  /** Posts each ready view the count of active schedules in its workspace folder. */
  private postScheduleSummaries() {
    const folders = (this.contextProvider.context.workspaceFolders ?? []).map(
      (folder) => folder.path
    );
    for (const endpoint of this.endpoints) {
      if (!endpoint.ready) continue;
      const payload = this.schedules.summaryFor(
        endpoint.workspacePath ? [endpoint.workspacePath] : folders
      );
      const key = JSON.stringify(payload);
      if (key === endpoint.schedulesKey) continue;
      endpoint.schedulesKey = key;
      endpoint.bridge.post({ type: 'schedules/summary', payload });
    }
  }

  /**
   * Opens the Schedules editor tab for OpenCode V2 automations. A chat's count passes its folder,
   * which turns the Current project filter on; the command uses the selected workspace folder.
   */
  async openSchedules(directory?: string) {
    if (this.disposing) return;
    if (this.server.status.state === 'running' && this.server.apiVersion !== 2) {
      await vscode.window.showInformationMessage(
        'Schedules need an OpenCode V2 server. This window is connected to OpenCode V1.'
      );
      return;
    }
    const projectPath =
      directory ??
      this.contextProvider.context.workspacePath ??
      this.contextProvider.context.workspaceFolders?.[0]?.path;
    this.schedulesPanel.open({
      projectPath: projectPath || undefined,
      focusProject: directory !== undefined,
    });
  }

  private isAnyChatVisible() {
    return [...this.endpoints].some((endpoint) => endpoint.bridge.isVisible());
  }

  private editorTabsState(): EditorTabsState {
    const visible = new Set<string>();
    const open = new Set<string>();
    let activeSessionId: string | undefined;
    for (const { panel, route } of this.editorPanels.values()) {
      if (route.type !== 'session') continue;
      const id = route.rootSessionId || route.sessionId;
      open.add(id);
      if (!panel.visible) continue;
      visible.add(id);
      if (panel.active) activeSessionId = id;
    }
    return {
      open: this.editorPanels.size > 0,
      sessionIds: [...visible],
      openSessionIds: [...open],
      activeSessionId,
    };
  }

  setOnContextFilesChanged(fn: () => void) {
    this.contextFilesState.setOnContextFilesChanged(fn);
  }

  getContextFiles() {
    return this.contextFilesState.getContextFiles();
  }

  captureContextTarget() {
    return this.resolveContextEndpoint(this.lastFocusedContextViewId).viewId;
  }

  postDroppedFiles(
    files: Array<Pick<DroppedFile, 'path' | 'relativePath' | 'type'>>,
    targetViewId?: string
  ) {
    const endpoint = this.resolveContextEndpoint(targetViewId);
    endpoint.contextFilesState.postDroppedFiles(files, (message) => endpoint.bridge.post(message));
  }

  postTerminalSelection(selection: TerminalSelection | null, targetViewId?: string) {
    const endpoint = this.resolveContextEndpoint(targetViewId);
    endpoint.contextFilesState.setTerminalSelection(selection);
    endpoint.bridge.post({
      type: 'terminal-selection/update',
      payload: selection,
      ...endpoint.contextFilesState.draftTag,
    });
  }

  postProblems(diagnostics: EditorDiagnostic[], targetViewId?: string) {
    this.resolveContextEndpoint(targetViewId).webviewSession.queueCommand({
      type: 'command/attach-problems',
      payload: { diagnostics },
    });
  }

  async revealContextTarget(targetViewId: string, revealSidebar: () => PromiseLike<void>) {
    const endpoint = this.resolveContextEndpoint(targetViewId);
    if (endpoint.surface === 'sidebar') {
      await revealSidebar();
      return;
    }
    const editor = [...this.editorPanels.values()].find(
      (candidate) => candidate.viewId === endpoint.viewId
    );
    if (editor) editor.panel.reveal(editor.panel.viewColumn, false);
  }

  postCommand(cmd: 'new-session' | 'abort', payload?: { prefill: string }) {
    if (cmd === 'abort') {
      this.webviewSession.queueCommand({ type: 'command/abort' });
      return;
    }
    if (payload) {
      this.webviewSession.queueCommand({ type: 'command/new-session', payload });
    } else {
      this.webviewSession.queueCommand({ type: 'command/new-session' });
    }
  }

  openSkillSettings() {
    this.webviewSession.queueCommand({ type: 'command/open-skill-settings' });
  }

  openMcpSettings() {
    this.webviewSession.queueCommand({ type: 'command/open-mcp-settings' });
  }

  switchSession(direction: 'previous' | 'next') {
    this.webviewSession.queueCommand({
      type: 'command/switch-session',
      payload: { direction },
    });
  }

  navigateHistory(direction: 'back' | 'forward') {
    this.webviewSession.queueCommand({
      type: 'command/navigate-history',
      payload: { direction },
    });
  }

  requestInputFocus() {
    this.webviewSession.requestInputFocus();
  }

  /** Clicks the mic for the chat that has focus, or that last had it when run from elsewhere. */
  async toggleDictation(revealSidebar: () => PromiseLike<void>) {
    const endpoint = this.resolveContextEndpoint(this.lastFocusedContextViewId);
    // Revealing a chat that already has focus would briefly take it from the composer.
    if (!endpoint.focused) await this.revealContextTarget(endpoint.viewId, revealSidebar);
    endpoint.webviewSession.queueCommand({ type: 'command/toggle-dictation' });
  }

  searchSessions() {
    this.webviewSession.searchSessions();
  }

  async walkThroughChanges(sourceControl?: vscode.SourceControl) {
    await this.walkthroughService.run(sourceControl);
  }

  async generateCommitMessage(sourceControl?: vscode.SourceControl) {
    await this.commitMessageService.generate(sourceControl);
  }

  async cancelCommitMessage(sourceControl?: vscode.SourceControl) {
    await this.commitMessageService.cancel(sourceControl);
  }

  async generateUsageReport() {
    await this.usageReportService.openReport(false);
  }

  async exportUsageCsv() {
    await this.usageReportService.exportCsv();
  }

  async deleteOldSessions() {
    await new SessionCleanupService(this.server, () =>
      this.runtime.ensureServerStarted({ askAgain: true })
    ).run();
  }

  async openMarkdownDocument(content: string, title: string, show = true) {
    return this.toolOutputProvider.open({
      content,
      title,
      language: 'markdown',
      preview: false,
      show,
    });
  }

  getStatusBarClickAction() {
    return this.getStatusBarState().action;
  }

  async openSiblingWorkspaceSessions() {
    const sidebarEndpoint = [...this.endpoints].find((endpoint) => endpoint.surface === 'sidebar');
    const alert = sidebarEndpoint ? this.siblingWorkspaceAlertsFor(sidebarEndpoint)[0] : undefined;
    if (!sidebarEndpoint || !alert) return;

    const workspacePath = this.contextProvider.getOpenWorkspaceRoot(alert.path);
    if (!workspacePath) return;
    this.setEndpointWorkspace(sidebarEndpoint, workspacePath);
    this.reconcilePermissionAutomationOwners();
    await this.contextProvider.selectWorkspace(workspacePath);
    this.postSiblingWorkspaceAlerts();
    this.webviewSession.searchSessions();
  }

  openAttentionSessions() {
    this.webviewSession.openAttentionSessions();
  }

  openCompletedSessions() {
    this.webviewSession.openCompletedSessions();
  }

  async dispose() {
    // An in-flight ownership check could restart the server during the first await.
    this.providerFileRefresh.beginDispose();
    this.server.off('status', this.quotaContinuations.wake);
    this.quotaContinuations.dispose();
    this.dictationIntegration.dispose();
    this.schedulesPanel.dispose();
    this.contextInspector.dispose();
    this.editorMcp.dispose();
    this.schedules.dispose();
    await this.commitMessageService.cancel();
    this.macOSTray?.dispose();
    this.notificationUriHandler.dispose();
    this.notificationClickRelay?.dispose();
    this.attentionNotifications.dispose();
    this.providerLimitStatusBar.dispose();
    this.dailyUsageStatusBar.dispose();
    this.externalSessions.dispose();
    this.providerLimitService.dispose();
    this.disposing = true;
    await this.notificationWindows?.select();
    if (this.openCodeUptimeTimer) {
      clearInterval(this.openCodeUptimeTimer);
      this.openCodeUptimeTimer = null;
    }
    this.sessionReconcileRerunRequested = false;
    if (this.sessionReconcileTimer) {
      clearInterval(this.sessionReconcileTimer);
      this.sessionReconcileTimer = null;
      this.sessionReconcileIntervalMs = 0;
    }
    this.sessionState.dispose();
    for (const endpoint of this.endpoints) {
      this.setEndpointReady(endpoint, false);
      endpoint.focused = false;
    }
    this.syncChatFocusContext();
    for (const endpoint of this.editorPanels.values()) {
      this.setEndpointReady(endpoint, false);
      for (const disposable of endpoint.panelDisposables) disposable.dispose();
      endpoint.panelDisposables = [];
      endpoint.restProxy.dispose();
      endpoint.fileSearch.dispose();
      await endpoint.webviewSession.dispose();
      this.endpoints.delete(endpoint);
    }
    this.editorPanels.clear();
    this.restProxy.dispose();
    await this.setMermaidPreviewOpen(false);
    await this.worktreeFilesView?.dispose();
    if (this.permissionModeFallbackRetryTimer) {
      clearTimeout(this.permissionModeFallbackRetryTimer);
      this.permissionModeFallbackRetryTimer = null;
    }
    await this.webviewSession.dispose();
    await this.ralphHost.dispose();
    this.server.off('event', this.promptCacheEvents);
    this.promptCacheObserver.dispose();
    await this.serverEventBridge.dispose();
    await this.queuedMessages.dispose();
    await this.draftImages.dispose();
    await this.sessionPermissionModes.dispose();
    await this.sessionSelectedModels.dispose();
    await this.sessionPlanState.dispose();
    await this.modelPreferences.dispose();
    await this.sessionReadState.dispose();
    await this.sessionTrash.dispose();
    await this.pinnedSessions.dispose();
    await this.todoSessions.dispose();
    await this.continuations.dispose();
    this.configDisposable.dispose();
    this.windowStateDisposable.dispose();
    this.providerFileRefresh.dispose();
    this.fileSearch.dispose();
    this.sessionDiffProvider.dispose();
    this.toolOutputProvider.dispose();
    await this.droppedFilesService.dispose();
  }

  private setProviderWatchActive(active: boolean) {
    this.providerFileRefresh.setActive(active);
  }

  private queuedMessagesFor(viewId: string) {
    return this.queuedMessages
      .list()
      ?.filter((message) => (message.ownerViewId ?? 'sidebar') === viewId);
  }

  private readonly queuedMessageMutationIds = new Map<string, string>();

  private postQueuedMessageSnapshots() {
    for (const endpoint of this.endpoints) {
      endpoint.bridge.post({
        type: 'queued-messages/sync',
        payload: {
          messages: this.queuedMessagesFor(endpoint.viewId) ?? [],
          mutationId: this.queuedMessageMutationIds.get(endpoint.viewId),
        },
      });
    }
  }

  private updateQueuedMessages(
    viewId: string,
    messages: QueuedMessageSnapshot[],
    mutationId?: string
  ): Promise<void> {
    const endpoint = [...this.endpoints].find((item) => item.viewId === viewId);
    if (!endpoint?.ready) return Promise.resolve();
    if (mutationId) this.queuedMessageMutationIds.set(viewId, mutationId);
    const nextPdfPaths = new Set(
      messages.flatMap((message) =>
        (message.nativePdfs ?? []).flatMap((pdf) => (pdf.contextFile ? [pdf.contextFile.path] : []))
      )
    );
    for (const path of nextPdfPaths) this.droppedFilesService.markQueuedPdf(path);
    const persistence = this.queuedMessages.updateOwned(viewId, messages);
    this.observeQueuedMessagePersistence(persistence);
    this.queuedPdfCleanupRequested = true;
    this.scheduleQueuedPdfCleanup();
    return Promise.resolve();
  }

  private observeQueuedMessagePersistence(persistence: Promise<void>) {
    if (this.observedQueuedMessagePersistences.has(persistence)) return;
    this.observedQueuedMessagePersistences.add(persistence);
    void persistence
      .then(
        () => {
          this.postQueuedMessageSnapshots();
          this.updateSessionReconcileTimer();
          this.runSessionReconcileSafely();
        },
        (error) => {
          this.postQueuedMessageSnapshots();
          logger.error(
            `Queued message persistence failed: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      )
      .finally(() => {
        this.observedQueuedMessagePersistences.delete(persistence);
      });
  }

  private scheduleQueuedPdfCleanup() {
    if (this.queuedPdfCleanup) return;
    const cleanup = (async () => {
      while (this.queuedPdfCleanupRequested) {
        this.queuedPdfCleanupRequested = false;
        await this.queuedMessages.whenIdle();
        const referencedPaths = new Set(
          (this.queuedMessages.list() ?? []).flatMap((message) =>
            (message.nativePdfs ?? []).flatMap((pdf) =>
              pdf.contextFile ? [pdf.contextFile.path] : []
            )
          )
        );
        await this.droppedFilesService.removeOwnedFiles(
          (function* (paths: Iterable<string>) {
            for (const path of paths) {
              if (!referencedPaths.has(path)) yield path;
            }
          })(this.droppedFilesService.ownedQueuedPdfPaths())
        );
      }
    })();
    this.queuedPdfCleanup = cleanup;
    const finish = () => {
      if (this.queuedPdfCleanup !== cleanup) return;
      this.queuedPdfCleanup = null;
      if (this.queuedPdfCleanupRequested) this.scheduleQueuedPdfCleanup();
    };
    void cleanup.then(finish, (error) => {
      logger.error(
        `Queued PDF cleanup failed: ${error instanceof Error ? error.message : String(error)}`
      );
      finish();
    });
  }

  private async transferEditorDraftState(viewId: string) {
    const queuedImagePaths = new Set(
      (this.queuedMessages.list() ?? []).flatMap((message) =>
        [...(message.clipboardImages ?? []), ...(message.nativePdfs ?? [])].flatMap((attachment) =>
          attachment.contextFile ? [attachment.contextFile.path] : []
        )
      )
    );
    const imagePaths = (await this.draftImages.removeView(viewId)).flatMap((image) =>
      image.contextFile && !queuedImagePaths.has(image.contextFile.path)
        ? [image.contextFile.path]
        : []
    );
    await this.draftImages.dispose();
    await this.droppedFilesService.removeOwnedFiles(imagePaths);
  }

  private reconcileQueuedMessageOwners(
    remainingAttempts = SidebarProvider.QUEUE_OWNER_RECONCILE_MAX_ATTEMPTS
  ) {
    const eligibleEndpoints = [...this.endpoints].filter((endpoint) => endpoint.ready);
    if (eligibleEndpoints.length === 0) return;
    const eligibleByViewId = new Map(
      eligibleEndpoints.map((endpoint) => [endpoint.viewId, endpoint] as const)
    );
    const sidebar = eligibleEndpoints.find((endpoint) => endpoint.surface === 'sidebar');
    const sessionEditors = new Map<string, WebviewEndpoint>();
    for (const editor of this.editorPanels.values()) {
      const endpoint = eligibleByViewId.get(editor.viewId);
      if (endpoint && editor.route.type === 'session') {
        sessionEditors.set(editor.route.sessionId, endpoint);
      }
    }
    const persistence = this.queuedMessages.reassignOwners(
      (message) =>
        sessionEditors.get(message.sessionId)?.viewId ??
        sidebar?.viewId ??
        (eligibleByViewId.has(message.ownerViewId ?? 'sidebar')
          ? (message.ownerViewId ?? 'sidebar')
          : eligibleEndpoints[0]!.viewId)
    );
    if (!persistence) return;
    this.postQueuedMessageSnapshots();
    void persistence.catch((err) => {
      this.postQueuedMessageSnapshots();
      if (remainingAttempts > 1) this.reconcileQueuedMessageOwners(remainingAttempts - 1);
      logger.warn(
        `Failed to persist queued message ownership transfer: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  private isEndpointGenerationAvailable(endpoint: WebviewEndpoint | undefined, generation: number) {
    return (
      !!endpoint &&
      endpoint.ready &&
      this.endpoints.has(endpoint) &&
      endpoint.webviewSession.getRequestGeneration() === generation
    );
  }

  private async setMermaidPreviewOpen(open: boolean) {
    const operation = this.mermaidPreviewLayoutQueue.then(async () => {
      if (this.mermaidPreviewMaximized === open) return;
      await vscode.commands.executeCommand('workbench.action.toggleMaximizedAuxiliaryBar');
      this.mermaidPreviewMaximized = open;
    });
    this.mermaidPreviewLayoutQueue = operation.catch(() => undefined);
    await operation;
  }

  private async refreshProviderCatalog() {
    this.providerLimitService.clearCache();
    this.post({ type: 'providers/refresh' });
    await this.providerFileRefresh.retryPendingRefresh();
  }

  private async providerAuthChanged() {
    if (this.server.isAttachOnly) {
      this.providerLimitService.clearCache();
      this.post({ type: 'providers/refresh', payload: { revalidateAuth: true } });
      if (this.server.apiVersion === 1) {
        await vscode.window.showInformationMessage(
          'Provider credentials changed on the external OpenCode v1 server. If the provider list has not updated, restart OpenCode on its server host or inside the container, then refresh providers.'
        );
      }
      return;
    }
    const serverInfo = await this.server
      .readServerInfo({ includeActiveAgentCount: false })
      .catch(() => null);
    const version = serverInfo?.health?.version ?? serverInfo?.cliVersion ?? '';
    if (openCodeApiVersion(version) === 2) {
      this.providerLimitService.clearCache();
      this.post({ type: 'providers/refresh', payload: { revalidateAuth: true } });
      return;
    }
    await this.providerFileRefresh.acknowledgeEmbeddedAuthChange();
  }

  private async refreshOpenCodeWorkspaceState(
    previousRouting?: OpenCodeModelRouting,
    currentRouting?: OpenCodeModelRouting,
    workspacePath?: string
  ) {
    await this.providerFileRefresh.refreshWorkspaceState(
      previousRouting,
      currentRouting,
      workspacePath
    );
  }

  /** Picks up changes from other windows and hosts that a file watcher may have missed. */
  private refreshSharedSessionState() {
    void this.sessionReadState.refresh();
    void this.sessionTrash.refresh();
    void this.pinnedSessions.refresh();
    void this.todoSessions.refresh();
    void this.continuations.refresh();
  }

  /** Runs in the background: requests await this, and expired chats are hidden either way. */
  private async cleanupExpiredRecycleBin() {
    void this.runtime
      .cleanupExpiredRecycleBin(this.serverEventBridge.getStatus())
      .then((removed) => {
        if (removed && !this.disposing) this.invalidateRecycleBinViews();
      })
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection reasons are only logged here.
      .catch((error: unknown) => logger.warn('Could not clean up the recycle bin', error));
  }

  /** Reloads the sessions and bin of every view after a change that none of them requested. */
  private invalidateRecycleBinViews() {
    for (const endpoint of this.endpoints) endpoint.restProxy.invalidateSessionCatalog();
    this.post({ type: 'session/catalog-invalidated' });
  }

  private postConfigState() {
    this.post({ type: 'config/update', payload: this.readConfig() });
  }

  private withWorkspacePath(context: EditorContext, workspacePath: string | null): EditorContext {
    return { ...context, workspacePath };
  }

  private resolveContextEndpoint(targetViewId?: string | null) {
    const target = targetViewId
      ? [...this.endpoints].find((endpoint) => endpoint.viewId === targetViewId)
      : undefined;
    return target ?? [...this.endpoints].find((endpoint) => endpoint.surface === 'sidebar')!;
  }

  private setEndpointWorkspace(endpoint: WebviewEndpoint, workspacePath: string) {
    if (isSameWorkspacePath(endpoint.workspacePath, workspacePath)) return;
    if (!endpoint.contextFilesState.draftKey) {
      endpoint.contextFilesState.clearContextFiles();
      endpoint.contextFilesState.setTerminalSelection(null);
    }
    endpoint.workspacePath = workspacePath;
    this.postScheduleSummaries();
  }

  private async storePdf(
    payload: Extract<WebviewMessage, { type: 'pdfs/store' }>['payload'],
    post: (message: ExtensionMessage) => void = (message) => this.post(message),
    isAvailable: () => boolean = () => true
  ) {
    const [contextFile] = await this.droppedFilesService.fromContent(
      [{ name: payload.name, content: payload.content, size: payload.size }],
      { maxFileBytes: MAX_NATIVE_PDF_TOTAL_BYTES }
    );
    if (contextFile) {
      if (!isAvailable()) {
        await this.droppedFilesService.removeOwnedFile(contextFile.path);
        return;
      }
      post({ type: 'pdfs/stored', payload: { id: payload.id, contextFile } });
    }
  }

  private async storeImage(
    payload: Extract<WebviewMessage, { type: 'images/store' }>['payload'],
    post: (message: ExtensionMessage) => void = (message) => this.post(message),
    isAvailable: () => boolean = () => true,
    onStored: (contextFile: DroppedFile) => void = () => {}
  ) {
    const [contextFile] = await this.droppedFilesService.fromContent([
      { name: payload.name, content: payload.content, size: payload.size },
    ]);
    if (contextFile) {
      if (!isAvailable()) {
        await this.droppedFilesService.removeOwnedFile(contextFile.path);
        return;
      }
      onStored(contextFile);
      post({ type: 'images/stored', payload: { id: payload.id, contextFile } });
    }
  }

  private async releaseImages(
    payload: Extract<WebviewMessage, { type: 'images/release' }>['payload']
  ) {
    if (payload.deferred) {
      for (const path of payload.paths) {
        this.droppedFilesService.deferOwnedFileRemoval(path, payload.sessionId);
      }
      return;
    }
    await this.droppedFilesService.removeOwnedFiles(payload.paths);
  }

  private searchFiles(
    requestId: number,
    query: string,
    limit = 12,
    workspaceDirectory: string | null | undefined = this.contextProvider.context.workspacePath,
    post: (message: ExtensionMessage) => void = (message) => this.post(message),
    fileSearch = this.fileSearch,
    isAvailable: () => boolean = () => true
  ) {
    fileSearch.search(requestId, query, limit, workspaceDirectory, (result) => {
      if (!isAvailable()) return;
      post({ type: 'files/search-results', payload: result });
    });
  }

  private async runInTerminal(
    command: string,
    title = 'OpenCode',
    workspacePath = this.contextProvider.context.workspacePath || undefined
  ) {
    const text = command.trim();
    if (!text) return;
    if (this.server.isAttachOnly) {
      await vscode.window.showInformationMessage(
        'Local OpenCode setup commands are not supported in attach-only mode. Run installation, updates, and provider login on the server host or inside the OpenCode container.'
      );
      return;
    }
    const replacesBinary = replacesOpenCodeBinary(text);

    // Same prerequisite as Varro's own upgrade path: on Windows a managed
    // server holds opencode.exe open, and the install or update the user just
    // asked for cannot replace a running binary.
    if (replacesBinary) {
      await this.server.prepareForWindowsCliUpgrade();
    }

    try {
      if (replacesBinary && process.platform === 'win32') {
        await runWindowsCliUpdate(text, title, workspacePath, () =>
          this.server.finishWindowsCliUpgrade()
        );
        return;
      }
      const terminal = vscode.window.createTerminal({ name: title, cwd: workspacePath });
      terminal.show(false);
      terminal.sendText(text, true);
    } catch (err) {
      if (replacesBinary) await this.server.finishWindowsCliUpgrade();
      throw err;
    }
  }

  private openSessionInTerminal(
    sessionId: string,
    workspacePath = this.contextProvider.context.workspacePath || undefined
  ) {
    if (this.server.isAttachOnly) {
      void vscode.window.showInformationMessage(
        'Opening a session with the local CLI is not supported in attach-only mode. Open it using OpenCode on the server host or inside the container.'
      );
      return;
    }
    const launch = resolveServerLaunch(this.server.resolveCommand(), ['--session', sessionId]);
    const terminal = vscode.window.createTerminal({
      name: 'OpenCode Session',
      cwd: workspacePath,
      shellPath: launch.command,
      shellArgs: launch.args,
    });
    terminal.show(false);
  }

  private currentTheme() {
    const kind = vscode.window.activeColorTheme.kind;
    switch (kind) {
      case vscode.ColorThemeKind.Light:
        return 'light' as const;
      case vscode.ColorThemeKind.Dark:
        return 'dark' as const;
      case vscode.ColorThemeKind.HighContrast:
        return 'high-contrast' as const;
      case vscode.ColorThemeKind.HighContrastLight:
        return 'high-contrast-light' as const;
      default:
        return 'dark' as const;
    }
  }

  private readConfig() {
    return readExtensionConfigState();
  }

  private updateProviderLimitExclusions() {
    this.providerLimitStatusBar.setVisibleChatProviders(
      [...this.endpoints].flatMap((endpoint) =>
        endpoint.bridge.getView()?.visible && endpoint.selectedProviderID
          ? [endpoint.selectedProviderID]
          : []
      )
    );
  }

  private updateStatusBarItem() {
    this.updateProviderLimitExclusions();
    this.providerLimitStatusBar.updateConnection(
      this.contextProvider.context.workspacePath || undefined
    );
    this.dailyUsageStatusBar.update();
    this.externalSessions.update();
    this.macOSTray?.update();
    this.postSiblingWorkspaceAlerts();
    this.updateSessionReconcileTimer();
    this.refreshOpenCodeVersionStatus();
    this.renderOpenCodeStatusBarItem();
    this.updateViewBadge();
    const next = this.getStatusBarState();
    const nextKey = JSON.stringify(next);
    if (nextKey === this.lastStatusBarStateKey) return;
    this.lastStatusBarStateKey = nextKey;

    const statusBarItem = this.serverEventBridge.getStatusBarItem();
    if (!next.visible) {
      if (this.attentionStatusBarItemVisible) {
        statusBarItem.hide();
        this.attentionStatusBarItemVisible = false;
      }
    } else {
      statusBarItem.text = next.text;
      statusBarItem.backgroundColor = next.backgroundColor;
      statusBarItem.tooltip = next.tooltip;
      if (!this.attentionStatusBarItemVisible) {
        statusBarItem.show();
        this.attentionStatusBarItemVisible = true;
      }
    }
  }

  private refreshOpenCodeVersionStatus() {
    if (this.serverEventBridge.getStatus().state !== 'running') {
      this.openCodeVersionGeneration += 1;
      this.openCodeVersionCheck = 'idle';
      this.openCodeUpdateAvailable = false;
      this.openCodeCliVersion = null;
      this.openCodeServerVersion = null;
      this.openCodeServerStartedAt = null;
      this.openCodeServerProcessId = null;
      return;
    }
    if (this.openCodeVersionCheck !== 'idle') return;

    this.openCodeVersionCheck = 'checking';
    const generation = this.openCodeVersionGeneration;
    void this.server
      .readServerInfo({ includeActiveAgentCount: false })
      .then((info) => {
        if (
          this.disposing ||
          generation !== this.openCodeVersionGeneration ||
          this.serverEventBridge.getStatus().state !== 'running'
        )
          return;
        this.openCodeCliVersion = info.cliVersion ? extractVersion(info.cliVersion) : null;
        this.openCodeServerVersion = info.health.version
          ? extractVersion(info.health.version)
          : null;
        const startedAt = info.connections?.startedAt;
        this.openCodeServerStartedAt =
          startedAt != null && Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null;
        const processId = info.processId;
        this.openCodeServerProcessId =
          processId != null && Number.isSafeInteger(processId) && processId > 0 ? processId : null;
        const maximumTestedOpenCodeVersion = readMaximumTestedOpenCodeVersion(
          undefined,
          this.openCodeCliVersion?.startsWith('2.') ? 2 : 1
        );
        this.openCodeUpdateAvailable =
          (this.openCodeCliVersion !== null &&
            compareVersions(this.openCodeCliVersion, maximumTestedOpenCodeVersion) < 0) ||
          (this.openCodeCliVersion !== null &&
            this.openCodeServerVersion !== null &&
            compareVersions(this.openCodeServerVersion, this.openCodeCliVersion) < 0);
        this.openCodeVersionCheck = 'checked';
        this.renderOpenCodeStatusBarItem();
      })
      .catch(() => {
        if (generation !== this.openCodeVersionGeneration) return;
        this.openCodeVersionCheck = 'checked';
      });
  }

  private renderOpenCodeStatusBarItem() {
    const attachOnly = this.server.isAttachOnly;
    const serverUrl = new URL(this.server.url);
    const cliVersion = attachOnly ? null : this.openCodeCliVersion;
    const updateMarker = !attachOnly && this.openCodeUpdateAvailable ? '*' : '';
    const displayedVersion = this.openCodeServerVersion ?? cliVersion;
    const maximumTestedOpenCodeVersion = readMaximumTestedOpenCodeVersion(
      undefined,
      (cliVersion ?? displayedVersion)?.startsWith('2.') ? 2 : 1
    );
    const autoUpdatesEnabled = vscode.workspace
      .getConfiguration('varro')
      .get<boolean>('server.autoUpdate', true);
    const versionLines = [
      ...(attachOnly
        ? [`Server address: ${this.server.url}`, `Server IP: ${serverUrl.hostname}`]
        : [`OpenCode CLI: ${cliVersion ?? 'unknown'}`]),
      `OpenCode Server: ${this.openCodeServerVersion ?? 'unknown'}`,
      `Server port: ${serverUrl.port || (serverUrl.protocol === 'https:' ? '443' : '80')}`,
    ];
    if (this.openCodeServerProcessId !== null) {
      versionLines.push(`Server PID: ${this.openCodeServerProcessId}`);
    }
    if (this.openCodeServerStartedAt !== null) {
      versionLines.push(`Server uptime: ${formatServerUptime(this.openCodeServerStartedAt)}`);
      if (!this.openCodeUptimeTimer && !this.disposing) {
        this.openCodeUptimeTimer = setInterval(() => this.renderOpenCodeStatusBarItem(), 60_000);
      }
    } else if (this.openCodeUptimeTimer) {
      clearInterval(this.openCodeUptimeTimer);
      this.openCodeUptimeTimer = null;
    }
    if (cliVersion && compareVersions(cliVersion, maximumTestedOpenCodeVersion) < 0) {
      versionLines.push(
        '',
        `New CLI version: OpenCode ${maximumTestedOpenCodeVersion} is not installed yet.`,
        `Auto-updates are ${autoUpdatesEnabled ? 'on' : 'off'}.`
      );
    }
    if (
      cliVersion &&
      this.openCodeServerVersion &&
      compareVersions(this.openCodeServerVersion, cliVersion) < 0
    ) {
      versionLines.push(
        '',
        `CLI updated to OpenCode ${cliVersion}; server ${this.openCodeServerVersion} is stale.`
      );
    }
    if (versionLines.length > 2) versionLines.push('');
    versionLines.push(`Varro extension: ${this.extensionVersion}`);
    if (
      (cliVersion && differsByMajorOrMinor(cliVersion, maximumTestedOpenCodeVersion)) ||
      (this.openCodeServerVersion &&
        differsByMajorOrMinor(this.openCodeServerVersion, maximumTestedOpenCodeVersion))
    ) {
      versionLines.push(`Verified w/ OpenCode ${maximumTestedOpenCodeVersion}`);
    }

    const openCodeStatusBarItem = this.serverEventBridge.getOpenCodeStatusBarItem();
    openCodeStatusBarItem.text = `$(robot) OpenCode${displayedVersion ? ` ${displayedVersion}${updateMarker}` : ''}`;
    openCodeStatusBarItem.tooltip = versionLines.join('\n');
    openCodeStatusBarItem.show();
  }

  /**
   * Starts a periodic reconciliation poll whenever the extension tracks busy
   * sessions and the server is running. This is the fallback that recovers
   * sessions whose completion event was lost - the webview-side watchdog only
   * runs while the panel is visible, so a hidden webview would never recover.
   * The poll asks the server (authoritative) which sessions are idle and, for
   * any that disagree with our busy set past the grace window, posts a
   * synthetic `session.idle` so the webview converges.
   */
  private updateSessionReconcileTimer() {
    const hasQueuedMessages = (this.queuedMessages.list()?.length ?? 0) > 0;
    const shouldRun =
      (this.sessionState.busy.size > 0 || hasQueuedMessages) &&
      this.serverEventBridge.getStatus().state === 'running';
    const intervalMs = hasQueuedMessages
      ? SidebarProvider.QUEUE_RECONCILE_INTERVAL_MS
      : SidebarProvider.SESSION_RECONCILE_INTERVAL_MS;
    if (
      shouldRun &&
      (!this.sessionReconcileTimer || this.sessionReconcileIntervalMs !== intervalMs)
    ) {
      if (this.sessionReconcileTimer) clearInterval(this.sessionReconcileTimer);
      this.sessionReconcileTimer = setInterval(() => this.runSessionReconcileSafely(), intervalMs);
      this.sessionReconcileIntervalMs = intervalMs;
    } else if (!shouldRun && this.sessionReconcileTimer) {
      clearInterval(this.sessionReconcileTimer);
      this.sessionReconcileTimer = null;
      this.sessionReconcileIntervalMs = 0;
    }
  }

  private runSessionReconcileSafely() {
    void this.runSessionReconcile().catch((err) => {
      logger.warn(
        `Session status reconciliation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  private runSessionReconcile(): Promise<void> {
    if (this.disposing) return this.sessionReconcileInFlight ?? Promise.resolve();
    if (this.sessionReconcileInFlight) {
      this.sessionReconcileRerunRequested = true;
      return this.sessionReconcileInFlight;
    }
    const reconciliation = this.runSessionReconcileLoop();
    this.sessionReconcileInFlight = reconciliation;
    return reconciliation;
  }

  private async runSessionReconcileLoop() {
    try {
      do {
        this.sessionReconcileRerunRequested = false;
        await this.runSessionReconcilePass();
      } while (this.sessionReconcileRerunRequested && !this.disposing);
    } finally {
      this.sessionReconcileInFlight = null;
    }
  }

  private async runSessionReconcilePass() {
    if (this.disposing) return;
    const queuedSessionIDs = new Set(
      (this.queuedMessages.list() ?? []).map((message) => message.sessionId)
    );
    const trackedSessionIDs = new Set([...this.sessionState.busy, ...queuedSessionIDs]);
    if (trackedSessionIDs.size === 0) return;
    const observedBusyRevisions = new Map(
      [...this.sessionState.busy].map((sessionID) => [
        sessionID,
        this.sessionState.busyEvidenceRevisionFor(sessionID),
      ])
    );
    const directoriesBySessionID = new Map(
      [...trackedSessionIDs].map((sessionID) => [
        sessionID,
        this.sessionState.directoryFor(sessionID),
      ])
    );
    const directories = [...new Set(directoriesBySessionID.values())];
    const results = await Promise.allSettled(
      directories.map((directory) =>
        this.server.request('GET', '/session/status', undefined, { directory })
      )
    );
    if (this.disposing) return;
    const successfulDirectories = new Set<string | undefined>();
    const serverStatuses: Record<string, unknown> = {};
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      if (result?.status !== 'fulfilled') continue;
      successfulDirectories.add(directories[index]);
      if (result.value && typeof result.value === 'object') {
        Object.assign(serverStatuses, result.value);
      }
    }
    if (successfulDirectories.size === 0) return;
    // The state manager checks deferred prompt failures before its revision guard.
    // Preserve failed-root busy state until that directory has an authoritative result.
    for (const sessionID of observedBusyRevisions.keys()) {
      if (!successfulDirectories.has(directoriesBySessionID.get(sessionID))) {
        serverStatuses[sessionID] = { type: 'busy' };
      }
    }
    for (const sessionID of this.sessionState.busy) {
      const observedRevision = observedBusyRevisions.get(sessionID);
      if (
        observedRevision === undefined ||
        this.sessionState.busyEvidenceRevisionFor(sessionID) !== observedRevision
      ) {
        serverStatuses[sessionID] = { type: 'busy' };
      }
    }
    for (const sessionID of queuedSessionIDs) {
      if (!successfulDirectories.has(directoriesBySessionID.get(sessionID))) continue;
      const statusType = asRecord(serverStatuses[sessionID])?.type;
      this.postQueuedSessionStatusFor(
        sessionID,
        statusType === 'busy' || statusType === 'retry' ? 'busy' : 'idle'
      );
    }
    const stale = this.sessionState.reconcileStaleBusySessions(
      serverStatuses,
      SidebarProvider.SESSION_RECONCILE_GRACE_MS,
      Date.now(),
      observedBusyRevisions
    );
    for (const sessionID of stale) {
      this.post({
        type: 'server/event',
        payload: {
          type: 'session.idle',
          properties: { sessionID },
        },
      });
    }
  }

  private getStatusBarState(): StatusBarState {
    if (this.isAnyChatVisible()) {
      this.hiddenStatusBarState = null;
      return { visible: false, action: 'focus' };
    }

    const current = this.getCurrentStatusBarState();
    if (current.visible && !this.hiddenStatusBarState) this.hiddenStatusBarState = current;
    return this.hiddenStatusBarState ?? current;
  }

  /** Workspace permissions and questions waiting for the user outside every visible chat. */
  private getUnseenPendingRequests() {
    return [...this.sessionState.pendingForUser.values()].filter(
      (request) =>
        !this.isSessionAttentionVisible(request.sessionID) &&
        !this.sessionTrash.isHidden(request.sessionID) &&
        !this.hiddenSessions.isHidden(request.sessionID) &&
        (this.sessionState.isSessionVisibleInWorkspace(
          request.sessionID,
          this.contextProvider.context.workspacePath,
          this.contextProvider.context.workspaceDirectory,
          Boolean(
            this.contextProvider.context.workspaceDirectory &&
            this.contextProvider.getOpenWorkspaceRoot(
              this.contextProvider.context.workspaceDirectory
            )
          )
        ) ||
          this.isCatalogSessionInWorkspace(
            request.sessionID,
            this.contextProvider.context.workspacePath
          ))
    );
  }

  /** Nested folders, project worktrees, and moved conversations belong to their catalog root. */
  private isCatalogSessionInWorkspace(sessionID: string, workspacePath: string | null | undefined) {
    if (!normalizeWorkspaceIdentity(workspacePath)) return false;
    return [...this.endpoints].some((endpoint) => {
      const catalogRoot = endpoint.restProxy.getAuthorizedSessionOwningRoot(sessionID);
      return Boolean(catalogRoot && isSameWorkspacePath(catalogRoot, workspacePath));
    });
  }

  /**
   * Badges the Varro view icon with waiting requests, so they stay discoverable while the
   * sidebar is collapsed or shows another session. Editor panels have no badge API.
   */
  private updateViewBadge() {
    const view = this.bridge.getView();
    if (!view || !('badge' in view)) return;
    const count = this.getUnseenPendingRequests().length;
    const value = view.badge?.value ?? 0;
    if (value === count) return;
    view.badge =
      count > 0
        ? {
            value: count,
            tooltip: `${count} ${count === 1 ? 'request' : 'requests'} waiting for your input`,
          }
        : undefined;
  }

  private getCurrentStatusBarState(): StatusBarState {
    const idleState = {
      visible: false as const,
      action: 'focus' as const,
    };
    const pendingRequests = this.getUnseenPendingRequests();
    if (pendingRequests.length > 0) {
      return {
        visible: true,
        action: 'attention',
        text: `$(bell-dot) Varro: ${pendingRequests.length} waiting`,
        backgroundColor: new vscode.ThemeColor('statusBarItem.warningBackground'),
        tooltip: [
          'Varro is waiting for your input.',
          ...pendingRequests.slice(0, 3).map((request) => {
            const title = this.sessionState.titleFor(request.sessionID);
            return title ? `${title}: ${request.label}` : request.label;
          }),
          ...(pendingRequests.length > 3 ? [`+${pendingRequests.length - 3} more`] : []),
          '',
          'Click to open chat.',
        ].join('\n'),
      };
    }

    const actionableSessions = new Map<string, 'Error' | 'Plan ready'>();
    for (const sessionID of this.sessionState.failed) actionableSessions.set(sessionID, 'Error');
    for (const sessionID of this.sessionState.completed) {
      if (this.sessionState.isPlanSession(sessionID) && !actionableSessions.has(sessionID)) {
        actionableSessions.set(sessionID, 'Plan ready');
      }
    }
    const localAlerts = [...actionableSessions].filter(
      ([sessionID]) =>
        !this.isSessionAttentionVisible(sessionID) &&
        !this.sessionTrash.isHidden(sessionID) &&
        !this.hiddenSessions.isHidden(sessionID) &&
        this.sessionState.isSessionVisibleInWorkspace(
          sessionID,
          this.contextProvider.context.workspacePath,
          this.contextProvider.context.workspaceDirectory,
          Boolean(
            this.contextProvider.context.workspaceDirectory &&
            this.contextProvider.getOpenWorkspaceRoot(
              this.contextProvider.context.workspaceDirectory
            )
          )
        )
    );
    if (localAlerts.length > 0) {
      return {
        visible: true,
        action: 'attention',
        text: `$(bell-dot) Varro: ${localAlerts.length} ${localAlerts.length === 1 ? 'needs' : 'need'} attention`,
        backgroundColor: new vscode.ThemeColor('statusBarItem.warningBackground'),
        tooltip: [
          'Varro needs your attention.',
          ...localAlerts.slice(0, 3).map(([sessionID, kind]) => {
            const title = this.sessionState.titleFor(sessionID) || sessionID;
            return `${title}: ${kind}`;
          }),
          ...(localAlerts.length > 3 ? [`+${localAlerts.length - 3} more`] : []),
          '',
          'Click to open chat.',
        ].join('\n'),
      };
    }

    const sidebarEndpoint = [...this.endpoints].find((endpoint) => endpoint.surface === 'sidebar');
    const siblingAlerts = sidebarEndpoint ? this.siblingWorkspaceAlertsFor(sidebarEndpoint) : [];
    const siblingAlertCount = siblingAlerts.reduce((count, alert) => count + alert.count, 0);
    if (siblingAlertCount > 0) {
      return {
        visible: true,
        action: 'sibling',
        text: `$(bell-dot) Varro: ${siblingAlertCount} workspace ${siblingAlertCount === 1 ? 'event' : 'events'}`,
        backgroundColor: new vscode.ThemeColor('statusBarItem.warningBackground'),
        tooltip: [
          'Varro needs your attention in another workspace.',
          ...siblingAlerts.slice(0, 3).map((alert) => `${alert.name}: ${alert.count}`),
          ...(siblingAlerts.length > 3 ? [`+${siblingAlerts.length - 3} more workspaces`] : []),
          '',
          'Click to open the first workspace session list.',
        ].join('\n'),
      };
    }

    return idleState;
  }
}

function projectWorkspaceCatalogEvent(event: ServerEvent): ServerEvent {
  if ((event.type === 'session.created' || event.type === 'session.updated') && event.properties) {
    const info = asRecord(event.properties.info);
    if (!info) return event;
    return {
      ...event,
      properties: {
        ...event.properties,
        info: projectWorkspaceCatalogSessionInfo(info),
      },
    } as ServerEvent;
  }
  if (event.type === 'session.status') {
    const status = event.properties?.status;
    if (!status) return event;
    return {
      ...event,
      properties: {
        ...event.properties,
        status:
          status.type === 'retry'
            ? {
                type: 'retry',
                attempt: status.attempt,
                next: status.next,
                message: 'Session is retrying',
              }
            : { type: status.type },
      },
    } as ServerEvent;
  }
  return event;
}

function projectWorkspaceCatalogSessionInfo(info: Record<string, unknown>) {
  const {
    permission: _permission,
    revert: _revert,
    metadata: _metadata,
    path: _path,
    ...catalogInfo
  } = info;
  const summary = asRecord(catalogInfo.summary);
  if (summary) {
    const { diffs: _diffs, ...summaryWithoutDiffs } = summary;
    catalogInfo.summary = summaryWithoutDiffs;
  }
  return catalogInfo;
}
