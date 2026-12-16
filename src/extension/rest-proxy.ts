/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import * as vscode from 'vscode';
import { AsyncLocalStorage } from 'node:async_hooks';
import { posix, win32 } from 'node:path';
import type {
  OpenCodeServerMemoryPermission,
  PermissionRule,
  Session,
  PermissionApprovalRequest,
} from '../shared/opencode-types';
import {
  CURRENT_OPENCODE_ENDPOINTS,
  parseSessionPromptEndpoint,
} from '../shared/opencode-endpoints';
import { createOpenCodeMessageID } from '../shared/opencode-id';
import { isExhaustedQuotaMessage } from '../shared/quota-continuation';
import {
  readSessionAgentMetadata,
  readSessionModelMetadata,
} from '../shared/session-selection-metadata';
import { normalizeModelVariant } from '../shared/model-variant';
import {
  buildSessionSetupSystemPrompt,
  getSessionSetupGuideFromMetadata,
} from '../shared/session-setup';
import type { SessionSetupGuide } from '../shared/session-setup';
import { getSelectionRangesFromEditorContext } from '../shared/context-files';
import {
  AUTO_APPROVE_REFERENCE_FEEDBACK_MAX_LENGTH,
  createSessionWorkspaceMetadata,
  getSessionWorkspaceScopeFromMetadata,
  isSessionHistoryScope,
  isSafePersistedSessionId,
  isSessionWorkspaceScope,
  VARRO_API_ENDPOINTS,
} from '../shared/protocol';
import type {
  AutoApproveJudgeReference,
  AutoApproveJudgeRequest,
  DecisionProviderRequest,
  OpenCodeModelRouting,
  PermissionMode,
  QuotaContinuation,
  ServerStatus,
  SessionDiffSummary,
  SessionFollowupUsage,
  SessionStepFiles,
  SessionLocation,
  SessionLookup,
  SessionHistoryScope,
  SessionWorkspaceScope,
  WebviewMessage,
  WorkspaceFilePick,
} from '../shared/protocol';
import {
  getRelativePathWithinWorkspace,
  isSameWorkspacePath,
  normalizeWorkspaceIdentity,
} from '../shared/workspace-path';
import type { AutoApproveJudge } from './auto-approve-judge';
import type { DecisionProviders } from './decision-providers';
import type { HiddenSessionManager } from './hidden-session-manager';
import { isAllowedApiRequest } from './util/webview-message';
import { SIDE_QUESTION_TIMEOUT_MS } from '../shared/side-question';
import type { ContextProvider } from './context-provider';
import { getWorkspaceProblems } from './workspace-problems';
import {
  isMissingWorkspaceDirectoryMessage,
  workspaceDirectoryRecoveryMessage,
} from '../shared/workspace-directory-error';
import type { LocalSessionSummaryData } from './local-session-summary';
import { sessionSummary } from './session-summary';
import { FOLLOWUP_USAGE_MAX_BYTES } from './followup-usage';
import { addOwnSteps } from './session-own-steps';
import {
  combineSessionStepFiles,
  createStepFilesBudget,
  isStepFilesBudgetSpent,
  readV1SessionStepRecord,
  reserveDiscoveryBudget,
  splitStepFilesBudget,
  STEP_FILES_API_STOP_MS,
  STEP_FILES_MAX_API_CHILD_ROWS,
  STEP_FILES_MAX_API_SESSIONS,
  STEP_FILES_SMALL_CHILD_PAGE,
  type SessionStepRecord,
  type StepSession,
  type StepFilesBudget,
} from './session-step-files';
import { logger } from './logger';
import { diagnosticTimeline } from './diagnostics';
import { projectDeferredPart, projectPartAttachments } from './message-content';
import { loadStepFileDetails } from './opencode-v2-step-files';
import { isStepFilesTool } from '../shared/tool-normalization';
import { ImageThumbnails } from './image-thumbnails';
import { RemoteImages } from './remote-images';
import { LocalImages } from './local-images';
import { parseLocalImagePath } from '../shared/local-images';
import {
  readExtensionConfigState,
  readFollowupModel,
  readFollowupsEnabled,
  readPermissionGuidance,
  readPromptCompletionModel,
} from './extension-config';
import { parseSelectedModel } from '../shared/model-preferences';
import { ModelPricingCatalog } from './model-pricing';
import { StartupDiagnostics } from './startup-diagnostics';
import type { ProviderLimitService } from './provider-limit-service';
import type { PinnedSessionManager } from './pinned-session-manager';
import type { TodoSessionManager } from './todo-session-manager';
import type { OpenCodeServer } from './server';
import {
  OpenCodeResponseTooLargeError,
  type OpenCodeRequestOptions,
  type OpenCodeResponseMetadata,
} from './open-code-transport';
import type {
  PendingAttentionReconciliation,
  SessionBusyAttempt,
  SessionStateManager,
} from './session-state-manager';
import type { SessionTitleFallback } from './session-title-fallback';
import type { SessionDeleteTarget, SessionTrashManager } from './session-trash-manager';
import { asRecord, parseModelRoute } from './sidebar-provider-utils';
import {
  getOpenCodePlansDirectory,
  getPlanFileName,
  normalizePlanMarkdown,
} from './util/plan-file';
import { getRelativePath } from './util/path';
import { FULL_SESSION_LIST_LIMIT, FULL_SESSION_LIST_PATH } from './util/session-list';
import {
  raceAgainstAbort,
  WorkspaceSessionStatusCoordinator,
} from './workspace-session-status-coordinator';
import { OpenCodeConfigService, type OpenCodeConfigRequest } from './opencode-config-service';
import { getOpenCodeConfigDirectory } from './open-code-process';
import { PromptCompletionService } from './prompt-completion-service';
import { FollowupService } from './followup-service';
import type { Persistence } from '../shared/persistence';
import { EMPTY_FOLLOWUP_SUGGESTIONS, parseFollowupSource } from '../shared/followups';
import {
  parsePromptCompletionRequest,
  parsePromptCompletionTestRequest,
} from '../shared/prompt-completion';
import {
  projectFileDiffs,
  projectPartFileLists,
  projectSummaryDiffs,
} from './util/summary-projection';

type ApiRequestPayload = Extract<WebviewMessage, { type: 'api/request' }>['payload'];
type ApiCancelPayload = Extract<WebviewMessage, { type: 'api/cancel' }>['payload'];
type ApiResponsePayload = { id: number; data?: unknown; error?: string };
const SESSION_SUMMARY_DESCENDANT_CONCURRENCY = 4;
const SESSION_VISIBILITY_LOOKUP_CONCURRENCY = 4;
const SESSION_SUMMARY_CACHE_TTL_MS = 2_000;
const SESSION_SUMMARY_CACHE_LIMIT = 200;
const CURRENT_PROJECT_CACHE_TTL_MS = 2_000;
const SESSION_EVENT_CATALOG_REFRESH_MS = 1_000;
const TRANSFER_VERIFICATION_MISS_TTL_MS = 60_000;
const MAX_SESSION_ANCESTRY_LOOKUPS = 8;
const SESSION_READ_PATH =
  /^(?:\/session\/[^/]+(?:\/(?:message(?:\/[^/]+(?:\/part\/[^/]+)?)?|diff|todo))?|\/varro\/session\/[^/]+\/(?:diff-summary|location))$/;
const SESSION_MESSAGE_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const SESSION_MESSAGE_FALLBACK_MAX_BYTES = 256 * 1024 * 1024;
const PERMANENT_DELETION_TOMBSTONE_LIMIT = 256;
const INTERNAL_HELPER_CLEANUP_STATE_LIMIT = 256;
const INTERNAL_HELPER_CLEANUP_QUEUE_LIMIT = 256;
const INTERNAL_HELPER_CLEANUP_MAX_CONCURRENCY = 4;
const INTERNAL_HELPER_CLEANUP_RETRY_INITIAL_MS = 5_000;
const INTERNAL_HELPER_CLEANUP_RETRY_MAX_MS = 5 * 60_000;
const INTERNAL_HELPER_CLEANUP_SETTLED_TTL_MS = 30_000;
const INTERNAL_HELPER_CLEANUP_FAILURE_STATE_TTL_MS = 30 * 60_000;

type RecycleBinRequest =
  | { kind: 'list' }
  | { kind: 'empty' }
  | { kind: 'restore'; rootID: string }
  | { kind: 'delete'; rootID: string };

type PermanentDeleteRequest = { sessionID: string };

type InternalHelperCleanupState = {
  failures: number;
  nextAttemptAt: number;
  expiresAt: number;
  settled: boolean;
};

type InternalHelperCleanupOutcome = 'settled' | 'deferred';

type InternalHelperCleanupJob = {
  sessionID: string;
  run(): Promise<InternalHelperCleanupOutcome>;
  retainSettled(): void;
};

export class InternalHelperCleanupCoordinator {
  private readonly activeRequests = new Set<string>();
  private readonly states = new Map<string, InternalHelperCleanupState>();
  private readonly pendingJobs = new Map<string, InternalHelperCleanupJob>();

  enqueue(
    sessionIDs: string[],
    run: (sessionID: string) => Promise<InternalHelperCleanupOutcome>,
    retainSettled: (sessionID: string) => void,
    now = Date.now()
  ) {
    this.pruneExpiredStates(now);
    for (const sessionID of sessionIDs) {
      const state = this.states.get(sessionID);
      if (state?.settled && state.nextAttemptAt > now) {
        retainSettled(sessionID);
        continue;
      }
      if (state && state.nextAttemptAt > now) {
        state.expiresAt = now + INTERNAL_HELPER_CLEANUP_FAILURE_STATE_TTL_MS;
        continue;
      }
      if (this.activeRequests.has(sessionID) || this.pendingJobs.has(sessionID)) continue;
      if (this.pendingJobs.size >= INTERNAL_HELPER_CLEANUP_QUEUE_LIMIT) break;
      this.pendingJobs.set(sessionID, {
        sessionID,
        run: () => run(sessionID),
        retainSettled: () => retainSettled(sessionID),
      });
    }
    this.drain();
  }

  private drain() {
    while (
      this.activeRequests.size < INTERNAL_HELPER_CLEANUP_MAX_CONCURRENCY &&
      this.pendingJobs.size > 0
    ) {
      const sessionID = this.pendingJobs.keys().next().value;
      if (!sessionID) break;
      const job = this.pendingJobs.get(sessionID);
      this.pendingJobs.delete(sessionID);
      if (!job) continue;

      const now = Date.now();
      this.pruneExpiredStates(now);
      const state = this.states.get(sessionID);
      if (state?.settled && state.nextAttemptAt > now) {
        job.retainSettled();
        continue;
      }
      if (state && state.nextAttemptAt > now) continue;
      if (!state && this.states.size >= INTERNAL_HELPER_CLEANUP_STATE_LIMIT) continue;

      const previousFailures = state?.failures ?? 0;
      this.remember(sessionID, {
        failures: previousFailures,
        nextAttemptAt: 0,
        expiresAt: now + INTERNAL_HELPER_CLEANUP_FAILURE_STATE_TTL_MS,
        settled: false,
      });
      this.activeRequests.add(sessionID);
      void job
        .run()
        .then((outcome) => {
          const completedAt = Date.now();
          if (outcome === 'settled') {
            this.remember(sessionID, {
              failures: 0,
              nextAttemptAt: completedAt + INTERNAL_HELPER_CLEANUP_SETTLED_TTL_MS,
              expiresAt: completedAt + INTERNAL_HELPER_CLEANUP_SETTLED_TTL_MS,
              settled: true,
            });
            return;
          }
          this.defer(sessionID, previousFailures, completedAt);
        })
        .catch((err: unknown) => {
          this.defer(sessionID, previousFailures, Date.now());
          logger.warn(
            `Unexpected stale internal helper cleanup failure for ${sessionID}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        })
        .finally(() => {
          this.activeRequests.delete(sessionID);
          this.drain();
        });
    }
  }

  private defer(sessionID: string, previousFailures: number, now: number) {
    const failures = Math.min(previousFailures + 1, 7);
    const delay = Math.min(
      INTERNAL_HELPER_CLEANUP_RETRY_INITIAL_MS * 2 ** (failures - 1),
      INTERNAL_HELPER_CLEANUP_RETRY_MAX_MS
    );
    this.remember(sessionID, {
      failures,
      nextAttemptAt: now + delay,
      expiresAt: now + INTERNAL_HELPER_CLEANUP_FAILURE_STATE_TTL_MS,
      settled: false,
    });
  }

  private pruneExpiredStates(now: number) {
    for (const [sessionID, state] of this.states) {
      if (state.expiresAt <= now && !this.activeRequests.has(sessionID)) {
        this.states.delete(sessionID);
      }
    }
  }

  private remember(sessionID: string, state: InternalHelperCleanupState) {
    this.states.delete(sessionID);
    this.states.set(sessionID, state);
  }
}

type OpenCodePermissionConfigRequest =
  | { kind: 'get'; scope: 'project' | 'global' }
  | { kind: 'update'; rules: PermissionRule[]; scope: 'project' | 'global' };

type SessionPermissionRulesRequest =
  | { kind: 'get'; sessionID: string }
  | { kind: 'update'; sessionID: string; rules: PermissionRule[] };

type ServerMemoryPermissionRequest =
  | { kind: 'list'; sessionID?: string }
  | { kind: 'remove'; sessionID?: string; id: string }
  | { kind: 'update'; sessionID?: string; id: string; permission: string; pattern: string };

type SessionSummaryCacheEntry = {
  pending: boolean;
  expiresAt: number;
  request: Promise<SessionDiffSummary>;
};

type WorkspaceSession = Record<string, unknown> & {
  id: string;
  directory: string;
};

type ResolvedSessionCatalogScope =
  | { kind: 'exact'; root: string }
  | { kind: 'descendants'; root: string }
  | { kind: 'project'; root: string; projectID: string };

type SessionCatalogProject = {
  id: string;
  worktree: string;
  canonical?: string;
  vcs?: string;
};

type AuthorizedSessionDirectory = {
  directory: string;
  catalogRoot: string;
};

type SessionHistoryScopeRequest = {
  directory: string;
  scope?: SessionHistoryScope;
};

export { scopeOpenCodeRequest, getOpenCodeDirectoryHeaders } from './util/opencode-request';
export { resolveOpenCodeProjectConfigPaths } from './opencode-config-service';

export interface RestProxyCallbacks {
  legacyFollowupPersistence?: Persistence;
  restoreStreamingText?(
    info: Record<string, unknown>,
    parts: Record<string, unknown>[]
  ): Record<string, unknown>[];
  server: Pick<OpenCodeServer, 'apiVersion' | 'getWorkspaceCwd' | 'request'> &
    Partial<Pick<OpenCodeServer, 'isAttachOnly' | 'url'>>;
  contextProvider: Pick<
    ContextProvider,
    | 'context'
    | 'getOpenWorkspaceRoot'
    | 'readFile'
    | 'resolvePath'
    | 'validateCitationPaths'
    | 'resolveCitationSymbols'
  > &
    Partial<Pick<ContextProvider, 'findTerminalText'>>;
  providerLimitService: Pick<ProviderLimitService, 'get'>;
  sessionState: Pick<
    SessionStateManager,
    | 'handleServerEvent'
    | 'getSessionWorkspaceMatch'
    | 'isSessionInWorkspace'
    | 'workspaceScopeFor'
    | 'sessionLineageFor'
    | 'pending'
    | 'markSessionBusy'
    | 'beginPendingAttentionReconciliation'
    | 'finishPendingAttentionReconciliation'
    | 'deferPromptFailure'
    | 'reconcilePromptFailure'
    | 'reconcilePendingAttention'
    | 'removeSessions'
  >;
  sessionTrash: Pick<
    SessionTrashManager,
    | 'cleanupExpired'
    | 'deletePermanently'
    | 'empty'
    | 'filterVisibleSessionRequests'
    | 'filterVisibleSessions'
    | 'filterVisibleSessionStatuses'
    | 'isHidden'
    | 'list'
    | 'moveToTrash'
    | 'restore'
  >;
  pinnedSessions: Pick<PinnedSessionManager, 'reorder' | 'setPinned'>;
  todoSessions: Pick<TodoSessionManager, 'setTodo'>;
  hiddenSessions: Pick<
    HiddenSessionManager,
    | 'filterVisibleSessionRequests'
    | 'filterVisibleSessionStatuses'
    | 'filterVisibleSessions'
    | 'isHidden'
    | 'observeSessionList'
    | 'retainUntilDeleted'
    | 'registerPendingTitle'
    | 'forgetPendingTitle'
    | 'hide'
  >;
  autoApproveJudge: Pick<AutoApproveJudge, 'judge' | 'resolveModel'>;
  decisionProviders?: Pick<DecisionProviders, 'status' | 'handle'>;
  sessionTitleFallback: Pick<
    SessionTitleFallback,
    'renameIfUntitled' | 'trackUntitledCreation' | 'onExplicitRename'
  >;
  readLocalSessionSummary?(sessionID: string): Promise<LocalSessionSummaryData | null>;
  readLocalSessionStepRecords?(sessionID: string): Promise<SessionStepRecord[] | null>;
  simulateNoProviders: boolean;
  getRequestGeneration(): number;
  getStatus(): ServerStatus;
  getSessionHistoryScope?(root: string): SessionHistoryScope;
  getSessionHistoryScopeByKey?(key: string): SessionHistoryScope;
  associateSessionHistoryScope?(root: string, key: string): Promise<void>;
  updateSessionHistoryScope?(key: string, scope: SessionHistoryScope): Promise<void>;
  getWorkspacePath?(): string | null | undefined;
  resolvePendingAttentionRequest?(
    requestID: string
  ): { sessionID: string; directory?: string } | undefined;
  shouldAbortSessionBeforeRecycle?(sessionID: string): boolean;
  ensureServerStarted(): Promise<string | undefined>;
  workspaceSessionStatusCoordinator?: WorkspaceSessionStatusCoordinator;
  internalHelperCleanupCoordinator?: InternalHelperCleanupCoordinator;
  confirmPromptAdmission(workspacePath: string): Promise<boolean>;
  onPromptRequested?(sessionId: string): void;
  refreshOpenCodeConfig?(
    previousRouting: OpenCodeModelRouting | undefined,
    currentRouting: OpenCodeModelRouting | undefined,
    workspacePath: string
  ): Promise<void>;
  refreshOpenCodeGlobalConfig?(): Promise<void>;
  cleanupExpiredRecycleBin(): Promise<void>;
  removeSessionImages(sessionIds: Iterable<string>): Promise<void>;
  rememberServerMemoryPermissions(
    rules: readonly OpenCodeServerMemoryPermission[]
  ): void | Promise<void>;
  forgetServerMemoryPermission(rule: OpenCodeServerMemoryPermission): void | Promise<void>;
  getServerMemoryPermissions(projectID: string): readonly OpenCodeServerMemoryPermission[];
  postApiResponse(requestGeneration: number, payload: ApiResponsePayload): void;
  isPermissionAutomationLeaseCurrent(
    lease: number,
    request: { sessionID?: string; permissionID?: string; workspaceDirectory?: string }
  ): boolean;
  beginQueuedMessageDispatchClaim(
    sessionId: string,
    itemId: string,
    lease: number,
    requestId: number,
    messageId: string
  ): Promise<boolean>;
  isQueuedMessageDispatchClaimCurrent(
    sessionId: string,
    itemId: string,
    lease: number,
    requestId: number
  ): boolean;
  completeQueuedMessageDispatchClaim(
    sessionId: string,
    itemId: string,
    lease: number,
    requestId: number
  ): Promise<boolean>;
  releaseQueuedMessageDispatchClaim(
    sessionId: string,
    itemId: string,
    lease: number,
    requestId: number
  ): void;
  updatePermissionMode(
    sessionID: string,
    mode: PermissionMode,
    directory?: string,
    preconfigured?: boolean,
    defaultPermission?: PermissionRule[]
  ): Promise<unknown>;
  allowPermissionForSession(
    sessionID: string,
    permission: string,
    patterns: string[],
    directory?: string
  ): Promise<void>;
  updatePermissionRulesForSession?(
    sessionID: string,
    rules: PermissionRule[],
    directory?: string
  ): Promise<PermissionRule[]>;
  activateSession(
    sessionID: string,
    directory: string,
    catalogRoot: string,
    signal?: AbortSignal
  ): Promise<unknown>;
  openReferencedSession?(session: SessionLookup): Promise<void>;
  sessionTransferred?(
    sessionID: string,
    directory: string,
    originDirectory?: string
  ): Promise<void>;
  getTransferredSessions?(
    roots: readonly string[],
    options?: { includeHidden?: boolean }
  ): Session[];
  hideTransferredSession?(sessionID: string, roots: readonly string[]): Promise<boolean>;
}

export class RestProxy {
  private readonly imageThumbnails = new ImageThumbnails();
  private readonly remoteImages = new RemoteImages();
  private readonly localImages: LocalImages;
  private readonly modelPricing = new ModelPricingCatalog();
  private readonly requestWorkspaceDirectory = new AsyncLocalStorage<string | undefined>();
  private sessionDirectories = new Map<string, string>();
  private authorizedSessionDirectories = new Map<string, AuthorizedSessionDirectory>();
  private readonly authorizedTransferredSessions = new Map<string, AuthorizedSessionDirectory>();
  private readonly transferVerifications = new Map<string, Promise<boolean>>();
  private readonly sessionAncestryLookups = new Map<string, Promise<boolean>>();
  /** Catalog sessions whose directories each workspace pending snapshot queried. */
  private readonly pendingAttentionCoverage = new WeakMap<
    readonly unknown[],
    { generation: number; sessionIDs: ReadonlySet<string> }
  >();
  private readonly transferVerificationMisses = new Map<string, number>();
  private sessionCatalogGeneration = 0;
  private readonly projectGitWorktrees = new Map<
    string,
    { expiresAt: number; request: Promise<ReadonlySet<string>> }
  >();
  private authorizedSessionCatalogs = new Map<
    string,
    { rootIdentity: string; sessions: Map<string, AuthorizedSessionDirectory> }
  >();
  private sessionWorkspaceScopes = new Map<string, SessionWorkspaceScope>();
  // Chats started from MCP or skill settings keep their installation goal on every turn.
  private readonly sessionSetupGuides = new Map<string, SessionSetupGuide>();
  private currentProjects = new Map<
    string,
    { expiresAt: number; request: Promise<SessionCatalogProject> }
  >();
  private sessionEventCatalogRefreshes = new Map<
    string,
    { expiresAt: number; request: Promise<void> }
  >();
  private readonly workspaceSessionStatusCoordinator: WorkspaceSessionStatusCoordinator;
  private hasSessionDirectorySnapshot = false;
  private sessionDirectoryBootstrapPromise: Promise<ReadonlyMap<string, string>> | null = null;
  private readonly internalHelperCleanupCoordinator: InternalHelperCleanupCoordinator;
  private internalHelperCleanupCursor = 0;
  private readonly permanentlyDeletedSessionIds = new Set<string>();
  private sessionSummaryListRequests = new Map<
    string,
    { expiresAt: number; request: Promise<unknown> }
  >();
  private sessionSummaryRequests = new Map<string, SessionSummaryCacheEntry>();
  private activeSessionSummaryDescendantRequests = 0;
  private sessionSummaryDescendantWaiters: Array<() => void> = [];
  private readonly activeRequests = new Map<
    string,
    { id: number; generation: number; controller: AbortController }
  >();
  private readonly workspaceRequests = new Set<{
    directories: Set<string>;
    controller: AbortController;
  }>();
  private disposed = false;
  private readonly openCodeConfig: OpenCodeConfigService;
  private readonly promptCompletion: PromptCompletionService;
  private readonly remoteImageConfigSubscription: vscode.Disposable | undefined;

  constructor(private readonly callbacks: RestProxyCallbacks) {
    this.localImages = new LocalImages(callbacks.contextProvider);
    this.remoteImageConfigSubscription = vscode.workspace.onDidChangeConfiguration?.((event) => {
      if (
        event.affectsConfiguration('varro.followups.model') ||
        event.affectsConfiguration('varro.followups.enabled')
      )
        FollowupService.forServer(
          callbacks.server,
          callbacks.legacyFollowupPersistence
        ).invalidate();
      if (
        event.affectsConfiguration('varro.chat.remoteImages') &&
        readExtensionConfigState().remoteImages !== 'on'
      )
        this.remoteImages.cancel();
    });
    this.promptCompletion = new PromptCompletionService(callbacks.server);
    this.openCodeConfig = new OpenCodeConfigService(
      callbacks,
      (...args) => this.requestServer(...args),
      () => this.getCurrentWorkspacePath()
    );
    this.workspaceSessionStatusCoordinator =
      callbacks.workspaceSessionStatusCoordinator ?? new WorkspaceSessionStatusCoordinator();
    this.internalHelperCleanupCoordinator =
      callbacks.internalHelperCleanupCoordinator ?? new InternalHelperCleanupCoordinator();
  }

  cancelRequest(payload: ApiCancelPayload) {
    const request = this.activeRequests.get(payload.cancelKey);
    if (!request || request.id !== payload.id) return;
    this.activeRequests.delete(payload.cancelKey);
    request.controller.abort(new Error('API call aborted'));
  }

  cancelRequestsBeforeGeneration(generation: number) {
    for (const [cancelKey, request] of this.activeRequests) {
      if (request.generation >= generation) continue;
      this.activeRequests.delete(cancelKey);
      request.controller.abort(new Error('Webview reloaded'));
    }
  }

  cancelAllRequests(reason = 'Workspace changed') {
    for (const request of this.workspaceRequests) {
      request.controller.abort(new Error(reason));
    }
    for (const request of this.activeRequests.values()) {
      if (!request.controller.signal.aborted) request.controller.abort(new Error(reason));
    }
    this.workspaceRequests.clear();
    this.activeRequests.clear();
  }

  /**
   * Clears catalog authorization. A move passes `movedSessionID` so other verified
   * transfers survive while the moved conversation must be authorized again.
   */
  invalidateSessionCatalog(options: { movedSessionID?: string } = {}) {
    this.sessionCatalogGeneration++;
    this.workspaceSessionStatusCoordinator.clearCatalogs();
    this.currentProjects.clear();
    this.sessionEventCatalogRefreshes.clear();
    this.authorizedSessionDirectories.clear();
    this.transferVerifications.clear();
    this.transferVerificationMisses.clear();
    if (options.movedSessionID !== undefined) {
      this.authorizedTransferredSessions.delete(options.movedSessionID);
      const roots = this.getOpenWorkspaceRoots();
      for (const [sessionID, authorized] of this.authorizedTransferredSessions) {
        // A transfer verified through a folder that has since closed must be verified again.
        if (!roots.some((root) => isSameWorkspacePath(root, authorized.catalogRoot))) {
          this.authorizedTransferredSessions.delete(sessionID);
          continue;
        }
        this.authorizedSessionDirectories.set(sessionID, authorized);
      }
    } else {
      this.authorizedTransferredSessions.clear();
    }
    this.projectGitWorktrees.clear();
    this.authorizedSessionCatalogs.clear();
    this.hasSessionDirectorySnapshot = false;
  }

  async loadPermissionModeRecoveryCatalog(): Promise<{
    complete: boolean;
    sessions: WorkspaceSession[];
  }> {
    const roots = this.getOpenWorkspaceRoots();
    if (roots.length === 0) return { complete: false, sessions: [] };
    const results = await Promise.allSettled(
      roots.map(async (root) => {
        const scope = await this.resolveSessionCatalogScope(root);
        return this.loadWorkspaceStatusSessionCatalog(root, undefined, true, scope);
      })
    );
    const catalogs = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : []
    );
    return {
      complete: catalogs.length === roots.length && catalogs.every((catalog) => catalog.complete),
      sessions: this.mergeWorkspaceSessions(catalogs.flatMap((catalog) => catalog.sessions)),
    };
  }

  isSessionCatalogEventAuthorized(sessionID: string, directory?: string): boolean {
    const authorized = this.getAuthorizedSession(sessionID);
    if (authorized) {
      return !directory || isSameWorkspacePath(authorized.directory, directory);
    }
    if (!directory) return false;
    for (const root of this.getOpenWorkspaceRoots()) {
      const mode = this.callbacks.getSessionHistoryScope?.(root) ?? 'directory';
      if (mode === 'directory' && isSameWorkspacePath(directory, root)) return true;
      if (mode !== 'descendants' || getRelativePathWithinWorkspace(directory, root) === null) {
        continue;
      }
      this.authorizedSessionDirectories.set(sessionID, { directory, catalogRoot: root });
      return true;
    }
    return false;
  }

  isSessionCatalogInventoryAuthorized(sessionID: string, directory?: string): boolean {
    const authorized = this.getAuthorizedSession(sessionID);
    return Boolean(
      authorized && (!directory || isSameWorkspacePath(authorized.directory, directory))
    );
  }

  async authorizeSessionDirectory(sessionID: string, directory: string): Promise<boolean> {
    if (!sessionID.trim() || !normalizeWorkspaceIdentity(directory)) return false;
    const generation = this.sessionCatalogGeneration;
    try {
      this.requireOpenWorkspaceRoot(directory);
      return true;
    } catch {
      // Nested directories and project worktrees require a fresh catalog match.
    }

    const scopes = await Promise.all(
      this.getOpenWorkspaceRoots().map((root) => this.resolveSessionCatalogScope(root))
    );
    const candidateScopes = scopes.filter(
      (scope): scope is Extract<ResolvedSessionCatalogScope, { kind: 'descendants' | 'project' }> =>
        scope.kind === 'project' ||
        (scope.kind === 'descendants' &&
          getRelativePathWithinWorkspace(directory, scope.root) !== null)
    );
    const catalogs = await Promise.all(
      candidateScopes.map((scope) =>
        this.loadWorkspaceStatusSessionCatalog(scope.root, undefined, true, scope)
      )
    );
    if (
      catalogs.some((catalog) =>
        catalog.sessions.some(
          (session) => session.id === sessionID && isSameWorkspacePath(session.directory, directory)
        )
      )
    )
      return true;
    return this.authorizeTransferredSession(sessionID, directory, generation);
  }

  /**
   * Verifies a retained moved-conversation link against the canonical session. Explicit access
   * may use a hidden link; automatic attention recovery passes `visibleOrigin`, the open folder
   * whose visible link discovered it, and records the transfer only through that folder.
   */
  private async authorizeTransferredSession(
    sessionID: string,
    directory: string,
    generation: number,
    options: { rethrow?: boolean; visibleOrigin?: string } = {}
  ): Promise<boolean> {
    const roots = this.getOpenWorkspaceRoots();
    const isLink = (session: Session) =>
      session.id === sessionID && isSameWorkspacePath(session.directory, directory);
    const visibleOrigin = options.visibleOrigin;
    const linkFor = (root: string) =>
      this.callbacks
        .getTransferredSessions?.([root], { includeHidden: visibleOrigin === undefined })
        .find(isLink);
    const transfer = visibleOrigin
      ? linkFor(visibleOrigin)
      : this.callbacks.getTransferredSessions?.(roots, { includeHidden: true }).find(isLink);
    if (!transfer || !isSafePersistedSessionId(sessionID)) return false;
    // A retained link grants access only to its canonical session, not the destination's
    // catalog. Verify and record it through an open folder the conversation moved out of,
    // never an unrelated open root.
    // Explicit access prefers the same root automatic recovery picks: the first open root that
    // still shows the link. A hidden link falls back to its origin, then any listing root.
    const root = visibleOrigin
      ? roots.find((candidate) => isSameWorkspacePath(candidate, visibleOrigin))
      : (roots.find((candidate) =>
          this.callbacks.getTransferredSessions?.([candidate]).some(isLink)
        ) ??
        roots.find((candidate) =>
          isSameWorkspacePath(candidate, transfer.transfer?.originDirectory)
        ) ??
        roots.find((candidate) => linkFor(candidate) !== undefined));
    if (!root) return false;
    const previous = this.authorizedTransferredSessions.get(sessionID);
    this.authorizedTransferredSessions.delete(sessionID);
    if (previous && this.authorizedSessionDirectories.get(sessionID) === previous) {
      this.authorizedSessionDirectories.delete(sessionID);
    }
    try {
      this.requireOpenWorkspaceRoot(root);
      const session = asRecord(
        await this.requestServer('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
          directory: root,
          signal: AbortSignal.timeout(5_000),
        })
      );
      if (
        visibleOrigin !== undefined &&
        (session?.id !== sessionID ||
          typeof session.directory !== 'string' ||
          typeof session.projectID !== 'string')
      ) {
        // Malformed data proves nothing about the conversation; keep the outcome uncertain.
        throw new Error(`Malformed canonical session response for ${sessionID}`);
      }
      if (
        session?.id !== sessionID ||
        session.projectID !== transfer.projectID ||
        typeof session.directory !== 'string' ||
        !isSameWorkspacePath(session.directory, directory)
      )
        return false;
      if (
        this.disposed ||
        generation !== this.sessionCatalogGeneration ||
        !this.getOpenWorkspaceRoots().some((candidate) => isSameWorkspacePath(candidate, root)) ||
        // The link may have been hidden while the canonical lookup was in flight.
        (visibleOrigin !== undefined && !linkFor(root))
      )
        return false;
      this.requireOpenWorkspaceRoot(root);
      const authorized = { directory: session.directory, catalogRoot: root };
      this.authorizedTransferredSessions.set(sessionID, authorized);
      this.authorizedSessionDirectories.set(sessionID, authorized);
      return true;
    } catch (error) {
      if (options.rethrow) throw error;
      logger.warn(
        `Could not verify moved conversation: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return false;
  }

  /**
   * Re-verifies a visible moved-conversation link for attention routing. Concurrent callers
   * share one canonical lookup, and a confirmed mismatch is not retried for a short time.
   */
  private verifyRetainedTransfer(
    sessionID: string,
    directory: string,
    visibleOrigin: string,
    options: { rethrow?: boolean } = {}
  ): Promise<boolean> {
    if (this.isSessionCatalogInventoryAuthorized(sessionID, directory))
      return Promise.resolve(true);
    const generation = this.sessionCatalogGeneration;
    const key = [
      generation,
      sessionID,
      normalizeWorkspaceIdentity(directory) ?? directory,
      normalizeWorkspaceIdentity(visibleOrigin) ?? visibleOrigin,
    ].join('\0');
    const missedAt = this.transferVerificationMisses.get(key);
    if (missedAt !== undefined && Date.now() - missedAt < TRANSFER_VERIFICATION_MISS_TTL_MS) {
      return Promise.resolve(false);
    }
    let verification = this.transferVerifications.get(key);
    if (!verification) {
      const started = this.authorizeTransferredSession(sessionID, directory, generation, {
        rethrow: true,
        visibleOrigin,
      })
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Transport failures may reject with arbitrary values.
        .catch((error: unknown) => {
          // Only a missing canonical session is a confirmed mismatch. Other failures, including
          // `404 Location not found` for the origin, stay uncertain.
          if (error instanceof Error && /^404\b.*session not found/i.test(error.message)) {
            return false;
          }
          throw error;
        })
        .then((verified) => {
          if (!verified) this.transferVerificationMisses.set(key, Date.now());
          return verified;
        });
      verification = started;
      this.transferVerifications.set(key, started);
      const forget = () => {
        if (this.transferVerifications.get(key) === started) this.transferVerifications.delete(key);
      };
      void started.then(forget, forget);
    }
    if (options.rethrow) return verification;
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Transport failures may reject with arbitrary values.
    return verification.catch((error: unknown) => {
      logger.warn(
        `Could not verify moved conversation: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    });
  }

  async refreshSessionCatalogEventAuthorization(
    sessionIDs: readonly string[],
    directory?: string
  ): Promise<boolean> {
    return (
      (await this.refreshCatalogEventAuthorization(sessionIDs, directory)) ||
      (await this.restoreTransferredEventAuthorization(sessionIDs, directory)) ||
      this.restoreInheritedEventAuthorization(sessionIDs, directory)
    );
  }

  /**
   * A subagent child inherits its conversation's grant (see `getAuthorizedSession`). When the
   * host has not seen the child's ancestry, as after a reload, learn it from canonical sessions
   * read through the open origin, then re-verify a moved conversation before routing.
   */
  private async restoreInheritedEventAuthorization(
    sessionIDs: readonly string[],
    directory?: string
  ): Promise<boolean> {
    const origin = directory ? this.getGrantedDirectoryOrigin(directory) : undefined;
    if (!directory || !origin || sessionIDs.length === 0) return false;
    try {
      for (const sessionID of sessionIDs) {
        if (this.isSessionCatalogInventoryAuthorized(sessionID, directory)) continue;
        if (!(await this.learnSessionAncestry(sessionID, origin))) return false;
        // The nearest authorized ancestor may already suffice.
        if (this.isSessionCatalogInventoryAuthorized(sessionID, directory)) continue;
        // Otherwise re-verify the nearest ancestor whose own move left a visible link here; it
        // need not be the top-level conversation.
        const linkedAncestorID = this.callbacks.sessionState
          .sessionLineageFor(sessionID)
          .slice(1)
          .find((ancestorID) => this.hasVisibleTransferLink(ancestorID, directory));
        if (
          !linkedAncestorID ||
          !(await this.restoreTransferredEventAuthorization([linkedAncestorID], directory))
        ) {
          return false;
        }
        if (!this.isSessionCatalogInventoryAuthorized(sessionID, directory)) return false;
      }
      return true;
    } catch (error) {
      logger.warn(
        `Could not resolve subagent session ancestry: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
  }

  /**
   * The open root through which an existing grant or a visible retained transfer link owns this
   * exact directory. Ancestry is learned only for such directories, so unrelated server traffic
   * never triggers canonical reads.
   */
  private getGrantedDirectoryOrigin(
    directory: string
  ): { directory: string; root: string } | undefined {
    const roots = this.getOpenWorkspaceRoots();
    const isOpen = (root: string) =>
      roots.some((candidate) => isSameWorkspacePath(candidate, root));
    for (const authorized of this.authorizedSessionDirectories.values()) {
      if (isSameWorkspacePath(authorized.directory, directory) && isOpen(authorized.catalogRoot)) {
        return { directory: authorized.directory, root: authorized.catalogRoot };
      }
    }
    for (const root of roots) {
      const link = this.callbacks
        .getTransferredSessions?.([root])
        .find((transfer) => isSameWorkspacePath(transfer.directory, directory));
      if (link) return { directory: link.directory, root };
    }
    return undefined;
  }

  /** Whether an open root still shows this session's retained transfer link to `directory`. */
  private hasVisibleTransferLink(sessionID: string, directory: string) {
    return this.getOpenWorkspaceRoots().some((root) =>
      this.callbacks
        .getTransferredSessions?.([root])
        .some((link) => link.id === sessionID && isSameWorkspacePath(link.directory, directory))
    );
  }

  /** The granted directory origin that this session's own known location matches, if any. */
  private getSessionGrantedDirectoryOrigin(sessionID: string) {
    const candidates = [
      ...[...this.authorizedSessionDirectories.values()].map((authorized) => authorized.directory),
      ...(this.callbacks.getTransferredSessions?.(this.getOpenWorkspaceRoots()) ?? []).map(
        (transfer) => transfer.directory
      ),
    ];
    const directory = candidates.find(
      (candidate) =>
        this.callbacks.sessionState.getSessionWorkspaceMatch(sessionID, candidate) === true
    );
    return directory ? this.getGrantedDirectoryOrigin(directory) : undefined;
  }

  /**
   * Reads canonical sessions through the open origin until the child's own location and its
   * chain up to an authorized ancestor or a confirmed root are known. Resolves `false` when the
   * walk is inconclusive, such as a malformed response, a cycle, the read bound, or a catalog
   * invalidation, so callers never treat an unknown ancestry as unrelated. Concurrent callers
   * share one walk.
   */
  private learnSessionAncestry(
    sessionID: string,
    origin: { directory: string; root: string }
  ): Promise<boolean> {
    const generation = this.sessionCatalogGeneration;
    const key = [
      generation,
      sessionID,
      normalizeWorkspaceIdentity(origin.directory) ?? origin.directory,
      normalizeWorkspaceIdentity(origin.root) ?? origin.root,
    ].join('\0');
    let walk = this.sessionAncestryLookups.get(key);
    if (!walk) {
      const started = this.walkSessionAncestry(sessionID, origin, generation);
      walk = started;
      this.sessionAncestryLookups.set(key, started);
      const forget = () => {
        if (this.sessionAncestryLookups.get(key) === started)
          this.sessionAncestryLookups.delete(key);
      };
      void started.then(forget, forget);
    }
    return walk;
  }

  private async walkSessionAncestry(
    sessionID: string,
    origin: { directory: string; root: string },
    generation: number
  ): Promise<boolean> {
    const confirmed = new Set<string>();
    const read = async (id: string) => {
      this.requireOpenWorkspaceRoot(origin.root);
      const record = asRecord(
        await this.requestServer('GET', `/session/${encodeURIComponent(id)}`, undefined, {
          directory: origin.root,
          signal: AbortSignal.timeout(5_000),
        })
      );
      if (
        record?.id !== id ||
        typeof record.directory !== 'string' ||
        !normalizeWorkspaceIdentity(record.directory) ||
        (record.parentID !== undefined && typeof record.parentID !== 'string')
      ) {
        return false;
      }
      // A response that lands after an invalidation, or after its origin folder closed, must not
      // restore pruned or older session state.
      if (
        this.disposed ||
        generation !== this.sessionCatalogGeneration ||
        !this.getOpenWorkspaceRoots().some((root) => isSameWorkspacePath(root, origin.root))
      ) {
        return false;
      }
      this.rememberSessionPage([record], false, true);
      confirmed.add(id);
      return true;
    };
    const visited = new Set<string>();
    let current = sessionID;
    while (!visited.has(current) && visited.size < MAX_SESSION_ANCESTRY_LOOKUPS) {
      // A visible retained link here is verified by the caller, so the chain above it need not load.
      if (
        current !== sessionID &&
        (this.authorizedSessionDirectories.has(current) ||
          this.hasVisibleTransferLink(current, origin.directory))
      ) {
        return true;
      }
      const ownLocationKnown =
        current !== sessionID ||
        this.callbacks.sessionState.getSessionWorkspaceMatch(current, origin.directory) !==
          undefined;
      const parentID = this.callbacks.sessionState.sessionLineageFor(current)[1];
      // A missing parent is unknown until a canonical read confirms a root.
      if (!confirmed.has(current) && (!ownLocationKnown || !parentID)) {
        if (confirmed.size >= MAX_SESSION_ANCESTRY_LOOKUPS || !(await read(current))) return false;
        continue;
      }
      visited.add(current);
      if (!parentID) return true;
      current = parentID;
    }
    return false;
  }

  // Catalog invalidation and reloads drop transfer verification. A retained transfer
  // to the event's exact directory can be verified again before its event is routed.
  private async restoreTransferredEventAuthorization(
    sessionIDs: readonly string[],
    directory?: string
  ): Promise<boolean> {
    if (!directory || sessionIDs.length === 0) return false;
    const pending = sessionIDs.filter(
      (sessionID) => !this.isSessionCatalogInventoryAuthorized(sessionID, directory)
    );
    if (pending.length === 0) return true;
    const roots = this.getOpenWorkspaceRoots();
    // Each conversation is verified through an open folder that still shows its link.
    const origins = pending.map((sessionID) =>
      roots.find((root) =>
        this.callbacks
          .getTransferredSessions?.([root])
          .some(
            (transfer) =>
              transfer.id === sessionID && isSameWorkspacePath(transfer.directory, directory)
          )
      )
    );
    if (origins.some((origin) => origin === undefined)) return false;
    for (const [index, sessionID] of pending.entries()) {
      if (!(await this.verifyRetainedTransfer(sessionID, directory, origins[index]!))) return false;
    }
    return true;
  }

  private async refreshCatalogEventAuthorization(
    sessionIDs: readonly string[],
    directory?: string
  ): Promise<boolean> {
    for (const sessionID of sessionIDs) {
      const authorized = this.authorizedTransferredSessions.get(sessionID);
      if (authorized && directory && !isSameWorkspacePath(authorized.directory, directory)) {
        this.authorizedTransferredSessions.delete(sessionID);
        this.authorizedSessionDirectories.delete(sessionID);
      }
    }
    const hasDirectoryDrift = Boolean(
      directory &&
      sessionIDs.some((sessionID) => {
        const authorized = this.authorizedSessionDirectories.get(sessionID);
        return authorized && !isSameWorkspacePath(authorized.directory, directory);
      })
    );
    if (
      sessionIDs.length > 0 &&
      sessionIDs.every((sessionID) => this.isSessionCatalogEventAuthorized(sessionID, directory))
    ) {
      return true;
    }
    const generation = this.sessionCatalogGeneration;
    const scopes = await Promise.all(
      this.getOpenWorkspaceRoots().map((root) => this.resolveSessionCatalogScope(root))
    );
    // Scopes resolved across an invalidation may predate a narrower history scope; decide
    // again under the current one instead of writing stale authorization.
    if (generation !== this.sessionCatalogGeneration) {
      return this.refreshCatalogEventAuthorization(sessionIDs, directory);
    }
    const matchingDescendantScope = directory
      ? scopes.find(
          (scope) =>
            scope.kind === 'descendants' &&
            getRelativePathWithinWorkspace(directory, scope.root) !== null
        )
      : undefined;
    if (!hasDirectoryDrift && matchingDescendantScope && directory && sessionIDs.length > 0) {
      for (const sessionID of sessionIDs) {
        this.authorizedSessionDirectories.set(sessionID, {
          directory,
          catalogRoot: matchingDescendantScope.root,
        });
      }
      return true;
    }
    const refreshScopes = scopes.filter(
      (scope): scope is Extract<ResolvedSessionCatalogScope, { kind: 'descendants' | 'project' }> =>
        scope.kind === 'project' || (scope.kind === 'descendants' && hasDirectoryDrift)
    );
    if (refreshScopes.length === 0) {
      return Boolean(
        directory &&
        scopes.some(
          (scope) =>
            scope.kind === 'descendants' &&
            getRelativePathWithinWorkspace(directory, scope.root) !== null
        )
      );
    }
    await Promise.all(
      refreshScopes.map((scope) => this.refreshSessionEventCatalog(scope, hasDirectoryDrift))
    );
    return (
      sessionIDs.length > 0 &&
      sessionIDs.every((sessionID) => this.isSessionCatalogEventAuthorized(sessionID, directory))
    );
  }

  cancelRequestsOutsideDirectories(
    directories: readonly string[],
    reason = 'Workspace folder was removed'
  ) {
    const openIdentities = new Set(
      directories
        .map((directory) => normalizeWorkspaceIdentity(directory))
        .filter((identity): identity is string => identity !== null)
    );
    for (const request of this.workspaceRequests) {
      const referencesClosedDirectory = [...request.directories].some((directory) => {
        const identity = normalizeWorkspaceIdentity(directory);
        return identity !== null && !openIdentities.has(identity);
      });
      if (!referencesClosedDirectory) continue;
      request.controller.abort(new Error(reason));
      this.workspaceRequests.delete(request);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAllRequests('REST proxy disposed');
    this.promptCompletion.invalidate();
    this.imageThumbnails.dispose();
    this.remoteImages.dispose();
    this.localImages.dispose();
    this.remoteImageConfigSubscription?.dispose();
  }

  invalidatePromptCompletion() {
    this.promptCompletion.invalidate();
  }

  handleRequest(payload: ApiRequestPayload, defaultWorkspaceDirectory?: string) {
    return this.requestWorkspaceDirectory.run(defaultWorkspaceDirectory, () =>
      this.handleRequestInScope(payload)
    );
  }

  private async handleRequestInScope(payload: ApiRequestPayload) {
    const requestGeneration = this.callbacks.getRequestGeneration();
    const method = payload.method.toUpperCase();
    let queuedDispatchSessionID: string | undefined;
    let queuedDispatch: ApiRequestPayload['queuedMessageDispatch'];
    let queuedDispatchActive = false;
    let workspaceRequest: { directories: Set<string>; controller: AbortController } | undefined;
    if (this.disposed) {
      this.callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        error: 'REST proxy disposed',
      });
      return;
    }
    const request = payload.cancelKey
      ? { id: payload.id, generation: requestGeneration, controller: new AbortController() }
      : undefined;
    try {
      if (!isAllowedApiRequest(method, payload.path)) {
        throw new Error('Unsupported API request');
      }
      const promptSessionID = this.parsePromptSessionID(method, payload.path);
      if (payload.interruptedRecovery && !promptSessionID) {
        throw new Error('Interrupted recovery marker is only valid for session prompts');
      }
      const sessionCreationScope = this.parseSessionCreationScope(
        method,
        payload.path,
        payload.body
      );
      const queuedHistorySessionID = this.parseQueuedHistorySessionID(method, payload);
      queuedDispatchSessionID = promptSessionID ?? queuedHistorySessionID;
      queuedDispatch = queuedDispatchSessionID ? payload.queuedMessageDispatch : undefined;
      const queuedMessageId = queuedDispatch ? asRecord(payload.body)?.messageID : undefined;
      if (
        queuedDispatch &&
        (!isSafePersistedSessionId(queuedMessageId) ||
          !(await this.callbacks.beginQueuedMessageDispatchClaim(
            queuedDispatchSessionID!,
            queuedDispatch.itemId,
            queuedDispatch.lease,
            payload.id,
            queuedMessageId
          )))
      ) {
        throw new Error('Queued message dispatch lease is no longer current');
      }
      queuedDispatchActive = queuedDispatch !== undefined;
      if (payload.cancelKey && request) {
        const existing = this.activeRequests.get(payload.cancelKey);
        if (existing) throw new Error('Duplicate API request cancellation key');
        this.activeRequests.set(payload.cancelKey, request);
      }
      this.assertPermissionAutomationLeaseCurrent(method, payload);

      const referenceMatch = new URL(payload.path, 'http://localhost').pathname.match(
        /^\/varro\/session\/([^/]+)\/reference$/
      );
      if (referenceMatch) {
        const sessionID = decodeURIComponent(referenceMatch[1]!);
        if (!isSafePersistedSessionId(sessionID) || this.isHiddenSession(sessionID)) {
          throw new Error('404 Session not found');
        }
        const signal = request
          ? AbortSignal.any([request.controller.signal, AbortSignal.timeout(5_000)])
          : AbortSignal.timeout(5_000);
        // Read by ID from an already-open root. Do not initialize the other project's
        // configuration or grant it catalog, event, or mutation access in this window.
        const session = asRecord(
          await this.callbacks.server.request(
            'GET',
            `/session/${encodeURIComponent(sessionID)}`,
            undefined,
            { directory: this.getOpenWorkspaceRoots()[0], signal }
          )
        );
        if (
          session?.id !== sessionID ||
          typeof session.title !== 'string' ||
          typeof session.directory !== 'string' ||
          !normalizeWorkspaceIdentity(session.directory)
        ) {
          throw new Error('404 Session not found');
        }
        signal.throwIfAborted();
        if (
          this.disposed ||
          requestGeneration !== this.callbacks.getRequestGeneration() ||
          this.isHiddenSession(sessionID)
        )
          throw new Error('404 Session not found');
        const directory = session.directory;
        const reference: SessionLookup = {
          id: sessionID,
          title: session.title,
          directory,
          external:
            !this.getOpenWorkspaceRoots().some((root) => isSameWorkspacePath(root, directory)) &&
            !this.isAuthorizedSessionDirectory(sessionID, directory),
        };
        if (method === 'POST') {
          if (!this.callbacks.openReferencedSession)
            throw new Error('Session opening is unavailable');
          await this.callbacks.openReferencedSession(reference);
        }
        this.callbacks.postApiResponse(requestGeneration, {
          id: payload.id,
          data: method === 'GET' ? reference : true,
        });
        return;
      }

      const attentionReplyRequestID = parseAttentionReplyRequestID(method, payload.path);
      const attentionReplyDirectory = attentionReplyRequestID
        ? this.resolvePendingAttentionReplyDirectory(attentionReplyRequestID)
        : null;

      const queuedHistoryWorkspaceDirectory = queuedHistorySessionID
        ? asRecord(payload.body)?.workspaceDirectory
        : undefined;
      const requestedWorkspaceDirectory =
        getExplicitWorkspaceDirectory(payload.path) ??
        (typeof queuedHistoryWorkspaceDirectory === 'string'
          ? queuedHistoryWorkspaceDirectory.trim() || null
          : null);
      const sessionPermissionAllowRequest = this.parsePermissionAllowRequest(
        VARRO_API_ENDPOINTS.permissionSessionAllow,
        method,
        payload.path,
        payload.body
      );
      const projectPermissionAllowRequest = this.parsePermissionAllowRequest(
        VARRO_API_ENDPOINTS.permissionProjectAllow,
        method,
        payload.path,
        payload.body
      );
      const globalPermissionAllowRequest = this.parsePermissionAllowRequest(
        VARRO_API_ENDPOINTS.permissionGlobalAllow,
        method,
        payload.path,
        payload.body
      );
      // Scoped approvals carry their owning session in the body, not the route.
      const nativeFormReply =
        attentionReplyRequestID &&
        new URL(payload.path, 'http://localhost').pathname.startsWith('/question/')
          ? asRecord(payload.body)
          : null;
      const nativeFormSessionID =
        nativeFormReply?.kind === 'native-form' && typeof nativeFormReply.sessionID === 'string'
          ? nativeFormReply.sessionID
          : undefined;
      const directSessionID =
        parseDirectSessionID(payload.path) ??
        sessionPermissionAllowRequest?.sessionId ??
        projectPermissionAllowRequest?.sessionId ??
        globalPermissionAllowRequest?.sessionId ??
        nativeFormSessionID;
      const transfer = directSessionID
        ? this.callbacks
            .getTransferredSessions?.(this.getOpenWorkspaceRoots(), { includeHidden: true })
            .find((session) => session.id === directSessionID)
        : undefined;
      const sessionRead =
        method === 'GET' &&
        SESSION_READ_PATH.test(new URL(payload.path, 'http://localhost').pathname);
      const transferRead = Boolean(transfer && sessionRead);
      if (
        transferRead &&
        transfer &&
        requestedWorkspaceDirectory &&
        !isSameWorkspacePath(requestedWorkspaceDirectory, transfer.directory) &&
        !isSameWorkspacePath(requestedWorkspaceDirectory, transfer.transfer?.originDirectory)
      )
        throw new Error('404 Session not found');
      const transferAvailable =
        transfer &&
        (transfer.transfer?.available ||
          (await this.authorizeTransferredSession(
            transfer.id,
            transfer.directory,
            this.sessionCatalogGeneration
          )));
      if (transfer && !transferAvailable && !transferRead) {
        throw new Error(
          'Could not verify the current location of this conversation. Refresh and try again.'
        );
      }
      // A session the webview has not loaded yet, such as a subagent whose prompt arrived first,
      // has no known directory there. A read from the view that owns it is scoped to its grant.
      const authorizedRead =
        directSessionID && sessionRead && !transfer && !requestedWorkspaceDirectory
          ? this.getOwnedSessionReadGrant(directSessionID)
          : undefined;
      let explicitWorkspaceDirectory: string | null = null;
      if (transferRead && transfer) {
        explicitWorkspaceDirectory = transfer.directory;
      } else if (authorizedRead) {
        explicitWorkspaceDirectory = authorizedRead.directory;
      } else if (requestedWorkspaceDirectory) {
        if (directSessionID) {
          explicitWorkspaceDirectory = this.requireAuthorizedSessionDirectory(
            directSessionID,
            requestedWorkspaceDirectory
          );
        } else if (attentionReplyDirectory) {
          if (!isSameWorkspacePath(requestedWorkspaceDirectory, attentionReplyDirectory)) {
            throw new Error('404 Attention request not found');
          }
          explicitWorkspaceDirectory = attentionReplyDirectory;
        } else {
          explicitWorkspaceDirectory = this.requireOpenWorkspaceRoot(requestedWorkspaceDirectory);
        }
      }
      const scopedWorkspaceDirectory = explicitWorkspaceDirectory ?? attentionReplyDirectory;
      const activationRequest = this.parseSessionActivationRequest(
        method,
        payload.path,
        payload.body
      );
      const sessionHistoryScopeRequest = this.parseSessionHistoryScopeRequest(
        method,
        payload.path,
        payload.body
      );
      const requestPathname = new URL(payload.path, 'http://localhost').pathname;
      if (
        method === 'POST' &&
        (requestPathname === VARRO_API_ENDPOINTS.citationPaths ||
          requestPathname === VARRO_API_ENDPOINTS.citationSymbols)
      ) {
        const symbolRequest = requestPathname === VARRO_API_ENDPOINTS.citationSymbols;
        const body = asRecord(payload.body);
        const paths = symbolRequest ? body?.symbols : body?.paths;
        if (
          !Array.isArray(paths) ||
          paths.length > (symbolRequest ? 32 : 64) ||
          !paths.every(
            (path): path is string =>
              typeof path === 'string' &&
              path.length > 0 &&
              path.length <= (symbolRequest ? 128 : 4096)
          )
        )
          throw new Error(symbolRequest ? 'Invalid citation symbols' : 'Invalid citation paths');
        const requestedDirectory = body?.directory;
        const sessionID = body?.sessionID;
        if (
          requestedDirectory !== undefined &&
          (typeof requestedDirectory !== 'string' ||
            !requestedDirectory.trim() ||
            requestedDirectory.length > 4096)
        )
          throw new Error('Invalid citation directory');
        if (sessionID !== undefined && !isSafePersistedSessionId(sessionID))
          throw new Error('Invalid citation session');
        const directory =
          typeof requestedDirectory === 'string'
            ? requestedDirectory
            : this.getCurrentWorkspaceResolutionRoot();
        if (directory) {
          if (typeof sessionID === 'string') {
            if (!(await this.authorizeSessionDirectory(sessionID, directory)))
              throw new Error('Session workspace folder is not open');
          } else this.requireOpenWorkspaceRoot(directory);
        }
        const data = symbolRequest
          ? await this.callbacks.contextProvider.resolveCitationSymbols(
              paths,
              directory ?? undefined,
              request?.controller.signal
            )
          : await this.callbacks.contextProvider.validateCitationPaths(
              paths,
              directory ?? undefined,
              request?.controller.signal
            );
        request?.controller.signal.throwIfAborted();
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (
        method === 'POST' &&
        /^\/question\/[^/]+\/reply$/.test(requestPathname) &&
        asRecord(payload.body)?.kind === 'native-form' &&
        this.callbacks.server.apiVersion !== 2
      ) {
        throw new Error('Native forms require OpenCode V2');
      }
      if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.localImage) {
        const body = asRecord(payload.body);
        const source = body?.path;
        const path = typeof source === 'string' ? parseLocalImagePath(source) : null;
        if (!path) throw new Error('Invalid local image path');
        const requestedDirectory = body?.directory;
        if (
          requestedDirectory !== undefined &&
          (typeof requestedDirectory !== 'string' ||
            !requestedDirectory.trim() ||
            requestedDirectory.length > 4096)
        )
          throw new Error('Invalid local image directory');
        const sessionID = body?.sessionID;
        if (sessionID !== undefined && !isSafePersistedSessionId(sessionID))
          throw new Error('Invalid local image session');
        const directory = requestedDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        if (typeof directory !== 'string') throw new Error('No open workspace for local image');
        if (typeof sessionID === 'string') {
          if (!(await this.authorizeSessionDirectory(sessionID, directory)))
            throw new Error('Session workspace folder is not open');
        } else this.requireOpenWorkspaceRoot(directory);
        const data = await this.localImages.load(
          path,
          directory,
          request?.controller.signal ?? new AbortController().signal,
          body?.original === true
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.remoteImage) {
        const mode = readExtensionConfigState().remoteImages;
        if (mode === 'off') {
          this.remoteImages.cancel();
          throw new Error('Remote image loading is disabled in Varro settings');
        }
        const body = asRecord(payload.body);
        const automatic = body?.automatic === true;
        if (automatic && mode !== 'on')
          throw new Error('Automatic remote image loading is disabled');
        const source = body?.url;
        if (typeof source !== 'string') throw new Error('Missing remote image URL');
        const data = await this.remoteImages.load(
          source,
          request?.controller.signal ?? new AbortController().signal
        );
        const currentMode = readExtensionConfigState().remoteImages;
        if (currentMode === 'off' || (automatic && currentMode !== 'on'))
          throw new Error('Remote image loading was disabled');
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      const endpointWorkspaceDirectory =
        this.callbacks.getWorkspacePath?.() ??
        this.callbacks.contextProvider.context.workspacePath ??
        this.callbacks.server.getWorkspaceCwd();
      const allowsCrossRootDirectory =
        Boolean(activationRequest || directSessionID || attentionReplyDirectory) ||
        requestPathname === '/session' ||
        requestPathname === VARRO_API_ENDPOINTS.sessionHistoryScope ||
        requestPathname === VARRO_API_ENDPOINTS.sessionTransferHide ||
        (method === 'GET' && requestPathname === '/session/status');
      if (
        scopedWorkspaceDirectory &&
        endpointWorkspaceDirectory &&
        !isSameWorkspacePath(scopedWorkspaceDirectory, endpointWorkspaceDirectory) &&
        !allowsCrossRootDirectory
      ) {
        throw new Error('Activate the session workspace before accessing directory-scoped data');
      }
      const requestDirectories =
        !scopedWorkspaceDirectory &&
        method === 'GET' &&
        (requestPathname === '/session' ||
          requestPathname === '/session/status' ||
          requestPathname === '/permission' ||
          requestPathname === '/question')
          ? this.getOpenWorkspaceRoots()
          : [
              scopedWorkspaceDirectory ??
                this.getCurrentWorkspaceResolutionRoot() ??
                endpointWorkspaceDirectory,
            ].filter((directory): directory is string => Boolean(directory));
      if (requestDirectories.length > 0) {
        workspaceRequest = {
          directories: new Set(requestDirectories),
          controller: request?.controller ?? new AbortController(),
        };
        this.workspaceRequests.add(workspaceRequest);
      }
      const requestSignal = request?.controller.signal ?? workspaceRequest?.controller.signal;
      if (scopedWorkspaceDirectory) {
        this.requestWorkspaceDirectory.enterWith(scopedWorkspaceDirectory);
      }
      const promptWorkspaceDirectory = promptSessionID
        ? (explicitWorkspaceDirectory ??
          this.getCurrentWorkspaceResolutionRoot() ??
          this.getCurrentWorkspacePath())
        : undefined;
      let forwardedPath = explicitWorkspaceDirectory
        ? setExplicitWorkspaceDirectory(payload.path, explicitWorkspaceDirectory)
        : payload.path;
      let forwardedBody = payload.body;

      if (directSessionID && !activationRequest && !transferRead) {
        const currentWorkspaceDirectory = this.getCurrentWorkspaceResolutionRoot();
        const sessionWorkspaceDirectory = explicitWorkspaceDirectory ?? currentWorkspaceDirectory;
        await this.assertSessionInWorkspace(
          directSessionID,
          sessionWorkspaceDirectory ?? this.getCurrentWorkspacePath(),
          sessionWorkspaceDirectory ?? explicitWorkspaceDirectory ?? undefined
        );
        if (
          /^\/session\/[^/]+\/(?:child-task-controls|interrupt-child|background-parent)$/.test(
            requestPathname
          ) &&
          directSessionID
        ) {
          if (payload.body !== undefined)
            throw new Error('Child task controls do not accept a body');
          if (this.isHiddenSession(directSessionID)) throw new Error('404 Session not found');
          if (this.callbacks.server.apiVersion !== 2) {
            if (method !== 'GET') throw new Error('Child task controls require OpenCode V2');
            this.callbacks.postApiResponse(requestGeneration, {
              id: payload.id,
              data: { parentID: null, stopChild: false, backgroundEligible: false },
            });
            return;
          }
          const timeout = AbortSignal.timeout(15_000);
          const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
          const options = { signal, maxResponseBytes: 2 * 1024 * 1024 };
          const snapshotPath = setExplicitWorkspaceDirectory(
            `/session/${encodeURIComponent(directSessionID)}/child-task-controls`,
            explicitWorkspaceDirectory ?? this.getCurrentWorkspacePath() ?? ''
          );
          const snapshot = asRecord(
            await this.requestServer('GET', snapshotPath, undefined, options)
          );
          if (typeof snapshot?.directory !== 'string')
            throw new Error('Invalid child task directory');
          this.requireAuthorizedSessionDirectory(directSessionID, snapshot.directory);
          if (typeof snapshot.parentID === 'string') {
            if (this.isHiddenSession(snapshot.parentID)) throw new Error('404 Session not found');
            this.requireAuthorizedSessionDirectory(snapshot.parentID, snapshot.directory);
          } else if (method !== 'GET')
            throw new Error('Child task controls require a native child');
          signal.throwIfAborted();
          if (this.callbacks.getRequestGeneration() !== requestGeneration)
            throw new Error(
              'Connection changed while managing child work. Refresh before retrying.'
            );
          const data =
            method === 'GET'
              ? snapshot
              : await this.requestServer(method, forwardedPath, undefined, options);
          signal.throwIfAborted();
          if (this.callbacks.getRequestGeneration() !== requestGeneration)
            throw new Error(
              'Connection changed while managing child work. Refresh before retrying.'
            );
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
          return;
        }
      }

      if (method === 'POST' && requestPathname.endsWith('/side-question') && directSessionID) {
        if (this.callbacks.server.apiVersion !== 2) {
          throw new Error('Side questions require OpenCode V2');
        }
        if (this.callbacks.getStatus().state !== 'running') {
          throw new Error('Connect to OpenCode before asking a side question');
        }
        const timeout = AbortSignal.timeout(SIDE_QUESTION_TIMEOUT_MS);
        const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
        const data = await this.requestServer('POST', forwardedPath, payload.body, {
          signal,
          maxResponseBytes: 512 * 1024,
        });
        signal.throwIfAborted();
        if (this.callbacks.getRequestGeneration() !== requestGeneration) {
          throw new Error('Connection changed while asking the side question');
        }
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const contentMatch = requestPathname.match(
        /^\/session\/([^/]+)\/message\/([^/]+)\/part\/([^/]+)$/
      );
      if (method === 'GET' && contentMatch) {
        if (this.isHiddenSession(directSessionID)) throw new Error('404 Session not found');
        const thumbnail =
          new URL(payload.path, 'http://localhost').searchParams.get('view') === 'thumbnail';
        const thumbnailKey = `${this.requestWorkspaceDirectory.getStore() ?? this.getCurrentWorkspacePath()}:${requestPathname}`;
        const cachedThumbnail = thumbnail ? this.imageThumbnails.peek(thumbnailKey) : undefined;
        if (cachedThumbnail !== undefined) {
          this.callbacks.postApiResponse(requestGeneration, {
            id: payload.id,
            data: { url: cachedThumbnail },
          });
          return;
        }
        const messagePath = `/session/${contentMatch[1]}/message/${contentMatch[2]}`;
        const message = asRecord(
          await this.requestServer('GET', messagePath, undefined, {
            signal: requestSignal,
            maxResponseBytes: SESSION_MESSAGE_FALLBACK_MAX_BYTES,
          })
        );
        const partID = decodeURIComponent(contentMatch[3]!);
        const parts = Array.isArray(message?.parts)
          ? message.parts.map(asRecord).filter((part): part is Record<string, unknown> => !!part)
          : [];
        const info = asRecord(message?.info);
        const candidates = (info && this.callbacks.restoreStreamingText?.(info, parts)) || parts;
        const part =
          candidates.find((candidate) => candidate?.id === partID) ??
          candidates
            .flatMap((candidate) => {
              const attachments = asRecord(candidate?.state)?.attachments;
              return Array.isArray(attachments) ? attachments.map(asRecord) : [];
            })
            .find((candidate) => candidate?.id === partID);
        if (
          !part ||
          part.sessionID !== directSessionID ||
          part.messageID !== decodeURIComponent(contentMatch[2]!)
        ) {
          throw new Error('404 Message content not found');
        }
        const detail =
          part.type === 'tool' && typeof part.tool === 'string' && isStepFilesTool(part.tool)
            ? await loadStepFileDetails(
                part,
                // An attach-only server keeps its snapshots elsewhere, even if this host has a similar store.
                this.callbacks.server.isAttachOnly ? null : undefined
              )
            : part;
        const data = thumbnail
          ? {
              url:
                part.type === 'file' && typeof part.url === 'string'
                  ? await this.imageThumbnails.get(thumbnailKey, part.url, requestSignal)
                  : null,
            }
          : projectPartAttachments(
              projectPartFileLists(detail),
              this.requestWorkspaceDirectory.getStore() ?? this.getCurrentWorkspacePath()
            );
        requestSignal?.throwIfAborted();
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const recycleBinRequest = this.parseRecycleBinRequest(method, payload.path);
      if (recycleBinRequest) {
        const data = await this.handleRecycleBinRequest(recycleBinRequest);
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const permanentDeleteRequest = this.parsePermanentDeleteRequest(method, payload.path);
      if (permanentDeleteRequest) {
        const data = await this.deleteSessionPermanently(
          permanentDeleteRequest.sessionID,
          explicitWorkspaceDirectory ?? undefined
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const pinRequest = this.parsePinRequest(method, payload.path, payload.body);
      if (pinRequest) {
        await this.assertSessionInWorkspace(
          pinRequest.sessionID,
          explicitWorkspaceDirectory ?? this.getCurrentWorkspacePath(),
          explicitWorkspaceDirectory ?? undefined
        );
        const data = await this.callbacks.pinnedSessions.setPinned(
          pinRequest.sessionID,
          pinRequest.pinned
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const todoRequest = this.parseTodoRequest(method, payload.path, payload.body);
      if (todoRequest) {
        await this.assertSessionInWorkspace(
          todoRequest.sessionID,
          explicitWorkspaceDirectory ?? this.getCurrentWorkspacePath(),
          explicitWorkspaceDirectory ?? undefined
        );
        const data = await this.callbacks.todoSessions.setTodo(
          todoRequest.sessionID,
          todoRequest.todo
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const reorderPinRequest = this.parseReorderPinRequest(method, payload.path, payload.body);
      if (reorderPinRequest) {
        const workspaceDirectory = explicitWorkspaceDirectory ?? this.getCurrentWorkspacePath();
        const targetWorkspaceDirectory = reorderPinRequest.targetDirectory
          ? this.requireAuthorizedSessionDirectory(
              reorderPinRequest.targetSessionID,
              reorderPinRequest.targetDirectory
            )
          : workspaceDirectory;
        await this.assertSessionInWorkspace(
          reorderPinRequest.sourceSessionID,
          workspaceDirectory,
          explicitWorkspaceDirectory ?? undefined
        );
        await this.assertSessionInWorkspace(
          reorderPinRequest.targetSessionID,
          targetWorkspaceDirectory,
          targetWorkspaceDirectory
        );
        const data = await this.callbacks.pinnedSessions.reorder(
          reorderPinRequest.sourceSessionID,
          reorderPinRequest.targetSessionID
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const planOpenRequest = this.parsePlanOpenRequest(method, payload.path, payload.body);
      if (planOpenRequest) {
        const data = await this.openPlanDocument(planOpenRequest.content);
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (method === 'POST' && payload.path === VARRO_API_ENDPOINTS.openCodeConfigDisableProvider) {
        const providerID = asRecord(payload.body)?.providerID;
        if (
          typeof providerID !== 'string' ||
          !['ollama', 'lmstudio', 'vllm'].includes(providerID)
        ) {
          throw new Error('Invalid local provider');
        }
        await this.openCodeConfig.disableOpenCodeProvider(providerID);
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
        return;
      }

      const openCodeConfigRequest = this.parseOpenCodeConfigRequest(
        method,
        payload.path,
        payload.body
      );
      if (
        method === 'POST' &&
        /^\/varro\/session\/[^/]+\/followups(?:\/(?:dismiss|session))?$/.test(requestPathname)
      ) {
        const modelRef = readFollowupModel();
        const model = modelRef
          ? parseModelRoute(modelRef)
          : parseSelectedModel(asRecord(payload.body)?.model);
        const source = parseFollowupSource(payload.body);
        if (!source) throw new Error('Invalid follow-ups source');
        const service = FollowupService.forServer(
          this.callbacks.server,
          this.callbacks.legacyFollowupPersistence
        );
        if (requestPathname.endsWith('/session')) {
          const action = asRecord(asRecord(payload.body)?.action);
          if (
            !directSessionID ||
            this.isHiddenSession(directSessionID) ||
            !isSafePersistedSessionId(action?.sessionId) ||
            !/^[\w-]{1,200}$/.test(action.sessionId) ||
            action.sessionId === directSessionID ||
            this.isHiddenSession(action.sessionId) ||
            typeof action.title !== 'string' ||
            typeof action.prompt !== 'string'
          )
            throw new Error('Invalid follow-up session link');
          const directory = scopedWorkspaceDirectory ?? this.getCurrentWorkspacePath();
          await this.assertSessionInWorkspace(action.sessionId, directory, directory);
          const data = await service.linkSession({
            sessionId: directSessionID,
            source,
            directory,
            action: { title: action.title, prompt: action.prompt, sessionId: action.sessionId },
          });
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
          return;
        }
        if (requestPathname.endsWith('/dismiss')) {
          if (!directSessionID || this.isHiddenSession(directSessionID))
            throw new Error('404 Session not found');
          await service.dismiss({
            sessionId: directSessionID,
            source,
            directory: scopedWorkspaceDirectory ?? this.getCurrentWorkspacePath(),
          });
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
          return;
        }
        const data =
          readFollowupsEnabled() &&
          model &&
          directSessionID &&
          !this.isHiddenSession(directSessionID)
            ? await service.suggest({
                sessionId: directSessionID,
                source,
                model,
                directory: scopedWorkspaceDirectory ?? this.getCurrentWorkspacePath(),
                signal: requestSignal,
                allowGenerate: asRecord(payload.body)?.allowGenerate === true,
                cacheOnly: asRecord(payload.body)?.cacheOnly === true,
                isModelCurrent: () => readFollowupsEnabled() && readFollowupModel() === modelRef,
              })
            : EMPTY_FOLLOWUP_SUGGESTIONS;
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.promptCompletionTest) {
        const model = parsePromptCompletionTestRequest(payload.body);
        const data = await this.promptCompletion.test(
          model,
          scopedWorkspaceDirectory ?? this.getCurrentWorkspacePath(),
          requestSignal
        );
        requestSignal?.throwIfAborted();
        if (!this.disposed && this.callbacks.getRequestGeneration() === requestGeneration) {
          const label = `${model.providerID}/${model.modelID}`;
          const duration = `${(data.elapsedMs / 1_000).toFixed(2)} s`;
          if (data.success) {
            void vscode.window.showInformationMessage(
              `Prompt completion test succeeded for ${label} in ${duration}.`
            );
          } else {
            void vscode.window.showErrorMessage(
              `Prompt completion test failed for ${label} after ${duration}: ${data.error}`
            );
          }
        }
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.promptCompletion) {
        const model = parseModelRoute(readPromptCompletionModel());
        const data = model
          ? await this.promptCompletion.complete(
              parsePromptCompletionRequest(payload.body),
              model,
              scopedWorkspaceDirectory ?? this.getCurrentWorkspacePath(),
              requestSignal
            )
          : { suffix: '' };
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (
        requestPathname === VARRO_API_ENDPOINTS.mcpConfig ||
        requestPathname === VARRO_API_ENDPOINTS.mcpConfigOpen
      ) {
        const body = asRecord(payload.body);
        if (method !== 'POST' || (body?.scope !== 'global' && body?.scope !== 'project'))
          throw new Error('Choose Global or This project for the MCP configuration.');
        let data;
        if (requestPathname === VARRO_API_ENDPOINTS.mcpConfigOpen) {
          await this.openCodeConfig.openMcpConfig(body.scope);
          data = true;
        } else {
          if (
            typeof body.json !== 'string' ||
            (body.name !== undefined && typeof body.name !== 'string')
          )
            throw new Error('MCP configuration must contain JSON and an optional server name.');
          data = await this.openCodeConfig.addMcpConfig(body.scope, body.json, body.name);
        }
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (requestPathname === VARRO_API_ENDPOINTS.mcpDefaults) {
        let data;
        if (method === 'GET') data = await this.openCodeConfig.readMcpDefaults();
        else {
          const body = asRecord(payload.body);
          if (
            method !== 'POST' ||
            typeof body?.name !== 'string' ||
            !body.name ||
            body.name.length > 512 ||
            (body.scope !== 'global' && body.scope !== 'project') ||
            (typeof body.enabled !== 'boolean' &&
              (body.enabled !== null || body.scope !== 'project'))
          ) {
            throw new Error('Invalid MCP default update');
          }
          data = await this.openCodeConfig.updateMcpDefault(body.name, body.scope, body.enabled);
        }
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (openCodeConfigRequest) {
        if (
          openCodeConfigRequest.kind === 'update' &&
          openCodeConfigRequest.target === 'prompt_completion' &&
          !openCodeConfigRequest.unset
        ) {
          await this.promptCompletion.assertAvailable(
            openCodeConfigRequest,
            this.getCurrentWorkspacePath(),
            requestSignal
          );
        }
        const data =
          openCodeConfigRequest.kind === 'get'
            ? await this.openCodeConfig.readOpenCodeModelRouting()
            : await this.openCodeConfig.updateModelRouting(openCodeConfigRequest);
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (method === 'GET' && requestPathname === VARRO_API_ENDPOINTS.promptCompletionModels) {
        const data = await this.promptCompletion.availability(
          this.getCurrentWorkspacePath(),
          requestSignal
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const permissionConfigRequest = this.parseOpenCodePermissionConfigRequest(
        method,
        payload.path,
        payload.body
      );
      if (permissionConfigRequest) {
        if (permissionConfigRequest.scope === 'global') {
          const data =
            permissionConfigRequest.kind === 'get'
              ? await this.openCodeConfig.readOpenCodeGlobalPermissionConfig()
              : await this.openCodeConfig.updateOpenCodeGlobalPermissionConfig(
                  permissionConfigRequest.rules
                );
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
          return;
        }
        const data =
          permissionConfigRequest.kind === 'get'
            ? await this.openCodeConfig.readOpenCodePermissionConfig()
            : await this.openCodeConfig.updateOpenCodePermissionConfig(
                permissionConfigRequest.rules
              );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const sessionPermissionRulesRequest = this.parseSessionPermissionRulesRequest(
        method,
        payload.path,
        payload.body
      );
      if (sessionPermissionRulesRequest) {
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        await this.assertSessionInWorkspace(
          sessionPermissionRulesRequest.sessionID,
          directory,
          directory
        );
        if (sessionPermissionRulesRequest.kind === 'get') {
          const session = asRecord(
            await this.requestServer(
              'GET',
              `/session/${encodeURIComponent(sessionPermissionRulesRequest.sessionID)}`,
              undefined,
              { directory: directory ?? undefined }
            )
          );
          const data = this.openCodeConfig.normalizeSessionPermissionRules(session?.permission);
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
          return;
        }
        if (!this.callbacks.updatePermissionRulesForSession) {
          throw new Error('Session permission editing is unavailable');
        }
        const data = await this.callbacks.updatePermissionRulesForSession(
          sessionPermissionRulesRequest.sessionID,
          sessionPermissionRulesRequest.rules,
          directory ?? undefined
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const serverMemoryRequest = this.parseServerMemoryPermissionRequest(
        method,
        payload.path,
        payload.body
      );
      if (serverMemoryRequest) {
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        if (serverMemoryRequest.sessionID) {
          await this.assertSessionInWorkspace(serverMemoryRequest.sessionID, directory, directory);
        }
        const data = await this.openCodeConfig.readServerMemoryPermissions(
          serverMemoryRequest.sessionID,
          directory ?? undefined,
          serverMemoryRequest.kind === 'list' ? undefined : serverMemoryRequest
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      // These paths arrive from the webview, so they stay confined to the
      // workspace - the extension host must not be a read primitive for
      // arbitrary local files.
      const workspaceFileRequest = this.parseWorkspaceFileRequest(method, payload.path);
      if (method === 'GET' && payload.path === VARRO_API_ENDPOINTS.workspaceProblems) {
        const data = getWorkspaceProblems(this.getCurrentWorkspaceResolutionRoot());
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (workspaceFileRequest) {
        const data = await this.callbacks.contextProvider.readFile(workspaceFileRequest.path, {
          restrictToWorkspace: true,
          workspaceDirectory: this.getCurrentWorkspaceResolutionRoot(),
        });
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const workspaceResolveRequest = this.parseWorkspaceResolveRequest(method, payload.path);
      if (workspaceResolveRequest) {
        const data = await this.callbacks.contextProvider.resolvePath(
          workspaceResolveRequest.path,
          {
            restrictToWorkspace: true,
            workspaceDirectory: this.getCurrentWorkspaceResolutionRoot(),
            allowSiblingWorkspaceFolders: true,
          }
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (method === 'POST' && payload.path === VARRO_API_ENDPOINTS.copiedSelectionMatch) {
        const body = asRecord(payload.body);
        const text = body?.text;
        if (typeof text !== 'string' || !text.trim() || text.length > 256 * 1024) {
          throw new Error('Invalid copied selection text');
        }
        const data = this.matchCopiedSelection(text, body?.plainTextOnly === true);
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (this.isWorkspaceFilePickRequest(method, payload.path)) {
        const data = await this.pickWorkspaceFile();
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.sessionTransferHide) {
        const sessionID = asRecord(payload.body)?.sessionID;
        if (!isSafePersistedSessionId(sessionID)) throw new Error('Invalid session ID');
        const roots = scopedWorkspaceDirectory
          ? [scopedWorkspaceDirectory]
          : this.getOpenWorkspaceRoots();
        if (!(await this.callbacks.hideTransferredSession?.(sessionID, roots))) {
          throw new Error('404 Transferred session not found');
        }
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data: true });
        return;
      }

      if (this.callbacks.getStatus().state !== 'running') {
        await this.callbacks.ensureServerStarted();
      }
      await this.callbacks.cleanupExpiredRecycleBin();

      if (sessionHistoryScopeRequest) {
        const data = await this.handleSessionHistoryScopeRequest(
          sessionHistoryScopeRequest,
          requestSignal
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (activationRequest) {
        const authorization = this.requireAuthorizedSessionActivation(
          activationRequest.sessionID,
          activationRequest.directory
        );
        const value = await this.callbacks.activateSession(
          activationRequest.sessionID,
          authorization.directory,
          authorization.catalogRoot,
          requestSignal
        );
        const session = asRecord(value);
        const data = session
          ? this.withSessionWorkspaceScope(
              session,
              this.readAndRememberSessionWorkspaceScope(session)
            )
          : value;
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (this.isSessionListRequest(method, payload.path)) {
        const data = await this.requestWorkspaceSessions(payload.path, requestSignal);
        this.callbacks.postApiResponse(requestGeneration, {
          id: payload.id,
          data: await this.annotateSessionWorktrees(
            this.includeTransferredSessions(data, payload.path),
            payload.path,
            requestSignal
          ),
        });
        return;
      }

      if (
        method === 'GET' &&
        new URL(payload.path, 'http://localhost').pathname === '/session/status'
      ) {
        const data = await this.requestWorkspaceSessionStatuses(requestSignal);
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const locationMatch =
        method === 'GET' && requestPathname.match(/^\/varro\/session\/([^/]+)\/location$/);
      if (locationMatch) {
        const sessionID = decodeURIComponent(locationMatch[1]!);
        if (this.isHiddenSession(sessionID)) throw new Error('404 Session not found');
        const root =
          this.getAuthorizedSession(sessionID)?.catalogRoot ?? this.getOpenWorkspaceRoots()[0];
        const session = asRecord(
          await this.requestServer('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
            directory: root,
            signal: requestSignal,
          })
        );
        if (
          session?.id !== sessionID ||
          typeof session.directory !== 'string' ||
          typeof session.projectID !== 'string'
        ) {
          throw new Error('Malformed session location');
        }
        const sessionDirectory = session.directory;
        if (
          explicitWorkspaceDirectory &&
          !isSameWorkspacePath(session.directory, explicitWorkspaceDirectory)
        ) {
          throw new Error('Conversation location changed. Refresh before opening its folder.');
        }
        let isGitWorktree = false;
        try {
          if (this.callbacks.server.apiVersion === 2 && root) {
            isGitWorktree = (
              await this.readProjectGitWorktrees(session.projectID, root, requestSignal)
            ).has(normalizeWorkspaceIdentity(sessionDirectory)!);
          } else {
            const worktrees = await this.requestServer(
              'GET',
              `/experimental/worktree?projectID=${encodeURIComponent(session.projectID)}`,
              undefined,
              { directory: root, signal: requestSignal }
            );
            const match = Array.isArray(worktrees)
              ? worktrees.find((value) => {
                  const directory = typeof value === 'string' ? value : asRecord(value)?.directory;
                  return (
                    typeof directory === 'string' &&
                    isSameWorkspacePath(directory, sessionDirectory)
                  );
                })
              : undefined;
            if (typeof match === 'string' && root) {
              const project = await this.loadSessionCatalogProject(root, requestSignal);
              isGitWorktree =
                project.vcs === 'git' && !isSameWorkspacePath(project.worktree, match);
            } else {
              isGitWorktree = asRecord(match)?.strategy === 'git';
            }
          }
        } catch (error) {
          requestSignal?.throwIfAborted();
          logger.warn(
            `Could not read session worktree metadata: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        const location: SessionLocation = { directory: sessionDirectory, isGitWorktree };
        if (isGitWorktree && root) {
          const projectLocation = await this.readWorktreeProjectDirectory(
            session.projectID,
            sessionDirectory,
            root,
            requestSignal
          );
          if (projectLocation.projectDirectory)
            location.projectDirectory = projectLocation.projectDirectory;
        }
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data: location });
        return;
      }

      const diffSummaryRequest = this.parseSessionDiffSummaryRequest(method, payload.path);
      if (diffSummaryRequest) {
        if (this.isHiddenSession(diffSummaryRequest.sessionID)) {
          throw new Error('404 Session not found');
        }
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        if (!transferRead)
          await this.assertSessionInWorkspace(diffSummaryRequest.sessionID, directory, directory);
        const data = await this.requestWorkspaceDirectory.run(directory, () =>
          this.readCachedSessionDiffSummary(
            diffSummaryRequest.sessionID,
            diffSummaryRequest.cacheKey && directory
              ? `${normalizeWorkspaceIdentity(directory)}:${diffSummaryRequest.cacheKey}`
              : diffSummaryRequest.cacheKey
          )
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const stepFilesSessionID = this.parseSessionReadAction(method, payload.path, 'step-files');
      if (stepFilesSessionID) {
        // Authorize before any history is read.
        if (this.isHiddenSession(stepFilesSessionID)) throw new Error('404 Session not found');
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        await this.assertSessionInWorkspace(stepFilesSessionID, directory, directory);
        const data = await this.requestWorkspaceDirectory.run(directory, () =>
          this.readSessionStepFiles(stepFilesSessionID, requestSignal)
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const followupUsageSessionID = this.parseSessionReadAction(
        method,
        payload.path,
        'followup-usage'
      );
      if (followupUsageSessionID) {
        // Authorize every read before any history is requested.
        if (this.isHiddenSession(followupUsageSessionID)) {
          throw new Error('404 Session not found');
        }
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        await this.assertSessionInWorkspace(followupUsageSessionID, directory, directory);
        const data: SessionFollowupUsage =
          this.callbacks.server.apiVersion === 2
            ? ((await this.requestWorkspaceDirectory.run(directory, () =>
                this.requestServer(
                  'GET',
                  `/session/${encodeURIComponent(followupUsageSessionID)}/followup-usage`,
                  undefined,
                  { maxResponseBytes: FOLLOWUP_USAGE_MAX_BYTES, signal: requestSignal }
                )
              )) as SessionFollowupUsage)
            : { supported: false, complete: false, intervals: [], pendingPromptIDs: [] };
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const permissionModeRequest = this.parsePermissionModeRequest(
        method,
        payload.path,
        payload.body
      );
      if (permissionModeRequest) {
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        await this.assertSessionInWorkspace(permissionModeRequest.sessionID, directory, directory);
        const data = permissionModeRequest.preconfigured
          ? await this.callbacks.updatePermissionMode(
              permissionModeRequest.sessionID,
              permissionModeRequest.mode,
              directory ?? undefined,
              true
            )
          : permissionModeRequest.defaultPermission
            ? await this.callbacks.updatePermissionMode(
                permissionModeRequest.sessionID,
                permissionModeRequest.mode,
                directory ?? undefined,
                false,
                permissionModeRequest.defaultPermission
              )
            : await this.callbacks.updatePermissionMode(
                permissionModeRequest.sessionID,
                permissionModeRequest.mode,
                directory ?? undefined
              );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (sessionPermissionAllowRequest) {
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        const scope = await this.getPendingPermissionAllowScope(
          sessionPermissionAllowRequest,
          directory ?? undefined,
          requestSignal
        );
        const data = await this.callbacks.allowPermissionForSession(
          sessionPermissionAllowRequest.sessionId,
          scope.permission,
          scope.patterns,
          directory ?? undefined
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (projectPermissionAllowRequest) {
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        const data = await this.persistProjectPermissionAllow(
          projectPermissionAllowRequest,
          directory ?? undefined,
          requestSignal
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (globalPermissionAllowRequest) {
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        const data = await this.persistProjectPermissionAllow(
          globalPermissionAllowRequest,
          directory ?? undefined,
          requestSignal,
          'global'
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const judgePermissionRequest = this.parseJudgePermissionRequest(
        method,
        payload.path,
        payload.body
      );
      if (judgePermissionRequest) {
        const permission = asRecord(judgePermissionRequest.permission);
        const sessionID = typeof permission?.sessionID === 'string' ? permission.sessionID : '';
        const workspacePath = sessionID
          ? await this.resolveJudgeWorkspacePath(sessionID)
          : undefined;
        this.assertPermissionAutomationLeaseCurrent(method, payload);
        const data = await this.callbacks.autoApproveJudge.judge(
          judgePermissionRequest,
          workspacePath
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (requestPathname === VARRO_API_ENDPOINTS.decisionProviders) {
        const decisionProviders = this.callbacks.decisionProviders;
        if (!decisionProviders) throw new Error('Decision providers are unavailable');
        const data =
          method === 'GET'
            ? await decisionProviders.status()
            : await decisionProviders.handle(parseDecisionProviderRequest(payload.body));
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const judgeModelRequest = this.parseJudgeModelRequest(method, payload.path);
      if (judgeModelRequest) {
        const data = await this.callbacks.autoApproveJudge.resolveModel(
          judgeModelRequest.model,
          explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot()
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const renameSessionID = this.parseRenameIfUntitledRequest(method, payload.path);
      if (renameSessionID) {
        const data = await this.callbacks.sessionTitleFallback.renameIfUntitled(
          renameSessionID,
          explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot()
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const pricingUrl = new URL(payload.path, 'http://localhost');
      if (method === 'GET' && pricingUrl.pathname === VARRO_API_ENDPOINTS.startupDiagnostics) {
        const data = await new StartupDiagnostics(this.callbacks.server).read(
          explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot() ?? undefined,
          requestSignal
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }
      if (method === 'GET' && pricingUrl.pathname === VARRO_API_ENDPOINTS.modelPricing) {
        const data = await this.modelPricing.get(
          pricingUrl.searchParams.get('providerID') ?? '',
          pricingUrl.searchParams.get('modelID') ?? ''
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      const providerLimitRequest = this.parseProviderLimitRequest(method, payload.path);
      if (providerLimitRequest) {
        const data = await this.callbacks.providerLimitService.get(
          providerLimitRequest.providerID,
          providerLimitRequest.modelID,
          explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot()
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      if (
        this.callbacks.simulateNoProviders &&
        method === 'GET' &&
        payload.path === '/config/providers'
      ) {
        this.callbacks.postApiResponse(requestGeneration, {
          id: payload.id,
          data: { providers: [], default: {} },
        });
        return;
      }

      const hiddenSessionID = this.getHiddenSessionIdFromPath(payload.path);
      if (hiddenSessionID) {
        throw new Error('404 Session not found');
      }

      const softDeleteSessionID = this.parseSoftDeleteSessionRequest(method, payload.path);
      if (softDeleteSessionID) {
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        const data = await this.requestWorkspaceDirectory.run(directory, () =>
          this.moveSessionToRecycleBin(softDeleteSessionID)
        );
        this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
        return;
      }

      // Optimistically mark the session busy before the prompt is admitted.
      // opencode emits the SSE `session.status { busy }` event only after
      // admission, and on fast turns the finish can land first; pre-marking
      // here ensures the busy marker exists before any finish event arrives.
      if (method === 'POST' && requestPathname.endsWith('/resume-steering') && directSessionID) {
        const directory = explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        if (
          !(await this.shouldAdmitInterruptedRecovery(directSessionID, directory, requestSignal))
        ) {
          this.callbacks.postApiResponse(requestGeneration, { id: payload.id, data: false });
          return;
        }
        if (directory && !(await this.confirmPromptAdmission(directory, requestSignal)))
          throw new Error('Resume cancelled because generated dependencies are not ignored by Git');
      }
      if (promptSessionID) {
        // V2 owns durable execution claims. Its active snapshot is process-local,
        // so idle/absent cannot prove a claim needs a new prompt during startup.
        // Older V2 servers without native recovery require an explicit user send.
        if (payload.interruptedRecovery && this.callbacks.server.apiVersion === 2) {
          diagnosticTimeline.record({
            event: 'interrupted-recovery',
            generation: requestGeneration,
            state: 'native-owned',
          });
          this.callbacks.postApiResponse(requestGeneration, {
            id: payload.id,
            data: { skipped: true },
          });
          return;
        }
        this.callbacks.onPromptRequested?.(promptSessionID);
        if (
          promptWorkspaceDirectory &&
          normalizeWorkspaceIdentity(promptWorkspaceDirectory) &&
          !(await this.confirmPromptAdmission(promptWorkspaceDirectory, requestSignal))
        ) {
          throw new Error('Prompt cancelled because generated dependencies are not ignored by Git');
        }
        if (
          queuedDispatch &&
          !this.callbacks.isQueuedMessageDispatchClaimCurrent(
            promptSessionID,
            queuedDispatch.itemId,
            queuedDispatch.lease,
            payload.id
          )
        ) {
          throw new Error('Queued message dispatch lease is no longer current');
        }
        if (payload.interruptedRecovery) {
          const admitted = await this.shouldAdmitInterruptedRecovery(
            promptSessionID,
            promptWorkspaceDirectory,
            requestSignal
          );
          diagnosticTimeline.record({
            event: 'interrupted-recovery',
            generation: requestGeneration,
            state: admitted ? 'legacy-admitted' : 'legacy-blocked',
          });
          if (!admitted) {
            this.callbacks.postApiResponse(requestGeneration, {
              id: payload.id,
              data: { skipped: true },
            });
            return;
          }
        }
      }
      if (promptSessionID && promptWorkspaceDirectory) {
        forwardedBody = this.withSessionSystemPrompt(
          forwardedBody,
          promptSessionID,
          this.getSessionWorkspaceScope(promptSessionID),
          promptWorkspaceDirectory
        );
      }
      const promptAttempt = promptSessionID
        ? this.callbacks.sessionState.markSessionBusy(promptSessionID)
        : undefined;
      const pendingAttentionKind =
        method === 'GET' && requestPathname === '/permission'
          ? ('permission' as const)
          : method === 'GET' && requestPathname === '/question'
            ? ('question' as const)
            : undefined;
      const workspaceDirectory =
        this.callbacks.contextProvider.context.workspaceDirectory ?? undefined;
      const pendingAttentionReconciliation = pendingAttentionKind
        ? this.callbacks.sessionState.beginPendingAttentionReconciliation(
            pendingAttentionKind,
            this.getCurrentWorkspacePath(),
            workspaceDirectory,
            Boolean(
              workspaceDirectory &&
              this.callbacks.contextProvider.context.workspaceFolders?.some((folder) =>
                isSameWorkspacePath(folder.path, workspaceDirectory)
              )
            )
          )
        : undefined;

      const sessionPageLimit = this.parseSessionPageLimit(method, payload.path);
      const constrainedSessionList = this.isConstrainedSessionListRequest(method, payload.path);
      if (sessionPageLimit !== null) {
        if (!constrainedSessionList) this.hasSessionDirectorySnapshot = false;
        const url = new URL(forwardedPath, 'http://localhost');
        url.searchParams.set('limit', String(sessionPageLimit + 1));
        forwardedPath = `${url.pathname}${url.search}`;
      }
      const paginatedMessages = this.isPaginatedMessagesRequest(method, payload.path);
      const defaultModelRequest = method === 'GET' && payload.path === '/model/default';
      const legacyServerMemoryRules = await this.openCodeConfig.prepareLegacyServerMemoryRules(
        method,
        payload.path,
        payload.body,
        explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot()
      );
      if (
        method === 'PATCH' &&
        directSessionID &&
        requestPathname === `/session/${encodeURIComponent(directSessionID)}` &&
        typeof asRecord(payload.body)?.title === 'string'
      ) {
        this.callbacks.sessionTitleFallback.onExplicitRename(directSessionID);
      }
      let responsePromise: Promise<unknown>;
      try {
        if (defaultModelRequest) {
          responsePromise = this.requestDefaultModel(
            this.getCurrentWorkspaceResolutionRoot() ?? this.getCurrentWorkspacePath(),
            requestSignal
          );
        } else if (paginatedMessages) {
          if (
            queuedDispatch &&
            !this.callbacks.isQueuedMessageDispatchClaimCurrent(
              queuedDispatchSessionID!,
              queuedDispatch.itemId,
              queuedDispatch.lease,
              payload.id
            )
          ) {
            throw new Error('Queued message dispatch lease is no longer current');
          }
          responsePromise = this.requestPaginatedMessages(
            method,
            forwardedPath,
            queuedHistorySessionID ? undefined : payload.body,
            requestSignal,
            queuedDispatch ? (explicitWorkspaceDirectory ?? undefined) : undefined
          );
        } else if (pendingAttentionKind && !scopedWorkspaceDirectory) {
          responsePromise = this.requestWorkspacePendingAttention(
            pendingAttentionKind === 'permission' ? '/permission' : '/question',
            requestSignal
          );
        } else {
          this.assertPermissionAutomationLeaseCurrent(method, payload);
          requestSignal?.throwIfAborted();
          if (
            queuedDispatch &&
            !this.callbacks.isQueuedMessageDispatchClaimCurrent(
              queuedDispatchSessionID!,
              queuedDispatch.itemId,
              queuedDispatch.lease,
              payload.id
            )
          ) {
            throw new Error('Queued message dispatch lease is no longer current');
          }
          const queuedWorkspaceDirectory = queuedDispatch
            ? (explicitWorkspaceDirectory ?? undefined)
            : undefined;
          responsePromise = requestSignal
            ? queuedWorkspaceDirectory
              ? this.requestServer(method, forwardedPath, forwardedBody, {
                  signal: requestSignal,
                  directory: queuedWorkspaceDirectory,
                })
              : this.requestServer(method, forwardedPath, forwardedBody, {
                  signal: requestSignal,
                })
            : queuedWorkspaceDirectory
              ? this.requestServer(method, forwardedPath, forwardedBody, {
                  directory: queuedWorkspaceDirectory,
                })
              : this.requestServer(method, forwardedPath, forwardedBody);
        }
        if (this.isSessionListRequest(method, payload.path) && sessionPageLimit === null) {
          void this.trackSessionDirectoryBootstrap(responsePromise, false);
        }
      } catch (err) {
        if (pendingAttentionReconciliation) {
          this.callbacks.sessionState.finishPendingAttentionReconciliation(
            pendingAttentionReconciliation
          );
        }
        if (promptAttempt) {
          await this.reconcileFailedPrompt(promptAttempt, err, promptWorkspaceDirectory);
        }
        throw err;
      }
      let response: unknown;
      try {
        response = await responsePromise;
      } catch (err) {
        if (pendingAttentionReconciliation) {
          this.callbacks.sessionState.finishPendingAttentionReconciliation(
            pendingAttentionReconciliation
          );
        }
        if (promptAttempt) {
          await this.reconcileFailedPrompt(promptAttempt, err, promptWorkspaceDirectory);
        }
        throw err;
      }
      if (promptSessionID) {
        const messageID = asRecord(payload.body)?.messageID;
        await FollowupService.forServer(
          this.callbacks.server,
          this.callbacks.legacyFollowupPersistence
        )
          .clearPreviousTurn({
            sessionId: promptSessionID,
            directory: promptWorkspaceDirectory ?? undefined,
            userMessageId: typeof messageID === 'string' ? messageID : undefined,
          })
          .catch(() => logger.warn('Could not clear previous-turn follow-up cache'));
      }
      await this.openCodeConfig.rememberApprovedServerMemoryPermissions(
        legacyServerMemoryRules,
        explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot() ?? undefined
      );
      if (
        method === 'GET' &&
        directSessionID &&
        requestPathname === `/session/${encodeURIComponent(directSessionID)}`
      ) {
        const session = asRecord(response);
        const requestedDirectory =
          explicitWorkspaceDirectory ?? this.getCurrentWorkspaceResolutionRoot();
        const expectedDirectory = transferRead
          ? transfer?.directory
          : (this.sessionDirectories.get(directSessionID) ?? requestedDirectory);
        if (
          session?.id === directSessionID &&
          typeof session.directory === 'string' &&
          requestedDirectory &&
          !isSameWorkspacePath(session.directory, expectedDirectory)
        ) {
          await this.callbacks.sessionTransferred?.(
            directSessionID,
            session.directory,
            requestedDirectory
          );
          if (!transferRead)
            throw new Error(`Conversation moved to ${session.directory}. Try again.`);
        }
      }
      if (queuedDispatch && promptSessionID) {
        try {
          const completed = await this.callbacks.completeQueuedMessageDispatchClaim(
            promptSessionID!,
            queuedDispatch.itemId,
            queuedDispatch.lease,
            payload.id
          );
          if (!completed) {
            logger.warn('Queued message dispatch claim changed after successful admission');
          }
        } catch (err) {
          logger.warn(
            `Accepted queued message could not be durably removed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        queuedDispatchActive = false;
      }
      if (sessionCreationScope) {
        const session = asRecord(response);
        if (!isSafePersistedSessionId(session?.id)) {
          throw new Error('Malformed session creation response');
        }
        if (!asRecord(payload.body)?.title && !session.parentID) {
          this.callbacks.sessionTitleFallback.trackUntitledCreation(session.id);
        }
        response = this.withSessionWorkspaceScope(session, sessionCreationScope);
      }
      const forkParentSessionID = this.parseForkParentSessionID(method, payload.path);
      if (sessionCreationScope || forkParentSessionID) {
        this.workspaceSessionStatusCoordinator.clearCatalogs();
      }
      if (forkParentSessionID) {
        const session = asRecord(response);
        if (isSafePersistedSessionId(session?.id)) {
          const inheritedScope = this.getSessionWorkspaceScope(forkParentSessionID);
          response = await this.persistForkWorkspaceScope(session, inheritedScope);
        }
      }
      let data: unknown;
      try {
        data = paginatedMessages
          ? await this.formatPaginatedMessagesResponse(
              method,
              payload.path,
              response as OpenCodeResponseMetadata
            )
          : sessionPageLimit !== null
            ? this.formatPaginatedSessionsResponse(
                response,
                sessionPageLimit,
                constrainedSessionList
              )
            : await this.filterApiResponse(
                method,
                payload.path,
                response,
                pendingAttentionReconciliation
              );
      } finally {
        if (pendingAttentionReconciliation) {
          this.callbacks.sessionState.finishPendingAttentionReconciliation(
            pendingAttentionReconciliation
          );
        }
      }
      this.callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        data,
      });
    } catch (err) {
      this.callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (queuedDispatch && queuedDispatchActive) {
        this.callbacks.releaseQueuedMessageDispatchClaim(
          queuedDispatchSessionID!,
          queuedDispatch.itemId,
          queuedDispatch.lease,
          payload.id
        );
      }
      if (payload.cancelKey && this.activeRequests.get(payload.cancelKey) === request) {
        this.activeRequests.delete(payload.cancelKey);
      }
      if (workspaceRequest) this.workspaceRequests.delete(workspaceRequest);
    }
  }

  private requestServer(
    ...args: Parameters<OpenCodeServer['request']>
  ): ReturnType<OpenCodeServer['request']> {
    const [method, path, body, options] = args;
    const directory = options?.directory ?? this.requestWorkspaceDirectory.getStore();
    if (!directory) return this.callbacks.server.request(...args);
    return this.callbacks.server.request(method, path, body, { ...options, directory });
  }

  private assertPermissionAutomationLeaseCurrent(method: string, payload: ApiRequestPayload) {
    const lease = payload.permissionAutomationLease;
    const pathname = new URL(payload.path, 'http://localhost').pathname;
    if (!isPermissionAutomationRequest(method, payload.path)) return;
    if (lease === undefined) {
      if (pathname === VARRO_API_ENDPOINTS.permissionJudge) {
        throw new Error('Permission automation lease is required');
      }
      return;
    }
    const permission = asRecord(asRecord(payload.body)?.permission);
    const replyMatch = pathname.match(/^\/permission\/([^/]+)\/reply$/);
    const request: {
      sessionID?: string;
      permissionID?: string;
      workspaceDirectory?: string;
    } = {};
    if (typeof permission?.sessionID === 'string') request.sessionID = permission.sessionID;
    if (replyMatch && payload.permissionAutomationSessionID) {
      request.sessionID = payload.permissionAutomationSessionID;
    }
    if (replyMatch?.[1]) request.permissionID = decodeURIComponent(replyMatch[1]);
    if (request.sessionID) {
      request.workspaceDirectory = this.getAuthorizedSession(request.sessionID)?.catalogRoot;
    }
    if (!this.callbacks.isPermissionAutomationLeaseCurrent(lease, request)) {
      // An ownership handoff is expected; the webview hides this error from chat.
      logger.info(
        `Rejected automatic permission request ${pathname} for session ` +
          `${request.sessionID ?? 'unknown'} (catalog root ${request.workspaceDirectory ?? 'none'}): ` +
          'this view no longer holds the automation lease'
      );
      throw new Error('Permission automation ownership changed');
    }
  }

  private confirmPromptAdmission(workspacePath: string, signal?: AbortSignal): Promise<boolean> {
    const admission = this.callbacks.confirmPromptAdmission(workspacePath);
    if (!signal) return admission;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      void admission.then(
        (confirmed) => {
          signal.removeEventListener('abort', abort);
          resolve(confirmed);
        },
        (err: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(err);
        }
      );
    });
  }

  async prepareQuotaContinuation(entry: QuotaContinuation, signal: AbortSignal) {
    const { sessionId, directory, model, agent } = entry;
    this.requireAuthorizedSessionDirectory(sessionId, directory);
    const options = { directory, signal };
    const path = `/session/${encodeURIComponent(sessionId)}`;
    const session = asRecord(await this.requestServer('GET', path, undefined, options));
    if (
      session?.id !== sessionId ||
      typeof session.directory !== 'string' ||
      !isSameWorkspacePath(session.directory, directory) ||
      this.isHiddenSession(sessionId) ||
      session.revert ||
      asRecord(session.time)?.archived
    )
      return null;
    const nativeModel = parseSelectedModel(session.model);
    const savedModel = readSessionModelMetadata(session.metadata);
    if (
      [nativeModel, savedModel].some(
        (selected) =>
          selected &&
          (selected.providerID !== model.providerID ||
            selected.modelID !== model.modelID ||
            normalizeModelVariant(model.modelID, selected.variant) !==
              normalizeModelVariant(model.modelID, model.variant))
      )
    )
      return null;
    if (
      [session.agent, readSessionAgentMetadata(session.metadata)].some(
        (selected) => selected && selected !== agent
      )
    )
      return null;
    if (!(await this.confirmPromptAdmission(directory, signal))) return null;
    const [idle, history] = await Promise.all([
      this.shouldAdmitInterruptedRecovery(sessionId, directory, signal),
      this.requestServer('GET', `${path}/message?limit=2`, undefined, {
        ...options,
        stripMessageParts: true,
      }),
    ]);
    const info = asRecord(asRecord(Array.isArray(history) ? history.at(-1) : null)?.info);
    const providerError = asRecord(asRecord(info?.error)?.data);
    if (
      !idle ||
      info?.id !== entry.messageId ||
      info.sessionID !== sessionId ||
      info.role !== 'assistant' ||
      (info.agent && info.agent !== agent) ||
      (info.providerID && info.providerID !== model.providerID) ||
      (info.modelID && info.modelID !== model.modelID) ||
      !(
        providerError?.statusCode === 429 ||
        (typeof providerError?.message === 'string' &&
          isExhaustedQuotaMessage(providerError.message))
      )
    )
      return null;
    const body = this.withSessionSystemPrompt(
      {
        messageID: createOpenCodeMessageID(),
        agent,
        model: { providerID: model.providerID, modelID: model.modelID },
        variant: model.variant,
        parts: [{ type: 'text', text: 'Continue' }],
      },
      sessionId,
      this.readAndRememberSessionWorkspaceScope(session),
      directory
    );
    return async () => {
      signal.throwIfAborted();
      this.requireAuthorizedSessionDirectory(sessionId, directory);
      if (this.isHiddenSession(sessionId)) return;
      const attempt = this.callbacks.sessionState.markSessionBusy(sessionId);
      try {
        await this.requestServer(
          'POST',
          CURRENT_OPENCODE_ENDPOINTS.sessionPromptAsync(sessionId),
          body,
          options
        );
      } catch (error) {
        if (attempt) await this.reconcileFailedPrompt(attempt, error, directory);
        throw error;
      }
    };
  }

  private async shouldAdmitInterruptedRecovery(
    sessionID: string,
    directory: string | undefined,
    signal?: AbortSignal
  ): Promise<boolean> {
    const options = { directory, signal };
    const [rawStatuses, rawPermissions, rawQuestions] = await Promise.all([
      this.requestServer('GET', '/session/status', undefined, options),
      this.requestServer('GET', '/permission', undefined, options),
      this.requestServer('GET', '/question', undefined, options),
    ]);
    const statuses = asRecord(rawStatuses);
    if (!statuses || !Array.isArray(rawPermissions) || !Array.isArray(rawQuestions)) {
      throw new Error('Cannot safely resume interrupted session: malformed server state');
    }

    const rawStatus = statuses[sessionID];
    if (rawStatus !== undefined) {
      const statusValue = asRecord(rawStatus)?.type;
      const statusType = typeof statusValue === 'string' ? statusValue : undefined;
      if (statusType !== 'idle' && statusType !== 'busy' && statusType !== 'retry') {
        throw new Error('Cannot safely resume interrupted session: malformed session status');
      }
      if (statusType === 'busy' || statusType === 'retry') return false;
    }

    for (const pending of [...rawPermissions, ...rawQuestions]) {
      const pendingValue = asRecord(pending)?.sessionID;
      const pendingSessionID = typeof pendingValue === 'string' ? pendingValue : undefined;
      if (!pendingSessionID) {
        throw new Error('Cannot safely resume interrupted session: malformed pending request');
      }
      if (pendingSessionID === sessionID) return false;
    }
    return true;
  }

  private async requestDefaultModel(
    workspaceDirectory: string | undefined,
    signal?: AbortSignal
  ): Promise<unknown> {
    let response: unknown;
    try {
      response = signal
        ? await this.requestServer('GET', '/model/default', undefined, { signal })
        : await this.requestServer('GET', '/model/default');
    } catch (err) {
      if (signal?.aborted) throw err;
      logger.warn(
        `Default model request failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (response === null) return null;
    const endpointModel = asRecord(response);
    const endpointModelID = endpointModel?.modelID ?? endpointModel?.id;
    if (typeof endpointModel?.providerID === 'string' && typeof endpointModelID === 'string') {
      return { providerID: endpointModel.providerID, modelID: endpointModelID };
    }

    try {
      const configPath = workspaceDirectory
        ? `/config?directory=${encodeURIComponent(workspaceDirectory)}`
        : '/config';
      const config = asRecord(
        signal
          ? await this.requestServer('GET', configPath, undefined, { signal })
          : await this.requestServer('GET', configPath)
      );
      return parseModelRoute(config?.model) ?? undefined;
    } catch (err) {
      if (signal?.aborted) throw err;
      logger.warn(
        `Default model config fallback failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return undefined;
    }
  }

  private parseRecycleBinRequest(method: string, path: string): RecycleBinRequest | null {
    const url = new URL(path, 'http://localhost');
    if (url.pathname === VARRO_API_ENDPOINTS.sessionTrash) {
      if (method === 'GET') return { kind: 'list' };
      if (method === 'DELETE') return { kind: 'empty' };
      return null;
    }

    const restoreMatch = url.pathname.match(/^\/varro\/session-trash\/([^/]+)\/restore$/);
    if (restoreMatch && method === 'POST') {
      return { kind: 'restore', rootID: decodeURIComponent(restoreMatch[1]!) };
    }

    const deleteMatch = url.pathname.match(/^\/varro\/session-trash\/([^/]+)\/delete$/);
    if (deleteMatch && method === 'DELETE') {
      return { kind: 'delete', rootID: decodeURIComponent(deleteMatch[1]!) };
    }

    return null;
  }

  private parseSoftDeleteSessionRequest(method: string, path: string) {
    if (method !== 'DELETE') return null;
    const url = new URL(path, 'http://localhost');
    const match = url.pathname.match(/^\/session\/([^/]+)$/);
    return match ? decodeURIComponent(match[1]!) : null;
  }

  private parsePromptSessionID(method: string, path: string): string | undefined {
    if (method.toUpperCase() !== 'POST') return undefined;
    return parseSessionPromptEndpoint(path) ?? undefined;
  }

  private parseQueuedHistorySessionID(
    method: string,
    payload: ApiRequestPayload
  ): string | undefined {
    if (method !== 'GET' || !payload.queuedMessageDispatch) return undefined;
    const messageID = asRecord(payload.body)?.messageID;
    if (!isSafePersistedSessionId(messageID)) return undefined;
    const pathname = new URL(payload.path, 'http://localhost').pathname;
    const match = pathname.match(/^\/session\/([^/]+)\/message$/);
    return match?.[1] ? decodeURIComponent(match[1]) : undefined;
  }

  private async reconcileFailedPrompt(
    attempt: SessionBusyAttempt,
    requestError: unknown,
    workspaceDirectory?: string
  ): Promise<void> {
    if (isKnownPreAdmissionPromptFailure(requestError)) {
      this.callbacks.sessionState.reconcilePromptFailure(attempt, undefined);
      return;
    }
    try {
      const result = workspaceDirectory
        ? await this.requestServer('GET', '/session/status', undefined, {
            directory: workspaceDirectory,
          })
        : await this.requestServer('GET', '/session/status');
      const statuses = Array.isArray(result) ? undefined : asRecord(result);
      if (!statuses) {
        this.callbacks.sessionState.deferPromptFailure(attempt);
        return;
      }
      this.callbacks.sessionState.reconcilePromptFailure(attempt, statuses[attempt.sessionID]);
    } catch (err) {
      this.callbacks.sessionState.deferPromptFailure(attempt);
      logger.warn(
        `Failed to reconcile rejected prompt for ${attempt.sessionID}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private isPaginatedMessagesRequest(method: string, path: string) {
    if (method !== 'GET') return false;
    const url = new URL(path, 'http://localhost');
    return /^\/session\/[^/]+\/message$/.test(url.pathname) && url.searchParams.has('limit');
  }

  private async requestPaginatedMessages(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    workspaceDirectory?: string
  ) {
    const options: OpenCodeRequestOptions = {
      captureNextCursor: true,
      maxResponseBytes: SESSION_MESSAGE_FALLBACK_MAX_BYTES,
      // The webview budget applies after attachment and disclosure projection below.
      maxProjectedResponseBytes: SESSION_MESSAGE_FALLBACK_MAX_BYTES,
      stripSummaryDiffs: true,
    };
    if (signal) options.signal = signal;
    if (workspaceDirectory) options.directory = workspaceDirectory;
    try {
      return await this.requestServer(method, path, body, options);
    } catch (err) {
      if (!(err instanceof OpenCodeResponseTooLargeError)) throw err;
      logger.warn(`Retrying oversized message page without tool attachments: ${path}`);
      return this.requestServer(method, path, body, {
        ...options,
        stripToolAttachments: true,
      });
    }
  }

  private parseSessionPageLimit(method: string, path: string) {
    if (method !== 'GET') return null;
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== '/session' || !url.searchParams.has('limit')) return null;
    const limit = Number(url.searchParams.get('limit'));
    return Number.isSafeInteger(limit) && limit > 0 && limit <= FULL_SESSION_LIST_LIMIT
      ? limit
      : null;
  }

  private async requestWorkspaceSessions(path: string, signal?: AbortSignal): Promise<unknown> {
    const url = new URL(path, 'http://localhost');
    const requestedLimit = this.parseSessionPageLimit('GET', path);
    const requestedDirectory = url.searchParams.get('directory');
    url.searchParams.delete('directory');
    const roots = requestedDirectory
      ? [this.requireOpenWorkspaceRoot(requestedDirectory)]
      : this.getOpenWorkspaceRoots();
    if (roots.length === 0) {
      const response = await this.requestServer(
        'GET',
        `${url.pathname}${url.search}`,
        undefined,
        signal ? { signal } : {}
      );
      if (requestedLimit === null) return this.filterApiResponse('GET', path, response);
      return this.formatPaginatedSessionsResponse(
        response,
        requestedLimit,
        this.isConstrainedSessionListRequest('GET', path)
      );
    }

    let perRootLimit = requestedLimit === null ? FULL_SESSION_LIST_LIMIT : requestedLimit;
    // A list loaded across an invalidation, such as a narrower history scope, must not
    // republish the authorization that invalidation revoked.
    const catalogGeneration = this.sessionCatalogGeneration;
    const scopeRequests = new Map(
      roots.map((root) => [root, this.resolveSessionCatalogScope(root, signal)] as const)
    );
    while (true) {
      signal?.throwIfAborted();
      const settledRootResults = await Promise.allSettled(
        roots.map(async (root) => {
          const rootUrl = new URL(url.toString());
          const scope = await scopeRequests.get(root)!;
          this.applySessionCatalogScope(rootUrl, scope);
          const catalogLimit = Math.min(perRootLimit + 1, FULL_SESSION_LIST_LIMIT);
          rootUrl.searchParams.set('limit', String(catalogLimit));
          const response = await this.requestSessionCatalog(
            `${rootUrl.pathname}${rootUrl.search}`,
            scope,
            root,
            signal
          );
          if (!Array.isArray(response)) throw new Error('Malformed session list response');
          let catalogValid = true;
          const scopedSessions = this.readSessionCatalog(response, scope, () => {
            catalogValid = false;
          }).filter(
            (session) =>
              !this.isDedicatedWorkspaceDirectory(root) ||
              this.getSessionWorkspaceScope(session.id) === 'workspace'
          );
          const reachedHardCap =
            catalogLimit === FULL_SESSION_LIST_LIMIT && response.length >= catalogLimit;
          const catalogMayHaveMore = response.length >= catalogLimit;
          return {
            catalogComplete: catalogValid && response.length < catalogLimit,
            hasMore: scopedSessions.length > perRootLimit || reachedHardCap,
            incomplete: reachedHardCap,
            needsLargerCatalog:
              scopedSessions.length <= perRootLimit && catalogMayHaveMore && !reachedHardCap,
            root,
            scope,
            sessions: scopedSessions.slice(0, perRootLimit),
          };
        })
      );
      signal?.throwIfAborted();
      const rootResults = settledRootResults.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : []
      );
      const unavailableDirectories = settledRootResults.flatMap((result, index) =>
        result.status === 'rejected' && roots[index] ? [roots[index]] : []
      );
      if (rootResults.length === 0) {
        const allDirectoriesMissing = settledRootResults.every(
          (result) =>
            result.status === 'rejected' &&
            result.reason instanceof Error &&
            isMissingWorkspaceDirectoryMessage(result.reason.message)
        );
        if (allDirectoriesMissing && requestedLimit !== null) {
          // A missing location is not an empty history. Keep the page incomplete
          // so consumers retain previously loaded sessions and pending decisions.
          return {
            items: [],
            hasMore: false,
            incomplete: true,
            unavailableDirectories,
          };
        }
        if (allDirectoriesMissing) {
          throw new Error(workspaceDirectoryRecoveryMessage(unavailableDirectories.join(', ')));
        }
        throw settledRootResults.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        )?.reason;
      }
      for (const result of settledRootResults) {
        if (result.status === 'rejected') {
          logger.warn(
            `Could not load sessions from one workspace root: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
          );
        }
      }
      const sessions = this.mergeWorkspaceSessions(
        rootResults.flatMap((result) => result.sessions)
      );
      for (const result of rootResults) {
        if (catalogGeneration !== this.sessionCatalogGeneration) break;
        this.rememberAuthorizedSessionCatalog(
          result.root,
          result.scope,
          result.sessions,
          result.catalogComplete
        );
      }
      const hasUnavailableRoot = unavailableDirectories.length > 0;
      const hasIncompleteCatalog = rootResults.some((result) => result.incomplete);
      const catalogSessions = sessions.map((session) =>
        this.projectWorkspaceCatalogSession(session)
      );
      const hasUnfetchedSessions =
        hasUnavailableRoot ||
        hasIncompleteCatalog ||
        rootResults.some((result) => result.hasMore || result.needsLargerCatalog);
      this.rememberSessionPage(
        catalogSessions,
        !hasUnfetchedSessions && !this.isConstrainedSessionListRequest('GET', path),
        this.isConstrainedSessionListRequest('GET', path),
        sessions
      );
      const visible = this.filterWorkspaceVisibleSessions(catalogSessions);
      if (requestedLimit === null) {
        if (hasUnavailableRoot) {
          if (
            settledRootResults.some(
              (result) =>
                result.status === 'rejected' &&
                result.reason instanceof Error &&
                isMissingWorkspaceDirectoryMessage(result.reason.message)
            )
          ) {
            throw new Error(workspaceDirectoryRecoveryMessage(unavailableDirectories.join(', ')));
          }
          throw new Error(`Could not load sessions from: ${unavailableDirectories.join(', ')}`);
        }
        return visible;
      }
      if (hasUnavailableRoot || hasIncompleteCatalog) {
        const page: {
          items: WorkspaceSession[];
          hasMore: boolean;
          incomplete: true;
          unavailableDirectories?: string[];
        } = {
          items: visible.slice(0, requestedLimit),
          hasMore:
            visible.length > requestedLimit ||
            rootResults.some((result) => result.hasMore || result.needsLargerCatalog),
          incomplete: true,
        };
        if (unavailableDirectories.length > 0) page.unavailableDirectories = unavailableDirectories;
        return page;
      }
      if (
        visible.length > requestedLimit ||
        !rootResults.some((result) => result.needsLargerCatalog) ||
        perRootLimit >= FULL_SESSION_LIST_LIMIT
      ) {
        return {
          items: visible.slice(0, requestedLimit),
          hasMore: visible.length > requestedLimit || rootResults.some((result) => result.hasMore),
        };
      }
      perRootLimit = Math.min(perRootLimit * 2, FULL_SESSION_LIST_LIMIT);
    }
  }

  private async requestWorkspaceSessionStatuses(signal?: AbortSignal) {
    const roots = this.getOpenWorkspaceRoots();
    if (roots.length === 0) {
      const response = await this.requestServer(
        'GET',
        '/session/status',
        undefined,
        signal ? { signal } : {}
      );
      return this.filterApiResponse('GET', '/session/status', response);
    }

    const scopeRequests = new Map(
      roots.map((root) => [root, this.resolveSessionCatalogScope(root, signal)] as const)
    );
    const resolvedScopes = await Promise.allSettled(scopeRequests.values());
    const openRootIdentities = new Set(
      resolvedScopes.flatMap((result, index) => {
        const root = roots[index];
        if (result.status !== 'fulfilled' || !root) return [];
        const identity = this.getSessionCatalogIdentity(root, result.value);
        return identity ? [identity] : [];
      })
    );
    this.workspaceSessionStatusCoordinator.clearCatalogsOutside(openRootIdentities);

    const settledResults = await Promise.allSettled(
      roots.map(async (root) => {
        const requestOptions = signal ? { signal, directory: root } : { directory: root };
        const scope = await scopeRequests.get(root)!;
        const identity = this.getSessionCatalogIdentity(root, scope);
        const rootStatusRequest = identity
          ? this.requestWorkspaceStatusForDirectory(identity, root, signal)
          : this.requestServer('GET', '/session/status', undefined, requestOptions);
        const [rootStatusValue, catalog] = await Promise.all([
          rootStatusRequest,
          this.loadWorkspaceStatusSessionCatalog(root, signal, false, scope),
        ]);
        // Retained transfers receive live events and appear in the session list,
        // even when folder-scoped catalogs omit their destination. Poll that
        // destination too, or a snapshot omission erases their running status.
        const transfers = this.callbacks.getTransferredSessions?.([root]) ?? [];
        const statusSessions = [...catalog.sessions, ...transfers];
        const transferredIDs = new Set(transfers.map((session) => session.id));
        const statusDirectories = new Map<string, string>();
        const rootIdentity = normalizeWorkspaceIdentity(root);
        if (rootIdentity) statusDirectories.set(rootIdentity, root);
        for (const session of statusSessions) {
          const sessionIdentity = normalizeWorkspaceIdentity(session.directory);
          if (sessionIdentity) statusDirectories.set(sessionIdentity, session.directory);
        }
        const statusValues = await Promise.all([
          rootStatusValue,
          ...[...statusDirectories.entries()]
            .filter(([directoryIdentity]) => directoryIdentity !== rootIdentity)
            .map(async ([, directory]) => {
              try {
                return await (identity
                  ? this.requestWorkspaceStatusForDirectory(identity, directory, signal)
                  : this.requestServer('GET', '/session/status', undefined, {
                      ...requestOptions,
                      directory,
                    }));
              } catch (error) {
                if (error instanceof Error && isMissingWorkspaceDirectoryMessage(error.message)) {
                  logger.warn(`Ignoring statuses from removed session directory: ${directory}`);
                  return {};
                }
                throw error;
              }
            }),
        ]);
        const statuses = Object.assign(
          {},
          ...statusValues.map((statusValue) => {
            if (!statusValue || Array.isArray(statusValue) || typeof statusValue !== 'object') {
              throw new Error('Malformed session status response');
            }
            return statusValue;
          })
        );
        const sessions = catalog.sessions;
        const visibleSessions = this.filterWorkspaceVisibleSessions(statusSessions);
        const visibleSessionsByID = new Map(
          visibleSessions.map((session) => [session.id, session] as const)
        );
        const endpointWorkspaceDirectory =
          this.callbacks.getWorkspacePath?.() ??
          this.callbacks.contextProvider.context.workspacePath ??
          this.callbacks.server.getWorkspaceCwd();
        return {
          catalogComplete: catalog.complete,
          sessions,
          statuses: Object.fromEntries(
            Object.entries(statuses)
              .filter(([sessionID]) => visibleSessionsByID.has(sessionID))
              .map(([sessionID, status]) => {
                const sessionDirectory = visibleSessionsByID.get(sessionID)?.directory;
                const exposeFullStatus =
                  transferredIDs.has(sessionID) ||
                  !endpointWorkspaceDirectory ||
                  isSameWorkspacePath(sessionDirectory, endpointWorkspaceDirectory);
                return [
                  sessionID,
                  exposeFullStatus ? status : projectWorkspaceCatalogStatus(status),
                ];
              })
          ),
        };
      })
    );
    signal?.throwIfAborted();
    const results = settledResults.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : []
    );
    const unavailableDirectories = settledResults.flatMap((result, index) =>
      result.status === 'rejected' && roots[index] ? [roots[index]] : []
    );
    if (unavailableDirectories.length > 0) {
      for (const result of settledResults) {
        if (result.status !== 'rejected') continue;
        logger.warn(
          `Could not load session statuses from one workspace root: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
        );
      }
      if (
        settledResults.some(
          (result) =>
            result.status === 'rejected' &&
            result.reason instanceof Error &&
            isMissingWorkspaceDirectoryMessage(result.reason.message)
        )
      ) {
        throw new Error(workspaceDirectoryRecoveryMessage(unavailableDirectories.join(', ')));
      }
      throw new Error(`Could not load session statuses from: ${unavailableDirectories.join(', ')}`);
    }
    this.rememberSessionPage(
      this.mergeWorkspaceSessions(results.flatMap((result) => result.sessions)),
      results.every((result) => result.catalogComplete)
    );
    return Object.assign({}, ...results.map((result) => result.statuses));
  }

  private async requestWorkspacePendingAttention(
    path: '/permission' | '/question',
    signal?: AbortSignal
  ): Promise<unknown[]> {
    const roots = this.getOpenWorkspaceRoots();
    if (roots.length === 0) {
      const response = await this.requestServer(
        'GET',
        path,
        undefined,
        signal ? { signal } : undefined
      );
      if (!Array.isArray(response)) {
        throw new Error(`Malformed pending ${path.slice(1)} response`);
      }
      return response;
    }

    // Authorization changes, such as a narrower history scope, invalidate this snapshot's plan.
    const generation = this.sessionCatalogGeneration;
    const scopes = await Promise.all(
      roots.map((root) => this.resolveSessionCatalogScope(root, signal))
    );
    const catalogs = await Promise.all(
      scopes.map((scope, index) => {
        const root = roots[index]!;
        return scope.kind === 'exact'
          ? Promise.resolve(null)
          : this.loadWorkspaceStatusSessionCatalog(root, signal, true, scope);
      })
    );
    const directories = new Map<string, string>();
    const rememberDirectory = (directory: string) => {
      const identity = normalizeWorkspaceIdentity(directory);
      if (identity) directories.set(identity, directory);
    };
    for (const root of roots) rememberDirectory(root);
    for (const catalog of catalogs) {
      if (!catalog) continue;
      if (!catalog.complete) {
        throw new Error('Cannot reconcile pending requests from an incomplete session catalog');
      }
      for (const session of catalog.sessions) rememberDirectory(session.directory);
    }
    // A conversation moved out of this folder keeps its pending requests in the destination
    // instance. After a reload its verification is gone, so re-verify visible links first;
    // otherwise a request asked before the reload stays hidden until another event arrives.
    const workspaceRoot = roots.find((root) =>
      isSameWorkspacePath(root, this.getCurrentWorkspacePath())
    );
    if (workspaceRoot) {
      const links = this.filterWorkspaceVisibleSessions(
        this.callbacks.getTransferredSessions?.([workspaceRoot]) ?? []
      ).filter((link) => !this.isSessionCatalogInventoryAuthorized(link.id, link.directory));
      // Omission means resolution to the webview, so an uncertain verification rejects the
      // snapshot instead of silently dropping that conversation's requests.
      await mapWithConcurrency(links, SESSION_VISIBILITY_LOOKUP_CONCURRENCY, async (link) => {
        signal?.throwIfAborted();
        // Every view picks the same origin, the first open root still showing the link, so a
        // conversation linked from two roots is owned by one of them.
        const origin =
          roots.find((root) =>
            this.callbacks
              .getTransferredSessions?.([root])
              .some(
                (candidate) =>
                  candidate.id === link.id &&
                  isSameWorkspacePath(candidate.directory, link.directory)
              )
          ) ?? workspaceRoot;
        await this.verifyRetainedTransfer(link.id, link.directory, origin, { rethrow: true });
      });
    }
    for (const transferred of this.authorizedTransferredSessions.values()) {
      if (roots.some((root) => isSameWorkspacePath(root, transferred.catalogRoot))) {
        rememberDirectory(transferred.directory);
      }
    }
    this.assertSessionCatalogGeneration(generation);
    const requiredDirectories = new Set(roots.map((root) => normalizeWorkspaceIdentity(root)));
    const responses = await Promise.all(
      [...directories.entries()].map(async ([identity, directory]) => {
        try {
          return await this.requestServer('GET', path, undefined, { directory, signal });
        } catch (error) {
          if (
            !requiredDirectories.has(identity) &&
            error instanceof Error &&
            isMissingWorkspaceDirectoryMessage(error.message)
          ) {
            directories.delete(identity);
            logger.warn(`Ignoring pending requests from removed session directory: ${directory}`);
            return [];
          }
          throw error;
        }
      })
    );
    this.assertSessionCatalogGeneration(generation);
    // Host reconciliation may treat an omission as resolution only for catalog sessions
    // whose current directory this snapshot queries.
    const workspacePath = this.getCurrentWorkspacePath();
    const coveredSessionIDs = new Set<string>();
    // Pending child sessions inherit their parent's grant without an entry of their own.
    const candidateSessionIDs = new Set([
      ...this.authorizedSessionDirectories.keys(),
      ...[...this.callbacks.sessionState.pending.values()].map((request) => request.sessionID),
    ]);
    for (const sessionID of candidateSessionIDs) {
      const authorized = this.getAuthorizedSession(sessionID);
      if (!authorized) continue;
      const identity = normalizeWorkspaceIdentity(authorized.directory);
      if (
        identity &&
        directories.has(identity) &&
        isSameWorkspacePath(this.getAuthorizedSessionOwningRoot(sessionID), workspacePath)
      ) {
        coveredSessionIDs.add(sessionID);
      }
    }
    const requests: unknown[] = [];
    const seenIDs = new Set<string>();
    const seenValues = new Set<unknown>();
    for (const response of responses) {
      if (!Array.isArray(response)) {
        throw new Error(`Malformed pending ${path.slice(1)} response`);
      }
      for (const value of response) {
        const record = asRecord(value);
        const props =
          asRecord(asRecord(record?.properties)?.info) ?? asRecord(record?.info) ?? record;
        const rawID = props?.id ?? props?.permissionID ?? props?.requestID;
        const id = typeof rawID === 'string' ? rawID.trim() : '';
        if (id) {
          if (seenIDs.has(id)) continue;
          seenIDs.add(id);
        } else {
          if (seenValues.has(value)) continue;
          seenValues.add(value);
        }
        requests.push(value);
      }
    }
    this.pendingAttentionCoverage.set(requests, { generation, sessionIDs: coveredSessionIDs });
    return requests;
  }

  /** Coverage of a workspace pending snapshot, rejecting one loaded across an invalidation. */
  private currentPendingAttentionCoverage(
    snapshot: readonly unknown[]
  ): ReadonlySet<string> | undefined {
    const coverage = this.pendingAttentionCoverage.get(snapshot);
    if (!coverage) return undefined;
    this.assertSessionCatalogGeneration(coverage.generation);
    return coverage.sessionIDs;
  }

  private assertSessionCatalogGeneration(generation: number) {
    if (generation !== this.sessionCatalogGeneration) {
      throw new Error('Session catalog changed while loading pending requests');
    }
  }

  private requestWorkspaceStatusForDirectory(
    catalogIdentity: string,
    directory: string,
    signal?: AbortSignal
  ) {
    const directoryIdentity = normalizeWorkspaceIdentity(directory);
    const requestIdentity = `${catalogIdentity}\0${directoryIdentity ?? directory}`;
    return this.workspaceSessionStatusCoordinator.requestStatus(
      requestIdentity,
      () => this.requestServer('GET', '/session/status', undefined, { directory }),
      signal
    );
  }

  private async loadWorkspaceStatusSessionCatalog(
    root: string,
    signal?: AbortSignal,
    force = false,
    resolvedScope?: ResolvedSessionCatalogScope
  ) {
    const generation = this.sessionCatalogGeneration;
    const scope = resolvedScope ?? (await this.resolveSessionCatalogScope(root, signal));
    const identity = this.getSessionCatalogIdentity(root, scope);
    const scopedListPath = this.getScopedSessionListPath(FULL_SESSION_LIST_PATH, scope);
    const sharedCatalog = identity
      ? await this.workspaceSessionStatusCoordinator.requestCatalog(
          identity,
          () => this.requestSessionCatalog(scopedListPath, scope, root),
          { force, signal }
        )
      : {
          loadedAt: Date.now(),
          sessions: await this.requestSessionCatalog(scopedListPath, scope, root, signal),
        };
    if (!Array.isArray(sharedCatalog.sessions)) throw new Error('Malformed session list response');
    // Catalog rows authorize pending requests, so recognize internal helper sessions before
    // a cold snapshot can expose their requests ahead of the first session list load.
    this.callbacks.hiddenSessions.observeSessionList(
      sharedCatalog.sessions.filter(
        (session): session is { id: string } => typeof asRecord(session)?.id === 'string'
      )
    );
    let catalogValid = true;
    const sessions = this.readSessionCatalog(sharedCatalog.sessions, scope, () => {
      catalogValid = false;
    }).filter(
      (session) =>
        !this.isDedicatedWorkspaceDirectory(root) ||
        this.getSessionWorkspaceScope(session.id) === 'workspace'
    );
    // A load that finishes after invalidation, such as a narrower history scope, must not
    // restore the authorization the invalidation revoked. Report it incomplete instead.
    const current = generation === this.sessionCatalogGeneration;
    const catalog = {
      complete: current && catalogValid && sharedCatalog.sessions.length < FULL_SESSION_LIST_LIMIT,
      loadedAt: sharedCatalog.loadedAt,
      sessions,
    };
    if (current) this.rememberAuthorizedSessionCatalog(root, scope, sessions, catalog.complete);
    return catalog;
  }

  private refreshSessionEventCatalog(
    scope: Extract<ResolvedSessionCatalogScope, { kind: 'descendants' | 'project' }>,
    force = false
  ): Promise<void> {
    const identity = this.getSessionCatalogIdentity(scope.root, scope);
    if (!identity) return Promise.resolve();
    const now = Date.now();
    const cached = this.sessionEventCatalogRefreshes.get(identity);
    if (cached && cached.expiresAt > now) {
      if (!force) return cached.request;
      if (cached.expiresAt === Number.POSITIVE_INFINITY) {
        return cached.request.then(
          () => this.refreshSessionEventCatalog(scope, true),
          () => this.refreshSessionEventCatalog(scope, true)
        );
      }
    }
    const entry = {
      expiresAt: Number.POSITIVE_INFINITY,
      request: this.loadWorkspaceStatusSessionCatalog(scope.root, undefined, true, scope).then(
        () => undefined
      ),
    };
    this.sessionEventCatalogRefreshes.set(identity, entry);
    void entry.request.then(
      () => {
        if (this.sessionEventCatalogRefreshes.get(identity) === entry) {
          entry.expiresAt = Date.now() + SESSION_EVENT_CATALOG_REFRESH_MS;
        }
      },
      () => {
        if (this.sessionEventCatalogRefreshes.get(identity) === entry) {
          this.sessionEventCatalogRefreshes.delete(identity);
        }
      }
    );
    return entry.request;
  }

  private getOpenWorkspaceRoots() {
    const roots = new Map<string, string>();
    for (const folder of this.callbacks.contextProvider.context.workspaceFolders ?? []) {
      const root = this.callbacks.contextProvider.getOpenWorkspaceRoot(folder.path);
      const identity = normalizeWorkspaceIdentity(root);
      if (root && identity) roots.set(identity, root);
    }
    const workspaceDirectory = this.callbacks.contextProvider.context.workspaceDirectory;
    const workspaceIdentity = normalizeWorkspaceIdentity(workspaceDirectory);
    if (workspaceDirectory && workspaceIdentity) {
      roots.set(workspaceIdentity, workspaceDirectory);
    }
    if (roots.size === 0) {
      const current = this.getCurrentWorkspaceResolutionRoot();
      const identity = normalizeWorkspaceIdentity(current);
      if (current && identity) roots.set(identity, current);
    }
    return [...roots.values()];
  }

  private isDedicatedWorkspaceDirectory(directory: string) {
    const workspaceDirectory = this.callbacks.contextProvider.context.workspaceDirectory;
    return (
      Boolean(workspaceDirectory && isSameWorkspacePath(directory, workspaceDirectory)) &&
      !this.callbacks.contextProvider.getOpenWorkspaceRoot(directory)
    );
  }

  private readSessionCatalog(
    values: unknown[],
    scope: ResolvedSessionCatalogScope,
    onMalformed?: () => void
  ) {
    const sessions: WorkspaceSession[] = [];
    let malformedRows = 0;
    for (const value of values) {
      const session = this.validateWorkspaceSession(value, scope);
      if (!session) {
        malformedRows += 1;
        continue;
      }
      if (this.isSessionInCatalogScope(session, scope)) sessions.push(session);
    }
    if (malformedRows > 0) {
      onMalformed?.();
      logger.warn(
        `Skipped ${malformedRows} malformed session catalog ${malformedRows === 1 ? 'row' : 'rows'} for ${scope.root}`
      );
    }
    return sessions;
  }

  private validateWorkspaceSession(
    value: unknown,
    scope: ResolvedSessionCatalogScope
  ): WorkspaceSession | null {
    const session = asRecord(value);
    if (
      !session ||
      typeof session.id !== 'string' ||
      !session.id ||
      typeof session.directory !== 'string' ||
      !normalizeWorkspaceIdentity(session.directory)
    ) {
      return null;
    }
    if (scope.kind === 'exact' && !isSameWorkspacePath(session.directory, scope.root)) {
      throw new Error(`OpenCode returned a session outside workspace root ${scope.root}`);
    }
    const projected = this.withSessionWorkspaceScope(
      {
        ...(projectSummaryDiffs(session) as Record<string, unknown>),
        id: session.id,
        directory: session.directory,
      },
      this.readAndRememberSessionWorkspaceScope(session)
    );
    return projected;
  }

  private isSessionInCatalogScope(
    session: { directory: string; projectID?: unknown },
    scope: ResolvedSessionCatalogScope
  ): boolean {
    if (scope.kind === 'exact') return isSameWorkspacePath(session.directory, scope.root);
    if (scope.kind === 'descendants') {
      return getRelativePathWithinWorkspace(session.directory, scope.root) !== null;
    }
    return session.projectID === scope.projectID;
  }

  private async resolveSessionCatalogScope(
    root: string,
    signal?: AbortSignal
  ): Promise<ResolvedSessionCatalogScope> {
    const mode = this.callbacks.getSessionHistoryScope?.(root) ?? 'directory';
    if (mode === 'directory') return { kind: 'exact', root };
    if (mode === 'descendants') return { kind: 'descendants', root };
    const project = await this.loadSessionCatalogProject(root, signal);
    if (mode === 'project' && project.vcs === 'git') {
      return { kind: 'project', root, projectID: project.id };
    }
    return { kind: 'descendants', root };
  }

  private async loadSessionCatalogProject(
    root: string,
    signal?: AbortSignal
  ): Promise<SessionCatalogProject> {
    const identity = normalizeWorkspaceIdentity(root);
    if (!identity) throw new Error('Invalid project root');
    const now = Date.now();
    let cached = this.currentProjects.get(identity);
    if (!cached || cached.expiresAt <= now) {
      const entry = {
        expiresAt: Number.POSITIVE_INFINITY,
        request: Promise.resolve().then(async () => {
          const value = asRecord(
            await this.requestServer('GET', '/project/current', undefined, { directory: root })
          );
          if (typeof value?.id !== 'string' || typeof value.worktree !== 'string') {
            throw new Error('Malformed current project response');
          }
          const project: SessionCatalogProject = {
            id: value.id,
            worktree: value.worktree,
          };
          if (typeof value.canonical === 'string') project.canonical = value.canonical;
          if (typeof value.vcs === 'string') project.vcs = value.vcs;
          return project;
        }),
      };
      cached = entry;
      this.currentProjects.set(identity, entry);
      void entry.request.then(
        () => {
          if (this.currentProjects.get(identity) === entry) {
            entry.expiresAt = Date.now() + CURRENT_PROJECT_CACHE_TTL_MS;
          }
        },
        () => {
          if (this.currentProjects.get(identity) === entry) this.currentProjects.delete(identity);
        }
      );
    }
    return raceAgainstAbort(cached.request, signal);
  }

  private getSessionHistoryScopeKey(project: SessionCatalogProject, root: string): string {
    if (project.vcs === 'git') return `project:${project.id}`;
    return `directory:${normalizeWorkspaceIdentity(root) ?? root}`;
  }

  private async handleSessionHistoryScopeRequest(
    request: SessionHistoryScopeRequest,
    signal?: AbortSignal
  ) {
    const project = await this.loadSessionCatalogProject(request.directory, signal);
    const key = this.getSessionHistoryScopeKey(project, request.directory);
    await this.callbacks.associateSessionHistoryScope?.(request.directory, key);
    if (request.scope) {
      const scope =
        request.scope === 'project' && project.vcs !== 'git' ? 'descendants' : request.scope;
      if (!this.callbacks.updateSessionHistoryScope) {
        throw new Error('Session history scope updates are unavailable');
      }
      await this.callbacks.updateSessionHistoryScope(key, scope);
    }
    const stored = this.callbacks.getSessionHistoryScopeByKey?.(key) ?? 'directory';
    const scope = stored === 'project' && project.vcs !== 'git' ? 'descendants' : stored;
    return { scope, git: project.vcs === 'git' };
  }

  private applySessionCatalogScope(url: URL, scope: ResolvedSessionCatalogScope) {
    if (scope.kind === 'descendants') {
      url.pathname = '/experimental/session';
      url.searchParams.delete('scope');
      url.searchParams.delete('path');
      return;
    }
    if (scope.kind === 'project') {
      url.searchParams.set('scope', 'project');
    }
  }

  private getScopedSessionListPath(path: string, scope: ResolvedSessionCatalogScope) {
    const url = new URL(path, 'http://localhost');
    this.applySessionCatalogScope(url, scope);
    return `${url.pathname}${url.search}`;
  }

  private requestSessionCatalog(
    path: string,
    scope: ResolvedSessionCatalogScope,
    root: string,
    signal?: AbortSignal
  ): ReturnType<OpenCodeServer['request']> {
    const options: OpenCodeRequestOptions = {};
    if (signal) options.signal = signal;
    if (scope.kind === 'descendants') {
      options.unscoped = true;
      return this.callbacks.server.request('GET', path, undefined, options);
    }
    options.directory = root;
    return this.requestServer('GET', path, undefined, options);
  }

  private getSessionCatalogIdentity(root: string, scope?: ResolvedSessionCatalogScope) {
    const identity = normalizeWorkspaceIdentity(root);
    if (!identity) return null;
    if (!scope)
      return `${identity}\0${this.callbacks.getSessionHistoryScope?.(root) ?? 'directory'}`;
    return scope.kind === 'project'
      ? `${identity}\0project\0${scope.projectID}`
      : `${identity}\0${scope.kind}`;
  }

  private rememberAuthorizedSessionCatalog(
    root: string,
    scope: ResolvedSessionCatalogScope,
    sessions: WorkspaceSession[],
    complete: boolean
  ) {
    const identity = this.getSessionCatalogIdentity(root, scope);
    const rootIdentity = normalizeWorkspaceIdentity(root);
    if (!identity || !rootIdentity) return;
    for (const [catalogIdentity, catalog] of this.authorizedSessionCatalogs) {
      if (catalog.rootIdentity === rootIdentity && catalogIdentity !== identity) {
        this.authorizedSessionCatalogs.delete(catalogIdentity);
      }
    }
    const previous = this.authorizedSessionCatalogs.get(identity);
    const authorized = complete ? new Map() : new Map(previous?.sessions);
    for (const session of sessions) {
      authorized.set(session.id, { directory: session.directory, catalogRoot: root });
    }
    this.authorizedSessionCatalogs.set(identity, {
      rootIdentity,
      sessions: authorized,
    });
    // Overlapping catalogs, such as two roots of one project, resolve to the earlier open root
    // regardless of load order, so every view agrees on a session's catalog root.
    const rootOrder = this.getOpenWorkspaceRoots().map((openRoot) =>
      normalizeWorkspaceIdentity(openRoot)
    );
    const rank = (catalogRootIdentity: string) => {
      const index = rootOrder.indexOf(catalogRootIdentity);
      return index < 0 ? rootOrder.length : index;
    };
    this.authorizedSessionDirectories = new Map(
      [...this.authorizedSessionCatalogs.values()]
        .toSorted((left, right) => rank(right.rootIdentity) - rank(left.rootIdentity))
        .flatMap((catalog) => [...catalog.sessions.entries()])
        .concat([...this.authorizedTransferredSessions.entries()])
    );
  }

  private projectWorkspaceCatalogSession<T extends WorkspaceSession>(session: T): T {
    const endpointWorkspaceDirectory =
      this.callbacks.getWorkspacePath?.() ??
      this.callbacks.contextProvider.context.workspacePath ??
      this.callbacks.server.getWorkspaceCwd();
    return endpointWorkspaceDirectory &&
      !isSameWorkspacePath(session.directory, endpointWorkspaceDirectory)
      ? projectWorkspaceCatalogSession(session)
      : session;
  }

  private mergeWorkspaceSessions(
    sessions: Array<Record<string, unknown> & { id: string; directory: string }>
  ) {
    const byID = new Map<string, (typeof sessions)[number]>();
    for (const session of sessions) {
      const existing = byID.get(session.id);
      if (existing && !isSameWorkspacePath(existing.directory, session.directory)) {
        throw new Error(`Session ${session.id} belongs to more than one workspace root`);
      }
      if (!existing || getSessionActivityTime(session) > getSessionActivityTime(existing)) {
        byID.set(session.id, session);
      }
    }
    return [...byID.values()].toSorted((left, right) => {
      const activity = getSessionActivityTime(right) - getSessionActivityTime(left);
      return activity || left.id.localeCompare(right.id);
    });
  }

  private filterWorkspaceVisibleSessions<T extends { id: string }>(sessions: T[]) {
    return this.callbacks.sessionTrash.filterVisibleSessions(
      this.callbacks.hiddenSessions.filterVisibleSessions(sessions)
    );
  }

  private formatPaginatedSessionsResponse(response: unknown, limit: number, constrained: boolean) {
    if (!Array.isArray(response)) throw new Error('Malformed session list response');
    const sessions = response.slice(0, limit).map(projectSummaryDiffs);
    const hasMore = response.length > limit;
    this.rememberSessionPage(sessions, !constrained && !hasMore, constrained);
    return { items: this.filterVisibleSessions(sessions), hasMore };
  }

  private async formatPaginatedMessagesResponse(
    method: string,
    path: string,
    response: OpenCodeResponseMetadata
  ) {
    const result: { items: unknown; nextCursor?: string } = {
      items: await this.filterApiResponse(method, path, response.data),
    };
    if (response.nextCursor) result.nextCursor = response.nextCursor;
    if (Buffer.byteLength(JSON.stringify(result)) > SESSION_MESSAGE_RESPONSE_MAX_BYTES) {
      throw new OpenCodeResponseTooLargeError(SESSION_MESSAGE_RESPONSE_MAX_BYTES);
    }
    return result;
  }

  private parsePermanentDeleteRequest(method: string, path: string): PermanentDeleteRequest | null {
    if (method !== 'DELETE') return null;
    const url = new URL(path, 'http://localhost');
    const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/delete$/);
    if (!match) return null;
    return { sessionID: decodeURIComponent(match[1]!) };
  }

  private parseSessionDiffSummaryRequest(method: string, path: string) {
    if (method !== 'GET') return null;
    const url = new URL(path, 'http://localhost');
    const prefix = `${VARRO_API_ENDPOINTS.session}/`;
    if (!url.pathname.startsWith(prefix)) return null;
    const match = url.pathname.slice(prefix.length).match(/^([^/]+)\/diff-summary$/);
    if (!match?.[1]) return null;
    if (
      Array.from(url.searchParams.keys()).some((key) => key !== 'revision' && key !== 'directory')
    ) {
      return null;
    }
    const sessionID = decodeURIComponent(match[1]);
    const revision = url.searchParams.get('revision')?.trim();
    return {
      sessionID,
      cacheKey: revision ? `${sessionID}:${revision}` : null,
    };
  }

  private parseSessionReadAction(
    method: string,
    path: string,
    action: 'followup-usage' | 'step-files'
  ) {
    if (method !== 'GET') return null;
    const url = new URL(path, 'http://localhost');
    const prefix = `${VARRO_API_ENDPOINTS.session}/`;
    if (!url.pathname.startsWith(prefix)) return null;
    const [id, requested, ...rest] = url.pathname.slice(prefix.length).split('/');
    if (!id || requested !== action || rest.length > 0) return null;
    if (Array.from(url.searchParams.keys()).some((key) => key !== 'directory')) return null;
    return decodeURIComponent(id);
  }

  private parsePinRequest(method: string, path: string, body: unknown) {
    if (method !== 'POST') return null;
    const url = new URL(path, 'http://localhost');
    const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/pin$/);
    if (!match) return null;
    const record = asRecord(body);
    if (typeof record?.pinned !== 'boolean') throw new Error('Invalid pin request');
    return { sessionID: decodeURIComponent(match[1]!), pinned: record.pinned };
  }

  private parseTodoRequest(method: string, path: string, body: unknown) {
    if (method !== 'POST') return null;
    const url = new URL(path, 'http://localhost');
    const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/todo$/);
    if (!match) return null;
    const record = asRecord(body);
    if (typeof record?.todo !== 'boolean') throw new Error('Invalid todo request');
    return { sessionID: decodeURIComponent(match[1]!), todo: record.todo };
  }

  private parseReorderPinRequest(method: string, path: string, body: unknown) {
    if (method !== 'POST') return null;
    const url = new URL(path, 'http://localhost');
    const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/reorder-pin$/);
    if (!match) return null;
    const targetSessionID = asRecord(body)?.targetSessionID;
    const targetDirectory = asRecord(body)?.targetDirectory;
    if (typeof targetSessionID !== 'string' || !targetSessionID) {
      throw new Error('Invalid pinned session reorder request');
    }
    if (
      targetDirectory !== undefined &&
      (typeof targetDirectory !== 'string' || !targetDirectory)
    ) {
      throw new Error('Invalid pinned session reorder request');
    }
    return {
      sourceSessionID: decodeURIComponent(match[1]!),
      targetSessionID,
      targetDirectory,
    };
  }

  private parseSessionActivationRequest(method: string, path: string, body: unknown) {
    if (method !== 'POST') return null;
    const url = new URL(path, 'http://localhost');
    const prefix = `${VARRO_API_ENDPOINTS.session}/`;
    if (!url.pathname.startsWith(prefix)) return null;
    const match = url.pathname.slice(prefix.length).match(/^([^/]+)\/activate$/);
    if (!match?.[1]) return null;
    const directory = asRecord(body)?.directory;
    if (typeof directory !== 'string' || !directory.trim()) {
      throw new Error('Session directory is required');
    }
    return { sessionID: decodeURIComponent(match[1]), directory };
  }

  private parsePermissionModeRequest(
    method: string,
    path: string,
    body: unknown
  ): {
    sessionID: string;
    mode: PermissionMode;
    preconfigured: boolean;
    defaultPermission?: PermissionRule[];
  } | null {
    if (method !== 'POST') return null;
    const url = new URL(path, 'http://localhost');
    const match = url.pathname.match(/^\/varro\/session\/([^/]+)\/permission-mode$/);
    if (!match) return null;
    const record = asRecord(body);
    const mode = record?.mode;
    if (mode !== 'default' && mode !== 'auto' && mode !== 'full') {
      throw new Error('Invalid permission mode request');
    }
    const preconfigured = record?.preconfigured;
    if (preconfigured !== undefined && typeof preconfigured !== 'boolean') {
      throw new Error('Invalid permission mode request');
    }
    const defaultPermission = record?.defaultPermission;
    if (
      defaultPermission !== undefined &&
      (mode !== 'default' ||
        !Array.isArray(defaultPermission) ||
        defaultPermission.some(
          (rule) =>
            typeof asRecord(rule)?.permission !== 'string' ||
            typeof asRecord(rule)?.pattern !== 'string' ||
            !['allow', 'ask', 'deny'].includes(String(asRecord(rule)?.action))
        ))
    ) {
      throw new Error('Invalid permission mode request');
    }
    const request: {
      sessionID: string;
      mode: PermissionMode;
      preconfigured: boolean;
      defaultPermission?: PermissionRule[];
    } = {
      sessionID: decodeURIComponent(match[1]!),
      mode,
      preconfigured: preconfigured === true,
    };
    if (defaultPermission) request.defaultPermission = defaultPermission as PermissionRule[];
    return request;
  }

  private parsePermissionAllowRequest(
    endpoint: string,
    method: string,
    path: string,
    body: unknown
  ): PermissionApprovalRequest | null {
    if (method !== 'POST') return null;
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== endpoint) return null;
    const record = asRecord(body);
    const sessionId = typeof record?.sessionId === 'string' ? record.sessionId.trim() : '';
    const permissionId = typeof record?.permissionId === 'string' ? record.permissionId.trim() : '';
    if (!sessionId || !permissionId) throw new Error('Invalid permission scope request');
    if (record?.patterns === undefined) return { sessionId, permissionId };
    if (this.callbacks.server.apiVersion !== 2)
      throw new Error('Custom approval patterns require OpenCode V2');
    if (
      !Array.isArray(record.patterns) ||
      record.patterns.length === 0 ||
      record.patterns.length > 50 ||
      record.patterns.some(
        (pattern) => typeof pattern !== 'string' || !pattern.trim() || pattern.length > 2000
      )
    )
      throw new Error(
        'Approval patterns must contain 1 to 50 non-empty patterns of at most 2000 characters'
      );
    return {
      sessionId,
      permissionId,
      patterns: [...new Set(record.patterns.map((pattern: string) => pattern.trim()))],
    };
  }

  private async persistProjectPermissionAllow(
    request: PermissionApprovalRequest,
    directory: string | undefined,
    signal?: AbortSignal,
    scope: 'project' | 'global' = 'project'
  ) {
    const { permission, patterns } = await this.getPendingPermissionAllowScope(
      request,
      directory,
      signal
    );
    await this.openCodeConfig.allowOpenCodeConfigPermission(permission, patterns, scope);
    return { permission, patterns };
  }

  private async getPendingPermissionAllowScope(
    request: PermissionApprovalRequest,
    directory: string | undefined,
    signal?: AbortSignal
  ) {
    const options = { directory, signal };
    const pending = await this.requestServer('GET', '/permission', undefined, options);
    if (!Array.isArray(pending)) throw new Error('Cannot verify the pending permission request');
    const match = pending
      .map((value) => asRecord(asRecord(value)?.info) ?? asRecord(value))
      .find((value) => {
        const id = value?.id ?? value?.permissionID ?? value?.requestID;
        return id === request.permissionId && value?.sessionID === request.sessionId;
      });
    if (!match) throw new Error('404 permission request not found');

    const permission =
      typeof match.permission === 'string'
        ? match.permission.trim()
        : typeof match.type === 'string'
          ? match.type.trim()
          : '';
    const patterns = Array.isArray(match.always)
      ? [...new Set(match.always.filter((value): value is string => typeof value === 'string'))]
          .map((value) => value.trim())
          .filter(Boolean)
      : [];
    if (!permission || patterns.length === 0) {
      throw new Error('Standing approval scope is unavailable for this request');
    }

    // The action and owning request remain server-authoritative. Only an explicit
    // manual review may replace the suggested standing patterns.
    return { permission, patterns: request.patterns ?? patterns };
  }

  private async readSessionStepFiles(
    sessionID: string,
    signal?: AbortSignal
  ): Promise<SessionStepFiles> {
    const local = await this.callbacks.readLocalSessionStepRecords?.(sessionID);
    if (local) {
      // Varro's hidden helper sessions are not subagents of the chat.
      const visible = local.filter(
        (record) => record.id === sessionID || !this.isHiddenSession(record.id)
      );
      return addOwnSteps(sessionID, visible, await combineSessionStepFiles(sessionID, visible));
    }
    const budget = createStepFilesBudget();
    const discovery = reserveDiscoveryBudget(budget);
    const stop = AbortSignal.timeout(STEP_FILES_API_STOP_MS);
    const readSignal = signal ? AbortSignal.any([signal, stop]) : stop;
    const unread = (id: string): SessionStepRecord => ({ id, unread: true });
    const [root, tree] = await Promise.all([
      readUntilStopped(stop, unread(sessionID), () =>
        this.requestSessionStepRecord({ id: sessionID }, budget, readSignal)
      ),
      this.readStepFilesDescendants(sessionID, discovery, readSignal).then((found) => {
        // Most chats have few subagents, so the root can still use the rest of this part.
        budget.bytes += discovery.bytes;
        return found;
      }),
    ]);
    if (tree.truncated) root.truncated = true;
    // Without the list, the root can have subagents even though it ran no shell command.
    if (tree.unknown && !root.ranShell) delete root.ranShell;
    // Each reader owns a share, so concurrent reads stay within one budget for the whole tree.
    const readers = splitStepFilesBudget(
      budget,
      Math.min(SESSION_SUMMARY_DESCENDANT_CONCURRENCY, Math.max(1, tree.sessions.length))
    );
    const records: SessionStepRecord[] = [];
    let next = 0;
    await Promise.all(
      readers.map(async (share) => {
        while (next < tree.sessions.length) {
          const index = next++;
          const session = tree.sessions[index]!;
          const record = isStepFilesBudgetSpent(share)
            ? unread(session.id)
            : await readUntilStopped(stop, unread(session.id), () =>
                this.requestSessionStepRecord(session, share, readSignal)
              );
          records[index] = {
            ...record,
            parentID: session.parentID,
            createdAt: session.createdAt,
          };
        }
      })
    );
    const all = [root, ...records];
    const result = await combineSessionStepFiles(
      sessionID,
      all,
      // An attach-only server keeps its snapshots elsewhere, even if this host has a similar store.
      this.callbacks.server.isAttachOnly ? null : undefined
    );
    return addOwnSteps(sessionID, all, result);
  }

  /** Lists children by parent because a subagent can run in another folder than its parent. */
  private async readStepFilesDescendants(
    rootID: string,
    budget: StepFilesBudget,
    signal: AbortSignal
  ): Promise<{ sessions: StepSession[]; truncated: boolean; unknown: boolean }> {
    // One hanging list must not use the time for reading the subagents that were found.
    const stop = AbortSignal.timeout(Math.max(0, Math.round(budget.deadline - Date.now())));
    const readSignal = AbortSignal.any([signal, stop]);
    const canPage = this.callbacks.server.apiVersion === 2;
    const sessions: StepSession[] = [];
    const seen = new Set([rootID]);
    const unfinished = new Set<string>();
    let rows = STEP_FILES_MAX_API_CHILD_ROWS;
    let queue: Array<{ id: string; cursor?: string; limit: number }> = [
      { id: rootID, limit: Infinity },
    ];
    while (queue.length > 0) {
      const free = Math.min(STEP_FILES_MAX_API_SESSIONS - sessions.length, rows);
      if (free <= 0 || budget.bytes <= 0 || Date.now() >= budget.deadline) break;
      // Concurrent parents split what is left, so one with many children cannot use it all.
      const batch = queue.splice(0, Math.min(SESSION_SUMMARY_DESCENDANT_CONCURRENCY, free));
      const shares = splitStepFilesBudget(budget, batch.length);
      const pages = await Promise.all(
        batch.map((parent, index) =>
          readUntilStopped(stop, null, () =>
            this.requestStepFilesChildren(
              parent.id,
              Math.min(parent.limit, Math.floor(free / batch.length)),
              parent.cursor,
              shares[index]!,
              readSignal
            )
          )
        )
      );
      budget.bytes = shares.reduce((bytes, share) => bytes + share.bytes, 0);
      const unfinishedParents: typeof queue = [];
      for (const [index, page] of pages.entries()) {
        const parent = batch[index]!;
        if (page === 'too-large' && canPage && parent.limit > STEP_FILES_SMALL_CHILD_PAGE) {
          unfinishedParents.push({ ...parent, limit: STEP_FILES_SMALL_CHILD_PAGE });
          continue;
        }
        if (page === null || page === 'too-large') {
          unfinished.add(parent.id);
          continue;
        }
        rows -= page.data.length;
        this.observeInternalHelperSessions(page.data);
        for (const value of page.data) {
          const session = parseStepSession(value);
          // Varro's hidden helper sessions are not subagents of the chat.
          if (!session || seen.has(session.id) || this.isHiddenSession(session.id)) continue;
          // V1 returns all children at once.
          if (sessions.length >= STEP_FILES_MAX_API_SESSIONS) {
            unfinished.add(parent.id);
            break;
          }
          seen.add(session.id);
          sessions.push({ ...session, parentID: parent.id });
          queue.push({ id: session.id, limit: Infinity });
        }
        if (page.nextCursor) unfinishedParents.push({ ...parent, cursor: page.nextCursor });
      }
      // Direct children come before their own subagents.
      queue = [...unfinishedParents, ...queue];
    }
    for (const parent of queue) unfinished.add(parent.id);
    return { sessions, truncated: unfinished.size > 0, unknown: unfinished.has(rootID) };
  }

  private async requestStepFilesChildren(
    parentID: string,
    limit: number,
    cursor: string | undefined,
    budget: StepFilesBudget,
    signal: AbortSignal
  ): Promise<{ data: unknown[]; nextCursor?: string } | 'too-large'> {
    let path = `/session/${encodeURIComponent(parentID)}/children`;
    let maxResponseBytes = budget.bytes;
    if (this.callbacks.server.apiVersion === 2) {
      const query = new URLSearchParams({ limit: String(limit) });
      if (cursor) query.set('cursor', cursor);
      path += `?${query}`;
      // Keep enough for a smaller page when this one is too large.
      if (limit > STEP_FILES_SMALL_CHILD_PAGE) maxResponseBytes = Math.ceil(budget.bytes / 2);
    }
    let response: unknown;
    try {
      response = await this.requestServer('GET', path, undefined, {
        captureNextCursor: true,
        maxResponseBytes,
        // Annotations are added to what was received.
        maxProjectedResponseBytes: Infinity,
        stepFilesBudget: budget,
        signal,
      });
    } catch (error) {
      if (error instanceof OpenCodeResponseTooLargeError) return 'too-large';
      throw error;
    }
    const page = asRecord(response);
    if (!Array.isArray(page?.data)) throw new Error('Invalid OpenCode child session list');
    return {
      data: page.data,
      nextCursor: typeof page.nextCursor === 'string' ? page.nextCursor : undefined,
    };
  }

  private async requestSessionStepRecord(
    session: StepSession,
    budget: StepFilesBudget,
    signal: AbortSignal
  ): Promise<SessionStepRecord> {
    const path = `/session/${encodeURIComponent(session.id)}`;
    const options = { stepFilesBudget: budget, signal };
    let current: StepSession | null;
    try {
      if (this.callbacks.server.apiVersion === 2) {
        return (await this.requestServer('GET', `${path}/step-files`, undefined, {
          ...options,
          // The budget limits what is read; absolute paths can make the record larger than that.
          maxProjectedResponseBytes: Infinity,
        })) as SessionStepRecord;
      }
      // The child list can be older than a rewind.
      current = parseStepSession(await this.requestServer('GET', path, undefined, options));
    } catch (error) {
      if (!(error instanceof OpenCodeResponseTooLargeError)) throw error;
      // What is left cannot even hold the session itself.
      return { id: session.id, unread: true };
    }
    return readV1SessionStepRecord(
      current ?? session,
      async (cursor, limit, maxResponseBytes) => {
        const query = new URLSearchParams({ limit: String(limit) });
        if (cursor) query.set('before', cursor);
        const response = await this.requestServer('GET', `${path}/message?${query}`, undefined, {
          ...options,
          captureNextCursor: true,
          maxResponseBytes,
        });
        const page = asRecord(response);
        return {
          data: page?.data,
          nextCursor: typeof page?.nextCursor === 'string' ? page.nextCursor : undefined,
        };
      },
      budget
    );
  }

  private async readSessionDiffSummary(sessionID: string): Promise<SessionDiffSummary> {
    let local: LocalSessionSummaryData | null | undefined;
    try {
      local = await this.callbacks.readLocalSessionSummary?.(sessionID);
    } catch (error) {
      local = null;
      logger.warn(
        `Local session summary failed for ${sessionID}; using API: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (local?.messages.length) {
      logger.info(`Session summary source for ${sessionID}: local database`);
      return sessionSummary.fromLocal(local, local.metadata);
    }

    const encodedSessionID = encodeURIComponent(sessionID);
    logger.info(`Session summary source for ${sessionID}: API fallback`);
    const [diffs, messages, sessions, session] = await Promise.all([
      this.requestServer('GET', `/session/${encodedSessionID}/diff`).catch((error: unknown) => {
        // Snapshot objects can disappear while the session's messages remain readable.
        logger.warn(
          `Could not load diffs while summarizing ${sessionID}; using message edits: ${error instanceof Error ? error.message : String(error)}`
        );
        return [];
      }),
      this.requestSessionMessagesForSummary(`/session/${encodedSessionID}/message`),
      this.readSessionListForSummary(),
      this.callbacks.server.apiVersion === 2
        ? this.requestServer('GET', `/session/${encodedSessionID}`)
        : undefined,
    ]);
    const descendants = collectDescendantSessions(sessions, sessionID);
    return sessionSummary.fromRemote(
      diffs,
      messages,
      descendants,
      () =>
        mapWithConcurrency(descendants, SESSION_SUMMARY_DESCENDANT_CONCURRENCY, (descendant) =>
          this.withSessionSummaryDescendantSlot(() =>
            this.requestServer('GET', `/session/${encodeURIComponent(descendant.id)}/message`)
          )
        ),
      asRecord(session)?.metadata
    );
  }

  private readCachedSessionDiffSummary(
    sessionID: string,
    revisionCacheKey: string | null
  ): Promise<SessionDiffSummary> {
    const cacheKey = revisionCacheKey ?? sessionID;
    const now = Date.now();
    const cached = this.sessionSummaryRequests.get(cacheKey);
    if (cached && (cached.pending || cached.expiresAt > now)) {
      this.sessionSummaryRequests.delete(cacheKey);
      this.sessionSummaryRequests.set(cacheKey, cached);
      return cached.request;
    }
    if (cached) this.sessionSummaryRequests.delete(cacheKey);

    const request = this.readSessionDiffSummary(sessionID);
    const entry = {
      pending: true,
      expiresAt: now + SESSION_SUMMARY_CACHE_TTL_MS,
      request,
    };
    this.sessionSummaryRequests.set(cacheKey, entry);
    while (this.sessionSummaryRequests.size > SESSION_SUMMARY_CACHE_LIMIT) {
      const oldestSessionID = this.sessionSummaryRequests.keys().next().value;
      if (typeof oldestSessionID !== 'string') break;
      this.sessionSummaryRequests.delete(oldestSessionID);
    }
    void request.then(
      () => {
        entry.pending = false;
        if (!revisionCacheKey && this.sessionSummaryRequests.get(cacheKey) === entry) {
          this.sessionSummaryRequests.delete(cacheKey);
        }
      },
      () => {
        if (this.sessionSummaryRequests.get(cacheKey) === entry) {
          this.sessionSummaryRequests.delete(cacheKey);
        }
      }
    );
    return request;
  }

  private async requestSessionMessagesForSummary(path: string) {
    try {
      return sessionSummary.projectHistory(
        await this.requestServer('GET', path, undefined, {
          maxResponseBytes: SESSION_MESSAGE_FALLBACK_MAX_BYTES,
          maxProjectedResponseBytes: SESSION_MESSAGE_RESPONSE_MAX_BYTES,
          stripSummaryDiffs: true,
        })
      );
    } catch (err) {
      if (!(err instanceof OpenCodeResponseTooLargeError)) throw err;
      logger.warn(`Skipping oversized message history while summarizing ${path}`);
      return sessionSummary.omittedHistory();
    }
  }

  private readSessionListForSummary(): Promise<unknown> {
    const now = Date.now();
    const directory = this.requestWorkspaceDirectory.getStore();
    const cacheKey = directory ? (normalizeWorkspaceIdentity(directory) ?? directory) : '';
    const cached = this.sessionSummaryListRequests.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      this.sessionSummaryListRequests.delete(cacheKey);
      this.sessionSummaryListRequests.set(cacheKey, cached);
      return cached.request;
    }
    if (cached) this.sessionSummaryListRequests.delete(cacheKey);
    const request = this.requestServer('GET', FULL_SESSION_LIST_PATH).then((sessions) => {
      if (!Array.isArray(sessions)) return sessions;
      const projectedSessions = sessions.map(projectSummaryDiffs);
      this.observeInternalHelperSessions(projectedSessions);
      return this.callbacks.hiddenSessions.filterVisibleSessions(
        projectedSessions.filter(
          (session): session is { id: string } => typeof asRecord(session)?.id === 'string'
        )
      );
    });
    const entry = {
      expiresAt: now + SESSION_SUMMARY_CACHE_TTL_MS,
      request,
    };
    this.sessionSummaryListRequests.set(cacheKey, entry);
    while (this.sessionSummaryListRequests.size > SESSION_SUMMARY_CACHE_LIMIT) {
      const oldestKey = this.sessionSummaryListRequests.keys().next().value;
      if (typeof oldestKey !== 'string') break;
      this.sessionSummaryListRequests.delete(oldestKey);
    }
    void request.catch(() => {
      if (this.sessionSummaryListRequests.get(cacheKey) === entry) {
        this.sessionSummaryListRequests.delete(cacheKey);
      }
    });
    return request;
  }

  private async withSessionSummaryDescendantSlot<T>(request: () => Promise<T>): Promise<T> {
    if (this.activeSessionSummaryDescendantRequests < SESSION_SUMMARY_DESCENDANT_CONCURRENCY) {
      this.activeSessionSummaryDescendantRequests += 1;
    } else {
      await new Promise<void>((resolve) => {
        this.sessionSummaryDescendantWaiters.push(resolve);
      });
    }

    try {
      return await request();
    } finally {
      const next = this.sessionSummaryDescendantWaiters.shift();
      if (next) next();
      else this.activeSessionSummaryDescendantRequests -= 1;
    }
  }

  private getHiddenSessionIdFromPath(path: string) {
    const url = new URL(path, 'http://localhost');
    const match = url.pathname.match(/^\/session\/([^/]+)/);
    if (!match) return null;
    const sessionID = decodeURIComponent(match[1]!);
    return this.isHiddenSession(sessionID) ? sessionID : null;
  }

  private async filterApiResponse(
    method: string,
    path: string,
    data: unknown,
    pendingAttentionReconciliation?: PendingAttentionReconciliation
  ) {
    const url = new URL(path, 'http://localhost');
    if (method === 'GET' && url.pathname === '/session' && Array.isArray(data)) {
      const sessions = data.map(projectSummaryDiffs);
      this.rememberSessionList(sessions);
      return this.filterVisibleSessions(sessions);
    }
    if (method === 'GET' && /^\/session\/[^/]+\/diff$/.test(url.pathname)) {
      return projectFileDiffs(data);
    }
    if (
      method === 'GET' &&
      /^\/session\/[^/]+\/message$/.test(url.pathname) &&
      Array.isArray(data)
    ) {
      return this.sanitizeSessionMessages(url.pathname, data);
    }
    if (
      method === 'GET' &&
      url.pathname === '/session/status' &&
      data &&
      typeof data === 'object'
    ) {
      return this.callbacks.sessionTrash.filterVisibleSessionStatuses(
        this.callbacks.hiddenSessions.filterVisibleSessionStatuses(
          await this.filterSessionStatusesForCurrentWorkspace(data as Record<string, unknown>)
        )
      );
    }
    if (method === 'GET' && url.pathname === '/question' && Array.isArray(data)) {
      const requests = this.callbacks.sessionTrash.filterVisibleSessionRequests(
        this.callbacks.hiddenSessions.filterVisibleSessionRequests(
          await this.filterSessionRequestsForCurrentWorkspace(
            data as Array<{ sessionID: string }>,
            pendingAttentionReconciliation?.workspacePath
          )
        )
      );
      this.callbacks.sessionState.reconcilePendingAttention(
        'question',
        requests,
        pendingAttentionReconciliation,
        this.currentPendingAttentionCoverage(data)
      );
      return requests;
    }
    if (method === 'GET' && url.pathname === '/permission' && Array.isArray(data)) {
      const requests = this.callbacks.sessionTrash.filterVisibleSessionRequests(
        this.callbacks.hiddenSessions.filterVisibleSessionRequests(
          await this.filterSessionRequestsForCurrentWorkspace(
            data as Array<{ sessionID: string }>,
            pendingAttentionReconciliation?.workspacePath
          )
        )
      );
      this.callbacks.sessionState.reconcilePendingAttention(
        'permission',
        requests,
        pendingAttentionReconciliation,
        this.currentPendingAttentionCoverage(data)
      );
      return requests;
    }
    const session = asRecord(data);
    if (
      isSafePersistedSessionId(session?.id) &&
      typeof session.directory === 'string' &&
      /^\/session\/[^/]+(?:\/(?:fork|share))?$/.test(url.pathname)
    ) {
      const result = this.withSessionWorkspaceScope(
        session,
        this.readAndRememberSessionWorkspaceScope(session)
      );
      const transfer = this.callbacks
        .getTransferredSessions?.(this.getOpenWorkspaceRoots(), { includeHidden: true })
        .find((entry) => entry.id === session.id);
      return transfer ? { ...result, transfer: transfer.transfer } : result;
    }
    return data;
  }

  private async readWorktreeProjectDirectory(
    projectID: string,
    directory: string,
    root: string,
    signal?: AbortSignal
  ): Promise<{ projectDirectory?: string }> {
    const project = await this.loadSessionCatalogProject(root, signal);
    if (project.id !== projectID) return {};
    const target = isSameWorkspacePath(root, directory)
      ? (project.canonical ?? project.worktree)
      : root;
    return isSameWorkspacePath(target, directory) ? {} : { projectDirectory: target };
  }

  private readProjectGitWorktrees(
    projectID: string,
    root: string,
    signal?: AbortSignal
  ): Promise<ReadonlySet<string>> {
    let cached = this.projectGitWorktrees.get(projectID);
    if (!cached || cached.expiresAt <= Date.now()) {
      const entry = {
        expiresAt: Date.now() + CURRENT_PROJECT_CACHE_TTL_MS,
        request: this.requestServer(
          'GET',
          `/experimental/worktree?projectID=${encodeURIComponent(projectID)}`,
          undefined,
          { directory: root, signal: AbortSignal.timeout(5_000) }
        ).then((value) => {
          if (!Array.isArray(value)) throw new Error('Malformed project worktree inventory');
          return new Set(
            value.flatMap((item) => {
              const info = asRecord(item);
              const directory =
                typeof info?.directory === 'string'
                  ? normalizeWorkspaceIdentity(info.directory)
                  : null;
              return info?.strategy === 'git' && directory ? [directory] : [];
            })
          );
        }),
      };
      cached = entry;
      this.projectGitWorktrees.set(projectID, entry);
      void entry.request.catch(() => {
        if (this.projectGitWorktrees.get(projectID) === entry)
          this.projectGitWorktrees.delete(projectID);
      });
    }
    return raceAgainstAbort(cached.request, signal);
  }

  private async annotateSessionWorktrees(
    data: unknown,
    path: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.callbacks.server.apiVersion !== 2) return data;
    const page = asRecord(data);
    const items = Array.isArray(data) ? data : Array.isArray(page?.items) ? page.items : null;
    const root = getExplicitWorkspaceDirectory(path) ?? this.getOpenWorkspaceRoots()[0];
    if (!items || !root) return data;
    const projectIDs = [
      ...new Set(
        items.flatMap((item) => {
          const projectID = asRecord(item)?.projectID;
          return typeof projectID === 'string' && projectID !== 'global' ? [projectID] : [];
        })
      ),
    ];
    const inventories = new Map<string, ReadonlySet<string>>();
    await mapWithConcurrency(projectIDs, 4, async (projectID) => {
      try {
        inventories.set(projectID, await this.readProjectGitWorktrees(projectID, root, signal));
      } catch (error) {
        signal?.throwIfAborted();
        logger.warn(
          `Could not read catalog worktree metadata: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
    const annotated = items.map((item) => {
      const session = asRecord(item);
      const inventory =
        typeof session?.projectID === 'string' ? inventories.get(session.projectID) : undefined;
      const directory =
        typeof session?.directory === 'string'
          ? normalizeWorkspaceIdentity(session.directory)
          : null;
      return inventory && directory
        ? { ...session, isGitWorktree: inventory.has(directory) }
        : item;
    });
    return Array.isArray(data) ? annotated : { ...page, items: annotated };
  }

  private includeTransferredSessions(data: unknown, path: string): unknown {
    const url = new URL(path, 'http://localhost');
    const directory = getExplicitWorkspaceDirectory(path);
    const roots = directory ? [directory] : this.getOpenWorkspaceRoots();
    // Keep hidden link metadata in snapshots so pagination and active-session
    // refreshes cannot restore an old visible copy in the webview.
    const transfers = this.callbacks.getTransferredSessions?.(roots, { includeHidden: true }) ?? [];
    if (!transfers.length) return data;
    const page = asRecord(data);
    const items = Array.isArray(data) ? data : Array.isArray(page?.items) ? page.items : null;
    if (!items) return data;
    const search = url.searchParams.get('search')?.toLowerCase();
    const aliases = this.filterWorkspaceVisibleSessions(transfers).filter(
      (session) =>
        (!search || session.title.toLowerCase().includes(search)) &&
        (url.searchParams.get('roots') !== 'true' || !session.parentID)
    );
    const byId = new Map(items.map((item) => [asRecord(item)?.id, item]));
    for (const session of aliases) {
      const existing = asRecord(byId.get(session.id));
      byId.set(session.id, existing ? { ...existing, transfer: session.transfer } : session);
    }
    const merged = [...byId.values()];
    return Array.isArray(data) ? merged : { ...page, items: merged };
  }

  private rememberSessionList(sessions: unknown[]) {
    this.rememberSessionPage(sessions, true);
  }

  private rememberSessionPage(
    sessions: unknown[],
    complete: boolean,
    preserveCompleteSnapshot = false,
    hiddenSessionSnapshots: unknown[] = sessions
  ) {
    this.recordSessionDirectories(sessions, complete, preserveCompleteSnapshot);
    this.observeInternalHelperSessions(hiddenSessionSnapshots);
    for (const session of sessions) {
      const info = asRecord(session);
      if (!info) continue;
      this.callbacks.sessionState.handleServerEvent({
        type: 'session.updated',
        properties: { info },
      });
    }
  }

  private observeInternalHelperSessions(sessions: unknown[]) {
    this.cleanupStaleInternalHelperSessions(
      this.callbacks.hiddenSessions.observeSessionList(
        sessions.filter(
          (session): session is { id: string } => typeof asRecord(session)?.id === 'string'
        )
      )
    );
  }

  private cleanupStaleInternalHelperSessions(sessionIDs: string[]) {
    if (sessionIDs.length === 0) return;
    const start = this.internalHelperCleanupCursor % sessionIDs.length;
    this.internalHelperCleanupCursor =
      (start + INTERNAL_HELPER_CLEANUP_QUEUE_LIMIT) % sessionIDs.length;
    const orderedSessionIDs = Array.from(
      { length: sessionIDs.length },
      (_, offset) => sessionIDs[(start + offset) % sessionIDs.length]
    ).filter((sessionID): sessionID is string => !!sessionID);
    this.internalHelperCleanupCoordinator.enqueue(
      orderedSessionIDs,
      async (sessionID) => {
        try {
          const deleted = await this.callbacks.server.request(
            'DELETE',
            `/session/${encodeURIComponent(sessionID)}`,
            undefined,
            { directory: this.sessionDirectories.get(sessionID) }
          );
          if (deleted === true) {
            this.callbacks.hiddenSessions.retainUntilDeleted(sessionID);
            return 'settled';
          }
          logger.warn(
            `Failed to delete stale internal helper session ${sessionID}: OpenCode did not confirm deletion`
          );
          return 'deferred';
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            this.callbacks.hiddenSessions.retainUntilDeleted(sessionID);
            return 'settled';
          }
          logger.warn(
            `Failed to delete stale internal helper session ${sessionID}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
          return 'deferred';
        }
      },
      (sessionID) => this.callbacks.hiddenSessions.retainUntilDeleted(sessionID)
    );
  }

  private filterVisibleSessions(sessions: unknown[]) {
    return this.callbacks.sessionTrash.filterVisibleSessions(
      this.callbacks.hiddenSessions.filterVisibleSessions(
        this.filterSessionsForCurrentWorkspace(
          sessions as Array<{ id: string; directory?: unknown }>
        )
      )
    );
  }

  private filterSessionsForCurrentWorkspace<T extends { directory?: unknown }>(sessions: T[]) {
    const workspacePath = this.getCurrentWorkspacePath();
    if (!normalizeWorkspaceIdentity(workspacePath)) return sessions;
    return sessions.filter((session) => isDirectoryInWorkspace(session.directory, workspacePath));
  }

  private async filterSessionStatusesForCurrentWorkspace<T>(statuses: Record<string, T>) {
    const workspacePath = this.getCurrentWorkspacePath();
    const normalizedWorkspacePath = normalizeWorkspaceIdentity(workspacePath);
    if (!normalizedWorkspacePath) return statuses;
    const visibleSessionIDs = await this.getVisibleWorkspaceSessionIDs(
      Object.keys(statuses),
      normalizedWorkspacePath
    );
    return Object.fromEntries(
      Object.entries(statuses).filter(([sessionID]) => visibleSessionIDs.has(sessionID))
    );
  }

  private async filterSessionRequestsForCurrentWorkspace<T extends { sessionID: string }>(
    requests: T[],
    workspacePath = this.getCurrentWorkspacePath()
  ) {
    const normalizedWorkspacePath = normalizeWorkspaceIdentity(workspacePath);
    if (!normalizedWorkspacePath) return requests;
    // Catalog-authorized sessions (nested folders, project worktrees, and moved
    // conversations) receive live attention events, so the snapshot must keep them too.
    const catalogSessionIDs = new Set(
      requests
        .map((request) => request.sessionID)
        .filter((sessionID) => this.isCatalogSessionInWorkspace(sessionID, normalizedWorkspacePath))
    );
    const visibleSessionIDs = await this.getVisibleWorkspaceSessionIDs(
      requests
        .map((request) => request.sessionID)
        .filter((sessionID) => !catalogSessionIDs.has(sessionID)),
      normalizedWorkspacePath,
      true
    );
    // A subagent child of a moved conversation inherits its grant once its ancestry is known.
    // Its events route through that grant, so the snapshot must not omit it either; a failed or
    // inconclusive ancestry walk rejects the snapshot rather than reading as resolution.
    const unresolvedSessionIDs = new Set(
      requests
        .map((request) => request.sessionID)
        .filter(
          (sessionID) => !catalogSessionIDs.has(sessionID) && !visibleSessionIDs.has(sessionID)
        )
    );
    await mapWithConcurrency(
      [...unresolvedSessionIDs],
      SESSION_VISIBILITY_LOOKUP_CONCURRENCY,
      async (sessionID) => {
        const origin = this.getSessionGrantedDirectoryOrigin(sessionID);
        if (!origin) return;
        if (!(await this.learnSessionAncestry(sessionID, origin))) {
          throw new Error(`Could not resolve pending request session ancestry for ${sessionID}`);
        }
        if (this.isCatalogSessionInWorkspace(sessionID, normalizedWorkspacePath)) {
          catalogSessionIDs.add(sessionID);
        }
      }
    );
    return requests.filter(
      (request) =>
        catalogSessionIDs.has(request.sessionID) || visibleSessionIDs.has(request.sessionID)
    );
  }

  private isCatalogSessionInWorkspace(sessionID: string, workspacePath: string) {
    const owningRoot = this.getAuthorizedSessionOwningRoot(sessionID);
    return Boolean(owningRoot && isSameWorkspacePath(owningRoot, workspacePath));
  }

  /**
   * Returns the one open root that owns an authorized session's attention and automation: the
   * open root equal to its directory, as with a nested open root inside a descendants catalog,
   * otherwise the root whose session catalog or verified transfer authorizes it.
   */
  getAuthorizedSessionOwningRoot(sessionID: string): string | undefined {
    const authorized = this.getAuthorizedSession(sessionID);
    if (!authorized) return undefined;
    return (
      this.callbacks.contextProvider.getOpenWorkspaceRoot(authorized.directory) ??
      authorized.catalogRoot
    );
  }

  private async getVisibleWorkspaceSessionIDs(
    sessionIDs: string[],
    workspacePath: string,
    requireCompleteResolution = false
  ): Promise<Set<string>> {
    const visible = new Set<string>();
    const unknown: string[] = [];
    for (const sessionID of new Set(sessionIDs)) {
      const workspaceMatch = this.callbacks.sessionState.getSessionWorkspaceMatch(
        sessionID,
        workspacePath
      );
      const workspaceDirectory = this.callbacks.contextProvider.context.workspaceDirectory;
      const workspaceDirectoryMatch = workspaceDirectory
        ? this.callbacks.sessionState.getSessionWorkspaceMatch(sessionID, workspaceDirectory)
        : false;
      if (workspaceMatch === true) {
        visible.add(sessionID);
      } else if (
        workspaceDirectory &&
        workspaceDirectoryMatch === true &&
        (this.isDedicatedWorkspaceDirectory(workspaceDirectory) ||
          this.getSessionWorkspaceScope(sessionID) === 'workspace')
      ) {
        visible.add(sessionID);
      } else if (
        workspaceMatch === undefined ||
        workspaceDirectoryMatch === undefined ||
        (workspaceDirectoryMatch === true && !this.sessionWorkspaceScopes.has(sessionID))
      ) {
        unknown.push(sessionID);
      }
    }
    if (unknown.length === 0) return visible;

    const directories = await this.loadSessionDirectorySnapshot();
    await mapWithConcurrency(unknown, SESSION_VISIBILITY_LOOKUP_CONCURRENCY, async (sessionID) => {
      const knownDirectory = directories.get(sessionID);
      if (knownDirectory) {
        if (this.isSessionVisibleInWorkspace(sessionID, knownDirectory, workspacePath)) {
          visible.add(sessionID);
        }
        return;
      }
      try {
        const workspaceDirectory = this.callbacks.contextProvider.context.workspaceDirectory;
        const directory = await this.lookupSessionDirectory(
          sessionID,
          this.getSessionWorkspaceScope(sessionID) === 'workspace'
            ? (workspaceDirectory ?? workspacePath)
            : workspacePath
        );
        if (!directory && requireCompleteResolution) {
          throw new Error(`Session ${sessionID} did not include a directory`);
        }
        if (this.isSessionVisibleInWorkspace(sessionID, directory, workspacePath)) {
          visible.add(sessionID);
        }
      } catch (err) {
        if (requireCompleteResolution) {
          throw new Error(`Could not resolve pending request session ${sessionID}`, { cause: err });
        }
        // An unresolved session cannot be assigned to this workspace safely.
      }
    });
    return visible;
  }

  private isSessionVisibleInWorkspace(
    sessionID: string,
    directory: string | undefined,
    workspacePath: string
  ): boolean {
    if (isSameWorkspacePath(directory, workspacePath)) return true;
    const workspaceDirectory = this.callbacks.contextProvider.context.workspaceDirectory;
    if (!workspaceDirectory || !isSameWorkspacePath(directory, workspaceDirectory)) return false;
    return (
      this.isDedicatedWorkspaceDirectory(workspaceDirectory) ||
      this.getSessionWorkspaceScope(sessionID) === 'workspace'
    );
  }

  private loadSessionDirectorySnapshot(): Promise<ReadonlyMap<string, string>> {
    if (this.sessionDirectoryBootstrapPromise) return this.sessionDirectoryBootstrapPromise;
    if (this.hasSessionDirectorySnapshot) {
      return Promise.resolve(new Map(this.sessionDirectories));
    }
    return this.trackSessionDirectoryBootstrap(
      this.requestServer('GET', FULL_SESSION_LIST_PATH),
      true
    );
  }

  private trackSessionDirectoryBootstrap(
    request: Promise<unknown>,
    rememberSessions: boolean
  ): Promise<ReadonlyMap<string, string>> {
    const bootstrap = request.then(
      (sessions) => {
        if (Array.isArray(sessions)) {
          if (rememberSessions) this.rememberSessionList(sessions);
          else this.recordSessionDirectories(sessions);
        }
        return new Map(this.sessionDirectories);
      },
      () => new Map(this.sessionDirectories)
    );
    this.sessionDirectoryBootstrapPromise = bootstrap;
    void bootstrap
      .finally(() => {
        if (this.sessionDirectoryBootstrapPromise === bootstrap) {
          this.sessionDirectoryBootstrapPromise = null;
        }
      })
      .catch(() => undefined);
    return bootstrap;
  }

  private recordSessionDirectories(
    sessions: unknown[],
    complete = true,
    preserveCompleteSnapshot = false
  ) {
    const hadCompleteSnapshot = this.hasSessionDirectorySnapshot;
    const directories = complete ? new Map<string, string>() : new Map(this.sessionDirectories);
    for (const session of sessions) {
      const info = asRecord(session);
      if (typeof info?.id !== 'string' || typeof info.directory !== 'string') continue;
      if (!normalizeWorkspaceIdentity(info.directory)) continue;
      directories.set(info.id, info.directory);
      this.readAndRememberSessionWorkspaceScope(info);
    }
    this.sessionDirectories = directories;
    this.hasSessionDirectorySnapshot =
      complete || (preserveCompleteSnapshot && hadCompleteSnapshot);
  }

  private isSessionListRequest(method: string, path: string) {
    return method === 'GET' && new URL(path, 'http://localhost').pathname === '/session';
  }

  private isConstrainedSessionListRequest(method: string, path: string) {
    if (!this.isSessionListRequest(method, path)) return false;
    const params = new URL(path, 'http://localhost').searchParams;
    return params.has('search') || params.has('roots') || params.has('directory');
  }

  private getCurrentWorkspacePath() {
    return (
      this.requestWorkspaceDirectory.getStore() ||
      this.callbacks.getWorkspacePath?.() ||
      this.callbacks.contextProvider.context.workspacePath ||
      this.callbacks.server.getWorkspaceCwd()
    );
  }

  private getCurrentWorkspaceResolutionRoot(): string | undefined {
    const workspacePath = this.getCurrentWorkspacePath();
    if (!workspacePath) return undefined;
    return this.callbacks.contextProvider.getOpenWorkspaceRoot(workspacePath) ?? workspacePath;
  }

  private async assertSessionInWorkspace(
    sessionID: string,
    workspacePath: string | null | undefined,
    lookupDirectory?: string
  ) {
    if (!normalizeWorkspaceIdentity(workspacePath)) return;
    if (this.isAuthorizedSessionDirectory(sessionID, workspacePath ?? undefined)) return;
    if (this.callbacks.sessionState.isSessionInWorkspace(sessionID, workspacePath)) return;

    if (this.callbacks.getStatus().state !== 'running') {
      await this.callbacks.ensureServerStarted();
    }
    const knownDirectory = this.sessionDirectories.get(sessionID);
    const directory = await this.lookupSessionDirectory(sessionID, lookupDirectory);
    if (!isSameWorkspacePath(directory, workspacePath)) {
      if (directory && isSameWorkspacePath(knownDirectory, workspacePath)) {
        await this.callbacks.sessionTransferred?.(sessionID, directory, knownDirectory);
        throw new Error(`Conversation moved to ${directory}. Try again.`);
      }
      throw new Error('404 Session not found');
    }
  }

  private requireOpenWorkspaceRoot(workspaceDirectory: string): string {
    const matchedWorkspacePath =
      this.callbacks.contextProvider.getOpenWorkspaceRoot(workspaceDirectory);
    if (matchedWorkspacePath) return matchedWorkspacePath;
    const workspaceRoot = this.callbacks.contextProvider.context.workspaceDirectory;
    if (workspaceRoot && isSameWorkspacePath(workspaceDirectory, workspaceRoot))
      return workspaceRoot;
    throw new Error('Workspace directory is not an open workspace folder');
  }

  private requireAuthorizedSessionDirectory(sessionID: string, directory: string): string {
    try {
      return this.requireOpenWorkspaceRoot(directory);
    } catch (error) {
      if (this.isAuthorizedSessionDirectory(sessionID, directory)) return directory;
      throw error;
    }
  }

  private resolvePendingAttentionReplyDirectory(requestID: string): string | null {
    const request = this.callbacks.resolvePendingAttentionRequest?.(requestID);
    if (!request) return null;
    const authorized = this.getAuthorizedSession(request.sessionID);
    if (
      authorized &&
      (!request.directory || isSameWorkspacePath(authorized.directory, request.directory))
    ) {
      return authorized.directory;
    }
    if (
      request.directory &&
      (isSameWorkspacePath(request.directory, this.callbacks.getWorkspacePath?.()) ||
        (this.callbacks.sessionState.workspaceScopeFor(request.sessionID) === 'workspace' &&
          Boolean(this.callbacks.contextProvider.getOpenWorkspaceRoot(request.directory))))
    ) {
      return request.directory;
    }
    throw new Error('404 Attention request not found');
  }

  private requireAuthorizedSessionActivation(
    sessionID: string,
    directory: string
  ): AuthorizedSessionDirectory {
    const authorized = this.getAuthorizedSession(sessionID);
    if (authorized && isSameWorkspacePath(authorized.directory, directory)) return authorized;
    const root = this.requireOpenWorkspaceRoot(directory);
    return { directory: root, catalogRoot: root };
  }

  /**
   * The grant for a directory-less session read: the session's own or inherited grant outside
   * an open root, only when the requesting view owns the session through its catalog root.
   */
  private getOwnedSessionReadGrant(sessionID: string): AuthorizedSessionDirectory | undefined {
    const grant = this.getAuthorizedSession(sessionID);
    if (!grant || this.callbacks.contextProvider.getOpenWorkspaceRoot(grant.directory)) return;
    return isSameWorkspacePath(
      this.getAuthorizedSessionOwningRoot(sessionID),
      this.getCurrentWorkspacePath()
    )
      ? grant
      : undefined;
  }

  private isAuthorizedSessionDirectory(sessionID: string, directory?: string) {
    const authorizedDirectory = this.getAuthorizedSession(sessionID);
    return Boolean(
      authorizedDirectory &&
      (!directory || isSameWorkspacePath(authorizedDirectory.directory, directory))
    );
  }

  /**
   * A session's own authorization, or else the grant of its nearest authorized ancestor. A
   * subagent child of a catalog-authorized or moved conversation has no catalog row or transfer
   * link of its own, but it runs in its parent's location, so it inherits that exact directory and
   * catalog root. The child's own recorded location must match; a child with an unknown location
   * or one known in another directory inherits nothing, and neither does any child once the
   * conversation's catalog root closes. The grant is derived on every read, so revoking the
   * ancestor also revokes its children.
   */
  private getAuthorizedSession(sessionID: string): AuthorizedSessionDirectory | undefined {
    const authorized = this.authorizedSessionDirectories.get(sessionID);
    if (authorized) return authorized;
    for (const ancestorID of this.callbacks.sessionState.sessionLineageFor(sessionID).slice(1)) {
      const ancestor = this.authorizedSessionDirectories.get(ancestorID);
      if (!ancestor) continue;
      return this.callbacks.sessionState.getSessionWorkspaceMatch(sessionID, ancestor.directory) ===
        true &&
        this.getOpenWorkspaceRoots().some((root) => isSameWorkspacePath(root, ancestor.catalogRoot))
        ? ancestor
        : undefined;
    }
    return undefined;
  }

  private withSessionWorkspaceScope<T extends Record<string, unknown>>(
    session: T,
    scope: SessionWorkspaceScope
  ): T {
    if (isSafePersistedSessionId(session.id)) {
      this.sessionWorkspaceScopes.set(session.id, scope);
      this.rememberSessionSetupGuide(session.id, session.metadata);
    }
    if (scope === 'workspace') return { ...session, workspaceScope: scope } as T;
    const { workspaceScope: _workspaceScope, ...rest } = session;
    return rest as T;
  }

  private readAndRememberSessionWorkspaceScope(session: Record<string, unknown>) {
    const scope = isSessionWorkspaceScope(session.workspaceScope)
      ? session.workspaceScope
      : (getSessionWorkspaceScopeFromMetadata(session.metadata) ?? 'folder');
    if (isSafePersistedSessionId(session.id)) {
      this.sessionWorkspaceScopes.set(session.id, scope);
      this.rememberSessionSetupGuide(session.id, session.metadata);
    }
    return scope;
  }

  private rememberSessionSetupGuide(sessionID: string, metadata: unknown) {
    const guide = getSessionSetupGuideFromMetadata(metadata);
    if (guide) this.sessionSetupGuides.set(sessionID, guide);
  }

  private sessionSetupPrompt(sessionID: string, workingDirectory: string): string {
    const guide = this.sessionSetupGuides.get(sessionID);
    if (!guide) return '';
    const globalConfigDirectory = getOpenCodeConfigDirectory();
    const join = (base: string, ...parts: string[]) =>
      (/^[a-z]:[\\/]/i.test(base) || base.startsWith('\\\\') ? win32 : posix).join(base, ...parts);
    return buildSessionSetupSystemPrompt(guide, {
      globalConfigDirectory,
      projectDirectory: workingDirectory,
      skillsDirectory:
        guide.scope === 'global'
          ? join(globalConfigDirectory, 'skills')
          : join(workingDirectory, '.opencode', 'skills'),
    });
  }

  private getSessionWorkspaceScope(sessionID: string): SessionWorkspaceScope {
    const rememberedScope = this.sessionWorkspaceScopes.get(sessionID);
    const inheritedScope = this.callbacks.sessionState.workspaceScopeFor(sessionID);
    return rememberedScope === 'workspace' || inheritedScope === 'workspace'
      ? 'workspace'
      : 'folder';
  }

  private parseSessionCreationScope(
    method: string,
    path: string,
    body: unknown
  ): SessionWorkspaceScope | null {
    if (method !== 'POST' || new URL(path, 'http://localhost').pathname !== '/session') return null;
    return getSessionWorkspaceScopeFromMetadata(asRecord(body)?.metadata) ?? 'folder';
  }

  private parseForkParentSessionID(method: string, path: string): string | null {
    if (method !== 'POST') return null;
    const match = new URL(path, 'http://localhost').pathname.match(/^\/session\/([^/]+)\/fork$/);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }

  private async persistForkWorkspaceScope(
    session: Record<string, unknown>,
    scope: SessionWorkspaceScope
  ) {
    if (getSessionWorkspaceScopeFromMetadata(session.metadata) === scope) {
      return this.withSessionWorkspaceScope(session, scope);
    }
    if (!isSafePersistedSessionId(session.id) || typeof session.directory !== 'string') {
      throw new Error('Malformed session fork response');
    }
    const metadata = asRecord(session.metadata) ?? {};
    const existingVarro = asRecord(metadata.varro) ?? {};
    const scopeMetadata = createSessionWorkspaceMetadata(scope);
    const updated = await this.requestServer(
      'PATCH',
      this.buildScopedSessionPath(session.id, session.directory),
      {
        metadata: {
          ...metadata,
          varro: { ...existingVarro, ...scopeMetadata.varro },
        },
      }
    );
    const updatedSession = asRecord(updated);
    return this.withSessionWorkspaceScope(
      updatedSession ?? {
        ...session,
        metadata: {
          ...metadata,
          varro: { ...existingVarro, ...scopeMetadata.varro },
        },
      },
      scope
    );
  }

  private withSessionSystemPrompt(
    body: unknown,
    sessionID: string,
    scope: SessionWorkspaceScope,
    workingDirectory: string
  ): unknown {
    const record = asRecord(body);
    if (!record) return body;
    const noProject =
      this.callbacks.contextProvider.context.workspaceFolders?.length === 0 &&
      isSameWorkspacePath(workingDirectory, this.callbacks.contextProvider.context.workspacePath);
    const scopePrompt = noProject
      ? [
          'No project or workspace folder is open in VS Code.',
          `Your working directory is ${JSON.stringify(workingDirectory)}, a general-purpose Varro scratch folder, not a project root.`,
          "Do not assume any repository or project is in scope. Access other locations only when needed for the user's request and subject to tool permissions.",
        ].join(' ')
      : scope === 'workspace'
        ? [
            'You are working in a VS Code multi-root workspace.',
            `Treat these folders as one logical workspace: ${JSON.stringify(
              this.callbacks.contextProvider.context.workspaceFolders ?? []
            )}.`,
            `The OpenCode working directory is ${JSON.stringify(workingDirectory)}. It is the base for commands and relative paths, not the boundary of the logical workspace.`,
          ].join(' ')
        : [
            'You are working in a VS Code multi-root workspace.',
            `The folder selected for this session and the OpenCode working directory is ${JSON.stringify(workingDirectory)}.`,
            `The workspace contains these folders: ${JSON.stringify(
              this.callbacks.contextProvider.context.workspaceFolders ?? []
            )}.`,
            'Treat the selected folder as the primary working scope. The other listed folders are sibling workspace context; accessing them may require external_directory approval.',
          ].join(' ');
    const existing = typeof record.system === 'string' ? record.system.trim() : '';
    const permissionGuidance = readPermissionGuidance();
    const permissionPrompt =
      permissionGuidance.mode === 'off'
        ? ''
        : permissionGuidance.mode === 'custom'
          ? permissionGuidance.text
          : 'When the user rejects a tool permission, do not retry the denied action, and do not reach the same result through another tool, command, or subagent on your own. If the rejection feedback or a later user message asks for a different approach, follow it as a new instruction, even if it reaches the same result as the denied action. That alternative still goes through its own permission check. If it is unclear whether the user is allowing an alternative, ask before acting. Otherwise, continue any independent permitted work. If the task cannot be completed without the denied action, explain what is blocked and ask the user how to proceed. A rejected permission is not a request to abandon the whole task.';
    const agentPrompt =
      typeof record.agent === 'string' && record.agent
        ? `The selected agent for this turn is ${JSON.stringify(record.agent)}. Follow this agent's current instructions and permissions. Earlier turns may have used a different agent; their mode restrictions and statements about being read-only do not define the current mode.`
        : '';
    const citationPrompt =
      'When referencing existing local files or folders, use complete paths relative to the session working directory shown above. Do not use a basename unless the file is directly in that directory, and do not use paths relative to a deeper subdirectory. For locations outside that directory, use absolute paths. File citations are linked only when the exact path exists. Include line ranges when relevant. To cite a function, class, or module, use a Markdown link with the symbol as its label and the verified file path and line as its target, such as [`loss_weights()`](src/loss.py:12). Bare symbols and grouped labels such as `transporter / franka / clip` do not identify a file. Do not invent targets for symbols you have not located. Label hypothetical paths and placeholders as examples and keep them in fenced code blocks, not file links.';
    const processPrompt =
      this.callbacks.server.apiVersion === 2
        ? 'A background shell result with state="cancelled" and the message "Cancelled" means the process was stopped intentionally. Older servers may report a manual stop as Shell.NotFoundError. In either case, do not investigate, restart, or replace the process unless the user asks. Continue unrelated work.'
        : '';
    const setupPrompt = this.sessionSetupPrompt(sessionID, workingDirectory);
    const context = [
      scopePrompt,
      citationPrompt,
      permissionPrompt,
      processPrompt,
      agentPrompt,
      setupPrompt,
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      ...record,
      system: `${existing ? `${existing}\n\nVS Code workspace context:\n` : ''}${context}`,
    };
  }

  private isHiddenSession(sessionID: string | null | undefined) {
    return (
      this.callbacks.sessionTrash.isHidden(sessionID) ||
      this.callbacks.hiddenSessions.isHidden(sessionID)
    );
  }

  private sanitizeSessionMessages(pathname: string, data: unknown[]) {
    const sessionMatch = pathname.match(/^\/session\/([^/]+)\/message$/);
    const requestedSessionID = sessionMatch ? decodeURIComponent(sessionMatch[1]!) : null;
    const seenMessageIDs = new Set<string>();
    const seenPartIDs = new Set<string>();
    let droppedEntries = 0;
    let droppedParts = 0;
    const normalized: Array<{ info: Record<string, unknown>; parts: Record<string, unknown>[] }> =
      [];

    for (const entry of data) {
      const record = asRecord(entry);
      const info = asRecord(record?.info);
      const time = asRecord(info?.time);
      if (
        !info ||
        typeof info.id !== 'string' ||
        !info.id ||
        typeof info.sessionID !== 'string' ||
        !info.sessionID ||
        info.sessionID !== requestedSessionID ||
        seenMessageIDs.has(info.id) ||
        (info.role !== 'user' && info.role !== 'assistant') ||
        typeof time?.created !== 'number'
      ) {
        droppedEntries += 1;
        continue;
      }
      seenMessageIDs.add(info.id);

      const parts: Record<string, unknown>[] = [];
      if (Array.isArray(record?.parts)) {
        for (const part of record.parts) {
          const partRecord = asRecord(part);
          if (
            !partRecord ||
            typeof partRecord.id !== 'string' ||
            !partRecord.id ||
            typeof partRecord.messageID !== 'string' ||
            !partRecord.messageID ||
            partRecord.messageID !== info.id ||
            typeof partRecord.sessionID !== 'string' ||
            !partRecord.sessionID ||
            partRecord.sessionID !== info.sessionID ||
            seenPartIDs.has(partRecord.id) ||
            typeof partRecord.type !== 'string' ||
            !partRecord.type
          ) {
            droppedParts += 1;
            continue;
          }
          seenPartIDs.add(partRecord.id);
          parts.push(projectPartFileLists(partRecord));
        }
      } else if (record?.parts !== undefined) {
        droppedParts += 1;
      }

      normalized.push({
        info: projectSummaryDiffs(info),
        parts: (this.callbacks.restoreStreamingText?.(info, parts) ?? parts).map((part) =>
          projectDeferredPart(
            part,
            this.requestWorkspaceDirectory.getStore() ?? this.getCurrentWorkspacePath()
          )
        ),
      });
    }

    if (droppedEntries > 0 || droppedParts > 0) {
      logger.warn(
        `Filtered malformed session message payload for ${pathname} (${droppedEntries} entries, ${droppedParts} parts)`
      );
    }

    return normalized;
  }

  private async handleRecycleBinRequest(request: RecycleBinRequest) {
    const scopes = await Promise.all(
      this.getOpenWorkspaceRoots().map((root) => this.resolveSessionCatalogScope(root))
    );
    const entries = this.callbacks.sessionTrash
      .list()
      .filter((entry) => scopes.some((scope) => this.isSessionInCatalogScope(entry.root, scope)));
    switch (request.kind) {
      case 'list':
        return entries;
      case 'restore': {
        const entry = entries.find((candidate) => candidate.rootID === request.rootID);
        if (!entry) return false;
        const restored = await this.callbacks.sessionTrash.restore(
          request.rootID,
          entry.root.directory
        );
        return Boolean(restored);
      }
      case 'delete': {
        const entry = entries.find((candidate) => candidate.rootID === request.rootID);
        if (!entry) return false;
        const removed = await this.callbacks.sessionTrash.deletePermanently(
          request.rootID,
          (session) => this.deleteSessionForDirectory(session),
          entry.root.directory
        );
        if (removed) {
          this.callbacks.sessionState.removeSessions(removed.sessions.map((session) => session.id));
        }
        return Boolean(removed);
      }
      case 'empty': {
        const roots = new Map<string, string[]>();
        for (const entry of entries) {
          const rootIDs = roots.get(entry.root.directory) ?? [];
          rootIDs.push(entry.rootID);
          roots.set(entry.root.directory, rootIDs);
        }
        const removed = (
          await Promise.all(
            [...roots].map(([root, rootIDs]) =>
              this.callbacks.sessionTrash.empty(
                (session) => this.deleteSessionForDirectory(session),
                root,
                rootIDs
              )
            )
          )
        ).flat();
        if (removed.length > 0) {
          this.callbacks.sessionState.removeSessions(
            removed.flatMap((entry) => entry.sessions.map((session) => session.id))
          );
        }
        return true;
      }
    }
  }

  private async moveSessionToRecycleBin(sessionID: string) {
    const directory =
      this.getAuthorizedSession(sessionID)?.directory ?? this.requestWorkspaceDirectory.getStore();
    const sessions = (
      (await this.requestServer(
        'GET',
        FULL_SESSION_LIST_PATH,
        undefined,
        directory ? { directory } : undefined
      )) as Array<Record<string, unknown>>
    ).map((session) => {
      return this.withSessionWorkspaceScope(
        session,
        this.readAndRememberSessionWorkspaceScope(session)
      );
    });
    const statuses = asRecord(
      await this.requestServer(
        'GET',
        '/session/status',
        undefined,
        directory ? { directory } : undefined
      )
    );
    if (!statuses) throw new Error('Malformed session status response');
    const sessionIDs = [
      sessionID,
      ...collectDescendantSessions(sessions, sessionID).map((session) => session.id),
    ];
    for (const candidateID of sessionIDs) {
      const status = asRecord(statuses[candidateID]);
      if (
        status?.type !== 'busy' &&
        status?.type !== 'retry' &&
        !this.callbacks.shouldAbortSessionBeforeRecycle?.(candidateID)
      ) {
        continue;
      }
      await this.requestServer(
        'POST',
        `/session/${encodeURIComponent(candidateID)}/abort`,
        undefined,
        directory ? { directory } : undefined
      );
    }
    const entry = await this.callbacks.sessionTrash.moveToTrash(sessionID, sessions);
    if (!entry) {
      throw new Error('404 Session not found');
    }
    const sessionIds = entry.sessions.map((session) => session.id);
    await this.callbacks.removeSessionImages(sessionIds);
    this.callbacks.sessionState.removeSessions(sessionIds);
    return true;
  }

  private async deleteSessionPermanently(sessionID: string, requestedDirectory?: string) {
    if (this.permanentlyDeletedSessionIds.has(sessionID)) return true;
    const foundDirectory = await this.lookupSessionDirectory(sessionID, requestedDirectory);
    if (!foundDirectory) throw new Error('404 Session not found');
    const sessionDirectory = this.requireAuthorizedSessionDirectory(sessionID, foundDirectory);
    if (requestedDirectory && !isSameWorkspacePath(sessionDirectory, requestedDirectory)) {
      throw new Error('404 Session not found');
    }
    await this.deleteSessionForDirectory({ id: sessionID, directory: sessionDirectory });
    this.callbacks.sessionState.removeSessions([sessionID]);
    while (this.permanentlyDeletedSessionIds.size >= PERMANENT_DELETION_TOMBSTONE_LIMIT) {
      const oldest = this.permanentlyDeletedSessionIds.values().next().value;
      if (!oldest) break;
      this.permanentlyDeletedSessionIds.delete(oldest);
    }
    this.permanentlyDeletedSessionIds.add(sessionID);
    return true;
  }

  private async deleteSessionForDirectory(session: SessionDeleteTarget) {
    const path = this.buildScopedSessionPath(session.id, session.directory);
    try {
      const result = await this.requestServer('DELETE', path);
      if (result !== true && (await this.sessionExistsOnServer(session.id, session.directory))) {
        throw new Error('OpenCode did not confirm session deletion');
      }
      await this.callbacks.removeSessionImages([session.id]);
      this.sessionWorkspaceScopes.delete(session.id);
      return result;
    } catch (err) {
      // Sessions can predate the server's current ID format (legacy ULIDs get
      // a 500, not a 404), which would leave their trash entries undeletable.
      // Only propagate the failure when the session still exists server-side.
      if (await this.sessionExistsOnServer(session.id, session.directory)) throw err;
      await this.callbacks.removeSessionImages([session.id]);
      this.sessionWorkspaceScopes.delete(session.id);
      return true;
    }
  }

  private async sessionExistsOnServer(sessionID: string, directory?: string) {
    try {
      await this.requestServer('GET', this.buildScopedSessionPath(sessionID, directory));
      return true;
    } catch (err) {
      return !isNotFoundError(err);
    }
  }

  private async lookupSessionDirectory(sessionID: string, workspaceDirectory?: string) {
    const path = this.buildScopedSessionPath(sessionID, workspaceDirectory);
    const session = await this.requestServer('GET', path);
    const record = asRecord(session);
    // Another session's record says nothing about this one; leave its location unknown.
    if (record?.id !== sessionID) return undefined;
    this.rememberSessionPage([record], false);
    return typeof record.directory === 'string' && normalizeWorkspaceIdentity(record.directory)
      ? record.directory
      : undefined;
  }

  private async resolveJudgeWorkspacePath(sessionID: string) {
    const currentWorkspace = this.getCurrentWorkspaceResolutionRoot();
    const cachedDirectory = this.sessionDirectories.get(sessionID);
    if (cachedDirectory) {
      if (
        currentWorkspace &&
        !isSameWorkspacePath(cachedDirectory, currentWorkspace) &&
        !this.isAuthorizedSessionDirectory(sessionID, cachedDirectory)
      ) {
        throw new Error('404 Session not found');
      }
      return cachedDirectory;
    }

    const directory = await this.lookupSessionDirectory(sessionID, currentWorkspace);
    if (
      currentWorkspace &&
      !isSameWorkspacePath(directory, currentWorkspace) &&
      !this.isAuthorizedSessionDirectory(sessionID, directory)
    ) {
      throw new Error('404 Session not found');
    }
    return directory;
  }

  private buildScopedSessionPath(sessionID: string, directory?: string) {
    const path = `/session/${encodeURIComponent(sessionID)}`;
    return directory ? `${path}?directory=${encodeURIComponent(directory)}` : path;
  }

  private parseProviderLimitRequest(method: string, path: string) {
    if (method !== 'GET') return null;

    const url = new URL(path, 'http://localhost');
    if (url.pathname !== VARRO_API_ENDPOINTS.providerLimit) return null;

    const providerID = url.searchParams.get('providerID')?.trim();
    if (!providerID) return null;

    return {
      providerID,
      modelID: url.searchParams.get('modelID')?.trim() || null,
    };
  }

  private parseWorkspaceFileRequest(method: string, path: string) {
    if (method !== 'GET') return null;

    const url = new URL(path, 'http://localhost');
    if (url.pathname !== VARRO_API_ENDPOINTS.workspaceFile) return null;

    const filePath = url.searchParams.get('path')?.trim();
    if (!filePath) {
      throw new Error('Workspace file path is required');
    }

    return { path: filePath };
  }

  private isWorkspaceFilePickRequest(method: string, path: string) {
    return method === 'GET' && path === VARRO_API_ENDPOINTS.workspaceFilePick;
  }

  /**
   * Answered from state the host already holds, without touching the terminal
   * or clipboard. Terminal matches need a plain-text clipboard, since a
   * terminal copy carries no rich formats while editors and browsers add them.
   */
  private matchCopiedSelection(text: string, plainTextOnly: boolean) {
    const pasted = normalizeLineEndings(text);
    const editor = vscode.window.activeTextEditor;
    if (
      editor &&
      !editor.selection.isEmpty &&
      normalizeLineEndings(editor.document.getText(editor.selection)) === pasted
    ) {
      const uri = editor.document.uri;
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      // A file reference cannot carry unsaved buffer contents to the model.
      if (editor.document.isDirty) return null;
      if (!editor.document.isUntitled && folder) {
        return {
          type: 'file' as const,
          file: {
            path: uri.fsPath,
            relativePath: getRelativePath(uri, folder),
            type: 'file' as const,
            lineRanges: getSelectionRangesFromEditorContext({
              startLine: editor.selection.start.line + 1,
              endLine: editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1),
            }),
          },
        };
      }
    }

    const selection = plainTextOnly
      ? this.callbacks.contextProvider.findTerminalText?.(text)
      : null;
    return selection ? { type: 'terminal' as const, selection } : null;
  }

  private parseWorkspaceResolveRequest(method: string, path: string) {
    if (method !== 'GET') return null;

    const url = new URL(path, 'http://localhost');
    if (url.pathname !== VARRO_API_ENDPOINTS.workspacePathResolve) return null;

    const filePath = url.searchParams.get('path')?.trim();
    if (!filePath) {
      throw new Error('Workspace path is required');
    }

    return { path: filePath };
  }

  private parseSessionHistoryScopeRequest(
    method: string,
    path: string,
    body: unknown
  ): SessionHistoryScopeRequest | null {
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== VARRO_API_ENDPOINTS.sessionHistoryScope) return null;
    if (method !== 'GET' && method !== 'POST') return null;
    const directory = url.searchParams.get('directory')?.trim();
    if (!directory) throw new Error('Session history scope requires a workspace directory');
    if (method === 'GET') return { directory };
    const scope = asRecord(body)?.scope;
    if (!isSessionHistoryScope(scope)) throw new Error('Invalid session history scope');
    return { directory, scope };
  }

  private async pickWorkspaceFile(): Promise<WorkspaceFilePick | null> {
    const result = await vscode.window.showOpenDialog({
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      title: 'Select Ralph plan document',
    });
    const selected = result?.[0];
    if (!selected) return null;

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(selected);
    const workspaceDirectory = workspaceFolder
      ? this.callbacks.contextProvider.getOpenWorkspaceRoot(workspaceFolder.uri.fsPath)
      : null;
    if (!workspaceFolder || !workspaceDirectory) {
      throw new Error('Selected file is outside the open workspace folders');
    }
    return {
      path: getRelativePath(selected, workspaceFolder),
      workspaceDirectory,
    };
  }

  private parsePlanOpenRequest(method: string, path: string, body: unknown) {
    if (method !== 'POST' || path !== VARRO_API_ENDPOINTS.planOpen) return null;

    const payload = asRecord(body);
    const content = typeof payload?.content === 'string' ? payload.content : '';
    if (!content.trim()) {
      throw new Error('Plan content is empty');
    }
    if (content.length > 1_000_000) {
      throw new Error('Plan content is too large to save');
    }

    return { content };
  }

  private parseOpenCodeConfigRequest(
    method: string,
    path: string,
    body: unknown
  ): OpenCodeConfigRequest | null {
    if (method === 'GET' && path === VARRO_API_ENDPOINTS.openCodeConfig) {
      return { kind: 'get' };
    }

    if (method !== 'POST' || path !== VARRO_API_ENDPOINTS.openCodeConfigModelRouting) return null;

    const payload = asRecord(body);
    const target = typeof payload?.target === 'string' ? payload.target : null;
    const providerID = typeof payload?.providerID === 'string' ? payload.providerID.trim() : '';
    const modelID = typeof payload?.modelID === 'string' ? payload.modelID.trim() : '';
    const unset = payload?.unset === true;

    if (!target || !providerID || !modelID) {
      throw new Error('Invalid model routing update');
    }

    if (target === 'small_model') {
      return { kind: 'update', target, providerID, modelID, unset };
    }

    if (
      target === 'commit_message' ||
      target === 'review' ||
      target === 'auto_approve' ||
      target === 'prompt_completion' ||
      target === 'followups'
    ) {
      return { kind: 'update', target, providerID, modelID, unset };
    }

    if (target === 'agent') {
      const agentName = typeof payload?.agentName === 'string' ? payload.agentName.trim() : '';
      if (!agentName) {
        throw new Error('Agent name is required');
      }
      return { kind: 'update', target, agentName, providerID, modelID, unset };
    }

    throw new Error('Unsupported model routing target');
  }

  private parseOpenCodePermissionConfigRequest(
    method: string,
    path: string,
    body: unknown
  ): OpenCodePermissionConfigRequest | null {
    const scope =
      path === VARRO_API_ENDPOINTS.openCodeConfigPermissions
        ? 'project'
        : path === VARRO_API_ENDPOINTS.openCodeGlobalPermissions
          ? 'global'
          : null;
    if (!scope) return null;
    if (method === 'GET') return { kind: 'get', scope };
    if (method !== 'POST') return null;

    return { kind: 'update', rules: this.parsePermissionRules(asRecord(body)?.rules), scope };
  }

  private parseSessionPermissionRulesRequest(
    method: string,
    path: string,
    body: unknown
  ): SessionPermissionRulesRequest | null {
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== VARRO_API_ENDPOINTS.permissionSessionRules) return null;
    if (method === 'GET') {
      const sessionID = url.searchParams.get('sessionId')?.trim() ?? '';
      if (!sessionID) throw new Error('Session ID is required');
      return { kind: 'get', sessionID };
    }
    if (method !== 'POST') return null;
    const record = asRecord(body);
    const sessionID = typeof record?.sessionId === 'string' ? record.sessionId.trim() : '';
    if (!sessionID) throw new Error('Session ID is required');
    return { kind: 'update', sessionID, rules: this.parsePermissionRules(record?.rules, true) };
  }

  private parseServerMemoryPermissionRequest(
    method: string,
    path: string,
    body: unknown
  ): ServerMemoryPermissionRequest | null {
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== VARRO_API_ENDPOINTS.permissionServerMemory) return null;
    if (method === 'GET') {
      const sessionID = url.searchParams.get('sessionId')?.trim() ?? '';
      return sessionID ? { kind: 'list', sessionID } : { kind: 'list' };
    }
    if (method !== 'DELETE' && method !== 'PATCH') return null;
    const record = asRecord(body);
    const sessionID = typeof record?.sessionId === 'string' ? record.sessionId.trim() : '';
    const id = typeof record?.id === 'string' ? record.id.trim() : '';
    if (!id) throw new Error('Saved permission ID is required');
    if (method === 'PATCH') {
      const permission = record?.permission;
      const pattern = record?.pattern;
      if (
        typeof permission !== 'string' ||
        !permission.trim() ||
        permission.length > 200 ||
        typeof pattern !== 'string' ||
        !pattern.trim() ||
        pattern.length > 2000
      )
        throw new Error('Every saved rule needs a permission name and pattern');
      return { kind: 'update', sessionID: sessionID || undefined, id, permission, pattern };
    }
    return sessionID ? { kind: 'remove', sessionID, id } : { kind: 'remove', id };
  }

  private parsePermissionRules(values: unknown, allowOverrides = false): PermissionRule[] {
    if (!Array.isArray(values) || values.length > 500) {
      throw new Error('Invalid permission configuration');
    }
    const rules: PermissionRule[] = [];
    const keys = new Set<string>();
    for (const value of values) {
      const record = asRecord(value);
      const permission = typeof record?.permission === 'string' ? record.permission.trim() : '';
      const pattern = typeof record?.pattern === 'string' ? record.pattern.trim() : '';
      const action = record?.action;
      if (
        !permission ||
        permission.length > 200 ||
        !pattern ||
        pattern.length > 2_000 ||
        (action !== 'allow' && action !== 'ask' && action !== 'deny')
      ) {
        throw new Error('Invalid permission rule');
      }
      const key = `${permission}\0${pattern}`;
      if (!allowOverrides && keys.has(key)) {
        throw new Error(`Duplicate permission rule: ${permission} / ${pattern}`);
      }
      keys.add(key);
      rules.push({ permission, pattern, action });
    }
    return rules;
  }

  private parseJudgePermissionRequest(
    method: string,
    path: string,
    body: unknown
  ): AutoApproveJudgeRequest | null {
    if (method !== 'POST' || path !== VARRO_API_ENDPOINTS.permissionJudge) return null;
    const payload = asRecord(body);
    const permission = asRecord(payload?.permission);
    if (!permission) throw new Error('Permission context is required');

    const rawModel = asRecord(payload?.model);
    const providerID = typeof rawModel?.providerID === 'string' ? rawModel.providerID.trim() : '';
    const modelID = typeof rawModel?.modelID === 'string' ? rawModel.modelID.trim() : '';
    const variant = typeof rawModel?.variant === 'string' ? rawModel.variant.trim() : '';
    const request: AutoApproveJudgeRequest = {
      permission,
      approvedReferences: parseApprovedPermissionReferences(payload?.approvedReferences),
    };
    if (providerID && modelID) {
      const model: AutoApproveJudgeRequest['model'] = { providerID, modelID };
      if (variant) model.variant = variant;
      request.model = model;
    }
    return request;
  }

  private parseJudgeModelRequest(method: string, path: string) {
    if (method !== 'GET') return null;
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== VARRO_API_ENDPOINTS.permissionJudgeModel) return null;

    const providerID = url.searchParams.get('providerID')?.trim() || '';
    const modelID = url.searchParams.get('modelID')?.trim() || '';
    const variant = url.searchParams.get('variant')?.trim() || '';
    let model: AutoApproveJudgeRequest['model'];
    if (providerID && modelID) {
      model = { providerID, modelID };
      if (variant) model.variant = variant;
    }
    return { model };
  }

  private parseRenameIfUntitledRequest(method: string, path: string) {
    if (method !== 'POST') return null;
    const match = new URL(path, 'http://localhost').pathname.match(
      /^\/varro\/session\/([^/?#]+)\/rename-if-untitled$/
    );
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }

  private async openPlanDocument(content: string) {
    const normalized = normalizePlanMarkdown(content);
    if (!normalized) {
      throw new Error('Plan content is empty');
    }

    const plansDir = getOpenCodePlansDirectory();
    const filename = getPlanFileName(normalized);
    const directoryUri = vscode.Uri.file(plansDir);
    const fileUri = vscode.Uri.file(`${plansDir}/${filename}`);

    await vscode.workspace.fs.createDirectory(directoryUri);

    try {
      await vscode.workspace.fs.stat(fileUri);
    } catch {
      await vscode.workspace.fs.writeFile(fileUri, new TextEncoder().encode(`${normalized}\n`));
    }

    await vscode.commands.executeCommand(
      'vscode.openWith',
      fileUri,
      'vscode.markdown.preview.editor'
    );
    return { path: fileUri.fsPath };
  }
}

/** Resolves with `fallback` once `stop` fires, even if the request does not react to its signal. */
async function readUntilStopped<T>(
  stop: AbortSignal,
  fallback: T,
  read: () => Promise<T>
): Promise<T> {
  if (stop.aborted) return fallback;
  let onStop = () => {};
  const stopped = new Promise<T>((resolve) => {
    onStop = () => resolve(fallback);
    stop.addEventListener('abort', onStop, { once: true });
  });
  try {
    return await Promise.race([read(), stopped]);
  } catch (error) {
    if (stop.aborted) return fallback;
    throw error;
  } finally {
    stop.removeEventListener('abort', onStop);
  }
}

function parseStepSession(value: unknown): StepSession | null {
  const info = asRecord(value);
  if (typeof info?.id !== 'string') return null;
  const session: StepSession = { id: info.id };
  const created = asRecord(info.time)?.created;
  const revertID = asRecord(info.revert)?.messageID;
  if (typeof created === 'number') session.createdAt = created;
  if (typeof revertID === 'string') session.revertID = revertID;
  return session;
}

function collectDescendantSessions(value: unknown, rootSessionID: string) {
  if (!Array.isArray(value)) return [];
  const childrenByParent = new Map<string, Array<{ id: string; tokens?: unknown }>>();
  for (const item of value) {
    const session = asRecord(item);
    const id = typeof session?.id === 'string' ? session.id : undefined;
    const parentID = typeof session?.parentID === 'string' ? session.parentID : undefined;
    if (!id || !parentID) continue;
    const children = childrenByParent.get(parentID);
    const child = { id, tokens: session?.tokens };
    if (children) children.push(child);
    else childrenByParent.set(parentID, [child]);
  }

  const result: Array<{ id: string; tokens?: unknown }> = [];
  const visited = new Set<string>([rootSessionID]);
  const pending = [...(childrenByParent.get(rootSessionID) || [])];
  while (pending.length > 0) {
    const session = pending.shift();
    if (!session || visited.has(session.id)) continue;
    visited.add(session.id);
    result.push(session);
    pending.push(...(childrenByParent.get(session.id) || []));
  }
  return result;
}

function parseDirectSessionID(path: string): string | null {
  const pathname = new URL(path, 'http://localhost').pathname;
  if (pathname === '/session/status') return null;
  const match = pathname.match(/^\/(?:varro\/)?session\/([^/]+)(?:\/|$)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function projectWorkspaceCatalogSession<T extends Record<string, unknown>>(session: T): T {
  const {
    permission: _permission,
    revert: _revert,
    metadata: _metadata,
    path: _path,
    ...catalogSession
  } = session;
  const projectedSession = catalogSession as Record<string, unknown>;
  const summary = asRecord(projectedSession.summary);
  if (summary) {
    const { diffs: _diffs, ...summaryWithoutDiffs } = summary;
    projectedSession.summary = summaryWithoutDiffs;
  }
  return catalogSession as T;
}

function projectWorkspaceCatalogStatus(value: unknown) {
  const status = asRecord(value);
  if (status?.type === 'idle' || status?.type === 'busy') return { type: status.type };
  if (status?.type !== 'retry') return value;
  return {
    type: 'retry',
    attempt: status.attempt,
    next: status.next,
    message: 'Session is retrying',
  };
}

function isNotFoundError(error: unknown) {
  return error instanceof Error && /^404\b/.test(error.message);
}

function getExplicitWorkspaceDirectory(path: string): string | null {
  const url = new URL(path, 'http://localhost');
  if (!url.searchParams.has('directory')) return null;
  return url.searchParams.get('directory')?.trim() || null;
}

function setExplicitWorkspaceDirectory(path: string, workspaceDirectory: string): string {
  const url = new URL(path, 'http://localhost');
  url.searchParams.set('directory', workspaceDirectory);
  return `${url.pathname}${url.search}`;
}

function parseDecisionProviderRequest(value: unknown): DecisionProviderRequest {
  const body = asRecord(value);
  if (body?.action === 'native') {
    if (typeof body.model !== 'string' || body.model.length > 500)
      throw new Error('Invalid decision model');
    return { action: 'native', model: body.model };
  }
  if (body?.action === 'connect' || body?.action === 'disconnect') return { action: body.action };
  if (body?.action !== 'update') throw new Error('Unsupported decision provider request');
  const request: DecisionProviderRequest = { action: 'update' };
  if (typeof body.autoApprove === 'boolean') request.autoApprove = body.autoApprove;
  return request;
}

function parseApprovedPermissionReferences(value: unknown): AutoApproveJudgeReference[] {
  if (!Array.isArray(value)) return [];
  const references: AutoApproveJudgeReference[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const type = typeof record.type === 'string' ? record.type.trim() : '';
    const title = typeof record.title === 'string' ? record.title.trim() : '';
    const response =
      record.response === 'always'
        ? 'always'
        : record.response === 'once'
          ? 'once'
          : record.response === 'reject'
            ? 'reject'
            : null;
    if (!type || !title || !response) continue;
    const patternValue = record.pattern;
    const pattern = Array.isArray(patternValue)
      ? patternValue.filter((entry): entry is string => typeof entry === 'string')
      : typeof patternValue === 'string'
        ? patternValue
        : undefined;
    const metadata = asRecord(record.metadata);
    const reference: AutoApproveJudgeReference = {
      type,
      title,
      response,
    };
    if (pattern !== undefined) reference.pattern = pattern;
    if (metadata) reference.metadata = metadata;
    // Only the user's own rejection carries feedback; it is bounded before it reaches a reviewer.
    const feedback =
      response === 'reject' && typeof record.feedback === 'string' ? record.feedback.trim() : '';
    if (feedback)
      reference.feedback = feedback.slice(0, AUTO_APPROVE_REFERENCE_FEEDBACK_MAX_LENGTH);
    references.push(reference);
  }
  return references.slice(-20);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  map: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(items.length, Math.max(1, concurrency)) },
    async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= items.length) return;
        results[index] = await map(items[index]!);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

function isDirectoryInWorkspace(
  directory: unknown,
  workspacePath: string | null | undefined
): boolean {
  if (!normalizeWorkspaceIdentity(workspacePath)) return true;
  return isSameWorkspacePath(typeof directory === 'string' ? directory : undefined, workspacePath);
}

function getSessionActivityTime(session: Record<string, unknown>): number {
  const time = asRecord(session.time);
  return typeof time?.updated === 'number'
    ? time.updated
    : typeof time?.created === 'number'
      ? time.created
      : 0;
}

function isKnownPreAdmissionPromptFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /^4\d{2}(?:\s|$)/.test(message) ||
    message.includes('OpenCode server is not accepting requests while stopping')
  );
}

function isPermissionAutomationRequest(method: string, path: string): boolean {
  if (method !== 'POST') return false;
  const pathname = new URL(path, 'http://localhost').pathname;
  return (
    pathname === VARRO_API_ENDPOINTS.permissionJudge ||
    /^\/permission\/[^/]+\/reply$/.test(pathname)
  );
}

function parseAttentionReplyRequestID(method: string, path: string): string | null {
  if (method !== 'POST') return null;
  const match = new URL(path, 'http://localhost').pathname.match(
    /^\/(?:permission\/([^/]+)\/reply|question\/([^/]+)\/(?:reply|reject))$/
  );
  const requestID = match?.[1] ?? match?.[2];
  return requestID ? decodeURIComponent(requestID) : null;
}

/** Clipboard text can arrive with CRLF on one side and LF on the other. */
function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}
