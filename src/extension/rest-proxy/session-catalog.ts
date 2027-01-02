/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import { posix, win32 } from 'node:path';
import type { Session } from '../../shared/opencode-types';
import {
  buildSessionSetupSystemPrompt,
  getSessionSetupGuideFromMetadata,
} from '../../shared/session-setup';
import { limitRecycleBinEntries } from '../../shared/recycle-bin';
import type { SessionSetupGuide } from '../../shared/session-setup';
import {
  createSessionWorkspaceMetadata,
  getSessionWorkspaceScopeFromMetadata,
  isSafePersistedSessionId,
  isSessionWorkspaceScope,
} from '../../shared/protocol';
import type {
  PendingAttentionSnapshot,
  SessionHistoryOptions,
  SessionHistoryScope,
  SessionHistorySelection,
  SessionWorkspaceScope,
} from '../../shared/protocol';
import {
  getRelativePathWithinWorkspace,
  isSameWorkspacePath,
  normalizeWorkspaceIdentity,
} from '../../shared/workspace-path';
import {
  isMissingWorkspaceDirectoryMessage,
  workspaceDirectoryRecoveryMessage,
} from '../../shared/workspace-directory-error';
import { logger } from '../logger';
import { isInternalHelperSession } from '../hidden-session-manager';
import { readLocalSessionDirectories } from '../local-session-directories';
import { projectDeferredPart } from '../message-content';
import { nextReadOrder } from '../read-order';
import type { OpenCodeServer } from '../server';
import {
  OpenCodeResponseTooLargeError,
  type OpenCodeRequestOptions,
  type OpenCodeResponseMetadata,
} from '../open-code-transport';
import type { PendingAttentionReconciliation } from '../session-state-manager';
import type { SessionDeleteTarget } from '../session-trash-manager';
import { asRecord } from '../sidebar-provider-utils';
import { FULL_SESSION_LIST_LIMIT, FULL_SESSION_LIST_PATH } from '../util/session-list';
import {
  raceAgainstAbort,
  WorkspaceSessionStatusCoordinator,
} from '../workspace-session-status-coordinator';
import { getOpenCodeConfigDirectory } from '../open-code-process';
import {
  projectFileDiffs,
  projectPartFileLists,
  projectSummaryDiffs,
} from '../util/summary-projection';
import type { RecycleBinRequest, SessionHistoryScopeRequest, RestProxyCallbacks } from './types';
import {
  INTERNAL_HELPER_CLEANUP_QUEUE_LIMIT,
  InternalHelperCleanupCoordinator,
} from './helper-cleanup';
import { collectDescendantSessions, isNotFoundError, mapWithConcurrency } from './session-utils';
import {
  getExplicitWorkspaceDirectory,
  parseSessionPageLimit,
  isConstrainedSessionListRequest,
  buildScopedSessionPath,
} from './request-parsers';
import type { RequestScope } from './request-context';
import { HistoryBudget, SessionHistoryBatch, type HistoryStream } from './session-history-batch';

const SESSION_VISIBILITY_LOOKUP_CONCURRENCY = 4;

const CURRENT_PROJECT_CACHE_TTL_MS = 2_000;
/** An older project lookup may be stuck, so a new caller sends its own. */
const CURRENT_PROJECT_JOIN_MAX_AGE_MS = 5_000;
/** How often reads recheck a project that startup could not identify. */
const FOLDER_ONLY_RECHECK_MS = 30_000;
// Reconciling worktrees runs discovery in OpenCode, so focus changes share one attempt.
const WORKTREE_REFRESH_INTERVAL_MS = 30_000;
const SCOPE_OPTIONS_CACHE_TTL_MS = 30_000;

// Remote servers cannot reconcile worktrees, so failures stay informational.
function logWorktreeRefreshFailure(error: unknown) {
  logger.info(
    `Could not refresh project worktree inventory: ${error instanceof Error ? error.message : String(error)}`
  );
}

const SESSION_EVENT_CATALOG_REFRESH_MS = 1_000;

const TRANSFER_VERIFICATION_MISS_TTL_MS = 60_000;

const MAX_SESSION_ANCESTRY_LOOKUPS = 8;

export const SESSION_MESSAGE_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

export const SESSION_MESSAGE_FALLBACK_MAX_BYTES = 256 * 1024 * 1024;

const PERMANENT_DELETION_TOMBSTONE_LIMIT = 256;

export type WorkspaceSession = Record<string, unknown> & {
  id: string;
  directory: string;
};

type LoadedStatusCatalog = {
  complete: boolean;
  loadedAt: number;
  readOrder: number;
  sessions: WorkspaceSession[];
  /** Session directories by workspace identity. */
  directories: ReadonlyMap<string, string>;
};

/** A processed list with everything that its processing depended on. */
type AppliedStatusCatalog = {
  rows: unknown[];
  generation: number;
  root: string;
  openRoots: string;
  catalog: LoadedStatusCatalog;
};

function isArchivedRoot(value: unknown) {
  const session = asRecord(value);
  return !session?.parentID && typeof asRecord(session?.time)?.archived === 'number';
}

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

type CurrentProjectLookup = {
  expiresAt: number;
  /** Set once the lookup succeeds. */
  project?: SessionCatalogProject;
  /** The project's folders, available even when the project list cannot be read. */
  location: Promise<SessionCatalogProject>;
  request: Promise<SessionCatalogProject>;
};

type SessionHistoryInventory = {
  options: SessionHistoryOptions;
  stream?: HistoryStream;
  directories?: { descendants: Set<string>; project: Set<string> };
};

type InventoryEntry = {
  root: string;
  projectID?: string;
  expiresAt: number;
  value?: SessionHistoryInventory;
  pending?: {
    controller: AbortController;
    readers: number;
    request: Promise<SessionHistoryInventory>;
  };
};

type SearchStream = HistoryStream & {
  buffered: WorkspaceSession[];
  /** Belongs to the read that filled `buffered`, which later pages can still use. */
  readOrder: number;
};
type HistorySearch = {
  continuation: number;
  // The metadata lookup can use up the first batch before a stream opens.
  projectID?: string;
  streams?: SearchStream[];
};

type AuthorizedSessionDirectory = {
  directory: string;
  catalogRoot: string;
};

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

export class SessionCatalog {
  private sessionDirectories = new Map<string, string>();

  private authorizedSessionDirectories = new Map<string, AuthorizedSessionDirectory>();

  private readonly authorizedTransferredSessions = new Map<string, AuthorizedSessionDirectory>();

  private readonly transferVerifications = new Map<string, Promise<boolean>>();

  private readonly sessionAncestryLookups = new Map<string, Promise<boolean>>();

  /** Catalog sessions whose directories each workspace pending snapshot queried. */
  private readonly pendingAttentionCoverage = new WeakMap<
    readonly unknown[],
    { generation: number; sessionIDs: ReadonlySet<string>; unavailableSessionIDs: string[] }
  >();

  private readonly transferVerificationMisses = new Map<string, number>();

  private sessionCatalogGeneration = 0;

  private readonly scopeOptions = new Map<string, InventoryEntry>();
  private readonly historySearches = new Map<string, HistorySearch>();
  private readonly activeSearches = new Map<string, AbortController>();
  private nextContinuation = 0;

  private readonly projectGitWorktrees = new Map<
    string,
    { expiresAt: number; request: Promise<ReadonlyMap<string, string>> }
  >();
  // Projects whose worktree labels or scope options this view received. Tracked apart from
  // the inventory cache because removal drops that cache without reloading the list.
  private readonly worktreeLabelProjects = new Set<string>();
  private readonly worktreeRefreshAttempts = new Map<string, number>();

  /** Direct grants, kept until a complete list that started after them covers their root. */
  private readonly grantedSessions = new Map<
    string,
    AuthorizedSessionDirectory & { readOrder: number }
  >();

  private authorizedSessionCatalogs = new Map<
    string,
    {
      rootIdentity: string;
      /** The newest read applied, and the newest complete one. */
      readOrder: number;
      completeReadOrder: number;
      sessions: Map<string, AuthorizedSessionDirectory>;
    }
  >();

  private sessionWorkspaceScopes = new Map<string, SessionWorkspaceScope>();

  // Chats started from MCP or skill settings keep their installation goal on every turn.
  private readonly sessionSetupGuides = new Map<string, SessionSetupGuide>();

  private currentProjects = new Map<string, CurrentProjectLookup>();

  /** Roots whose project lookup failed since `showFoldersOnly` last ran. */
  private readonly failedProjectLookups = new Set<string>();

  /**
   * Roots listed without their worktrees because startup could not identify the project, with
   * the time of the next recheck. The saved history mode stays as it is.
   */
  private readonly folderOnlyRoots = new Map<string, number>();

  private sessionEventCatalogRefreshes = new Map<
    string,
    { expiresAt: number; request: Promise<void> }
  >();

  private readonly workspaceSessionStatusCoordinator: WorkspaceSessionStatusCoordinator;

  /** Results of the latest shared lists. Status checks run each second, often on the same list. */
  private readonly appliedStatusCatalogs = new Map<string, AppliedStatusCatalog>();
  /** The catalogs behind the latest complete session page from a status check. */
  private appliedStatusPage: readonly LoadedStatusCatalog[] = [];

  private hasSessionDirectorySnapshot = false;

  private sessionDirectoryBootstrapPromise: Promise<ReadonlyMap<string, string>> | null = null;

  private readonly internalHelperCleanupCoordinator: InternalHelperCleanupCoordinator;

  private internalHelperCleanupCursor = 0;

  private readonly permanentlyDeletedSessionIds = new Set<string>();
  constructor(
    private readonly callbacks: RestProxyCallbacks,
    private readonly scope: RequestScope,
    private readonly isDisposed: () => boolean
  ) {
    this.workspaceSessionStatusCoordinator =
      callbacks.workspaceSessionStatusCoordinator ?? new WorkspaceSessionStatusCoordinator();
    this.internalHelperCleanupCoordinator =
      callbacks.internalHelperCleanupCoordinator ?? new InternalHelperCleanupCoordinator();
  }
  get generation() {
    return this.sessionCatalogGeneration;
  }
  invalidateDirectorySnapshot() {
    this.hasSessionDirectorySnapshot = false;
  }
  knownDirectory(sessionID: string) {
    return this.sessionDirectories.get(sessionID);
  }
  clearStatusCatalogs() {
    // A new session or fork can populate another scope, but it does not
    // invalidate an existing search's older rows or its continuation.
    for (const [key, { root, projectID }] of this.scopeOptions) {
      // Keep the root for a later creation event, but isolate any in-flight response.
      this.scopeOptions.set(key, { root, projectID, expiresAt: 0 });
    }
    this.workspaceSessionStatusCoordinator.clearCatalogs();
  }

  invalidateHistoryOptionsForCreation(directory: string, projectID?: string) {
    let changed = false;
    for (const [key, entry] of this.scopeOptions) {
      const relative = getRelativePathWithinWorkspace(directory, entry.root);
      if (relative === '.') continue;
      const sameProject = entry.projectID && entry.projectID === projectID;
      if (relative === null && !sameProject) continue;
      // The first session in a new checkout can arrive before the worktree cache expires.
      if (sameProject && projectID) this.projectGitWorktrees.delete(projectID);
      // Keep watching this root if another creation arrives before the view reads again.
      this.scopeOptions.set(key, { root: entry.root, projectID: entry.projectID, expiresAt: 0 });
      changed = true;
    }
    return changed;
  }

  clearHistoryProgress(scopeChanged = false) {
    for (const controller of this.activeSearches.values()) controller.abort();
    this.activeSearches.clear();
    this.historySearches.clear();
    for (const entry of this.scopeOptions.values()) {
      entry.pending?.controller.abort();
      entry.pending = undefined;
    }
    // A scope switch changes authorization but leaves completed directory reads valid.
    if (!scopeChanged) this.scopeOptions.clear();
  }

  /**
   * Clears catalog authorization. A move passes `movedSessionID` so other verified
   * transfers survive while the moved conversation must be authorized again.
   */
  invalidateSessionCatalog(options: { movedSessionID?: string; scopeChanged?: boolean } = {}) {
    this.sessionCatalogGeneration++;
    this.workspaceSessionStatusCoordinator.clearCatalogs();
    this.appliedStatusCatalogs.clear();
    this.appliedStatusPage = [];
    this.clearHistoryProgress(options.scopeChanged);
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
    this.grantedSessions.clear();
    this.hasSessionDirectorySnapshot = false;
  }

  async loadPermissionModeRecoveryCatalog(): Promise<{
    complete: boolean;
    sessions: WorkspaceSession[];
  }> {
    const roots = this.getOpenWorkspaceRoots();
    if (roots.length === 0) return { complete: false, sessions: [] };
    const generation = this.sessionCatalogGeneration;
    const results = await Promise.allSettled(
      roots.map(async (root) => {
        const scope = await this.resolveSessionCatalogScope(root);
        return this.loadWorkspaceStatusSessionCatalog(root, undefined, true, scope, generation);
      })
    );
    const catalogs = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : []
    );
    return {
      // A folder-only list does not prove that a chat in another worktree is gone.
      complete:
        catalogs.length === roots.length &&
        catalogs.every((catalog) => catalog.complete) &&
        !this.isFolderOnly(roots),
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
      const mode = this.sessionHistoryMode(root);
      if (mode === 'directory' && isSameWorkspacePath(directory, root)) return true;
      if (mode !== 'descendants' || getRelativePathWithinWorkspace(directory, root) === null) {
        continue;
      }
      this.grantSession(sessionID, directory, root);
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
        this.loadWorkspaceStatusSessionCatalog(scope.root, undefined, true, scope, generation)
      )
    );
    // Access changed while this was loading, so these scopes may be wider than the current ones.
    if (generation !== this.sessionCatalogGeneration) {
      return this.authorizeSessionDirectory(sessionID, directory);
    }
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

  /** Records the caller-verified directory of a newly created session. */
  rememberAuthorizedSessionDirectory(sessionID: string, directory: string, catalogRoot: string) {
    if (isSafePersistedSessionId(sessionID)) this.grantSession(sessionID, directory, catalogRoot);
  }

  private grantSession(sessionID: string, directory: string, catalogRoot: string) {
    this.authorizedSessionDirectories.set(sessionID, { directory, catalogRoot });
    this.grantedSessions.set(sessionID, { directory, catalogRoot, readOrder: nextReadOrder() });
  }

  /**
   * Verifies a retained moved-conversation link against the canonical session. Explicit access
   * may use a hidden link; automatic attention recovery passes `visibleOrigin`, the open folder
   * whose visible link discovered it, and records the transfer only through that folder.
   */
  async authorizeTransferredSession(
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
        await this.scope.request('GET', `/session/${encodeURIComponent(sessionID)}`, undefined, {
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
        this.isDisposed() ||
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
      const readOrder = nextReadOrder();
      const record = asRecord(
        await this.scope.request('GET', `/session/${encodeURIComponent(id)}`, undefined, {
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
        this.isDisposed() ||
        generation !== this.sessionCatalogGeneration ||
        !this.getOpenWorkspaceRoots().some((root) => isSameWorkspacePath(root, origin.root))
      ) {
        return false;
      }
      this.rememberSessionPage([record], readOrder, false, true);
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
        this.grantSession(sessionID, directory, matchingDescendantScope.root);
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
    if (generation !== this.sessionCatalogGeneration) {
      return this.refreshCatalogEventAuthorization(sessionIDs, directory);
    }
    return (
      sessionIDs.length > 0 &&
      sessionIDs.every((sessionID) => this.isSessionCatalogEventAuthorized(sessionID, directory))
    );
  }

  async requestWorkspaceSessions(path: string, signal?: AbortSignal): Promise<unknown> {
    const url = new URL(path, 'http://localhost');
    const requestedLimit = parseSessionPageLimit('GET', path);
    const archivedOnly = url.searchParams.get('archivedOnly') === 'true';
    const legacyArchive = archivedOnly && this.callbacks.server.apiVersion !== 2;
    if (legacyArchive) url.searchParams.delete('archivedOnly');
    const requestedDirectory = url.searchParams.get('directory');
    url.searchParams.delete('directory');
    const roots = requestedDirectory
      ? [this.requireOpenWorkspaceRoot(requestedDirectory)]
      : this.getOpenWorkspaceRoots();
    const constrained = isConstrainedSessionListRequest('GET', path);

    // A list loaded across an invalidation, such as a narrower history scope, must not
    // republish the authorization that invalidation revoked.
    const catalogGeneration = this.sessionCatalogGeneration;
    const continuation = url.searchParams.get('continuation');
    if (requestedDirectory && requestedLimit && url.searchParams.get('search') === '*') {
      const root = roots[0]!;
      const mode = this.sessionHistoryMode(root);
      if (mode !== 'directory')
        return this.searchSessionScope(
          root,
          requestedLimit,
          catalogGeneration,
          continuation,
          signal
        );
    }
    if (continuation !== null) throw new Error('The session search scope has changed');
    const scopeRequests = new Map(
      roots.map((root) => [root, this.resolveSessionCatalogScope(root, signal)] as const)
    );
    // Read once: a lookup that succeeds during this read does not widen it.
    const folderOnly = this.isFolderOnly(roots);
    let perRootLimit = requestedLimit ?? FULL_SESSION_LIST_LIMIT;
    while (true) {
      signal?.throwIfAborted();
      const readOrder = nextReadOrder();
      const catalogLimit = Math.min(perRootLimit + 1, FULL_SESSION_LIST_LIMIT);
      if (roots.length === 0) {
        if (archivedOnly) url.searchParams.set('limit', String(catalogLimit));
        const response = await this.scope.request(
          'GET',
          `${url.pathname}${url.search}`,
          undefined,
          signal ? { signal } : {}
        );
        if (requestedLimit === null)
          return this.filterApiResponse('GET', path, response, undefined, readOrder);
        if (!Array.isArray(response)) throw new Error('Malformed session list response');
        const sessions = archivedOnly ? response.filter(isArchivedRoot) : response;
        if (
          archivedOnly &&
          sessions.length <= requestedLimit &&
          response.length >= catalogLimit &&
          catalogLimit < FULL_SESSION_LIST_LIMIT
        ) {
          perRootLimit = Math.min(perRootLimit * 2, FULL_SESSION_LIST_LIMIT);
          continue;
        }
        return this.formatPaginatedSessionsResponse(
          sessions,
          requestedLimit,
          constrained,
          readOrder
        );
      }
      const settledRootResults = await Promise.allSettled(
        roots.map(async (root) => {
          const rootUrl = new URL(url.toString());
          const scope = await scopeRequests.get(root)!;
          this.applySessionCatalogScope(rootUrl, scope);
          if (legacyArchive && scope.kind === 'descendants')
            rootUrl.searchParams.set('archived', 'true');
          rootUrl.searchParams.set('limit', String(catalogLimit));
          const response = await this.requestSessionCatalog(
            `${rootUrl.pathname}${rootUrl.search}`,
            scope,
            root,
            signal
          );
          if (!Array.isArray(response)) throw new Error('Malformed session list response');
          let catalogValid = true;
          // Legacy servers and local V2 annotations need filtering here, before
          // pagination. Only archived roots can enter the webview's archive page.
          const scopedSessions = this.readSessionCatalog(
            archivedOnly ? response.filter(isArchivedRoot) : response,
            scope,
            () => {
              catalogValid = false;
            }
          ).filter(
            (session) =>
              !this.isDedicatedWorkspaceDirectory(root) ||
              this.getSessionWorkspaceScope(session.id) === 'workspace'
          );
          const reachedHardCap =
            catalogLimit === FULL_SESSION_LIST_LIMIT && response.length >= catalogLimit;
          const catalogMayHaveMore = response.length >= catalogLimit;
          return {
            catalogComplete: !archivedOnly && catalogValid && response.length < catalogLimit,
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
          result.catalogComplete,
          readOrder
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
        readOrder,
        !hasUnfetchedSessions && !constrained,
        constrained,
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
        const page: { items: WorkspaceSession[]; hasMore: boolean; folderOnly?: true } = {
          items: visible.slice(0, requestedLimit),
          hasMore: visible.length > requestedLimit || rootResults.some((result) => result.hasMore),
        };
        if (folderOnly) page.folderOnly = true;
        return page;
      }
      perRootLimit = Math.min(perRootLimit * 2, FULL_SESSION_LIST_LIMIT);
    }
  }

  async requestWorkspaceSessionStatuses(signal?: AbortSignal) {
    const roots = this.getOpenWorkspaceRoots();
    if (roots.length === 0) {
      const response = await this.scope.request(
        'GET',
        '/session/status',
        undefined,
        signal ? { signal } : {}
      );
      return this.filterApiResponse('GET', '/session/status', response);
    }

    const generation = this.sessionCatalogGeneration;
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
          : this.scope.request('GET', '/session/status', undefined, requestOptions);
        const [rootStatusValue, catalog] = await Promise.all([
          rootStatusRequest,
          this.loadWorkspaceStatusSessionCatalog(root, signal, false, scope, generation),
        ]);
        // Retained transfers receive live events and appear in the session list,
        // even when folder-scoped catalogs omit their destination. Poll that
        // destination too, or a snapshot omission erases their running status.
        const transfers = this.callbacks.getTransferredSessions?.([root]) ?? [];
        const transferredIDs = new Set(transfers.map((session) => session.id));
        const statusDirectories = new Map<string, string>();
        const rootIdentity = normalizeWorkspaceIdentity(root);
        if (rootIdentity) statusDirectories.set(rootIdentity, root);
        for (const [directoryIdentity, directory] of catalog.directories)
          statusDirectories.set(directoryIdentity, directory);
        for (const session of transfers) {
          const sessionIdentity = normalizeWorkspaceIdentity(session.directory);
          if (sessionIdentity) statusDirectories.set(sessionIdentity, session.directory);
        }
        const statusValues = await Promise.all([
          rootStatusValue,
          ...[...statusDirectories.entries()]
            .filter(([directoryIdentity]) => directoryIdentity !== rootIdentity)
            .map(async ([, directory]) => {
              if (await this.isDirectoryMissing(directory)) return {};
              try {
                return await (identity
                  ? this.requestWorkspaceStatusForDirectory(identity, directory, signal)
                  : this.scope.request('GET', '/session/status', undefined, {
                      ...requestOptions,
                      directory,
                    }));
              } catch (error) {
                if (error instanceof Error && isMissingWorkspaceDirectoryMessage(error.message)) {
                  this.workspaceSessionStatusCoordinator.markDirectoryMissing(directory);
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
        const visibleSessions = this.filterWorkspaceVisibleSessions(
          [...catalog.sessions, ...transfers].filter((session) =>
            Object.hasOwn(statuses, session.id)
          )
        );
        const visibleSessionsByID = new Map(
          visibleSessions.map((session) => [session.id, session] as const)
        );
        const endpointWorkspaceDirectory =
          this.callbacks.getWorkspacePath?.() ??
          this.callbacks.contextProvider.context.workspacePath ??
          this.callbacks.server.getWorkspaceCwd();
        return {
          catalog,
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
    const applied = results.map((result) => result.catalog);
    if (
      !this.hasSessionDirectorySnapshot ||
      applied.length !== this.appliedStatusPage.length ||
      applied.some((catalog, index) => catalog !== this.appliedStatusPage[index])
    ) {
      this.rememberSessionPage(
        this.mergeWorkspaceSessions(applied.flatMap((catalog) => catalog.sessions)),
        Math.min(...applied.map((catalog) => catalog.readOrder)),
        applied.every((catalog) => catalog.complete)
      );
      this.appliedStatusPage = applied;
    }
    return Object.assign({}, ...results.map((result) => result.statuses));
  }

  async requestWorkspacePendingAttention(
    path: '/permission' | '/question',
    signal?: AbortSignal
  ): Promise<unknown[]> {
    const roots = this.getOpenWorkspaceRoots();
    if (roots.length === 0) {
      const response = await this.scope.request(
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
    // Wider scopes pick directories from the catalog, so it must already know which loaded
    // locations are other spellings of a folder in this workspace.
    if (scopes.some((scope) => scope.kind !== 'exact'))
      await this.callbacks.server.learnLoadedDirectories?.(signal);
    const catalogs = await Promise.all(
      scopes.map((scope, index) => {
        const root = roots[index]!;
        return scope.kind === 'exact'
          ? Promise.resolve(null)
          : this.loadWorkspaceStatusSessionCatalog(root, signal, true, scope, generation);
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
    const missingDirectories = new Set<string>();
    const responses = await Promise.all(
      [...directories.entries()].map(async ([identity, directory]) => {
        if (!requiredDirectories.has(identity) && (await this.isDirectoryMissing(directory))) {
          missingDirectories.add(identity);
          return [];
        }
        try {
          return await this.scope.request('GET', path, undefined, { directory, signal });
        } catch (error) {
          if (
            !requiredDirectories.has(identity) &&
            error instanceof Error &&
            isMissingWorkspaceDirectoryMessage(error.message)
          ) {
            missingDirectories.add(identity);
            this.workspaceSessionStatusCoordinator.markDirectoryMissing(directory);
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
    const unavailableSessionIDs: string[] = [];
    const folderOnly = this.isFolderOnly(roots);
    // Pending child sessions inherit their parent's grant without an entry of their own.
    const candidateSessionIDs = new Set([
      ...this.authorizedSessionDirectories.keys(),
      ...[...this.callbacks.sessionState.pending.values()].map((request) => request.sessionID),
    ]);
    for (const sessionID of candidateSessionIDs) {
      const authorized = this.getAuthorizedSession(sessionID);
      if (!authorized) {
        // This request may belong to a worktree that a folder-only read leaves out.
        if (folderOnly && !this.isHiddenSession(sessionID)) unavailableSessionIDs.push(sessionID);
        continue;
      }
      const identity = normalizeWorkspaceIdentity(authorized.directory);
      if (
        identity &&
        directories.has(identity) &&
        isSameWorkspacePath(this.getAuthorizedSessionOwningRoot(sessionID), workspacePath)
      ) {
        if (missingDirectories.has(identity)) {
          if (!this.isHiddenSession(sessionID)) unavailableSessionIDs.push(sessionID);
        } else {
          coveredSessionIDs.add(sessionID);
        }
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
    this.pendingAttentionCoverage.set(requests, {
      generation,
      sessionIDs: coveredSessionIDs,
      unavailableSessionIDs,
    });
    return requests;
  }

  private assertSessionCatalogGeneration(generation: number) {
    if (generation !== this.sessionCatalogGeneration) {
      throw new Error('Session catalog changed while loading pending requests');
    }
  }

  private isDirectoryMissing(directory: string) {
    return this.workspaceSessionStatusCoordinator.isDirectoryMissing(
      directory,
      !this.callbacks.server.isAttachOnly
    );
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
      () => this.scope.request('GET', '/session/status', undefined, { directory }),
      signal
    );
  }

  private async loadWorkspaceStatusSessionCatalog(
    root: string,
    signal?: AbortSignal,
    force = false,
    resolvedScope?: ResolvedSessionCatalogScope,
    // Taken before the scope was resolved, so a slow project lookup counts as part of the load.
    generation = this.sessionCatalogGeneration
  ) {
    const scope = resolvedScope ?? (await this.resolveSessionCatalogScope(root, signal));
    const identity = this.getSessionCatalogIdentity(root, scope);
    const scopedListPath = this.getScopedSessionListPath(FULL_SESSION_LIST_PATH, scope);
    const readOrder = nextReadOrder();
    const sharedCatalog = identity
      ? await this.workspaceSessionStatusCoordinator.requestCatalog(
          identity,
          () => this.requestSessionCatalog(scopedListPath, scope, root),
          { force, signal, revision: this.callbacks.server.sessionListRevision }
        )
      : {
          loadedAt: Date.now(),
          readOrder,
          sessions: await this.requestSessionCatalog(scopedListPath, scope, root, signal),
        };
    if (!Array.isArray(sharedCatalog.sessions)) throw new Error('Malformed session list response');
    const dedicated = this.isDedicatedWorkspaceDirectory(root);
    const openRoots = this.getOpenWorkspaceRoots().join('\0');
    const applied = identity ? this.appliedStatusCatalogs.get(identity) : undefined;
    if (
      applied &&
      !dedicated &&
      applied.rows === sharedCatalog.sessions &&
      applied.generation === this.sessionCatalogGeneration &&
      generation === applied.generation &&
      applied.root === root &&
      applied.openRoots === openRoots
    )
      return applied.catalog;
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
    }).filter((session) => !dedicated || this.getSessionWorkspaceScope(session.id) === 'workspace');
    // A load that finishes after invalidation, such as a narrower history scope, must not
    // restore the authorization the invalidation revoked. Report it incomplete instead.
    const current = generation === this.sessionCatalogGeneration;
    const directories = new Map<string, string>();
    for (const { directory } of sessions) {
      const directoryIdentity = normalizeWorkspaceIdentity(directory);
      if (directoryIdentity) directories.set(directoryIdentity, directory);
    }
    const catalog: LoadedStatusCatalog = {
      complete: current && catalogValid && sharedCatalog.sessions.length < FULL_SESSION_LIST_LIMIT,
      loadedAt: sharedCatalog.loadedAt,
      readOrder: sharedCatalog.readOrder,
      sessions,
      directories,
    };
    if (current) {
      this.rememberAuthorizedSessionCatalog(
        root,
        scope,
        sessions,
        catalog.complete,
        catalog.readOrder
      );
      // Dedicated folders also filter by session scope, which can change without a new list.
      if (identity && !dedicated)
        this.appliedStatusCatalogs.set(identity, {
          rows: sharedCatalog.sessions,
          generation,
          root,
          openRoots,
          catalog,
        });
    }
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
        const generation = this.sessionCatalogGeneration;
        const refreshAgain = () =>
          generation === this.sessionCatalogGeneration
            ? this.refreshSessionEventCatalog(scope, true)
            : undefined;
        return cached.request.then(refreshAgain, refreshAgain);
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

  getOpenWorkspaceRoots() {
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

  private sessionHistoryMode(root: string): SessionHistoryScope {
    if (this.isFolderOnly([root])) return 'directory';
    return this.callbacks.getSessionHistoryScope?.(root) ?? 'directory';
  }

  /**
   * Lets startup continue with only the open folder's chats after a failed project lookup.
   * Returns whether loading again can succeed. The next successful lookup ends it.
   */
  showFoldersOnly(): boolean {
    const identities = this.getOpenWorkspaceRoots()
      .filter((root) => this.sessionHistoryMode(root) === 'project')
      .map((root) => normalizeWorkspaceIdentity(root) ?? root);
    if (!identities.some((identity) => this.failedProjectLookups.has(identity))) return false;
    for (const identity of identities) {
      this.failedProjectLookups.delete(identity);
      // Includes folders still being looked up: startup needs every one, and a later success
      // ends this for its folder.
      if (!this.currentProjects.get(identity)?.project) {
        this.folderOnlyRoots.set(identity, Date.now() + FOLDER_ONLY_RECHECK_MS);
      }
    }
    return true;
  }

  private isFolderOnly(roots: readonly string[]) {
    return roots.some((root) => this.folderOnlyRoots.has(normalizeWorkspaceIdentity(root) ?? root));
  }

  private recheckFolderOnlyRoot(root: string) {
    const identity = normalizeWorkspaceIdentity(root);
    const recheckAt = identity ? this.folderOnlyRoots.get(identity) : undefined;
    if (!identity || recheckAt === undefined || Date.now() < recheckAt) return;
    this.folderOnlyRoots.set(identity, Date.now() + FOLDER_ONLY_RECHECK_MS);
    // Reads do not wait for this. A successful lookup asks the view to reload its list.
    this.lookUpCurrentProject(root);
  }

  private async resolveSessionCatalogScope(
    root: string,
    signal?: AbortSignal
  ): Promise<ResolvedSessionCatalogScope> {
    this.recheckFolderOnlyRoot(root);
    const mode = this.sessionHistoryMode(root);
    if (mode === 'directory') return { kind: 'exact', root };
    if (mode === 'descendants') return { kind: 'descendants', root };
    const project = await this.loadSessionCatalogProject(root, signal);
    if (mode === 'project' && project.vcs === 'git') {
      return { kind: 'project', root, projectID: project.id };
    }
    return { kind: 'descendants', root };
  }

  /** Rejects when Git cannot be identified; guessing would switch the history scope. */
  async loadSessionCatalogProject(
    root: string,
    signal?: AbortSignal,
    budget?: HistoryBudget
  ): Promise<SessionCatalogProject> {
    return raceAgainstAbort(this.lookUpCurrentProject(root, budget).request, signal);
  }

  private lookUpCurrentProject(root: string, budget?: HistoryBudget): CurrentProjectLookup {
    const identity = normalizeWorkspaceIdentity(root);
    if (!identity) throw new Error('Invalid project root');
    const now = Date.now();
    const cached = this.currentProjects.get(identity);
    if (cached && cached.expiresAt > now) return cached;
    const options: OpenCodeRequestOptions = { directory: root };
    if (budget) {
      options.responseBudget = budget;
      options.signal = budget.deadline;
    }
    const location = Promise.resolve().then(async () => {
      const value = asRecord(
        await this.scope.request('GET', '/project/current', undefined, options)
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
    });
    const entry: CurrentProjectLookup = {
      expiresAt: now + CURRENT_PROJECT_JOIN_MAX_AGE_MS,
      location,
      request: location.then(async (located) => {
        const project = { ...located };
        if (typeof project.vcs !== 'string') {
          const projects = await this.scope.request('GET', '/project', undefined, options);
          const match = Array.isArray(projects)
            ? projects.map(asRecord).find((item) => item?.id === project.id)
            : undefined;
          if (typeof match?.vcs === 'string') project.vcs = match.vcs;
        }
        // A replacement that already answered is newer than this lookup.
        const current = this.currentProjects.get(identity);
        return (current !== entry && current?.project) || project;
      }),
    };
    this.currentProjects.set(identity, entry);
    void entry.request.then(
      (project) => {
        if (this.currentProjects.get(identity) === entry) {
          entry.project = project;
          entry.expiresAt = Date.now() + CURRENT_PROJECT_CACHE_TTL_MS;
        }
        if (this.folderOnlyRoots.delete(identity)) {
          // Folder-only reads still in flight must not replace the wider authorization.
          this.sessionCatalogGeneration++;
          this.callbacks.sessionHistoryRestored?.();
        }
      },
      () => {
        this.failedProjectLookups.add(identity);
        if (this.currentProjects.get(identity) === entry) this.currentProjects.delete(identity);
      }
    );
    return entry;
  }

  private getSessionHistoryScopeKey(project: SessionCatalogProject, root: string): string {
    if (project.vcs === 'git') return `project:${project.id}`;
    return `directory:${normalizeWorkspaceIdentity(root) ?? root}`;
  }

  private async sessionHistoryInventory(
    root: string,
    project: SessionCatalogProject,
    budget: HistoryBudget,
    signal?: AbortSignal,
    older = false
  ) {
    signal?.throwIfAborted();
    const key = `${normalizeWorkspaceIdentity(root)}\0${this.getSessionHistoryScopeKey(project, root)}`;
    const entry: InventoryEntry = this.scopeOptions.get(key) ?? {
      root,
      projectID: project.vcs === 'git' ? project.id : undefined,
      expiresAt: 0,
    };
    if (!entry.pending) {
      if (entry.value && entry.expiresAt > Date.now() && (!older || !entry.value.stream))
        return entry.value;
      const controller = new AbortController();
      const previous = older ? entry.value : undefined;
      const batch = new SessionHistoryBatch(
        this.callbacks.server,
        controller.signal,
        older ? 10 : 4,
        budget
      );
      const request = this.findSessionHistoryInventory(root, project, batch, previous)
        .then((value) => {
          controller.signal.throwIfAborted();
          entry.value = value;
          entry.expiresAt = Date.now() + SCOPE_OPTIONS_CACHE_TTL_MS;
          return value;
        })
        .finally(() => {
          if (entry.pending?.controller === controller) entry.pending = undefined;
        });
      entry.pending = { controller, readers: 0, request };
      this.scopeOptions.set(key, entry);
    }
    const pending = entry.pending;
    pending.readers++;
    try {
      return await raceAgainstAbort(pending.request, signal);
    } finally {
      if (--pending.readers === 0 && entry.pending === pending) {
        entry.pending = undefined;
        pending.controller.abort();
      }
    }
  }

  // The picker and "*" search use the same definition of another checkout.
  private async sessionScopeMatcher(
    root: string,
    project: SessionCatalogProject,
    batch: SessionHistoryBatch
  ) {
    const { signal, budget } = batch;
    const projectID = project.vcs === 'git' ? project.id : undefined;
    // Scope options and history results derive from this inventory. Mark before the read so
    // a change while it is pending still reloads, and again after a change consumed the mark.
    if (projectID && this.callbacks.server.apiVersion === 2) this.rememberWorktreeLabels(projectID);
    const worktrees =
      projectID && this.callbacks.server.apiVersion === 2
        ? await this.readProjectGitWorktrees(projectID, root, signal, budget).catch(() => {
            signal?.throwIfAborted();
            // Older servers expose only the main project directory.
            return undefined;
          })
        : undefined;
    if (projectID && worktrees) this.rememberWorktreeLabels(projectID);
    const checkout = (directory: string) => {
      let match: string | undefined;
      for (const path of worktrees?.keys() ?? []) {
        if (
          path.length > (match?.length ?? 0) &&
          getRelativePathWithinWorkspace(directory, path) !== null
        )
          match = path;
      }
      return match;
    };
    const current = checkout(root);
    const main = project.canonical ?? project.worktree;
    const inMain = getRelativePathWithinWorkspace(root, main) !== null;
    const canHaveWorktrees = Boolean(projectID && worktrees?.size !== 0);
    const hiddenTransfers = this.callbacks.hiddenTransferIds?.(root) ?? new Set<string>();
    const classify = (directory: string, id: unknown) => {
      const relative = getRelativePathWithinWorkspace(directory, root);
      if (relative === '.') return;
      if (projectID && id === projectID) {
        const other = checkout(directory);
        const inMainCheckout = getRelativePathWithinWorkspace(directory, main) !== null;
        // A linked worktree can itself be inside the current folder.
        const different = worktrees
          ? current !== other && (other !== undefined || inMainCheckout)
          : relative === null && (!inMain || !inMainCheckout);
        if (different) return 'project';
      }
      return relative !== null ? 'descendants' : undefined;
    };
    return { projectID, classify, canHaveWorktrees, hiddenTransfers, worktrees, current };
  }

  // Discovery must not authorize, remember or return sessions outside the selected scope.
  private async findSessionHistoryInventory(
    root: string,
    project: SessionCatalogProject,
    batch: SessionHistoryBatch,
    previous?: SessionHistoryInventory
  ): Promise<SessionHistoryInventory> {
    const server = this.callbacks.server;
    const options: SessionHistoryOptions = {
      nested: previous?.options.nested === true,
      worktree: previous?.options.worktree === true,
    };
    const { projectID, classify, canHaveWorktrees, hiddenTransfers, worktrees, current } =
      await this.sessionScopeMatcher(root, project, batch);
    const worktreeDirectories = worktrees
      ? [...worktrees.entries()]
          .filter(([identity]) => identity !== current)
          .map(([, directory]) => directory)
          .toSorted()
      : [];
    if (worktreeDirectories.length) options.worktrees = worktreeDirectories;
    const inspect = (rows: unknown[], directories?: SessionHistoryInventory['directories']) => {
      for (const row of rows) {
        const session = asRecord(row);
        if (
          !session ||
          session.parentID ||
          typeof session.id !== 'string' ||
          typeof session.directory !== 'string' ||
          !normalizeWorkspaceIdentity(session.directory) ||
          hiddenTransfers.has(session.id) ||
          this.isHiddenSession(session.id) ||
          isInternalHelperSession({
            id: session.id,
            metadata: session.metadata,
            title: session.title,
            permission: session.permission,
          })
        )
          continue;
        // Local inventory rows use OpenCode's physical paths. API rows already
        // use the spelling of the open workspace, including any symlink.
        const directory =
          directories && server.workspaceDirectory
            ? server.workspaceDirectory(session.directory)
            : session.directory;
        const kind = classify(directory, session.projectID);
        if (kind) directories?.[kind].add(directory);
        if (kind === 'project') options.worktree = true;
        if (kind === 'descendants') options.nested = true;
        if (!directories && options.nested && (!canHaveWorktrees || options.worktree)) return true;
      }
      return false;
    };

    if (!previous?.stream && server.isAttachOnly === false) {
      // Rows below resolve to workspace paths only after their saved spellings are known.
      await raceAgainstAbort(Promise.resolve(server.savedDirectories?.(root)), batch.signal);
      const hiddenIDs = [
        ...hiddenTransfers,
        ...this.callbacks.hiddenSessions.hiddenSessionIds(),
        ...this.callbacks.sessionTrash.hiddenSessionIds(),
      ];
      const local = await raceAgainstAbort(
        readLocalSessionDirectories(
          server.editorDirectory?.(root) ?? root,
          projectID,
          server.apiVersion,
          hiddenIDs
        ),
        batch.signal
      ).catch((error: unknown) => {
        batch.signal.throwIfAborted();
        logger.warn(
          `Using the session API for scope options: ${error instanceof Error ? error.message : String(error)}`
        );
        return null;
      });
      if (local) {
        const directories = { descendants: new Set<string>(), project: new Set<string>() };
        inspect(local, directories);
        return { options, directories };
      }
    }

    // Global pages also cover repositories nested under the workspace. Once only
    // Worktree remains, start a separate project cursor: v2 cursors bind their filters.
    const stream: HistoryStream =
      previous?.stream &&
      !previous.stream.projectID &&
      options.nested &&
      server.apiVersion === 2 &&
      projectID
        ? { projectID }
        : { ...previous?.stream };
    while (!stream.done) {
      const rows = await batch.read(stream);
      if (!rows) {
        if (!options.nested) options.nested = null;
        if (canHaveWorktrees && !options.worktree) options.worktree = null;
        return { options, stream };
      }
      if (inspect(rows)) break;
    }
    return { options };
  }

  private async searchSessionScope(
    root: string,
    limit: number,
    generation: number,
    continuation: string | null,
    caller?: AbortSignal
  ) {
    const key = this.getSessionCatalogIdentity(root)!;
    const previous = continuation === null ? undefined : this.historySearches.get(key);
    if (continuation !== null && (!previous || String(previous.continuation) !== continuation))
      throw new Error('Session history changed. Clear the search and try again.');
    if (!previous) this.historySearches.delete(key);
    this.activeSearches.get(key)?.abort();
    const controller = new AbortController();
    this.activeSearches.set(key, controller);
    const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
    const batch = new SessionHistoryBatch(this.callbacks.server, signal, 10, new HistoryBudget());
    try {
      const project = await this.loadSessionCatalogProject(root, batch.signal, batch.budget);
      const scope = await this.resolveSessionCatalogScope(root, batch.signal);
      if (scope.kind === 'exact' || this.getSessionCatalogIdentity(root) !== key)
        throw new Error('The session search scope has changed');
      if (previous?.projectID !== undefined && previous.projectID !== project.id)
        throw new Error('The session search project has changed');
      const { classify, hiddenTransfers, worktrees } = await this.sessionScopeMatcher(
        scope.root,
        project,
        batch
      );
      const matches = (directory: string, projectID: unknown) =>
        classify(directory, projectID) === scope.kind;
      const visible = (session: WorkspaceSession) =>
        !hiddenTransfers.has(session.id) && matches(session.directory, session.projectID);
      // Advance a copy. Cancellation or a failed read leaves the previous page retryable.
      const streams = previous?.streams
        ? previous.streams.map((stream) => ({
            ...stream,
            buffered: this.filterWorkspaceVisibleSessions(stream.buffered.filter(visible)),
          }))
        : await this.startHistorySearch(scope, project, limit, batch);
      const page: WorkspaceSession[] = [];
      let pageReadOrder = Number.POSITIVE_INFINITY;
      const dedicated = this.isDedicatedWorkspaceDirectory(scope.root);
      // Local exact-directory streams are individually ordered. Only emit a row
      // once every other stream has a head or is known to be exhausted.
      search: while (page.length < limit) {
        let newest: SearchStream | undefined;
        for (const stream of streams) {
          while (!stream.buffered.length && !stream.done) {
            const readOrder = nextReadOrder();
            const rows = await batch.read(stream, matches);
            if (!rows) break search;
            const candidates = rows.filter((row) => {
              const session = asRecord(row);
              return (
                session &&
                !session.parentID &&
                typeof session.id === 'string' &&
                !hiddenTransfers.has(session.id) &&
                typeof session.directory === 'string' &&
                matches(session.directory, session.projectID)
              );
            });
            const scoped = this.readSessionCatalog(candidates, scope).filter(
              (session) => !dedicated || this.getSessionWorkspaceScope(session.id) === 'workspace'
            );
            stream.readOrder = readOrder;
            stream.buffered = this.mergeWorkspaceSessions(
              this.filterWorkspaceVisibleSessions(scoped)
            );
          }
          const head = stream.buffered[0];
          if (
            head &&
            (!newest || getSessionActivityTime(head) > getSessionActivityTime(newest.buffered[0]!))
          )
            newest = stream;
        }
        if (!newest) break;
        page.push(newest.buffered.shift()!);
        pageReadOrder = Math.min(pageReadOrder, newest.readOrder);
      }
      signal.throwIfAborted();
      this.assertSessionCatalogGeneration(generation);
      if (page.length > 0)
        this.rememberAuthorizedSessionCatalog(scope.root, scope, page, false, pageReadOrder);
      const items = page.map((session) => {
        const projected = this.projectWorkspaceCatalogSession(session);
        return worktrees && session.projectID === project.id
          ? {
              ...projected,
              isGitWorktree: worktrees.has(normalizeWorkspaceIdentity(session.directory)!),
            }
          : projected;
      });
      this.rememberSessionPage(items, pageReadOrder, false, true, page);
      if (!streams.some((stream) => stream.buffered.length || !stream.done)) {
        this.historySearches.delete(key);
        return { items, hasMore: false };
      }
      const next = ++this.nextContinuation;
      this.historySearches.set(key, { continuation: next, streams, projectID: project.id });
      return { items, hasMore: page.length === limit, continuation: next };
    } catch (error) {
      signal.throwIfAborted();
      if (!batch.budget.deadline.aborted) throw error;
      // No page was committed. Retain any buffered rows and retry setup on demand.
      const paused = previous ?? { continuation: ++this.nextContinuation };
      this.historySearches.set(key, paused);
      return { items: [], hasMore: false, continuation: paused.continuation };
    } finally {
      if (this.activeSearches.get(key) === controller) this.activeSearches.delete(key);
    }
  }

  private async startHistorySearch(
    scope: Exclude<ResolvedSessionCatalogScope, { kind: 'exact' }>,
    project: SessionCatalogProject,
    limit: number,
    batch: SessionHistoryBatch
  ): Promise<SearchStream[]> {
    const server = this.callbacks.server;
    if (server.apiVersion === 2 && server.isAttachOnly === false) {
      const inventory = await this.sessionHistoryInventory(
        scope.root,
        project,
        batch.budget,
        batch.signal
      );
      const directories = inventory.directories?.[scope.kind];
      if (directories && directories.size <= 8) {
        const stream = { pageSize: Math.min(limit + 1, 250), buffered: [], readOrder: 0 };
        const streams = await Promise.all(
          [...directories].map(async (directory) => [
            { ...stream, directory },
            ...((await server.savedDirectories?.(directory)) ?? []).map((saved) => ({
              ...stream,
              directory: saved,
              exactDirectory: true,
            })),
          ])
        );
        return streams.flat();
      }
    }
    // A nested repository can have a different project ID.
    const projectID =
      server.apiVersion === 2 && scope.kind === 'project' ? scope.projectID : undefined;
    return [{ projectID, buffered: [], readOrder: 0 }];
  }

  async handleSessionHistoryScopeRequest(
    request: SessionHistoryScopeRequest,
    signal?: AbortSignal
  ) {
    const root = this.requireOpenWorkspaceRoot(request.directory);
    if (request.options) {
      const budget = new HistoryBudget();
      const stop = signal ? AbortSignal.any([signal, budget.deadline]) : budget.deadline;
      try {
        const project = await this.loadSessionCatalogProject(root, stop, budget);
        return (await this.sessionHistoryInventory(root, project, budget, signal, request.older))
          .options;
      } catch (error) {
        signal?.throwIfAborted();
        if (!budget.deadline.aborted) throw error;
        return { nested: null, worktree: null };
      }
    }
    const project = await this.loadSessionCatalogProject(root, signal);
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
    const git = project.vcs === 'git';
    return {
      scope,
      git,
      projectID: git ? project.id : undefined,
    } satisfies SessionHistorySelection;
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

  private async requestSessionCatalog(
    path: string,
    scope: ResolvedSessionCatalogScope,
    root: string,
    signal?: AbortSignal
  ): ReturnType<OpenCodeServer['request']> {
    // These scopes list every directory at once. Learn the folder's saved spellings first so
    // its rows arrive under the workspace path. The transport does this for one folder.
    if (scope.kind !== 'exact') await this.callbacks.server.savedDirectories?.(root);
    const options: OpenCodeRequestOptions = {};
    if (signal) options.signal = signal;
    if (scope.kind === 'descendants') {
      options.unscoped = true;
      return this.callbacks.server.request('GET', path, undefined, options);
    }
    options.directory = root;
    return this.scope.request('GET', path, undefined, options);
  }

  private getSessionCatalogIdentity(root: string, scope?: ResolvedSessionCatalogScope) {
    const identity = normalizeWorkspaceIdentity(root);
    if (!identity) return null;
    if (!scope) return `${identity}\0${this.sessionHistoryMode(root)}`;
    return scope.kind === 'project'
      ? `${identity}\0project\0${scope.projectID}`
      : `${identity}\0${scope.kind}`;
  }

  private rememberAuthorizedSessionCatalog(
    root: string,
    scope: ResolvedSessionCatalogScope,
    sessions: WorkspaceSession[],
    complete: boolean,
    readOrder: number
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
    const newestOrder = previous?.readOrder ?? 0;
    const completeOrder = previous?.completeReadOrder ?? 0;
    // A replaced read can finish late, without the sessions created since it started.
    if (complete && readOrder < completeOrder) return;
    const late = readOrder < newestOrder;
    const authorized = complete && !late ? new Map() : new Map(previous?.sessions);
    for (const session of sessions) {
      if (late && authorized.has(session.id)) continue;
      authorized.set(session.id, { directory: session.directory, catalogRoot: root });
    }
    this.authorizedSessionCatalogs.set(identity, {
      rootIdentity,
      readOrder: Math.max(readOrder, newestOrder),
      completeReadOrder: complete ? readOrder : completeOrder,
      sessions: authorized,
    });
    if (complete) {
      for (const [sessionID, grant] of this.grantedSessions) {
        if (
          grant.readOrder < readOrder &&
          normalizeWorkspaceIdentity(grant.catalogRoot) === rootIdentity
        ) {
          this.grantedSessions.delete(sessionID);
        }
      }
    }
    // Overlapping catalogs, such as two roots of one project, resolve to the earlier open root
    // regardless of load order, so every view agrees on a session's catalog root.
    const rootOrder = this.getOpenWorkspaceRoots().map((openRoot) =>
      normalizeWorkspaceIdentity(openRoot)
    );
    const rank = (catalogRootIdentity: string) => {
      const index = rootOrder.indexOf(catalogRootIdentity);
      return index < 0 ? rootOrder.length : index;
    };
    const catalogs = [...this.authorizedSessionCatalogs.values()].toSorted(
      (left, right) => rank(right.rootIdentity) - rank(left.rootIdentity)
    );
    this.authorizedSessionDirectories = new Map([
      ...this.grantedSessions,
      ...catalogs.flatMap((catalog) => [...catalog.sessions]),
      ...this.authorizedTransferredSessions,
    ]);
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

  formatPaginatedSessionsResponse(
    response: unknown,
    limit: number,
    constrained: boolean,
    readOrder: number
  ) {
    if (!Array.isArray(response)) throw new Error('Malformed session list response');
    const sessions = response.slice(0, limit).map(projectSummaryDiffs);
    const hasMore = response.length > limit;
    this.rememberSessionPage(sessions, readOrder, !constrained && !hasMore, constrained);
    return { items: this.filterVisibleSessions(sessions), hasMore };
  }

  async formatPaginatedMessagesResponse(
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

  getHiddenSessionIdFromPath(path: string) {
    const url = new URL(path, 'http://localhost');
    const match = url.pathname.match(/^\/session\/([^/]+)/);
    if (!match) return null;
    const sessionID = decodeURIComponent(match[1]!);
    return this.isHiddenSession(sessionID) ? sessionID : null;
  }

  async filterApiResponse(
    method: string,
    path: string,
    data: unknown,
    pendingAttentionReconciliation?: PendingAttentionReconciliation,
    // Only session lists use this. The default counts as older than any confirmed selection.
    readOrder = 0
  ) {
    const url = new URL(path, 'http://localhost');
    if (method === 'GET' && url.pathname === '/session' && Array.isArray(data)) {
      const sessions = data.map(projectSummaryDiffs);
      this.rememberSessionPage(sessions, readOrder, true);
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
    if (
      method === 'GET' &&
      (url.pathname === '/question' || url.pathname === '/permission') &&
      Array.isArray(data)
    ) {
      const requests = this.callbacks.sessionTrash.filterVisibleSessionRequests(
        this.callbacks.hiddenSessions.filterVisibleSessionRequests(
          await this.filterSessionRequestsForCurrentWorkspace(
            data as Array<{ sessionID: string }>,
            pendingAttentionReconciliation?.workspacePath
          )
        )
      );
      const coverage = this.pendingAttentionCoverage.get(data);
      if (coverage) this.assertSessionCatalogGeneration(coverage.generation);
      this.callbacks.sessionState.reconcilePendingAttention(
        url.pathname === '/question' ? 'question' : 'permission',
        requests,
        pendingAttentionReconciliation,
        coverage?.sessionIDs
      );
      if (coverage?.unavailableSessionIDs.length) {
        return {
          items: requests,
          unavailableSessionIDs: coverage.unavailableSessionIDs,
        } satisfies PendingAttentionSnapshot<unknown>;
      }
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

  async readWorktreeProjectDirectory(
    projectID: string,
    directory: string,
    root: string,
    signal?: AbortSignal
  ): Promise<{ projectDirectory?: string }> {
    const project = await raceAgainstAbort(this.lookUpCurrentProject(root).location, signal);
    if (project.id !== projectID) return {};
    const target = isSameWorkspacePath(root, directory)
      ? (project.canonical ?? project.worktree)
      : root;
    return isSameWorkspacePath(target, directory) ? {} : { projectDirectory: target };
  }

  invalidateProjectGitWorktrees(projectID: string): void {
    this.projectGitWorktrees.delete(projectID);
    for (const [key, entry] of this.scopeOptions) {
      if (entry.projectID === projectID)
        this.scopeOptions.set(key, { root: entry.root, projectID: entry.projectID, expiresAt: 0 });
    }
  }

  rememberWorktreeLabels(projectID: string): void {
    this.worktreeLabelProjects.add(projectID);
  }

  /**
   * Drops the project's inventory and returns whether this view received labels derived from
   * it. The next labeled read marks the project again.
   */
  invalidateProjectWorktreeLabels(projectID: string): boolean {
    this.invalidateProjectGitWorktrees(projectID);
    return this.worktreeLabelProjects.delete(projectID);
  }

  /**
   * Asks OpenCode to reconcile the open projects' saved worktrees, at most once per interval.
   * OpenCode announces changes with `worktree.updated`, which invalidates the inventory, so
   * list reads never mutate it.
   */
  async refreshOpenProjectWorktrees(): Promise<void> {
    if (this.callbacks.server.apiVersion !== 2) return;
    await Promise.all(
      this.getOpenWorkspaceRoots().map(async (root) => {
        try {
          const project = await this.loadSessionCatalogProject(root, AbortSignal.timeout(5_000));
          if (project.vcs !== 'git') return;
          const attemptedAt = this.worktreeRefreshAttempts.get(project.id);
          if (attemptedAt !== undefined && Date.now() - attemptedAt < WORKTREE_REFRESH_INTERVAL_MS)
            return;
          this.worktreeRefreshAttempts.set(project.id, Date.now());
          // Keep the cached inventory: its `worktree.updated` invalidation reloads affected lists.
          await this.requestWorktreeRefresh(project.id, root);
        } catch (error) {
          logWorktreeRefreshFailure(error);
        }
      })
    );
  }

  /** Prunes OpenCode's saved inventory before a destructive check; list reads stay read-only. */
  async refreshProjectGitWorktrees(
    projectID: string,
    root: string,
    signal?: AbortSignal
  ): Promise<void> {
    try {
      await this.requestWorktreeRefresh(projectID, root, signal);
    } catch (error) {
      signal?.throwIfAborted();
      logWorktreeRefreshFailure(error);
    } finally {
      this.invalidateProjectGitWorktrees(projectID);
    }
  }

  private requestWorktreeRefresh(projectID: string, root: string, signal?: AbortSignal) {
    return this.scope.request(
      'POST',
      `/experimental/worktree/refresh?projectID=${encodeURIComponent(projectID)}`,
      { projectID },
      { directory: root, signal: signal ?? AbortSignal.timeout(5_000) }
    );
  }

  readProjectGitWorktrees(
    projectID: string,
    root: string,
    signal?: AbortSignal,
    budget?: HistoryBudget
  ): Promise<ReadonlyMap<string, string>> {
    let cached = this.projectGitWorktrees.get(projectID);
    if (!cached || cached.expiresAt <= Date.now()) {
      const entry = {
        expiresAt: Date.now() + CURRENT_PROJECT_CACHE_TTL_MS,
        request: this.scope
          .request(
            'GET',
            `/experimental/worktree?projectID=${encodeURIComponent(projectID)}`,
            undefined,
            {
              directory: root,
              signal: budget?.deadline ?? AbortSignal.timeout(5_000),
              responseBudget: budget,
            }
          )
          .then((value) => {
            if (!Array.isArray(value)) throw new Error('Malformed project worktree inventory');
            return new Map(
              value.flatMap((item) => {
                const info = asRecord(item);
                const directory = typeof info?.directory === 'string' ? info.directory : null;
                const identity = directory ? normalizeWorkspaceIdentity(directory) : null;
                return info?.strategy === 'git' && directory && identity
                  ? [[identity, directory] as const]
                  : [];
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

  async annotateSessionWorktrees(
    data: unknown,
    path: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.callbacks.server.apiVersion !== 2) return data;
    const page = asRecord(data);
    const items = Array.isArray(data) ? data : Array.isArray(page?.items) ? page.items : null;
    const root = getExplicitWorkspaceDirectory(path) ?? this.getOpenWorkspaceRoots()[0];
    if (!items || !root) return data;
    // Wildcard results already use the matcher's inventory. Avoid a second
    // worktree request for every nested repository after the batch ends.
    if (
      new URL(path, 'http://localhost').searchParams.get('search') === '*' &&
      getExplicitWorkspaceDirectory(path) &&
      this.sessionHistoryMode(root) !== 'directory'
    )
      return data;
    const projectIDs = [
      ...new Set(
        items.flatMap((item) => {
          const projectID = asRecord(item)?.projectID;
          return typeof projectID === 'string' && projectID !== 'global' ? [projectID] : [];
        })
      ),
    ];
    const inventories = new Map<string, ReadonlyMap<string, string>>();
    await mapWithConcurrency(projectIDs, 4, async (projectID) => {
      try {
        // Mark before and after the read, as in `sessionScopeMatcher`.
        this.rememberWorktreeLabels(projectID);
        inventories.set(projectID, await this.readProjectGitWorktrees(projectID, root, signal));
        this.rememberWorktreeLabels(projectID);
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

  includeTransferredSessions(data: unknown, path: string): unknown {
    const url = new URL(path, 'http://localhost');
    const archivedOnly = url.searchParams.get('archivedOnly') === 'true';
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
    const scopeSearch =
      search === '*' && directory && this.sessionHistoryMode(directory) !== 'directory';
    const aliases = this.filterWorkspaceVisibleSessions(transfers).filter(
      (session) =>
        (scopeSearch || !search || session.title.toLowerCase().includes(search)) &&
        (url.searchParams.get('roots') !== 'true' || !session.parentID)
    );
    const byId = new Map(items.map((item) => [asRecord(item)?.id, item]));
    for (const session of aliases) {
      const existing = asRecord(byId.get(session.id));
      if (scopeSearch && !existing) continue;
      if (archivedOnly && !existing && !isArchivedRoot(session)) continue;
      byId.set(session.id, existing ? { ...existing, transfer: session.transfer } : session);
    }
    const merged = [...byId.values()];
    return Array.isArray(data) ? merged : { ...page, items: merged };
  }

  private rememberSessionPage(
    sessions: unknown[],
    readOrder: number,
    complete: boolean,
    preserveCompleteSnapshot = false,
    hiddenSessionSnapshots: unknown[] = sessions
  ) {
    this.recordSessionDirectories(sessions, complete, preserveCompleteSnapshot);
    this.observeInternalHelperSessions(hiddenSessionSnapshots);
    for (const session of sessions) {
      const info = asRecord(session);
      if (!info) continue;
      this.callbacks.sessionState.handleServerEvent(
        { type: 'session.updated', properties: { info } },
        readOrder
      );
    }
  }

  observeInternalHelperSessions(sessions: unknown[]) {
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
      this.scope.request('GET', FULL_SESSION_LIST_PATH),
      true
    );
  }

  trackSessionDirectoryBootstrap(
    request: Promise<unknown>,
    rememberSessions: boolean
  ): Promise<ReadonlyMap<string, string>> {
    // Callers pass a request they have just sent.
    const readOrder = nextReadOrder();
    const bootstrap = request.then(
      (sessions) => {
        if (Array.isArray(sessions)) {
          if (rememberSessions) this.rememberSessionPage(sessions, readOrder, true);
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

  getCurrentWorkspacePath() {
    return (
      this.scope.directory.getStore() ||
      this.callbacks.getWorkspacePath?.() ||
      this.callbacks.contextProvider.context.workspacePath ||
      this.callbacks.server.getWorkspaceCwd()
    );
  }

  getCurrentWorkspaceResolutionRoot(): string | undefined {
    const workspacePath = this.getCurrentWorkspacePath();
    if (!workspacePath) return undefined;
    return this.callbacks.contextProvider.getOpenWorkspaceRoot(workspacePath) ?? workspacePath;
  }

  async assertSessionInWorkspace(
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

  /** The message to retry after. Undefined when the chat has ended well since. */
  async failedMessageID(sessionID: string, directory?: string): Promise<string | undefined> {
    const messages = await this.scope.request(
      'GET',
      `/session/${encodeURIComponent(sessionID)}/message?limit=1`,
      undefined,
      directory ? { directory } : undefined
    );
    const info = asRecord(asRecord(Array.isArray(messages) ? messages.at(-1) : null)?.info);
    // The report of a failure can arrive after the chat went on and finished.
    if (info?.role === 'assistant' && !info.error && info.finish === 'stop') return undefined;
    return typeof info?.id === 'string' ? info.id : undefined;
  }

  requireOpenWorkspaceRoot(workspaceDirectory: string): string {
    const matchedWorkspacePath =
      this.callbacks.contextProvider.getOpenWorkspaceRoot(workspaceDirectory);
    if (matchedWorkspacePath) return matchedWorkspacePath;
    const workspaceRoot = this.callbacks.contextProvider.context.workspaceDirectory;
    if (workspaceRoot && isSameWorkspacePath(workspaceDirectory, workspaceRoot))
      return workspaceRoot;
    throw new Error('Workspace directory is not an open workspace folder');
  }

  requireAuthorizedSessionDirectory(sessionID: string, directory: string): string {
    try {
      return this.requireOpenWorkspaceRoot(directory);
    } catch (error) {
      if (this.isAuthorizedSessionDirectory(sessionID, directory)) return directory;
      throw error;
    }
  }

  resolvePendingAttentionReplyDirectory(requestID: string): string | null {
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

  requireAuthorizedSessionActivation(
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
  getOwnedSessionReadGrant(sessionID: string): AuthorizedSessionDirectory | undefined {
    const grant = this.getAuthorizedSession(sessionID);
    if (!grant || this.callbacks.contextProvider.getOpenWorkspaceRoot(grant.directory)) return;
    return isSameWorkspacePath(
      this.getAuthorizedSessionOwningRoot(sessionID),
      this.getCurrentWorkspacePath()
    )
      ? grant
      : undefined;
  }

  isAuthorizedSessionDirectory(sessionID: string, directory?: string) {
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
  getAuthorizedSession(sessionID: string): AuthorizedSessionDirectory | undefined {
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

  withSessionWorkspaceScope<T extends Record<string, unknown>>(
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

  readAndRememberSessionWorkspaceScope(session: Record<string, unknown>) {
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

  sessionSetupPrompt(sessionID: string, workingDirectory: string): string {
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

  getSessionWorkspaceScope(sessionID: string): SessionWorkspaceScope {
    const rememberedScope = this.sessionWorkspaceScopes.get(sessionID);
    const inheritedScope = this.callbacks.sessionState.workspaceScopeFor(sessionID);
    return rememberedScope === 'workspace' || inheritedScope === 'workspace'
      ? 'workspace'
      : 'folder';
  }

  async persistForkWorkspaceScope(session: Record<string, unknown>, scope: SessionWorkspaceScope) {
    if (getSessionWorkspaceScopeFromMetadata(session.metadata) === scope) {
      return this.withSessionWorkspaceScope(session, scope);
    }
    if (!isSafePersistedSessionId(session.id) || typeof session.directory !== 'string') {
      throw new Error('Malformed session fork response');
    }
    const metadata = asRecord(session.metadata) ?? {};
    const existingVarro = asRecord(metadata.varro) ?? {};
    const scopeMetadata = createSessionWorkspaceMetadata(scope);
    const updated = await this.scope.request(
      'PATCH',
      buildScopedSessionPath(session.id, session.directory),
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

  isHiddenSession(sessionID: string | null | undefined) {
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
            this.scope.directory.getStore() ?? this.getCurrentWorkspacePath()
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

  async handleRecycleBinRequest(request: RecycleBinRequest) {
    const scopes = await Promise.all(
      this.getOpenWorkspaceRoots().map((root) => this.resolveSessionCatalogScope(root))
    );
    const entries = this.callbacks.sessionTrash
      .list()
      .filter((entry) => scopes.some((scope) => this.isSessionInCatalogScope(entry.root, scope)));
    switch (request.kind) {
      case 'list':
        return limitRecycleBinEntries(entries);
      case 'restore': {
        const entry = entries.find((candidate) => candidate.rootID === request.rootID);
        if (!entry) return false;
        const restored = await this.callbacks.sessionTrash.restore(
          request.rootID,
          entry.root.directory
        );
        if (restored) this.clearHistoryProgress();
        return Boolean(restored);
      }
      case 'delete': {
        const entry = entries.find(
          (candidate) =>
            candidate.rootID === request.rootID && candidate.deletedAt === request.deletedAt
        );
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
          if (request.deletedAt.get(entry.rootID) !== entry.deletedAt) continue;
          const rootIDs = roots.get(entry.root.directory) ?? [];
          rootIDs.push(entry.rootID);
          roots.set(entry.root.directory, rootIDs);
        }
        // Wait for every folder, even after a failure: the view reloads the bin once this
        // returns, and would keep showing chats that are deleted later.
        const results = await Promise.allSettled(
          [...roots].map(([root, rootIDs]) =>
            this.callbacks.sessionTrash.empty(
              (session) => this.deleteSessionForDirectory(session),
              root,
              rootIDs
            )
          )
        );
        const removed = results.flatMap((result) =>
          result.status === 'fulfilled' ? result.value : []
        );
        if (removed.length > 0) {
          this.callbacks.sessionState.removeSessions(
            removed.flatMap((entry) => entry.sessions.map((session) => session.id))
          );
        }
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
        return removed.map((entry) => entry.rootID);
      }
    }
  }

  async moveSessionToRecycleBin(sessionID: string) {
    const directory =
      this.getAuthorizedSession(sessionID)?.directory ?? this.scope.directory.getStore();
    const sessions = (
      (await this.scope.request(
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
      await this.scope.request(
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
      await this.scope.request(
        'POST',
        `/session/${encodeURIComponent(candidateID)}/abort`,
        // Nobody can stop its commands once the chat is in the bin.
        { hold: true },
        directory ? { directory } : undefined
      );
    }
    const entry = await this.callbacks.sessionTrash.moveToTrash(sessionID, sessions);
    if (!entry) {
      throw new Error('404 Session not found');
    }
    this.clearHistoryProgress();
    const sessionIds = entry.sessions.map((session) => session.id);
    await this.callbacks.removeSessionImages(sessionIds);
    this.callbacks.sessionState.removeSessions(sessionIds);
    return true;
  }

  async deleteSessionPermanently(sessionID: string, requestedDirectory?: string) {
    if (this.permanentlyDeletedSessionIds.has(sessionID)) return true;
    const foundDirectory = await this.lookupSessionDirectory(sessionID, requestedDirectory);
    if (!foundDirectory) throw new Error('404 Session not found');
    const sessionDirectory = this.requireAuthorizedSessionDirectory(sessionID, foundDirectory);
    if (requestedDirectory && !isSameWorkspacePath(sessionDirectory, requestedDirectory)) {
      throw new Error('404 Session not found');
    }
    await this.deleteSessionForDirectory({ id: sessionID, directory: sessionDirectory });
    this.clearHistoryProgress();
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
    const path = buildScopedSessionPath(session.id, session.directory);
    try {
      const result = await this.scope.request('DELETE', path);
      if (result !== true && (await this.sessionExistsOnServer(session.id, session.directory))) {
        throw new Error('OpenCode did not confirm session deletion');
      }
    } catch (err) {
      // Sessions can predate the server's current ID format (legacy ULIDs get
      // a 500, not a 404), which would leave their trash entries undeletable.
      // Only propagate the failure when the session still exists server-side.
      if (await this.sessionExistsOnServer(session.id, session.directory)) throw err;
    }
    // A successful DELETE can outlive the event stream. Clear the pin even if the
    // session.deleted event never arrives, including for children deleted with their root.
    await this.callbacks.pinnedSessions.setPinned(session.id, false).catch((error: unknown) => {
      logger.warn(`Failed to unpin deleted session ${session.id}`, error);
    });
    await this.callbacks.removeSessionImages([session.id]);
    this.sessionWorkspaceScopes.delete(session.id);
  }

  private async sessionExistsOnServer(sessionID: string, directory?: string) {
    try {
      await this.scope.request('GET', buildScopedSessionPath(sessionID, directory));
      return true;
    } catch (err) {
      return !isNotFoundError(err);
    }
  }

  private async lookupSessionDirectory(sessionID: string, workspaceDirectory?: string) {
    const path = buildScopedSessionPath(sessionID, workspaceDirectory);
    const readOrder = nextReadOrder();
    const session = await this.scope.request('GET', path);
    const record = asRecord(session);
    // Another session's record says nothing about this one; leave its location unknown.
    if (record?.id !== sessionID) return undefined;
    this.rememberSessionPage([record], readOrder, false);
    return typeof record.directory === 'string' && normalizeWorkspaceIdentity(record.directory)
      ? record.directory
      : undefined;
  }

  async resolveJudgeWorkspacePath(sessionID: string) {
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
}
