import type { OpenCodeInstallMethod } from './opencode-install';
import type {
  ConnectionNoticeKind,
  ConnectionNotices,
  ConnectionReport,
} from './connection-notices';
import type { DroppedContentDirectory } from './dropped-content-policy';
import type { ExtensionContext } from './extension-context';
import type { FileReference } from './file-reference';
import type { ContextBreakdownSegment } from './context-breakdown';
import type { NativePdfAttachment } from './native-pdf';
import type { LearnedPromptCacheLifetimes } from './prompt-cache-lifetime';
import type { ServerEventPropertiesByName, WorkspaceStatusEntry } from './opencode-types';
import type { ExtensionConfigSnapshot, WebviewConfigUpdatePayload } from './provider-limit-config';
import type { RemoteImageMode } from './remote-images';
import type { RalphConfig, RalphRun, RalphSelectedModel } from './ralph';
import { asRecord, isNumber, isString } from './type-utils';
import type { UnknownRecord } from './type-utils';
export type {
  NativeForm,
  NativeFormField,
  NativeFormValue,
  NativeFormAnswer,
  NativeFormReply,
  QuestionAnswer,
} from './native-form';

export interface WorkspaceFolderContext {
  name: string;
  path: string;
}

/** Workspace metadata for empty chats. Never attach it to the user's messages. */
export interface StarterContext {
  path: string;
  watchId?: number;
  fileStatus?: 'changed' | 'conflict';
  discovery?: boolean;
  empty: boolean;
  manifests?: string[];
  branch: string | null;
  defaultBranch: string | null;
  changed: boolean;
  changeKind?: 'conflicts' | 'staged' | 'mixed';
}

export interface EditorTextContext {
  kind: 'selection' | 'dirty-buffer';
  path: string | null;
  relativePath: string;
  language: string;
  range: ContextLineRange;
  text: string;
  truncated: boolean;
}

export interface EditorDiagnostic {
  path: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  line: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  source?: string;
  code?: string | number;
  intersectsSelection?: boolean;
  relatedInformation?: Array<{ path: string; line: number; column: number; message: string }>;
}

export interface WorkspaceProblemsSnapshot {
  diagnostics: EditorDiagnostic[];
  total: number;
}

export interface InlineProblemAttachment {
  id: string;
  diagnostic: EditorDiagnostic;
  /** All-selection snapshot; diagnostic remains a representative entry. */
  group?: EditorDiagnostic[];
}

/** A detached snapshot of a loaded database grid. Values use strings to preserve SQL precision. */
export interface DatabaseContext {
  name: string;
  dataSource: string | null;
  dialect: string | null;
  filter: string;
  columns: Array<{ name: string; type: string }>;
  rows: Array<Array<string | null>>;
  selectedRowCount: number;
  scope: 'table' | 'selected-rows' | 'ddl';
  ddl?: string;
  pendingChanges: boolean;
  cellEditing: boolean;
  pageStart: number;
  truncated: boolean;
}

export interface EditorContext {
  workspacePath: string | null;
  workspaceDirectory?: string | null;
  workspaceFolders?: WorkspaceFolderContext[];
  activeWorkspacePath?: string | null;
  activeFile: {
    path: string;
    relativePath: string;
    language: string;
  } | null;
  selection: {
    startLine: number;
    endLine: number;
  } | null;
  editorText?: EditorTextContext | null;
  databaseContext?: DatabaseContext | null;
  extensionContexts?: ExtensionContext[];
  diagnostics: EditorDiagnostic[];
  diagnosticsTotal?: number;
  diagnosticCounts?: { errors: number; warnings: number };
}

export interface ContextLineRange {
  startLine: number;
  endLine: number;
}

export interface DroppedFile {
  path: string;
  relativePath: string;
  type: 'file' | 'directory';
  lineRanges?: ContextLineRange[];
  attachmentSequence?: number;
  database?: DatabaseAttachment;
  pastedText?: string;
}

/** Display metadata for a durable database snapshot attachment. */
export interface DatabaseAttachment extends Pick<
  DatabaseContext,
  | 'name'
  | 'dataSource'
  | 'scope'
  | 'selectedRowCount'
  | 'truncated'
  | 'pendingChanges'
  | 'cellEditing'
> {
  rowCount: number;
}

export interface DatabaseTableReference {
  id: string;
  name: string;
  dataSource: string;
}

export interface TerminalSelection {
  text: string;
  terminalName: string;
}

export interface WorkspaceFilePick {
  path: string;
  workspaceDirectory: string | null;
}

export type PermissionMode = 'default' | 'auto' | 'full';

/** An omitted request is not resolved when its session's directory could not be queried. */
export type PendingAttentionSnapshot<T> = T[] | { items: T[]; unavailableSessionIDs: string[] };

export type SessionWorkspaceScope = 'workspace' | 'folder';
export interface SessionWorkspaceTarget {
  scope: SessionWorkspaceScope;
  directory: string | null;
}
export const VARRO_SESSION_METADATA_VERSION = 1;

export const MAX_PERSISTED_SESSION_ID_LENGTH = 512;

export function isSafePersistedSessionId<T>(value: T): value is T & string {
  return (
    isString(value) &&
    value.length > 0 &&
    value.length <= MAX_PERSISTED_SESSION_ID_LENGTH &&
    ![...value].some((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f);
    }) &&
    value !== '__proto__' &&
    value !== 'constructor' &&
    value !== 'prototype'
  );
}

export type ChatModelSelection = {
  providerID: string;
  modelID: string;
  variant?: string;
};

export function isPermissionMode<T>(value: T): value is T & PermissionMode {
  return value === 'default' || value === 'auto' || value === 'full';
}

export function isSessionHistoryScope<T>(value: T): value is T & SessionHistoryScope {
  return value === 'directory' || value === 'descendants' || value === 'project';
}

export function isSessionWorkspaceScope<T>(value: T): value is T & SessionWorkspaceScope {
  return value === 'workspace' || value === 'folder';
}

export function getSessionWorkspaceScopeFromMetadata<T>(metadata: T): SessionWorkspaceScope | null {
  const scope = asRecord(asRecord(metadata)?.varro)?.workspaceScope;
  return isSessionWorkspaceScope(scope) ? scope : null;
}

export function createSessionWorkspaceMetadata(scope: SessionWorkspaceScope) {
  return {
    varro: {
      workspaceScope: scope,
      schemaVersion: VARRO_SESSION_METADATA_VERSION,
    },
  };
}

export type AutoApproveJudgeDecision = 'allow' | 'reject' | 'ask';
export const AUTO_APPROVE_JUDGE_TIMEOUT_MS = 20_000;

/** Longest rejection feedback a permission reviewer receives with a rejected decision. */
export const AUTO_APPROVE_REFERENCE_FEEDBACK_MAX_LENGTH = 500;

/** A user's answer to an earlier permission request, recorded by Varro, never by a tool call. */
export type AutoApproveJudgeReference = {
  type: string;
  title: string;
  response: 'once' | 'always' | 'reject';
  pattern?: string | string[];
  metadata?: UnknownRecord;
  /** The user's instructions given with a rejection; only rejected references carry it. */
  feedback?: string;
};

export type AutoApproveJudgeRequest = {
  editorOnly?: boolean;
  permission: UnknownRecord;
  model?: { providerID: string; modelID: string; variant?: string };
  approvedReferences?: AutoApproveJudgeReference[];
};

export type AutoApproveJudgeResponse = {
  decision: AutoApproveJudgeDecision;
  reason?: string;
  actionSummary?: string;
  /** Model that reached the verdict; absent for local rules. */
  reviewerModel?: { providerID: string; modelID: string };
};

/** Provider ID reported for decisions made by TypeSafe's Jev instead of an OpenCode model. */
export const JEV_DECISION_PROVIDER_ID = 'typesafe';

export type DecisionProviderStatus = {
  native?: {
    visible?: boolean;
    supported: boolean;
    model: { providerID: string; modelID: string } | null;
    models: Array<{ providerID: string; modelID: string; name: string }>;
    error?: string;
  };
  jev: {
    connected: boolean;
    credentialSource: 'secret' | 'environment' | null;
    model: string;
    autoApprove: boolean;
  };
};

export type DecisionProviderRequest =
  | { action: 'native'; model: string }
  | { action: 'connect' }
  | { action: 'disconnect' }
  | { action: 'update'; autoApprove?: boolean };

export type AutoApproveActivityStatus =
  | 'reviewing'
  | 'auto-approved'
  | 'approval-required'
  | 'auto-review-failed'
  | 'manually-approved'
  | 'manually-rejected';

export type AutoApproveActivity = {
  permissionId: string;
  status: AutoApproveActivityStatus;
  title: string;
  detail?: string;
  /** Display name of the model that reviewed the request. */
  reviewer?: string;
  createdAt: number;
};

export type SessionTitleFallbackResponse = {
  id: string;
  title: string;
} | null;

export type SessionTokenUsage = {
  cost?: number;
  total: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type SessionTokenBreakdown = {
  session: SessionTokenUsage;
  subagents: SessionTokenUsage;
  subagentCount: number;
};

export type SessionModelRoute = {
  providerID: string;
  modelID: string;
};

export type SessionLocation = {
  directory: string;
  isGitWorktree: boolean;
  projectDirectory?: string;
};

export type SessionLookup = {
  id: string;
  title: string;
  directory: string;
  external: boolean;
};

export const SESSION_SUMMARY_LIMIT_COOLDOWN_MS = 5 * 60_000;

export type SessionDiffSummary = {
  files: number;
  filesTruncated?: boolean;
  historyStatsUnavailable?: boolean;
  /** A size limit prevented a full read. Subagent totals include available usage snapshots. */
  historyLimit?: 'session' | 'subagent';
  additions: number;
  deletions: number;
  tokens: number;
  model?: { providerID: string; modelID: string; variant?: string };
  /** Distinct models with recorded usage in the session and its nested sessions. */
  models?: SessionModelRoute[];
  tokenBreakdown?: SessionTokenBreakdown;
  nestedContextBreakdown?: ContextBreakdownSegment[];
  durationMs: number;
  activeStartedAt: number | null;
};

export type SessionStepFile = {
  /** Absolute path with forward slashes. */
  path: string;
  /**
   * Net change between the first and last snapshots that captured this file. Absent when they are
   * unreadable or do not span every recorded change; the path is then all that is known.
   */
  status?: 'added' | 'edited' | 'removed';
  additions?: number;
  deletions?: number;
  /**
   * Without `status`: when the session's own steps that recorded this file started, as message
   * times. Absent when a subagent also recorded it or history is missing, so the session's own edits
   * are not known to be the whole change.
   */
  ownSteps?: number[];
};

/** Consecutive steps of the session's own history that each recorded their changed files. */
export type SessionStepCoverage = {
  /** Start of the first step and completion of the last, as message times. */
  from: number;
  through: number;
  /** The session's folder during these steps: the captured scope, and the base of relative paths. */
  directory: string;
};

/** One run of the session's own messages in the same folder, as message times. */
export type SessionStepPlacement = {
  from: number;
  through: number;
  /** Absent when the folder is unknown. */
  directory?: string;
};

/** The snapshots between which a file's net change was compared, as message times. */
export type SessionStepComparison = { path: string; from: number; through: number };

/**
 * Files changed by the recorded steps of a session and its subagents. Steps behind a staged rewind,
 * and subagents they started, are left out.
 */
export type SessionStepFiles = {
  /**
   * The session has subagents or ran shell commands, whose edits have no file-edit tool call.
   * Also true, with no files and `truncated`, when unread history could contain such work.
   */
  applies: boolean;
  files: SessionStepFile[];
  /**
   * The session's own edits that `files` already accounts for, or that left no lasting change.
   * An edit is covered only when one range contains its whole message and its resolved path is
   * inside that range's `directory` or `scratch`. Absent when no net change could be read.
   */
  covered?: {
    /** Latest end of `ranges`. Earlier edits can still be outside every range. */
    through: number;
    /** Every range's directory, then `scratch`. */
    directories: string[];
    /** Oldest first. A step without a complete recording separates two ranges. */
    ranges: SessionStepCoverage[];
    /** Temporary folders, which never belong to the checkout. */
    scratch: string[];
  };
  /**
   * Files whose comparison also spans own steps outside `covered.ranges`, including files without a
   * net change. An own edit of the file is already counted when its message is inside `from` and
   * `through`. When the message only overlaps them, whether it is counted is unknown.
   */
  compared?: SessionStepComparison[];
  /**
   * Where the session's own messages ran, oldest first, whether or not snapshots exist. Present only
   * when the session has moved, also when `applies` is false.
   */
  placements?: SessionStepPlacement[];
  /** Some history, subagents or files are missing from `files`. */
  truncated?: boolean;
};

/** Recorded usage of native assistant steps, not a provider bill. */
export type SessionUsageTotals = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** Records whose usage was counted. */
  steps: number;
  /** Settled records without recorded usage. Their usage is unknown, not zero. */
  missing: number;
  /** Records that have not settled yet. */
  active: number;
};

/**
 * Child usage from one group of delivered user prompts until the next delivered group.
 * Prompts delivered before the same model step share the whole interval.
 */
export type SessionFollowupUsageInterval = {
  promptIDs: string[];
  usage: SessionUsageTotals;
  /** A later delivered prompt closed this interval, so later work cannot change it. */
  final: boolean;
  /** Earlier prompts outside the bounded history read may share this interval's first step. */
  boundaryUnknown?: boolean;
};

export type SessionFollowupUsage = {
  /** False when the server cannot report native child prompt usage. */
  supported: boolean;
  /** True when the history read reached the start of the session. */
  complete: boolean;
  intervals: SessionFollowupUsageInterval[];
  /** Admitted prompts that have not been delivered to the child yet. */
  pendingPromptIDs: string[];
};

export type ProviderLimitUnit = 'requests' | 'tokens' | 'messages' | 'credits' | 'usd' | 'unknown';

export type ProviderLimitWindow = {
  id: string;
  label: string;
  unit: ProviderLimitUnit;
  remaining: number;
  limit: number | null;
  resetAt: number | null;
  percent?: number | null;
};

export type ProviderLimitResetCredit = {
  title: string;
  expiresAt: number | null;
};

export type ProviderLimitResetCredits = {
  availableCount: number;
  credits: ProviderLimitResetCredit[] | null;
  /** Time of the last successful reset-credit request, not the latest quota refresh. */
  checkedAt?: number;
  stale?: boolean;
};

export type ProviderLimitStatus =
  | {
      providerID: string;
      modelID?: string | null;
      status: 'available';
      source: 'opencode' | 'provider';
      checkedAt: number;
      /** Earliest next provider poll; UI polling may run later. */
      retryAt?: number;
      /** Retained quota data, bounded from the original checkedAt timestamp. */
      stale?: boolean;
      windows: ProviderLimitWindow[];
      planName?: string;
      creditBalance?: number;
      note?: string;
      usageLimitResets?: ProviderLimitResetCredits;
      /** A failed reset-credit request must not be mistaken for confirmed zero credits. */
      usageLimitResetsUnavailable?: boolean;
    }
  | {
      providerID: string;
      modelID?: string | null;
      status: 'unsupported' | 'error';
      source: 'opencode' | 'provider';
      checkedAt: number;
      retryAt?: number;
      failureKind?: 'authentication';
      note: string;
      codexLoginRequired?: { connectionID: string };
    };

export type ProviderLimitUpdate = {
  directory: string | null;
  status: ProviderLimitStatus;
};

export type McpStatus = {
  editorBridge?: boolean;
  status: 'connected' | 'disabled' | 'failed' | 'needs_auth' | 'needs_client_registration';
  error?: string;
};

export type LspStatus = {
  id: string;
  name: string;
  root: string;
  status: 'connected' | 'error';
};

/**
 * Why a startup failure happened, in a form the webview can branch on.
 *
 * `message` stays the human-readable summary and remains the only required
 * field: `detail` is optional so older payloads (and the e2e harness scenarios
 * that predate it) keep rendering through the generic states.
 */
export type ServerErrorKind =
  | 'cli-missing'
  | 'cli-path-invalid'
  | 'update-required'
  | 'update-blocked'
  | 'update-failed'
  /** A running OpenCode process stopped. */
  | 'server-crashed'
  /** A launched OpenCode process exited or never became ready. */
  | 'server-not-starting'
  /** A registered OpenCode process is alive but does not answer. */
  | 'server-unresponsive'
  | 'generic';

export type ServerErrorBlockedBy =
  | 'active-sessions'
  | 'auto-update-disabled'
  | 'auto-start-disabled'
  | 'foreign-owner'
  | 'verify-failed';

export type SetupAction = 'choose' | 'automatic' | 'detect' | 'check' | 'show-terminal';

export type ServerErrorDetail = {
  kind: ServerErrorKind;
  installHost?: {
    platform: string;
    arch: string;
    remote?: string;
    distribution?: string;
    hasNpm: boolean;
    attachOnly: boolean;
  };
  installMethod?: OpenCodeInstallMethod;
  /** Command that repairs this specific install; never `opencode upgrade` after a failure. */
  suggestedCommand?: string;
  blockedBy?: ServerErrorBlockedBy;
  /** Settings id to deep-link, e.g. `varro.server.autoUpdate`. */
  settingId?: string;
  configuredCommand?: string;
  searchedPaths?: string[];
  observed?: string;
  required?: string;
  cause?: string;
  /** Varro keeps trying to restart OpenCode while this error is shown. */
  retrying?: boolean;
};

export type SchedulesSummary = { count: number; running: number };

export type QuotaContinuation = {
  sessionId: string;
  messageId: string;
  directory: string;
  resetAt: number;
  model: ChatModelSelection;
  agent: string;
};

export type QuotaContinuationUpdate =
  | QuotaContinuation
  | { sessionId: string; messageId: string; resetAt: null };

/** What the retry budget shared by all Varro hosts allows after one failure. */
export type RetryReservation =
  /** `messageId` is the failed message, which the claim must name again. */
  | { state: 'scheduled'; messageId: string; attempt: number; at: number }
  /** Another view or host continues this chat. */
  | { state: 'claimed' }
  | { state: 'exhausted' }
  | { state: 'stopped' };

export type ServerStatus =
  | {
      state: 'starting';
      /** Another Varro window holds the launch claim. */
      waitingForWindow?: boolean;
    }
  | { state: 'running'; url: string; apiVersion?: 1 | 2; eventStream?: 'healthy' | 'degraded' }
  | { state: 'stopped' }
  | { state: 'error'; message: string; detail?: ServerErrorDetail };

export type RestartBlockedDirectory = {
  directory: string | null;
  sessionCount: number;
};

export type RestartBlockedState = {
  totalSessionCount: number;
  directories: RestartBlockedDirectory[];
  checkId?: number;
};

export type RecycleBinSession = {
  id: string;
  projectID: string;
  directory: string;
  workspaceScope?: SessionWorkspaceScope;
  parentID?: string;
  summary?: {
    additions: number;
    deletions: number;
    files: number;
  };
  title: string;
  version: string;
  time: { created: number; updated: number; compacting?: number };
};

export type RecycleBinEntry = {
  rootID: string;
  deletedAt: number;
  expiresAt: number;
  root: RecycleBinSession;
  sessions: RecycleBinSession[];
};

export type WorkspaceStatusEventSummary = {
  latest?: {
    type: 'workspace.ready' | 'workspace.failed';
    message: string;
  };
  entries: WorkspaceStatusEntry[];
};

/**
 * `/varro/*` is Varro's extension-host API namespace on the shared `api/request`
 * transport. These paths are resolved locally by the extension and are never
 * forwarded to the OpenCode server.
 */
export const VARRO_API_NAMESPACE = '/varro' as const;

/** The host reports this when the server's config files are out of reach, so retrying cannot help. */
export const CONFIG_FILES_UNAVAILABLE_MESSAGE =
  'File-based OpenCode configuration is not supported in attach-only mode. Edit model, provider, and project permission settings on the server host or inside the container. Session permissions remain available through the API.';

export const VARRO_API_ENDPOINTS = {
  localImage: `${VARRO_API_NAMESPACE}/local-image`,
  remoteImage: `${VARRO_API_NAMESPACE}/remote-image`,
  promptCompletion: `${VARRO_API_NAMESPACE}/prompt-completion`,
  promptCompletionModels: `${VARRO_API_NAMESPACE}/prompt-completion/models`,
  promptCompletionTest: `${VARRO_API_NAMESPACE}/prompt-completion/test`,
  dictationPolish: `${VARRO_API_NAMESPACE}/dictation-polish`,
  shellTitle: `${VARRO_API_NAMESPACE}/shell-title`,
  modelPricing: `${VARRO_API_NAMESPACE}/model-pricing`,
  startupDiagnostics: `${VARRO_API_NAMESPACE}/startup-diagnostics`,
  providerLimit: `${VARRO_API_NAMESPACE}/provider-limit`,
  planOpen: `${VARRO_API_NAMESPACE}/plan/open`,
  openCodeConfig: `${VARRO_API_NAMESPACE}/opencode-config`,
  openCodeConfigModelRouting: `${VARRO_API_NAMESPACE}/opencode-config/model-routing`,
  openCodeConfigDisableProvider: `${VARRO_API_NAMESPACE}/opencode-config/disable-provider`,
  openCodeConfigPermissions: `${VARRO_API_NAMESPACE}/opencode-config/permissions`,
  mcpDefaults: `${VARRO_API_NAMESPACE}/mcp-defaults`,
  mcpConfig: `${VARRO_API_NAMESPACE}/mcp-config`,
  mcpConfigOpen: `${VARRO_API_NAMESPACE}/mcp-config/open`,
  skill: `${VARRO_API_NAMESPACE}/skill`,
  session: `${VARRO_API_NAMESPACE}/session`,
  sessionTrash: `${VARRO_API_NAMESPACE}/session-trash`,
  sessionHistoryScope: `${VARRO_API_NAMESPACE}/session-history-scope`,
  sessionHistoryFolderOnly: `${VARRO_API_NAMESPACE}/session-history-folder-only`,
  sessionTransferHide: `${VARRO_API_NAMESPACE}/session-transfer/hide`,
  workspaceFile: `${VARRO_API_NAMESPACE}/workspace-file`,
  workspaceFilePick: `${VARRO_API_NAMESPACE}/workspace-file/pick`,
  workspaceProblems: `${VARRO_API_NAMESPACE}/workspace-problems`,
  workspacePathResolve: `${VARRO_API_NAMESPACE}/workspace-path/resolve`,
  citationPaths: `${VARRO_API_NAMESPACE}/citation-paths`,
  citationSymbols: `${VARRO_API_NAMESPACE}/citation-symbols`,
  copiedSelectionMatch: `${VARRO_API_NAMESPACE}/copied-selection/match`,
  permissionJudge: `${VARRO_API_NAMESPACE}/permission/judge`,
  permissionJudgeModel: `${VARRO_API_NAMESPACE}/permission/judge/model`,
  permissionSessionAllow: `${VARRO_API_NAMESPACE}/permission/session-allow`,
  permissionSessionRules: `${VARRO_API_NAMESPACE}/permission/session-rules`,
  permissionServerMemory: `${VARRO_API_NAMESPACE}/permission/server-memory`,
  permissionProjectAllow: `${VARRO_API_NAMESPACE}/permission/project-allow`,
  permissionGlobalAllow: `${VARRO_API_NAMESPACE}/permission/global-allow`,
  openCodeGlobalPermissions: `${VARRO_API_NAMESPACE}/opencode-config/global-permissions`,
  decisionProviders: `${VARRO_API_NAMESPACE}/decision-providers`,
} as const;

export interface McpDefaults {
  global: Record<string, boolean>;
  project: Record<string, boolean>;
  effective: Record<string, boolean>;
  editable: boolean;
  oauthServers?: string[];
}

export interface ModelPricing {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export type VarroSessionEndpointAction =
  | 'location'
  | 'worktree'
  | 'terminal'
  | 'files'
  | 'changes'
  | 'reference'
  | 'activate'
  | 'delete'
  | 'diff-summary'
  | 'followup-usage'
  | 'step-files'
  | 'permission-mode'
  | 'pin'
  | 'reorder-pin'
  | 'todo'
  | 'retry'
  | 'rename-if-untitled';

export function buildVarroSessionEndpoint(
  sessionID: string,
  action: VarroSessionEndpointAction
): string {
  return `${VARRO_API_ENDPOINTS.session}/${encodeURIComponent(sessionID)}/${action}`;
}

export type {
  OpenCodeModelRoute,
  OpenCodeModelRouting,
  OpenCodePermissionConfig,
  OpenCodeGlobalPermissionConfig,
  OpenCodePermissionConfigSource,
  OpenCodeServerMemoryPermission,
  OpenCodeServerMemoryPermissions,
} from './opencode-types';

export const SERVER_EVENT_NAMES = [
  'server.connected',
  'server.heartbeat',
  'server.instance.disposed',
  'global.disposed',
  'catalog.updated',
  'models-dev.refreshed',
  'installation.updated',
  'installation.update-available',
  'integration.updated',
  'integration.connection.updated',
  'file.edited',
  'file.watcher.updated',
  'reference.updated',
  'plugin.added',
  'project.directories.updated',
  'project.updated',
  'session.created',
  'session.updated',
  'session.archived',
  'session.unarchived',
  'session.deleted',
  'session.status',
  'session.goal.updated',
  'session.error',
  'session.idle',
  'session.compacted',
  'session.diff',
  'message.updated',
  'message.part.updated',
  'message.part.delta',
  'message.part.removed',
  'message.removed',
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
  'todo.updated',
  'command.executed',
  'lsp.client.diagnostics',
  'lsp.updated',
  'vcs.branch.updated',
  'mcp.tools.changed',
  'mcp.browser.open.failed',
  'pty.created',
  'pty.updated',
  'pty.exited',
  'pty.deleted',
  'tui.prompt.append',
  'tui.command.execute',
  'tui.toast.show',
  'tui.session.select',
  'workspace.ready',
  'workspace.failed',
  'workspace.status',
  'worktree.ready',
  'worktree.failed',
  'worktree.updated',
  'session.next.agent.switched',
  'session.next.model.switched',
  'session.next.moved',
  'session.next.prompted',
  'session.next.prompt.admitted',
  'session.next.inbox.updated',
  'session.next.context.updated',
  'session.next.synthetic',
  'session.next.shell.started',
  'session.next.shell.ended',
  'session.next.step.started',
  'session.next.step.ended',
  'session.next.step.failed',
  'session.next.text.started',
  'session.next.text.delta',
  'session.next.text.ended',
  'session.next.reasoning.started',
  'session.next.reasoning.delta',
  'session.next.reasoning.ended',
  'session.next.tool.input.started',
  'session.next.tool.input.delta',
  'session.next.tool.input.ended',
  'session.next.tool.called',
  'session.next.tool.progress',
  'session.next.tool.success',
  'session.next.tool.failed',
  'session.next.retried',
  'session.next.compaction.started',
  'session.next.compaction.delta',
  'session.next.compaction.ended',
  'session.next.revert.staged',
  'session.next.revert.cleared',
  'session.next.revert.committed',
] as const;

const SERVER_EVENT_NAME_SET = new Set<string>(SERVER_EVENT_NAMES);

export type ServerEventName = (typeof SERVER_EVENT_NAMES)[number];

export type ServerEvent = {
  [Name in ServerEventName]: {
    /** OpenCode event identity. Sync envelopes use the nested durable event ID. */
    id?: string;
    /** Varro transport marker: advance sequence observers without reapplying the mutation. */
    sequenceOnly?: true;
    /** First contiguous durable cursor represented by a coalesced sequence-only marker. */
    sequenceStart?: number;
    /** Varro transport marker: another OpenCode process changed this session without live events. */
    transcriptStale?: true;
    /** Workspace carried by OpenCode's global event envelope. */
    workspaceDirectory?: string;
    type: Name;
    properties?: ServerEventPropertiesByName[Name];
    /**
     * Durable per-session sequence number. Present on synchronized events; absent on
     * ephemeral streaming fragments (`*.delta`), which carry no `seq`. Used for gap
     * detection so we resync only when a durable event was actually missed. Consumers
     * must treat `undefined` as "ordering unknown" and skip seq-based decisions.
     */
    seq?: number;
  };
}[ServerEventName];

type ParsedServerEvent = {
  type: ServerEventName;
  id?: string;
  sequenceOnly?: true;
  sequenceStart?: number;
  transcriptStale?: true;
  workspaceDirectory?: string;
  seq?: number;
  properties?: UnknownRecord;
};

export function isServerEventName<T>(value: T): value is T & ServerEventName {
  return isString(value) && SERVER_EVENT_NAME_SET.has(value);
}

export function parseServerEvent<T>(value: T): ServerEvent | null {
  const record = asRecord(value);
  if (!record) return null;

  const location = asRecord(record.location);
  const directory = record.directory;
  const locationDirectory = location?.directory;
  const workspaceDirectory =
    (isString(directory) && directory.length > 0 ? directory : undefined) ||
    (isString(locationDirectory) && locationDirectory.length > 0 ? locationDirectory : undefined);
  const direct = parseServerEventRecord(record);
  if (direct) {
    return workspaceDirectory && !direct.workspaceDirectory
      ? { ...direct, workspaceDirectory }
      : direct;
  }

  const nested =
    parseServerEventRecord(asRecord(record.payload)) ||
    parseServerEventRecord(asRecord(record.data));
  if (!nested) return null;
  return workspaceDirectory ? { ...nested, workspaceDirectory } : nested;
}

function parseServerEventRecord(record: UnknownRecord | null): ServerEvent | null {
  if (!record) return null;

  const syncEvent = parseSyncEventRecord(asRecord(record.syncEvent));
  if (record.type === 'sync' && syncEvent) return syncEvent;

  const eventType = isServerEventName(record.type)
    ? record.type
    : getSyncServerEventName(record.type, record.name);
  if (!eventType) return null;

  return buildServerEvent(
    record,
    eventType,
    asRecord(isServerEventName(record.type) ? (record.properties ?? record.data) : record.data)
  );
}

function parseSyncEventRecord(record: UnknownRecord | null): ServerEvent | null {
  if (!record) return null;

  const eventType = getVersionedServerEventName(record.type);
  if (!eventType) return null;

  return buildServerEvent(record, eventType, asRecord(record.data));
}

function buildServerEvent(
  record: UnknownRecord,
  eventType: ServerEventName,
  properties: UnknownRecord | null
): ServerEvent {
  const id = getServerEventId(record);
  const sequenceOnly = record.sequenceOnly === true;
  const sequenceStart =
    isNumber(record.sequenceStart) && Number.isFinite(record.sequenceStart)
      ? record.sequenceStart
      : undefined;
  const workspaceDirectory = isString(record.workspaceDirectory)
    ? record.workspaceDirectory
    : undefined;
  // Current `/api/event` payloads put the durable cursor under `durable.seq`;
  // transitional/legacy sync wrappers may still expose it at the top level.
  const seq = getServerEventSeq(record);
  const event: ParsedServerEvent = { type: eventType };
  if (id !== undefined) event.id = id;
  if (sequenceOnly) event.sequenceOnly = true;
  if (sequenceStart !== undefined) event.sequenceStart = sequenceStart;
  if (record.transcriptStale === true) event.transcriptStale = true;
  if (workspaceDirectory) event.workspaceDirectory = workspaceDirectory;
  if (seq !== undefined) event.seq = seq;
  if (properties) event.properties = properties;
  // SAFETY: eventType was normalized against SERVER_EVENT_NAMES; property payloads remain intentionally shallow-validated.
  return event as ServerEvent;
}

export const MAX_SERVER_EVENT_ID_LENGTH = 512;

function getServerEventId(record: UnknownRecord): string | undefined {
  return isString(record.id) &&
    record.id.length > 0 &&
    record.id.length <= MAX_SERVER_EVENT_ID_LENGTH
    ? record.id
    : undefined;
}

function getServerEventSeq(record: UnknownRecord): number | undefined {
  if (isNumber(record.seq) && Number.isFinite(record.seq)) return record.seq;
  const durable = asRecord(record.durable);
  return isNumber(durable?.seq) && Number.isFinite(durable.seq) ? durable.seq : undefined;
}

function getSyncServerEventName<Type, Name>(type: Type, name: Name): ServerEventName | null {
  if (type !== 'sync' || !isString(name)) return null;
  return getVersionedServerEventName(name);
}

function getVersionedServerEventName<T>(value: T): ServerEventName | null {
  if (!isString(value)) return null;
  const eventName = value.replace(/\.\d+$/, '');
  return isServerEventName(eventName) ? eventName : null;
}

export type WebviewThemeKind = 'light' | 'dark' | 'high-contrast' | 'high-contrast-light';

export type WindowChatTheme = {
  source: string;
  reversed?: boolean;
  counterpart: { name: string; kind: WebviewThemeKind; colors: Record<string, string> } | null;
};

export type DesktopSessionPaneSide = 'left' | 'right' | 'hidden';

export function isDesktopSessionPaneSide<T>(value: T): value is T & DesktopSessionPaneSide {
  return value === 'left' || value === 'right' || value === 'hidden';
}

/** Where chats and new chats open by default. Option/Alt-clicking a chat uses the other place. */
export type DefaultChatOpenMode = 'sidebar' | 'editor';

export function isDefaultChatOpenMode<T>(value: T): value is T & DefaultChatOpenMode {
  return value === 'sidebar' || value === 'editor';
}

export type ChatMaxWidth = 'narrow' | 'standard' | 'wide' | 'extraWide';

export function isChatMaxWidth<T>(value: T): value is T & ChatMaxWidth {
  return value === 'narrow' || value === 'standard' || value === 'wide' || value === 'extraWide';
}

export type ComposerMaxWidth = 'matchChat' | 'compact' | Exclude<ChatMaxWidth, 'extraWide'>;

export function isComposerMaxWidth<T>(value: T): value is T & ComposerMaxWidth {
  return (
    value === 'matchChat' || value === 'compact' || (isChatMaxWidth(value) && value !== 'extraWide')
  );
}

/** How plain Enter delivers a message while the session is busy; Cmd/Ctrl+Enter uses the other. */
export type BusySendMode = 'queue' | 'steer';
export type DraftScope = 'shared' | 'perSession';
export type SessionHistoryScope = 'directory' | 'descendants' | 'project';
export type SessionHistorySelection = {
  scope: SessionHistoryScope;
  git: boolean;
  /** Identifies the selected Git project when filtering a combined workspace list. */
  projectID?: string;
};
/** null means there may still be matches in unchecked history. */
export type SessionHistoryOptions = {
  nested: boolean | null;
  worktree: boolean | null;
  /** Registered Git worktrees for the project, excluding the current checkout. */
  worktrees?: string[];
};

export type WebviewRoute =
  | {
      type: 'session';
      sessionId: string;
      directory?: string;
      rootSessionId?: string;
      title?: string;
    }
  | { type: 'new-session' };

export type WebviewInstanceContext = {
  viewId: string;
  surface: 'sidebar' | 'editor';
  initialRoute: WebviewRoute;
};

export type ModelPreferences = {
  lastSelectedModel?: ChatModelSelection;
  modelVariantSelections: Record<string, string | null>;
  providerOrder: string[];
  /** Pinned provider IDs mapped to optional status-bar display names. */
  providerLimitPins?: Record<string, string>;
  modelOrder: string[];
  hiddenProviders: string[];
  hiddenModels: string[];
  addedModels: string[];
  /** Explicit catalog removals. Older allowlists cannot distinguish removals from new models. */
  removedModels?: string[];
  pinnedModels: string[];
  /** Agent names pinned to the top of the agent picker. Older hosts omit this field. */
  pinnedAgents?: string[];
  modelDisplayNames: Record<string, string>;
};

export const MAX_CLIPBOARD_IMAGES = 5;
export const MAX_CLIPBOARD_IMAGE_SIZE = 5 * 1024 * 1024;

export type ClipboardImageSnapshot = {
  id: string;
  url: string;
  mime: string;
  filename: string;
  size: number;
  contentKey?: string;
  attachmentSequence?: number;
  contextFile?: Pick<DroppedFile, 'path' | 'relativePath' | 'type'>;
};

export type QueuedContextSnapshot = {
  editorContext: EditorContext & {
    queuedModel?: {
      selection: ChatModelSelection;
      capabilities: {
        vision: boolean;
        pdf: boolean;
        tools: boolean;
      };
    };
  };
  currentDocumentEnabled: boolean;
  autoAttachedFilePath?: string;
  issuesEnabled?: boolean;
  visionDelegationAvailable?: boolean;
};

export type QueuedMessageSnapshot = {
  id: string;
  ownerViewId?: string;
  messageId?: string;
  sessionId: string;
  text: string;
  followupTitle?: string;
  agent?: string;
  paused?: boolean;
  /** The Stop that paused it. A view that resumes the message has seen that Stop. */
  heldAt?: number;
  droppedFiles: DroppedFile[];
  clipboardImages: ClipboardImageSnapshot[];
  nativePdfs?: NativePdfAttachment[];
  terminalSelection: TerminalSelection | null;
  attachedDiagnostics?: { diagnostics: EditorDiagnostic[]; total: number; inline?: boolean };
  inlineProblems?: InlineProblemAttachment[];
  queuedContext?: QueuedContextSnapshot;
};

export type SiblingWorkspaceAlertKind = 'attention' | 'completed' | 'error' | 'plan-ready';

export type SiblingWorkspaceAlert = {
  name: string;
  path: string;
  kinds: SiblingWorkspaceAlertKind[];
  count: number;
};

/** Editor UI available to webview actions. Missing values mean the host supports it. */
export type HostCapabilities = {
  editors?: boolean;
  detachedEditors?: boolean;
  terminals?: boolean;
  /**
   * Off when missing. A chat that was followed to its end stays at the text on screen when much
   * more has arrived while the page was hidden or disconnected, instead of moving to the new end.
   */
  holdsTextOnReturn?: boolean;
};

export type EditorTabsState = {
  open: boolean;
  /** Visible root sessions across all editor groups. */
  sessionIds: string[];
  openSessionIds: string[];
  /** Only the active group's active tab, absent for files and drafts. */
  activeSessionId?: string;
};

export type InitialWebviewState = {
  documentId?: number;
  webviewContext?: WebviewInstanceContext;
  theme: WebviewThemeKind;
  windowChatTheme?: WindowChatTheme;
  serverStatus: ServerStatus;
  editorContext: EditorContext;
  terminalSelection: TerminalSelection | null;
  droppedFiles: DroppedFile[];
  clipboardImages?: ClipboardImageSnapshot[];
  emptyStateLogoUri: string;
  remoteExtensionHost?: boolean;
  hostCapabilities?: HostCapabilities;
  showFileDiffs?: boolean;
  expandThinking?: boolean;
  groupActiveEdits?: boolean;
  answerScrollGestures?: boolean;
  autoHideScrollbar?: boolean;
  showChangedFiles?: boolean;
  showAutoApproveDots?: boolean;
  busySendMode?: BusySendMode;
  draftScope?: DraftScope;
  remoteImages?: RemoteImageMode;
  promptCompletionModel?: string;
  followupsEnabled?: boolean;
  shellTitlesEnabled?: boolean;
  followupModel?: string;
  debugShowQuotaWarning?: boolean;
  debugResetWarningDays?: number;
  promptCacheWarningTokens?: number;
  autoAttachProblems?: boolean;
  autoAttachActiveFile?: boolean;
  defaultOpenMode?: DefaultChatOpenMode;
  desktopSessionPaneSide?: DesktopSessionPaneSide;
  defaultPermissionMode?: PermissionMode;
  chatMaxWidth?: ChatMaxWidth;
  composerMaxWidth?: ComposerMaxWidth;
  chatFontSize: number;
  chatEditorFontSize: number;
  chatFontFamily: string;
  sessionPermissionModes?: Record<string, PermissionMode>;
  permissionModeRecoverySessionIds?: string[];
  sessionSelectedModels?: Record<string, ChatModelSelection>;
  sessionPlanState?: Record<string, number | null>;
  sessionReadState?: Record<string, number>;
  sessionModelMigrationPending?: boolean;
  modelPreferences?: ModelPreferences;
  modelPreferencesMigrationPending?: boolean;
  editorTabsOpen?: boolean;
  /** Root session ids currently visible in editor tabs. */
  editorSessionIds?: string[];
  /** Root session ids open in editor tabs, including hidden tabs. */
  openEditorSessionIds?: string[];
  activeEditorSessionId?: string;
  siblingWorkspaceAlerts?: SiblingWorkspaceAlert[];
  permissionAutomation?: { owner: boolean; lease: number };
  interruptedSessionIds?: string[];
  pendingPermissions?: UnknownRecord[];
  pendingQuestions?: UnknownRecord[];
  recycleBinEntries?: RecycleBinEntry[];
  pinnedSessionIds?: string[];
  /** Sessions the user marked to come back to. */
  todoSessionIds?: string[];
  queuedMessages?: QueuedMessageSnapshot[];
};

/**
 * Full snapshot of Ralph orchestration state owned by the extension host.
 * Broadcast to the webview after every change; the webview's ralph store is
 * a render mirror of this payload.
 */
export type RalphStatePayload = {
  runs: Record<
    string,
    RalphRun & {
      /** Transient host acknowledgement that this legacy run is durably stored. */
      legacyMigrationAcknowledged?: true;
    }
  >;
  /** Manager session ids whose loop is currently executing on the host. */
  activeIds: string[];
};

export type DictationProvider = 'handy' | 'hex' | 'wispr';
export type DictationAction = 'status' | 'start' | 'stop' | 'cancel';
export type DictationRecordingState = 'idle' | 'recording' | 'processing' | 'unknown';
export type DictationStatus = {
  available: boolean;
  /** The provider's dictation listener is running. The app alone may be open during setup. */
  running: boolean;
  /** Guidance for a disabled mic after a successful status check. */
  disabledReason?: string;
  /** Start request that owns continuous dictation in this composer. */
  recordingId?: string;
  state: DictationRecordingState;
  provider?: DictationProvider;
  /** Orders state observations and unsolicited updates within this host. */
  revision?: number;
  error?: string;
};

export type ExtensionMessage =
  | { type: 'dictation/phrase'; payload: { recordingId: string; text: string } }
  | {
      type: 'dictation/result';
      payload: DictationStatus & { requestId: string };
    }
  | { type: 'server/status'; payload: ServerStatus }
  | { type: 'server/restart-blocked'; payload: RestartBlockedState }
  | { type: 'server/event'; payload: ServerEvent }
  | { type: 'providers/refresh'; payload?: { revalidateAuth: true } }
  | { type: 'provider-limit/updated'; payload: ProviderLimitUpdate }
  | { type: 'providers/status'; payload: { pending: boolean } }
  | { type: 'context/update'; payload: EditorContext }
  | { type: 'starters/update'; payload: StarterContext }
  | {
      type: 'workspace/select-failed';
      payload: { requestId: number; path: string; error: string };
    }
  | { type: 'terminal-selection/update'; payload: TerminalSelection | null; draftKey?: string }
  | { type: 'files/dropped'; payload: DroppedFile[]; draftKey?: string }
  | { type: 'pdfs/picked'; payload: NativePdfAttachment[]; draftKey?: string }
  | { type: 'pdfs/stored'; payload: { id: string; contextFile: DroppedFile }; draftKey?: string }
  | { type: 'images/stored'; payload: { id: string; contextFile: DroppedFile }; draftKey?: string }
  | {
      type: 'composer/images-sync';
      payload: { images: ClipboardImageSnapshot[] };
      draftKey?: string;
    }
  | { type: 'files/removed'; payload: { path: string }; draftKey?: string }
  | {
      type: 'files/search-results';
      payload: {
        requestId: number;
        query: string;
        files: DroppedFile[];
        tables?: DatabaseTableReference[];
      };
    }
  | {
      type: 'database/attached';
      payload: { requestId: string; file: DroppedFile } | { requestId: string; error: string };
    }
  | {
      type: 'config/update';
      payload: ExtensionConfigSnapshot;
    }
  | { type: 'session/catalog-invalidated' }
  | { type: 'session/history-options-invalidated' }
  | {
      type: 'theme/update';
      payload: { theme: WebviewThemeKind; windowChatTheme?: WindowChatTheme };
    }
  | {
      type: 'vscode/open-result';
      payload: { requestId: number; status: 'opened' | 'unavailable' | 'cancelled' };
    }
  | {
      type: 'api/response';
      payload: {
        id: number;
        data?: unknown;
        /**
         * Large `data` as UTF-8 JSON. VS Code transfers buffers without serializing them in
         * the extension host or parsing them on the workbench thread. Parsing restores `data`.
         */
        encodedData?: Uint8Array;
        error?: string;
      };
    }
  | {
      type: 'queued-messages/sync';
      payload: { messages: QueuedMessageSnapshot[]; mutationId?: string };
    }
  | {
      type: 'queued-messages/session-status';
      payload: { sessionId: string; status: 'busy' | 'idle' };
    }
  | {
      type: 'queued-messages/claim-result';
      payload: {
        requestId: number;
        itemId: string;
        sessionId: string;
        granted: boolean;
        lease?: number;
        deniedReason?: 'missing';
      };
    }
  | { type: 'pinned-sessions/sync'; payload: { sessionIds: string[] } }
  | { type: 'todo-sessions/sync'; payload: { sessionIds: string[] } }
  | {
      type: 'permission-modes/sync';
      payload: { modes: Record<string, PermissionMode>; recoveringSessionIds?: string[] };
    }
  | {
      type: 'session-models/sync';
      payload: {
        models: Record<string, ChatModelSelection>;
        acknowledgement?: { sessionId: string; selectionId: string };
      };
    }
  | { type: 'session-read-state/sync'; payload: { state: Record<string, number> } }
  /**
   * `present`: the window is focused and shows this view. `active`: it was used recently.
   * `visible`: the window shows this view, focused or not.
   */
  | {
      type: 'view-attention/update';
      payload: { present: boolean; active: boolean; visible?: boolean };
    }
  /** VS Code shows this view again. Live text was not sent to it while it was hidden. */
  | { type: 'view/shown' }
  | {
      type: 'session-plan-state/sync';
      payload: { state: Record<string, number | null>; agents: Record<string, string> };
    }
  | {
      type: 'session-plan-state/update';
      payload: {
        sessionId: string;
        skippedAt?: number | null;
        agent?: string;
        selectionId?: string;
      };
    }
  | { type: 'model-preferences/sync'; payload: ModelPreferences }
  | {
      type: 'editor-tabs/state';
      payload: EditorTabsState;
    }
  | { type: 'connection-notices/update'; payload: ConnectionNotices }
  | { type: 'sibling-workspace-alerts/update'; payload: SiblingWorkspaceAlert[] }
  /** Unfinished OpenCode V2 schedules in the view's folder; null hides the composer count. */
  | { type: 'schedules/summary'; payload: SchedulesSummary | null }
  | { type: 'quota-continuations/sync'; payload: QuotaContinuation[] }
  | { type: 'permission-automation/update'; payload: { owner: boolean; lease: number } }
  | { type: 'permission/actionable'; payload: { permissionId: string } }
  | {
      type: 'recovery/interrupted-sessions';
      payload: { claimId: number; sessionIds: string[] };
    }
  | { type: 'command/new-session'; payload?: { prefill: string } }
  | { type: 'command/open-session'; payload: { sessionId: string; directory?: string } }
  | {
      type: 'session/transferred';
      payload: { sessionId: string; directory: string; available: boolean };
    }
  | { type: 'command/highlight-session' }
  | { type: 'command/focus-input' }
  | { type: 'command/toggle-dictation' }
  | { type: 'command/attach-problems'; payload: { diagnostics: EditorDiagnostic[] } }
  | { type: 'command/search-sessions' }
  | { type: 'command/open-attention-sessions' }
  | { type: 'command/open-completed-sessions' }
  | { type: 'command/open-skill-settings' }
  | { type: 'command/open-mcp-settings' }
  | { type: 'command/switch-session'; payload: { direction: 'previous' | 'next' } }
  | { type: 'command/navigate-history'; payload: { direction: 'back' | 'forward' } }
  | { type: 'command/abort' }
  | { type: 'ralph/state'; payload: RalphStatePayload }
  | { type: 'promptCache/learned'; payload: PromptCacheLearningState };

export type PromptCacheLearningState = {
  /** How long caches have actually lasted for this user, per model and per provider. */
  learned: LearnedPromptCacheLifetimes;
};

/** A request after an idle gap in a loaded session's history, sent at `at`. */
export type PromptCacheHistorySample = {
  providerID: string;
  modelID: string;
  at: number;
  gapMs: number;
  hit: boolean;
};

export type WebviewMessage =
  | {
      type: 'dictation/request';
      payload: {
        requestId: string;
        action: DictationAction;
        provider?: DictationProvider;
        recordingId?: string;
      };
    }
  | { type: 'context/request' }
  | { type: 'workspace/select'; payload: { path: string; requestId: number } }
  | {
      type: 'starters/watch';
      payload: { path: string | null; watchId?: number; filePath?: string };
    }
  | {
      type: 'commands/state';
      payload: {
        canAbort: boolean;
        canSwitchSessions: boolean;
        canNavigateBack?: boolean;
        canNavigateForward?: boolean;
        model: ChatModelSelection | null;
        modelVisible?: boolean;
        sessionId?: string | null;
      };
    }
  | { type: 'session/seen'; payload: { sessionId: string } }
  | { type: 'session/open-transferred'; payload: { sessionId: string } }
  | { type: 'session-read-state/update'; payload: { sessionId: string; seenAt: number } }
  | { type: 'webview/focus'; payload: { focused: boolean } }
  | { type: 'permission/reveal'; payload: { permissionId: string } }
  | { type: 'providers/watch'; payload: { active: boolean } }
  | { type: 'providers/refresh' }
  | { type: 'providers/auth-changed' }
  | { type: 'terminal-selection/clear' }
  | { type: 'terminal/run'; payload: { command: string; title?: string } }
  | {
      type: 'session/open-in-editor';
      payload: {
        inWindow?: boolean;
        sessionId: string;
        directory?: string;
        rootSessionId?: string;
        title?: string;
        model?: ChatModelSelection;
      };
    }
  | { type: 'session/open-in-sidebar'; payload: { sessionId: string; directory?: string } }
  | { type: 'session/open-in-opencode'; payload: { sessionId: string; directory?: string } }
  | { type: 'session/import-v1'; payload: { sessionId: string; directory: string } }
  | { type: 'chat/new-editor' }
  | { type: 'chat/new-window' }
  | { type: 'window-chat-theme/set-reversed'; payload: { reversed: boolean } }
  | { type: 'editor/route-changed'; payload: { route: WebviewRoute } }
  | { type: 'connection-notices/report'; payload: ConnectionReport }
  | { type: 'connection-notices/dismiss'; payload: { kind: ConnectionNoticeKind } }
  | {
      type: 'session-model/update';
      payload: { sessionId: string; model: ChatModelSelection | null; selectionId?: string };
    }
  | {
      type: 'session-models/migrate';
      payload: { models: Record<string, ChatModelSelection> };
    }
  | {
      type: 'session-plan-state/update';
      payload: {
        sessionId: string;
        skippedAt?: number | null;
        agent?: string;
        selectionId?: string;
      };
    }
  | {
      type: 'session-unread-state/update';
      payload: {
        sessionId: string;
        directory?: string;
        kind: 'completed' | 'plan-ready';
        unread: boolean;
        markerAt?: number;
      };
    }
  | {
      type: 'model-preferences/update';
      payload: { base: ModelPreferences; preferences: ModelPreferences };
    }
  | { type: 'model-preferences/migrate'; payload: ModelPreferences }
  | { type: 'session/export'; payload: { sessionId: string; directory?: string } }
  | { type: 'usage/report'; payload: { includeAllTime: boolean } }
  | { type: 'usage/session-report'; payload: { sessionId: string; directory?: string } }
  | { type: 'webview/reload' }
  | { type: 'vscode/open-folder'; payload?: { sessionId: string; directory: string } }
  | { type: 'vscode/open-settings'; payload: { query?: string } }
  | { type: 'vscode/show-output' }
  | { type: 'schedules/open' }
  | { type: 'quota-continuation/update'; payload: QuotaContinuationUpdate }
  | { type: 'vscode/mermaid-preview'; payload: { open: boolean } }
  | { type: 'server/restart'; payload?: { force: true } }
  | { type: 'server/setup'; payload: { action: SetupAction } }
  | { type: 'server/restart/check'; payload: { checkId: number } }
  | { type: 'files/drop'; payload: { paths: string[] } }
  | {
      type: 'files/drop-content';
      payload: {
        files: Array<{ name: string; content: string; size: number }>;
        directory?: DroppedContentDirectory;
      };
    }
  | {
      type: 'pdfs/store';
      payload: { id: string; name: string; content: string; size: number };
    }
  | {
      type: 'images/store';
      payload: { id: string; name: string; content: string; size: number };
    }
  | {
      type: 'images/release';
      payload: { paths: string[]; deferred: boolean; sessionId?: string };
    }
  | {
      type: 'composer/images-update';
      payload: { images: ClipboardImageSnapshot[]; key?: string | null };
    }
  | {
      type: 'composer/draft-select';
      payload: { key: string | null; restore: boolean; adoptFrom?: string };
    }
  | {
      type: 'composer/draft-commit';
      payload: { key: string | null; sessionId: string; paths: string[]; terminal: boolean };
    }
  | { type: 'files/remove'; payload: { path: string; sentSessionId?: string } }
  | { type: 'files/clear'; payload?: { sentSessionId: string } }
  | {
      type: 'queued-messages/update';
      payload: { messages: QueuedMessageSnapshot[]; mutationId?: string };
    }
  | {
      type: 'queued-messages/claim';
      payload: {
        requestId: number;
        itemId: string;
        sessionId: string;
        mode?: 'next' | 'steer';
      };
    }
  | {
      type: 'queued-messages/release';
      payload: { itemId: string; sessionId: string; lease: number };
    }
  | {
      type: 'recovery/interrupted-sessions-ack';
      payload: { claimId: number; consumedSessionIds: string[] };
    }
  | { type: 'permission-mode/update'; payload: { sessionId: string; mode: PermissionMode | null } }
  | {
      type: 'permission-modes/migrate';
      payload: { modes: Record<string, PermissionMode> };
    }
  | { type: 'files/pick' }
  | { type: 'files/search'; payload: { requestId: number; query: string; limit?: number } }
  | { type: 'database/attach'; payload: { requestId: string; id: string } }
  | { type: 'file/read'; payload: { path: string } }
  | {
      type: 'vscode/open';
      payload: FileReference & {
        kind?: 'auto' | 'file' | 'directory';
        view?: 'diff' | 'workspace-diff';
        sessionID?: string;
        directory?: string;
        requestId?: number;
        exact?: boolean;
      };
    }
  | { type: 'vscode/open-external'; payload: { url: string } }
  | {
      /**
       * Open arbitrary tool text (a command's full output, a long input value)
       * in a read-only editor tab. The webview clamps long values instead of
       * scrolling them in place, so this is the escape hatch to the full text.
       * `title` names the tab; `language` picks syntax highlighting; `view`
       * can open Markdown directly in the preview editor.
       */
      type: 'vscode/open-text';
      payload: {
        content: string;
        title: string;
        language?: string;
        view?: 'markdown-preview';
      };
    }
  | {
      type: 'config/update';
      payload: WebviewConfigUpdatePayload;
    }
  | { type: 'ready'; payload?: { documentId: number; instanceId?: string } }
  | {
      type: 'api/request';
      payload: {
        id: number;
        cancelKey?: string;
        method: string;
        path: string;
        body?: unknown;
        permissionAutomationLease?: number;
        permissionAutomationSessionID?: string;
        queuedMessageDispatch?: { itemId: string; lease: number };
        interruptedRecovery?: true;
      };
    }
  | { type: 'api/cancel'; payload: { id: number; cancelKey: string } }
  | {
      type: 'session/send-pending';
      payload: { messageID: string; pending: boolean; previousMessageID?: string };
    }
  | { type: 'ralph/start'; payload: { config: RalphConfig } }
  | { type: 'ralph/stop'; payload: { managerSessionId: string } }
  | { type: 'ralph/pause'; payload: { managerSessionId: string } }
  | { type: 'ralph/resume'; payload: { managerSessionId: string } }
  | {
      type: 'ralph/update-model';
      payload: { managerSessionId: string; model: RalphSelectedModel | null };
    }
  | {
      /**
       * Webview requests the current Ralph state. `legacyRuns` carries runs
       * persisted by older builds in webview localStorage so the host can
       * adopt them into its own persistence once.
       */
      type: 'ralph/sync';
      payload: { legacyRuns?: Record<string, RalphRun> };
    }
  | { type: 'promptCache/sync' }
  | {
      type: 'promptCache/samples';
      payload: { sessionId: string; samples: PromptCacheHistorySample[] };
    }
  | {
      type: 'log';
      payload: { msg: string; data?: string; error?: string; level?: 'info' | 'warn' | 'error' };
    };
