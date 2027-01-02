/* oxlint-disable anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- REST payloads are untrusted and validated against endpoint contracts before use. */
import type {
  OpenCodeServerMemoryPermission,
  PermissionRule,
  Session,
} from '../../shared/opencode-types';
import type {
  OpenCodeModelRouting,
  PermissionMode,
  ServerStatus,
  SessionLookup,
  SessionHistoryScope,
  WebviewMessage,
} from '../../shared/protocol';
import type { AutoApproveJudge } from '../auto-approve-judge';
import type { EditorMcp } from '../editor-mcp';
import type { DecisionProviders } from '../decision-providers';
import type { DictationPolishService } from '../dictation-polish-service';
import type { ShellTitleService } from '../shell-title-service';
import type { HiddenSessionManager } from '../hidden-session-manager';
import type { ContextProvider } from '../context-provider';
import type { LocalSessionSummaryData } from '../local-session-summary';
import { type SessionStepRecord } from '../session-step-files';
import type { ProviderLimitService } from '../provider-limits/service';
import type { PinnedSessionManager } from '../pinned-session-manager';
import type { ContinuationPool } from '../continuation-pool';
import type { TodoSessionManager } from '../todo-session-manager';
import type { OpenCodeServer } from '../server';
import type { SessionStateManager } from '../session-state-manager';
import type { SessionSend } from '../v1-session-rules';
import type { SessionTitleFallback } from '../session-title-fallback';
import type { SessionTrashManager } from '../session-trash-manager';
import type { WorkspaceSessionStatusCoordinator } from '../workspace-session-status-coordinator';
import type { PromptAdmissions } from '../prompt-admissions';
import type { Persistence } from '../../shared/persistence';
import type { InternalHelperCleanupCoordinator } from './helper-cleanup';

export type ApiRequestPayload = Extract<WebviewMessage, { type: 'api/request' }>['payload'];

export type ApiCancelPayload = Extract<WebviewMessage, { type: 'api/cancel' }>['payload'];

type ApiResponsePayload = { id: number; data?: unknown; error?: string };

export type RecycleBinRequest =
  | { kind: 'list' }
  /** Permanent deletions name the entries the user saw, by the time each was moved to the bin. */
  | { kind: 'empty'; deletedAt: ReadonlyMap<string, number> }
  | { kind: 'restore'; rootID: string }
  | { kind: 'delete'; rootID: string; deletedAt: number };

export type PermanentDeleteRequest = { sessionID: string };

export type OpenCodePermissionConfigRequest =
  | { kind: 'get'; scope: 'project' | 'global' }
  | { kind: 'update'; rules: PermissionRule[]; scope: 'project' | 'global' };

export type SessionPermissionRulesRequest =
  | { kind: 'get'; sessionID: string }
  | {
      kind: 'update';
      sessionID: string;
      rules: PermissionRule[];
      /** The selected agent's rules, which V1 needs again when a session rule is removed. */
      defaultPermission?: PermissionRule[];
    };

export type ServerMemoryPermissionRequest =
  | { kind: 'list'; sessionID?: string }
  | { kind: 'remove'; sessionID?: string; id: string }
  | { kind: 'update'; sessionID?: string; id: string; permission: string; pattern: string };

export type SessionHistoryScopeRequest = {
  directory: string;
  scope?: SessionHistoryScope;
  options?: boolean;
  older?: boolean;
};

export interface RestProxyCallbacks {
  editorMcp?: Pick<EditorMcp, 'inventory' | 'prepare'>;
  openContextInspector?(sessionID: string, directory: string): void;
  legacyFollowupPersistence?: Persistence;
  restoreStreamingText?(
    info: Record<string, unknown>,
    parts: Record<string, unknown>[]
  ): Record<string, unknown>[];
  server: Pick<
    OpenCodeServer,
    'apiVersion' | 'getWorkspaceCwd' | 'request' | 'sessionListRevision'
  > &
    Partial<
      Pick<
        OpenCodeServer,
        | 'isAttachOnly'
        | 'url'
        | 'editorDirectory'
        | 'workspaceDirectory'
        | 'savedDirectories'
        | 'learnLoadedDirectories'
      >
    >;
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
    | 'hiddenSessionIds'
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
  continuations: Pick<
    ContinuationPool,
    | 'reserveRetry'
    | 'claimRetry'
    | 'retryAt'
    | 'isClaimed'
    | 'mayContinue'
    | 'mayStart'
    | 'stopSince'
  >;
  hiddenSessions: Pick<
    HiddenSessionManager,
    | 'hiddenSessionIds'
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
  dictationPolish: Pick<DictationPolishService, 'polish'>;
  shellTitles: Pick<ShellTitleService, 'generate'>;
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
  /** The view listed only its folders, and can now read its saved history mode. */
  sessionHistoryRestored?(): void;
  getWorkspacePath?(): string | null | undefined;
  resolvePendingAttentionRequest?(
    requestID: string
  ): { sessionID: string; directory?: string } | undefined;
  shouldAbortSessionBeforeRecycle?(sessionID: string): boolean;
  ensureServerStarted(): Promise<string | undefined>;
  workspaceSessionStatusCoordinator?: WorkspaceSessionStatusCoordinator;
  promptAdmissions?: PromptAdmissions;
  internalHelperCleanupCoordinator?: InternalHelperCleanupCoordinator;
  confirmPromptAdmission(workspacePath: string): Promise<boolean>;
  onPromptRequested?(sessionId: string): void;
  /** OpenCode accepted a prompt that a person requested at `requestedAt`. */
  onPromptAdmitted?(sessionId: string, messageId: string | undefined, requestedAt: number): void;
  /** Runs before the interrupt, and must not hold it up. `hold` marks a Stop by a person. */
  onStopRequested?(sessionId: string, hold: boolean): Promise<void>;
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
  /** Keep newly created roots identifiable until the fork's workspace metadata is saved. */
  trackSessionCreation?(request: Promise<unknown>): () => void;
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
  /** Returns true when a V1 approval was added to the session, because the server's would override a denial. */
  limitV1ApprovalToSession?(
    sessionID: string,
    permission: string,
    patterns: string[],
    directory?: string
  ): Promise<boolean>;
  /** Waits until the V1 rules of a session are complete. Rejects when no message may be sent. */
  /** Resolves to true if the message had to wait and needs a new ID. */
  settleSessionRules?(sessionID: string, directory?: string, send?: SessionSend): Promise<boolean>;
  updatePermissionRulesForSession?(
    sessionID: string,
    rules: PermissionRule[],
    directory?: string,
    agentRules?: PermissionRule[]
  ): Promise<PermissionRule[]>;
  activateSession(
    sessionID: string,
    directory: string,
    catalogRoot: string,
    signal?: AbortSignal
  ): Promise<unknown>;
  openReferencedSession?(session: SessionLookup & { reveal?: boolean }): Promise<void>;
  showWorktreeFiles(directory: string): Promise<void>;
  showWorktreeChanges(directory: string): Promise<void>;
  closeWorktreeFiles(directory: string): Promise<void>;
  sessionTransferred?(
    sessionID: string,
    directory: string,
    originDirectory?: string
  ): Promise<void>;
  getTransferredSessions?(
    roots: readonly string[],
    options?: { includeHidden?: boolean }
  ): Session[];
  hiddenTransferIds?(root: string): Set<string>;
  hideTransferredSession?(sessionID: string, roots: readonly string[]): Promise<boolean>;
}
