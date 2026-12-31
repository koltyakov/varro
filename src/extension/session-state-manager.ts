/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- Server events and persisted snapshots are validated before entering session state. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Snapshot assertions follow discriminant and bounded-field validation. */
import * as vscode from 'vscode';
import { friendlyErrorName, isAbortedAssistantError } from '../shared/error-classification';
import type { Persistence } from '../shared/persistence';
import type { ExtensionMessage, ServerEvent, SessionWorkspaceScope } from '../shared/protocol';
import {
  AUTO_APPROVE_JUDGE_TIMEOUT_MS,
  getSessionWorkspaceScopeFromMetadata,
  isSessionWorkspaceScope,
} from '../shared/protocol';
import type {
  PermissionEventProperties,
  PermissionV2AskedProperties,
  QuestionRequest,
} from '../shared/opencode-types';
import { normalizeSessionTitle } from '../shared/session-title';
import { asRecord } from '../shared/type-utils';
import { parseNativeForm } from '../shared/native-form';
import { isSameWorkspacePath, normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { logger } from './logger';

export type PendingAttentionKind = 'permission' | 'question';
export type SiblingSessionAlertKind = 'attention' | 'completed' | 'error' | 'plan-ready';
type CompletionAlertKind = 'completed' | 'plan-ready';
type AcknowledgedCompletionMarkers = Partial<Record<CompletionAlertKind, number>>;
export type SiblingSessionAlertCandidate = {
  sessionID: string;
  rootSessionID: string;
  directory: string;
  kinds: SiblingSessionAlertKind[];
};
export type PermissionAskEventType = 'permission.asked' | 'permission.v2.asked';

export type PendingAttentionEntry = {
  sessionID: string;
  kind: PendingAttentionKind;
  label: string;
  props: Record<string, unknown>;
  directory?: string;
  eventType?: PermissionAskEventType;
};

export type PendingAttentionReconciliation = {
  readonly kind: PendingAttentionKind;
  readonly mutationRevision: number;
  readonly requestGeneration: number;
  readonly workspacePath?: string;
  readonly workspaceDirectory?: string;
  readonly workspaceDirectoryIsOpenRoot?: boolean;
};

export type InterruptedSessionSnapshot = {
  id: string;
  title?: string;
  directory?: string;
};

export type BlockingRequestSnapshot = {
  id: string;
  sessionID: string;
  kind: PendingAttentionKind;
  props: Record<string, unknown>;
  directory?: string;
  workspaceScope?: SessionWorkspaceScope;
  eventType?: PermissionAskEventType;
};

export type RecoverySnapshot = {
  interruptedSessions: InterruptedSessionSnapshot[];
  blockingRequests: BlockingRequestSnapshot[];
};

export type BlockingRequestReplayOptions = {
  previousRequests?: BlockingRequestSnapshot[];
  clearResolvedEmbedded?: boolean;
  /**
   * Embedded requests that may only have lost catalog visibility. While still pending on the
   * host they are not resolved, so no synthetic reply is sent for them.
   */
  keepPendingRequestIds?: ReadonlySet<string>;
  workspacePath?: string | null;
  workspaceDirectory?: string | null;
  workspaceDirectoryIsOpenRoot?: boolean;
};

interface PersistedQuestionDefinition {
  question?: string;
  header?: string;
  multiple?: boolean;
  custom?: boolean;
  options: PersistedQuestionOption[];
}

interface PersistedQuestionOption {
  label: string;
  description?: string;
}

export type SessionBusyAttempt = {
  readonly sessionID: string;
  readonly id: number;
};

type BusyGeneration = {
  readonly attemptID?: number;
  readonly startedAt: number;
};

type TerminalEvidence = {
  readonly messageID?: string;
  readonly completedAt?: number;
  readonly failureKey?: string;
};

type TerminalWave = {
  readonly messageIDs: Set<string>;
  completedAt?: number;
  failureKey?: string;
  successorProgress: boolean;
};

export interface SessionStateListener {
  /** Called whenever any state that the status bar renders has changed. */
  onStatusChange(): void;
  /** A live root turn finished, after continuation, failure, and pending-request checks. */
  onSessionCompleted?(sessionID: string, kind: CompletionAlertKind): void;
  /** A different window can read the reply before this host receives its terminal event. */
  sessionReadAt?(sessionID: string): number | undefined;
  /** Called when routing learns or changes a session's workspace directory. */
  onSessionDirectoryChange?(): void;
  /** `readOrder` is set when the session came from a read instead of a live event. */
  onSessionMetadata?(session: Record<string, unknown>, readOrder?: number): void;
  /** Called when the user picks Open Chat on a notification about this session. */
  onOpenSession?(sessionID: string): void;
  /** Reads a session whose title or parent this host never received, within a bounded time. */
  readSession?(sessionID: string, directory?: string): Promise<Record<string, unknown> | undefined>;
  /**
   * Whether an open root's session catalog authorizes a session outside its exact folder,
   * such as a nested folder, project worktree, or moved conversation.
   */
  isCatalogSessionInWorkspace?(sessionID: string, workspacePath: string): boolean;
}

export interface NotificationGate {
  /** Whether a user-facing toast should be shown right now. */
  shouldShow(sessionID: string): boolean;
}

const INTERRUPTED_SESSIONS_KEY = 'varro.interruptedSessions';
const BLOCKING_REQUESTS_KEY = 'varro.blockingRequests';
const ACKNOWLEDGED_COMPLETIONS_KEY = 'varro.acknowledgedCompletions';
const MAX_PERSISTED_INTERRUPTED_SESSIONS = 50;
const MAX_PERSISTED_BLOCKING_REQUESTS = 100;
const MAX_PERSISTED_METADATA_ENTRIES = 20;
const MAX_PERSISTED_STRING_LENGTH = 500;
const MAX_SESSION_METADATA_ENTRIES = 200;
const MAX_DEFERRED_PROMPT_FAILURES = 100;
const MAX_DEFERRED_PROMPT_RECONCILIATIONS = 3;
const MIN_EPOCH_MILLIS = 1_000_000_000_000;
const COMPLETION_NOTIFICATION_CLOCK_SKEW_MS = 5_000;

/**
 * Owns all per-session state derived from the OpenCode event stream:
 * busy/completed/failed markers, titles, agents, and pending-attention
 * entries (blocking permission/question prompts). Persists just enough
 * so that reopening the editor after a crash can pick up where we left
 * off.
 */
export class SessionStateManager {
  private readonly busySessions = new Set<string>();
  private readonly serverBusySessions = new Set<string>();
  private readonly completedSessions = new Set<string>();
  private readonly completedSessionMarkers = new Map<string, number>();
  private readonly lastAnnouncedCompletions = new Map<
    string,
    TerminalEvidence & { observedAt: number }
  >();
  private readonly acknowledgedCompletedRoots: Map<string, AcknowledgedCompletionMarkers>;
  private readonly failedSessions = new Set<string>();
  private readonly failedSessionMarkers = new Map<string, number>();
  private readonly sessionAgents = new Map<string, string>();
  private readonly sessionTitles = new Map<string, string>();
  private readonly sessionReads = new Map<string, Promise<void>>();
  private readonly sessionDirectories = new Map<string, string>();
  private readonly sessionWorkspaceScopes = new Map<string, SessionWorkspaceScope>();
  private readonly sessionParentIDs = new Map<string, string>();
  /** Sessions known to have no parent. One in neither map may be a subagent from before a restart. */
  private readonly topLevelSessions = new Map<string, true>();
  private readonly sessionModes = new Map<string, string>();
  private readonly busyStartedAt = new Map<string, number>();
  private readonly pendingAttention = new Map<string, PendingAttentionEntry>();
  private readonly resolvedPendingAttention: Record<PendingAttentionKind, Set<string>> = {
    permission: new Set(),
    question: new Set(),
  };
  private readonly questionResponsePendingRequests = new Map<string, string>();
  private readonly deferredPermissionAttention = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly trailingTerminalsWhileBusy = new Map<string, TerminalWave>();
  private readonly serverBusyTerminalEvidence = new Map<string, TerminalEvidence>();
  private readonly blockingRequestMutations = new Set<string>();
  private readonly pendingAttentionRevisions: Record<PendingAttentionKind, number> = {
    permission: 0,
    question: 0,
  };
  private readonly pendingAttentionMutationRevisions: Record<
    PendingAttentionKind,
    Map<string, number>
  > = {
    permission: new Map(),
    question: new Map(),
  };
  private readonly pendingAttentionSessionDeletionRevisions: Record<
    PendingAttentionKind,
    Map<string, number>
  > = {
    permission: new Map(),
    question: new Map(),
  };
  private readonly activePendingAttentionReconciliations: Record<
    PendingAttentionKind,
    Map<number, number>
  > = {
    permission: new Map(),
    question: new Map(),
  };
  private readonly pendingAttentionRequestGenerations: Record<PendingAttentionKind, number> = {
    permission: 0,
    question: 0,
  };
  private readonly reconciledPendingAttentionRequestGenerations: Record<
    PendingAttentionKind,
    Map<string, number>
  > = {
    permission: new Map(),
    question: new Map(),
  };
  private readonly recoveryDeletedSessionIDs = new Set<string>();
  private readonly unclaimedInterruptedSessions = new Map<string, InterruptedSessionSnapshot>();
  private readonly busyGenerations = new Map<string, BusyGeneration[]>();
  private readonly busyEvidenceRevisions = new Map<string, number>();
  private readonly deferredPromptFailures = new Map<
    number,
    { attempt: SessionBusyAttempt; remainingReconciliations: number }
  >();
  private readonly reconcileIdleSince = new Map<string, number>();
  private persistenceQueue: Promise<void> = Promise.resolve();
  private acknowledgedCompletionRevision = 0;
  private acknowledgedCompletionPersistedRevision = 0;
  private readonly acknowledgedCompletionPendingRevisions = new Set<number>();
  private recoverySnapshotPromise: Promise<RecoverySnapshot> | undefined;
  private interruptedRecoveryLoaded = false;
  private blockingRecoveryCleanupPending = false;
  private disposed = false;
  private nextBusyAttemptID = 0;

  constructor(
    private readonly persistence: Persistence,
    private readonly listener: SessionStateListener,
    private readonly notificationGate: NotificationGate
  ) {
    this.acknowledgedCompletedRoots = validateAcknowledgedCompletions(
      this.persistence.get<unknown>(ACKNOWLEDGED_COMPLETIONS_KEY)
    );
  }

  get busy(): ReadonlySet<string> {
    return this.busySessions;
  }

  get completed(): ReadonlySet<string> {
    return this.completedSessions;
  }

  completionMarkerFor(sessionID: string): number | undefined {
    return this.completedSessionMarkers.get(sessionID);
  }

  get failed(): ReadonlySet<string> {
    return this.failedSessions;
  }

  failureMarkerFor(sessionID: string): number | undefined {
    return this.failedSessionMarkers.get(sessionID);
  }

  get pending(): ReadonlyMap<string, PendingAttentionEntry> {
    return this.pendingAttention;
  }

  get pendingForUser(): ReadonlyMap<string, PendingAttentionEntry> {
    return new Map(
      [...this.pendingAttention].filter(([id]) => !this.deferredPermissionAttention.has(id))
    );
  }

  rootSessionIdFor(sessionID: string): string {
    const visited = new Set<string>();
    let current = sessionID;
    while (!visited.has(current)) {
      visited.add(current);
      const parent = this.sessionParentIDs.get(current);
      if (!parent) return current;
      current = parent;
    }
    return sessionID;
  }

  /** This session and its subagents that are at work. */
  runningTree(sessionID: string): string[] {
    const running = [...this.busySessions].filter(
      (id) => id !== sessionID && this.sessionLineageFor(id).includes(sessionID)
    );
    return [sessionID, ...running];
  }

  sessionLineageFor(sessionID: string): string[] {
    const lineage: string[] = [];
    const visited = new Set<string>();
    let current: string | undefined = sessionID;
    while (current && !visited.has(current)) {
      lineage.push(current);
      visited.add(current);
      current = this.sessionParentIDs.get(current);
    }
    return lineage;
  }

  claimInterruptedSessions(): InterruptedSessionSnapshot[] {
    return [...this.unclaimedInterruptedSessions.values()];
  }

  acknowledgeInterruptedSessions(sessionIDs: readonly string[]): Promise<void> {
    const acknowledgedSessionIDs = new Set(sessionIDs);
    const interruptedSessions = this.getInterruptedSessionSnapshots().filter(
      (session) => !acknowledgedSessionIDs.has(session.id) || this.busySessions.has(session.id)
    );
    return this.enqueuePersistence(async () => {
      await this.persistence.set(INTERRUPTED_SESSIONS_KEY, interruptedSessions);
      for (const sessionID of acknowledgedSessionIDs) {
        this.unclaimedInterruptedSessions.delete(sessionID);
      }
    });
  }

  revealPermission(requestID: string): void {
    const request = this.pendingAttention.get(requestID);
    if (request?.kind !== 'permission') return;
    const timer = this.deferredPermissionAttention.get(requestID);
    if (!timer) return;
    clearTimeout(timer);
    this.deferredPermissionAttention.delete(requestID);
    this.showBlockingNotification(requestID, request);
    this.listener.onStatusChange();
  }

  titleFor(sessionID: string): string | undefined {
    return this.getSessionMetadata(this.sessionTitles, sessionID);
  }

  /**
   * Reads the title of a chat named before this host connected, which no live event will repeat.
   * Returns undefined when there is nothing to wait for. The promise never rejects.
   */
  loadTitle(sessionID: string): Promise<void> | undefined {
    return this.titleFor(sessionID) ? undefined : this.loadSession(sessionID);
  }

  /**
   * Finds out whether a session created before this host connected is a subagent.
   * Returns undefined when that is already known. The promise never rejects.
   */
  loadParent(sessionID: string): Promise<void> | undefined {
    return this.isIgnoredBackgroundSession(sessionID) ||
      this.getSessionMetadata(this.topLevelSessions, sessionID)
      ? undefined
      : this.loadSession(sessionID);
  }

  private loadSession(sessionID: string): Promise<void> | undefined {
    if (this.disposed || !this.listener.readSession) return undefined;
    const active = this.sessionReads.get(sessionID);
    if (active) return active;
    const read = this.listener
      .readSession(sessionID, this.directoryFor(sessionID))
      .then((session) => {
        // A deletion received during the read is newer than its result.
        if (!session || this.sessionReads.get(sessionID) !== read) return;
        let changed = this.rememberSessionParent(sessionID, getString(session.parentID));
        const title = normalizeSessionTitle(getString(session.title));
        // So is a rename.
        if (title && !this.titleFor(sessionID)) {
          this.setSessionMetadata(this.sessionTitles, sessionID, title);
          changed = true;
        }
        if (changed) this.listener.onStatusChange();
      })
      .catch(() => {
        // An unnamed notification is better than a missing one. The next one retries.
      })
      .finally(() => {
        if (this.sessionReads.get(sessionID) === read) this.sessionReads.delete(sessionID);
      });
    this.sessionReads.set(sessionID, read);
    return read;
  }

  /**
   * Records a parent, or its absence, from a complete session record.
   * Returns whether that removed a completion wrongly shown for a subagent.
   */
  private rememberSessionParent(sessionID: string, parentID: string | undefined): boolean {
    if (!parentID) {
      if (!this.sessionParentIDs.has(sessionID))
        this.setSessionMetadata(this.topLevelSessions, sessionID, true);
      return false;
    }
    this.topLevelSessions.delete(sessionID);
    this.setSessionMetadata(this.sessionParentIDs, sessionID, parentID);
    return this.deleteCompletedSession(sessionID);
  }

  isPlanSession(sessionID: string): boolean {
    return this.getSessionMetadata(this.sessionAgents, sessionID) === 'plan';
  }

  setSessionAgent(sessionID: string, agent: string): void {
    if (!sessionID || !agent) return;
    if (this.rememberSessionAgent(sessionID, agent)) this.listener.onStatusChange();
  }

  setSessionUnreadState(
    sessionID: string,
    kind: CompletionAlertKind,
    unread: boolean,
    directory?: string,
    markerAt?: number
  ): void {
    if (!unread) {
      if (kind === 'plan-ready') this.acknowledgePlanSession(sessionID, markerAt);
      else this.acknowledgeCompletedSession(sessionID, markerAt);
      return;
    }
    if (directory) this.setSessionDirectory(sessionID, directory);
    if (this.isIgnoredBackgroundSession(sessionID)) {
      if (this.deleteCompletedSession(sessionID)) this.listener.onStatusChange();
      return;
    }
    if (
      this.hasPendingAttentionForSessionTree(sessionID) ||
      this.isQuestionResponsePending(sessionID)
    ) {
      return;
    }
    const rootSessionID = this.rootSessionIdFor(sessionID);
    const acknowledgedAt = this.acknowledgedCompletedRoots.get(rootSessionID)?.[kind];
    if (markerAt !== undefined && markerAt <= (this.listener.sessionReadAt?.(sessionID) ?? -1))
      return;
    if (acknowledgedAt !== undefined && markerAt !== undefined && markerAt <= acknowledgedAt) {
      return;
    }
    if (this.busySessions.has(sessionID)) return;
    const completedAt = this.completedSessionMarkers.get(sessionID);
    if (completedAt !== undefined && markerAt !== undefined && markerAt < completedAt) return;
    if (kind === 'plan-ready') {
      this.setSessionMetadata(this.sessionAgents, sessionID, 'plan');
    } else {
      this.sessionAgents.delete(sessionID);
    }
    const changed = this.addCompletedSession(sessionID, markerAt);
    if (changed) this.listener.onStatusChange();
  }

  directoryFor(sessionID: string): string | undefined {
    const directory = this.getSessionMetadata(this.sessionDirectories, sessionID);
    if (directory) return directory;
    const rootSessionID = this.rootSessionIdFor(sessionID);
    return rootSessionID === sessionID
      ? undefined
      : this.getSessionMetadata(this.sessionDirectories, rootSessionID);
  }

  getSiblingAlertCandidates(): SiblingSessionAlertCandidate[] {
    const candidates = new Map<
      string,
      {
        sessionID: string;
        rootSessionID: string;
        directory: string;
        kinds: Set<SiblingSessionAlertKind>;
      }
    >();
    const add = (sessionID: string, kind: SiblingSessionAlertKind) => {
      const rootSessionID = this.rootSessionIdFor(sessionID);
      const directory = this.directoryFor(sessionID);
      if (!directory) return;
      const existing = candidates.get(rootSessionID);
      if (existing) {
        existing.kinds.add(kind);
        return;
      }
      candidates.set(rootSessionID, {
        sessionID,
        rootSessionID,
        directory,
        kinds: new Set([kind]),
      });
    };

    for (const request of this.pendingForUser.values()) add(request.sessionID, 'attention');
    for (const sessionID of this.failedSessions) add(sessionID, 'error');
    for (const sessionID of this.completedSessions) {
      add(sessionID, this.isPlanSession(sessionID) ? 'plan-ready' : 'completed');
    }

    return [...candidates.values()]
      .map((candidate) => ({ ...candidate, kinds: [...candidate.kinds].toSorted() }))
      .toSorted(
        (left, right) =>
          left.directory.localeCompare(right.directory) ||
          left.rootSessionID.localeCompare(right.rootSessionID)
      );
  }

  isSessionInWorkspace(sessionID: string, workspacePath: string | null | undefined): boolean {
    return this.getSessionWorkspaceMatch(sessionID, workspacePath) ?? false;
  }

  isSessionVisibleInWorkspace(
    sessionID: string,
    workspacePath: string | null | undefined,
    workspaceDirectory: string | null | undefined,
    workspaceDirectoryIsOpenRoot: boolean
  ): boolean {
    if (this.isSessionInWorkspace(sessionID, workspacePath)) return true;
    if (!workspaceDirectory || !this.isSessionInWorkspace(sessionID, workspaceDirectory)) {
      return false;
    }
    return !workspaceDirectoryIsOpenRoot || this.workspaceScopeFor(sessionID) === 'workspace';
  }

  /**
   * Visibility for presenting pending attention: the exact workspace rules plus sessions the
   * workspace's session catalog authorizes. Snapshot omission handling keeps the narrower rule.
   */
  isSessionAttentionVisibleInWorkspace(
    sessionID: string,
    workspacePath: string | null | undefined,
    workspaceDirectory: string | null | undefined,
    workspaceDirectoryIsOpenRoot: boolean
  ): boolean {
    return (
      this.isSessionVisibleInWorkspace(
        sessionID,
        workspacePath,
        workspaceDirectory,
        workspaceDirectoryIsOpenRoot
      ) ||
      Boolean(
        workspacePath && this.listener.isCatalogSessionInWorkspace?.(sessionID, workspacePath)
      )
    );
  }

  workspaceScopeFor(sessionID: string): SessionWorkspaceScope {
    for (const lineageSessionID of this.sessionLineageFor(sessionID)) {
      const scope = this.sessionWorkspaceScopes.get(lineageSessionID);
      if (scope) return scope;
    }
    return 'folder';
  }

  getSessionWorkspaceMatch(
    sessionID: string,
    workspacePath: string | null | undefined
  ): boolean | undefined {
    const normalizedWorkspace = normalizeWorkspaceIdentity(workspacePath);
    if (!normalizedWorkspace) return true;
    const directory = this.getSessionMetadata(this.sessionDirectories, sessionID);
    return directory ? isSameWorkspacePath(directory, workspacePath) : undefined;
  }

  removeSessions(sessionIDs: Iterable<string>): void {
    let changed = false;
    for (const sessionID of sessionIDs) {
      changed = this.removeSession(sessionID) || changed;
    }
    if (changed) {
      this.listener.onStatusChange();
      void this.persist();
    }
  }

  /**
   * Drops sessions outside the open folders. `retain` keeps sessions whose owning root is
   * still open through its session catalog, such as worktrees and moved conversations.
   */
  removeSessionsOutsideWorkspaceDirectories(
    workspaceDirectories: readonly string[],
    retain?: (sessionID: string) => boolean
  ): string[] {
    const removed = [...this.sessionDirectories]
      .filter(
        ([sessionID, directory]) =>
          workspaceDirectories.every(
            (workspaceDirectory) => !isSameWorkspacePath(directory, workspaceDirectory)
          ) && !retain?.(sessionID)
      )
      .map(([sessionID]) => sessionID);
    this.removeSessions(removed);
    return removed;
  }

  clearCompletedInWorkspace(workspacePath: string | null | undefined): void {
    let changed = false;
    for (const sessionID of this.completedSessions) {
      if (this.isPlanSession(sessionID) || !this.isSessionInWorkspace(sessionID, workspacePath)) {
        continue;
      }
      const acknowledgedAt = this.completedSessionMarkers.get(sessionID);
      this.deleteCompletedSession(sessionID);
      this.acknowledgeCompletedRoot(this.rootSessionIdFor(sessionID), 'completed', acknowledgedAt);
      changed = true;
    }
    if (changed) this.listener.onStatusChange();
  }

  acknowledgeCompletedSession(sessionID: string, acknowledgedAt?: number): void {
    this.acknowledgeSessionCompletion(sessionID, 'completed', acknowledgedAt);
  }

  acknowledgePlanSession(sessionID: string, acknowledgedAt?: number): void {
    this.acknowledgeSessionCompletion(sessionID, 'plan-ready', acknowledgedAt);
  }

  private acknowledgeSessionCompletion(
    sessionID: string,
    kind: CompletionAlertKind,
    acknowledgedAt: number | undefined
  ): void {
    const rootSessionID = this.rootSessionIdFor(sessionID);
    let markerAt = getNumber(acknowledgedAt);
    if (markerAt === undefined) {
      for (const completedSessionID of this.completedSessions) {
        if (this.rootSessionIdFor(completedSessionID) !== rootSessionID) continue;
        const completedKind = this.isPlanSession(completedSessionID) ? 'plan-ready' : 'completed';
        if (completedKind !== kind) continue;
        const completedAt = this.completedSessionMarkers.get(completedSessionID);
        if (completedAt !== undefined) markerAt = Math.max(markerAt ?? completedAt, completedAt);
      }
    }
    this.acknowledgeCompletedRoot(rootSessionID, kind, markerAt);
    let changed = false;
    for (const completedSessionID of this.completedSessions) {
      if (this.rootSessionIdFor(completedSessionID) !== rootSessionID) continue;
      const completedKind = this.isPlanSession(completedSessionID) ? 'plan-ready' : 'completed';
      if (completedKind !== kind) continue;
      const completedAt = this.completedSessionMarkers.get(completedSessionID);
      if (markerAt !== undefined && completedAt !== undefined && completedAt > markerAt) continue;
      this.deleteCompletedSession(completedSessionID);
      changed = true;
    }
    if (changed) this.listener.onStatusChange();
  }

  /**
   * Optimistically marks a session busy the moment a prompt is forwarded to
   * the server. opencode admits a prompt and only later emits the SSE
   * `session.status { busy }` event; on fast turns the finish (idle /
   * step.ended) can arrive before that busy event, leaving the session
   * untracked so `finishBusySession` drops the completion. Pre-marking here
   * guarantees the busy marker is in place before any finish event lands,
   * eliminating the missed-finish race for ping-style turns.
   */
  markSessionBusy(sessionID: string): SessionBusyAttempt | undefined {
    if (!sessionID) return undefined;
    this.touchSessionMetadata(sessionID);
    this.lastAnnouncedCompletions.delete(sessionID);
    const attempt = { sessionID, id: ++this.nextBusyAttemptID };
    this.addBusyGeneration(sessionID, attempt.id);
    if (this.markBusyInternal(sessionID)) {
      this.listener.onStatusChange();
      void this.persist();
    }
    return attempt;
  }

  reconcilePromptFailure(attempt: SessionBusyAttempt, serverStatus: unknown): void {
    this.deferredPromptFailures.delete(attempt.id);
    const generations = this.busyGenerations.get(attempt.sessionID);
    const generationIndex = generations?.findIndex((entry) => entry.attemptID === attempt.id) ?? -1;
    if (!generations || generationIndex < 0) return;
    generations.splice(generationIndex, 1);
    if (generations.length === 0) this.busyGenerations.delete(attempt.sessionID);

    const statusType = getString(asRecord(serverStatus)?.type);
    let changed = false;
    if (statusType === 'busy' || statusType === 'retry') {
      if (generations.length === 0) this.addServerBusyGeneration(attempt.sessionID);
      changed = this.markBusyInternal(attempt.sessionID);
    } else if ((serverStatus === undefined || statusType === 'idle') && generations.length === 0) {
      changed = this.clearBusy(attempt.sessionID);
    } else if (generations.length > 0) {
      this.busyStartedAt.set(attempt.sessionID, generations[0]!.startedAt);
    }
    if (changed) {
      this.listener.onStatusChange();
      void this.persist();
    }
  }

  deferPromptFailure(attempt: SessionBusyAttempt): void {
    if (
      !this.busyGenerations
        .get(attempt.sessionID)
        ?.some((generation) => generation.attemptID === attempt.id)
    ) {
      return;
    }
    this.deferredPromptFailures.set(attempt.id, {
      attempt,
      remainingReconciliations: MAX_DEFERRED_PROMPT_RECONCILIATIONS,
    });
    this.busyEvidenceRevisions.set(
      attempt.sessionID,
      (this.busyEvidenceRevisions.get(attempt.sessionID) ?? 0) + 1
    );
    while (this.deferredPromptFailures.size > MAX_DEFERRED_PROMPT_FAILURES) {
      const oldest = this.deferredPromptFailures.values().next().value?.attempt;
      if (!oldest) break;
      this.reconcilePromptFailure(oldest, undefined);
    }
  }

  handleServerEvent(event: ServerEvent, readOrder?: number): void {
    if (this.disposed) return;
    const { type, properties: props } = event;
    let changed = false;
    this.rememberEventWorkspace(event);
    if (type.startsWith('session.next.') && type !== 'session.next.step.ended') {
      const sessionID = getString(asRecord(props)?.sessionID);
      if (sessionID) this.noteSuccessorProgress(sessionID);
    }

    switch (type) {
      case 'session.created':
      case 'session.updated': {
        const session = asRecord(props?.info);
        if (session) this.listener.onSessionMetadata?.(session, readOrder);
        changed =
          this.rememberSessionMetadata(
            asRecord(props?.info) ?? undefined,
            getString(props?.sessionID),
            // Live updates can be partial, so a missing parent there proves nothing.
            type === 'session.created' || readOrder !== undefined
          ) || changed;
        break;
      }
      case 'session.deleted': {
        const sessionID = getString(props?.sessionID) || getString(asRecord(props?.info)?.id);
        if (!sessionID) break;
        changed = this.removeSession(sessionID) || changed;
        break;
      }
      case 'session.status': {
        const sessionID = getString(props?.sessionID);
        const statusType = getString(asRecord(props?.status)?.type);
        if (!sessionID || !statusType) break;
        this.clearQuestionResponsePending(sessionID);
        if (statusType === 'busy' || statusType === 'retry') {
          this.serverBusySessions.add(sessionID);
          this.addServerBusyGeneration(sessionID);
          changed = this.markBusyInternal(sessionID) || changed;
        } else if (statusType === 'idle') {
          // `session.status { idle }` is opencode's authoritative turn-finish
          // signal (emitted by the run-state Runner's onIdle). Treat it as a
          // primary completion path so a fast turn whose step.ended/message
          // events lag or are missed still settles immediately.
          this.serverBusySessions.delete(sessionID);
          changed =
            this.finishBusySession(
              sessionID,
              this.takeServerBusyTerminalEvidence(sessionID, getNumber(props?.timestamp)),
              false,
              true
            ) || changed;
        }
        break;
      }
      case 'session.idle': {
        // The deprecated `session.idle` event is published alongside
        // `session.status { idle }` (see opencode session/status.ts) and shares
        // the same meaning; finish on it too so either signal recovers the UI.
        const sessionID = getString(props?.sessionID);
        if (!sessionID) break;
        this.clearQuestionResponsePending(sessionID);
        this.serverBusySessions.delete(sessionID);
        changed =
          this.finishBusySession(
            sessionID,
            this.takeServerBusyTerminalEvidence(sessionID),
            false,
            true
          ) || changed;
        break;
      }
      case 'session.next.step.ended': {
        if (props?.executionContinues === true) break;
        const sessionID = getString(props?.sessionID);
        if (!sessionID || isContinuationFinish(getString(props?.finish))) break;
        changed =
          this.finishBusySession(
            sessionID,
            {
              messageID: getString(props?.assistantMessageID),
              completedAt: getNumber(props?.timestamp),
            },
            true
          ) || changed;
        break;
      }
      case 'session.next.prompted':
      case 'session.next.prompt.admitted': {
        const sessionID = getString(props?.sessionID);
        if (sessionID) {
          if (type === 'session.next.prompt.admitted')
            this.serverBusyTerminalEvidence.delete(sessionID);
          const completion = this.lastAnnouncedCompletions.get(sessionID);
          const promptedAt = getNumber(props?.timestamp);
          if (
            promptedAt === undefined ||
            completion?.completedAt === undefined ||
            promptedAt > completion.completedAt
          )
            this.lastAnnouncedCompletions.delete(sessionID);
        }
        break;
      }
      case 'session.next.agent.switched': {
        const sessionID = getString(props?.sessionID);
        const agent = getString(props?.agent);
        if (sessionID && agent) changed = this.rememberSessionAgent(sessionID, agent) || changed;
        break;
      }
      case 'session.error': {
        const sessionID = getString(props?.sessionID);
        if (!sessionID) break;
        this.clearQuestionResponsePending(sessionID);
        const error = asRecord(props?.error);
        changed =
          (error && isAbortedErrorRecord(error)
            ? this.clearAbortedSession(sessionID)
            : this.failBusySession(sessionID, error ?? undefined, {
                messageID: getString(asRecord(props)?.messageID),
                failureKey: terminalFailureKey(error ?? undefined),
              })) || changed;
        break;
      }
      case 'message.updated': {
        const info = asRecord(props?.info);
        const sessionID = getString(info?.sessionID);
        if (!sessionID) break;

        const agent = getString(info?.agent);
        if (agent) {
          changed = this.rememberSessionAgent(sessionID, agent) || changed;
        }

        const mode = getString(info?.mode);
        if (mode) {
          this.setSessionMetadata(this.sessionModes, sessionID, mode);
          if (this.isIgnoredBackgroundSession(sessionID)) {
            changed = this.deleteCompletedSession(sessionID) || changed;
          }
        }

        if (getString(info?.role) !== 'assistant') {
          if (getString(info?.role) === 'user') {
            this.noteSuccessorProgress(sessionID);
            // V1 can deliver the new user message without a prompt admission event.
            const previous = this.lastAnnouncedCompletions.get(sessionID);
            const createdAt = getNumber(asRecord(info?.time)?.created);
            if (
              previous &&
              createdAt !== undefined &&
              createdAt > (previous.completedAt ?? previous.observedAt)
            )
              this.lastAnnouncedCompletions.delete(sessionID);
          }
          break;
        }

        const error = asRecord(info?.error);
        if (!error && typeof asRecord(info?.time)?.completed !== 'number') {
          this.noteSuccessorProgress(sessionID);
        }
        if (!error) {
          changed = this.deleteFailedSession(sessionID) || changed;
        }
        if (error || typeof asRecord(info?.time)?.completed === 'number') {
          if (error) {
            changed =
              this.failBusySession(sessionID, error, {
                messageID: getString(info?.id),
                completedAt: getNumber(asRecord(info?.time)?.completed),
                failureKey: terminalFailureKey(error),
              }) || changed;
          } else if (!isContinuationFinish(getString(info?.finish))) {
            changed =
              this.finishBusySession(
                sessionID,
                {
                  messageID: getString(info?.id),
                  completedAt: getNumber(asRecord(info?.time)?.completed),
                },
                true
              ) || changed;
          }
        }
        break;
      }
      // `permission.updated` is OpenCode's legacy name for a pending
      // permission request; the webview treats it as an ask, so track it
      // here too to keep host and webview attention state in agreement.
      case 'permission.updated':
      case 'permission.asked':
      case 'permission.v2.asked': {
        const propsRecord = asRecord(props);
        const requestProps = asRecord(propsRecord?.info) || propsRecord;
        changed =
          (requestProps
            ? this.trackBlockingRequest(
                'permission',
                requestProps,
                type === 'permission.v2.asked' ? 'permission.v2.asked' : 'permission.asked'
              )
            : false) || changed;
        break;
      }
      case 'permission.replied':
      case 'permission.v2.replied': {
        const propsRecord = asRecord(props);
        const requestProps = asRecord(propsRecord?.info) || propsRecord;
        changed =
          this.clearBlockingRequest(
            'permission',
            getString(requestProps?.id) ||
              getString(requestProps?.permissionID) ||
              getString(requestProps?.requestID),
            getString(requestProps?.sessionID)
          ) || changed;
        break;
      }
      case 'question.asked':
      case 'question.v2.asked': {
        changed = (props ? this.trackBlockingRequest('question', props) : false) || changed;
        break;
      }
      case 'question.replied':
      case 'question.rejected':
      case 'question.v2.replied':
      case 'question.v2.rejected': {
        changed =
          this.clearBlockingRequest(
            'question',
            getString(props?.requestID) || getString(props?.id),
            getString(props?.sessionID)
          ) || changed;
        break;
      }
    }

    if (changed) {
      this.listener.onStatusChange();
      void this.persist();
    }
  }

  persist(): Promise<void> {
    const interruptedSessions = this.getInterruptedSessionSnapshots();
    const blockingRequests = this.getBlockingRequestSnapshots();
    const acknowledgedCompletions = Object.fromEntries(
      [...this.acknowledgedCompletedRoots].map(([rootSessionID, markers]) => [
        rootSessionID,
        { ...markers },
      ])
    );
    return this.enqueuePersistence(async () => {
      const results = await Promise.allSettled([
        Promise.resolve().then(() =>
          this.persistence.set(INTERRUPTED_SESSIONS_KEY, interruptedSessions)
        ),
        Promise.resolve().then(() => this.persistence.set(BLOCKING_REQUESTS_KEY, blockingRequests)),
        Promise.resolve().then(() =>
          this.persistence.set(ACKNOWLEDGED_COMPLETIONS_KEY, acknowledgedCompletions)
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') {
          logger.warn(
            `Failed to persist session state: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
          );
        }
      }
    });
  }

  flush(): Promise<void> {
    return this.persistenceQueue;
  }

  consumeRecoverySnapshot(): Promise<RecoverySnapshot> {
    if (this.recoverySnapshotPromise) return this.recoverySnapshotPromise;

    const operation = this.enqueuePersistence(async () => {
      if (!this.interruptedRecoveryLoaded) {
        const persistedInterruptedSessions = validateInterruptedSessionSnapshots(
          this.persistence.get<unknown>(INTERRUPTED_SESSIONS_KEY)
        );
        this.interruptedRecoveryLoaded = true;
        for (const session of persistedInterruptedSessions) {
          if (!this.unclaimedInterruptedSessions.has(session.id)) {
            this.unclaimedInterruptedSessions.set(session.id, session);
          }
          const directory = trimOptionalString(session.directory);
          if (directory) this.setSessionDirectory(session.id, directory);
        }
      }
      const rawBlockingRequests = this.persistence.get<unknown>(BLOCKING_REQUESTS_KEY);
      const blockingRequests = validateBlockingRequestSnapshots(rawBlockingRequests);
      if (rawBlockingRequests !== undefined) this.blockingRecoveryCleanupPending = true;

      // Merge before yielding so subsequent server events always win. Current
      // process state includes both request replies and session deletions.
      const recoveredSessionIDs = new Set(blockingRequests.map((item) => item.sessionID));
      for (const sessionID of this.recoveryDeletedSessionIDs) {
        if (!recoveredSessionIDs.has(sessionID)) this.recoveryDeletedSessionIDs.delete(sessionID);
      }
      this.mergeBlockingRequests(blockingRequests);
      const blockingCleanup = await Promise.resolve()
        .then(() => this.persistence.remove(BLOCKING_REQUESTS_KEY))
        .then(
          () => true,
          (reason: unknown) => {
            logger.warn(
              `Failed to clean up recovered session state (${BLOCKING_REQUESTS_KEY}): ${reason instanceof Error ? reason.message : String(reason)}`
            );
            return false;
          }
        );
      if (blockingCleanup) {
        this.blockingRequestMutations.clear();
        this.recoveryDeletedSessionIDs.clear();
        this.blockingRecoveryCleanupPending = false;
      }
      return {
        interruptedSessions: this.claimInterruptedSessions(),
        blockingRequests: this.getBlockingRequestSnapshots(),
      };
    });
    this.recoverySnapshotPromise = operation;
    const clear = () => {
      if (this.recoverySnapshotPromise === operation) this.recoverySnapshotPromise = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }

  beginPendingAttentionReconciliation(
    kind: PendingAttentionKind,
    workspacePath?: string,
    workspaceDirectory?: string,
    workspaceDirectoryIsOpenRoot = false
  ): PendingAttentionReconciliation {
    const requestGeneration = this.pendingAttentionRequestGenerations[kind] + 1;
    this.pendingAttentionRequestGenerations[kind] = requestGeneration;
    const mutationRevision = this.pendingAttentionRevisions[kind];
    this.activePendingAttentionReconciliations[kind].set(requestGeneration, mutationRevision);
    return {
      kind,
      mutationRevision,
      requestGeneration,
      workspacePath,
      workspaceDirectory,
      workspaceDirectoryIsOpenRoot,
    };
  }

  /**
   * Applies a pending snapshot. `coveredSessionIDs` names catalog sessions outside the exact
   * workspace whose directories the snapshot queried, so their omissions also count as resolved.
   */
  reconcilePendingAttention(
    kind: PendingAttentionKind,
    requests: readonly unknown[],
    reconciliation: PendingAttentionReconciliation = this.beginPendingAttentionReconciliation(kind),
    coveredSessionIDs?: ReadonlySet<string>
  ): void {
    try {
      if (reconciliation.kind !== kind) {
        throw new Error(`Pending attention reconciliation kind mismatch: ${kind}`);
      }
      const mutationRevision = this.activePendingAttentionReconciliations[kind].get(
        reconciliation.requestGeneration
      );
      if (mutationRevision === undefined) return;
      const workspaceKey = normalizeWorkspaceIdentity(reconciliation.workspacePath) ?? '*';
      const reconciledGeneration =
        this.reconciledPendingAttentionRequestGenerations[kind].get(workspaceKey) ?? 0;
      if (reconciliation.requestGeneration < reconciledGeneration) {
        return;
      }
      this.reconciledPendingAttentionRequestGenerations[kind].set(
        workspaceKey,
        reconciliation.requestGeneration
      );
      this.applyPendingAttentionSnapshot(
        kind,
        requests,
        mutationRevision,
        reconciliation.workspacePath,
        reconciliation.workspaceDirectory,
        reconciliation.workspaceDirectoryIsOpenRoot ?? false,
        coveredSessionIDs
      );
    } finally {
      this.finishPendingAttentionReconciliation(reconciliation);
    }
  }

  finishPendingAttentionReconciliation(reconciliation: PendingAttentionReconciliation): void {
    this.activePendingAttentionReconciliations[reconciliation.kind].delete(
      reconciliation.requestGeneration
    );
    this.prunePendingAttentionMutationMetadata(reconciliation.kind);
  }

  private applyPendingAttentionSnapshot(
    kind: PendingAttentionKind,
    requests: readonly unknown[],
    startedAtRevision: number,
    workspacePath?: string,
    workspaceDirectory?: string,
    workspaceDirectoryIsOpenRoot = false,
    coveredSessionIDs?: ReadonlySet<string>
  ): void {
    const snapshotCandidates = requests
      .map((value) => {
        const props = asRecord(asRecord(value)?.info) || asRecord(value);
        if (!props) return undefined;
        const id = getBlockingRequestID(props);
        const sessionID = getString(props.sessionID);
        return id && sessionID ? { id, sessionID, props } : undefined;
      })
      .filter(
        (item): item is { id: string; sessionID: string; props: Record<string, unknown> } =>
          item !== undefined
      );
    const snapshots = snapshotCandidates.filter(
      (snapshot) => !this.resolvedPendingAttention[kind].has(snapshot.id)
    );
    const snapshotIDs = new Set(snapshots.map((item) => item.id));
    let changed = false;

    for (const [id, request] of this.pendingAttention) {
      if (request.kind !== kind || snapshotIDs.has(id)) continue;
      if (
        workspacePath &&
        !coveredSessionIDs?.has(request.sessionID) &&
        !this.isSessionVisibleInWorkspace(
          request.sessionID,
          workspacePath,
          workspaceDirectory,
          workspaceDirectoryIsOpenRoot
        )
      ) {
        continue;
      }
      if ((this.pendingAttentionMutationRevisions[kind].get(id) ?? 0) > startedAtRevision) {
        continue;
      }
      this.blockingRequestMutations.add(id);
      this.clearDeferredPermissionAttention(id);
      this.rememberResolvedPendingAttention(kind, id);
      if (kind === 'question') this.rememberQuestionResponsePending(id, request.sessionID);
      this.pendingAttention.delete(id);
      changed = true;
    }

    for (const snapshot of snapshots) {
      if (
        (this.pendingAttentionMutationRevisions[kind].get(snapshot.id) ?? 0) > startedAtRevision ||
        (this.pendingAttentionSessionDeletionRevisions[kind].get(snapshot.sessionID) ?? 0) >
          startedAtRevision
      ) {
        continue;
      }
      if (this.pendingAttention.has(snapshot.id)) continue;
      changed =
        this.trackBlockingRequest(
          kind,
          snapshot.props,
          kind === 'permission' ? 'permission.asked' : undefined,
          false
        ) || changed;
    }

    if (changed) {
      this.listener.onStatusChange();
      void this.persist();
    }
  }

  private enqueuePersistence<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.persistenceQueue.then(operation);
    this.persistenceQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private persistAcknowledgedCompletions(): void {
    if (
      this.acknowledgedCompletionPendingRevisions.has(this.acknowledgedCompletionRevision) ||
      this.acknowledgedCompletionPersistedRevision >= this.acknowledgedCompletionRevision
    ) {
      return;
    }
    const revision = this.acknowledgedCompletionRevision;
    const snapshot = Object.fromEntries(
      [...this.acknowledgedCompletedRoots].map(([rootSessionID, markers]) => [
        rootSessionID,
        { ...markers },
      ])
    );
    this.acknowledgedCompletionPendingRevisions.add(revision);
    const operation = this.enqueuePersistence(async () => {
      try {
        await this.persistence.set(ACKNOWLEDGED_COMPLETIONS_KEY, snapshot);
        this.acknowledgedCompletionPersistedRevision = Math.max(
          this.acknowledgedCompletionPersistedRevision,
          revision
        );
      } catch (err) {
        logger.warn(
          `Failed to persist completed-session acknowledgements: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    });
    void operation.finally(() => {
      this.acknowledgedCompletionPendingRevisions.delete(revision);
    });
  }

  private mergeBlockingRequests(snapshots: BlockingRequestSnapshot[]): void {
    for (const item of snapshots) {
      if (this.recoveryDeletedSessionIDs.has(item.sessionID)) continue;
      if (item.workspaceScope) {
        this.setSessionMetadata(this.sessionWorkspaceScopes, item.sessionID, item.workspaceScope);
      }
      if (this.pendingAttention.has(item.id) || this.blockingRequestMutations.has(item.id))
        continue;
      const pending: PendingAttentionEntry = {
        sessionID: item.sessionID,
        kind: item.kind,
        label:
          item.kind === 'question'
            ? describeQuestionRequest(item.props)
            : describePermissionRequest(item.props),
        props: item.props,
        directory: trimOptionalString(item.directory),
      };
      if (item.eventType) pending.eventType = item.eventType;
      this.pendingAttention.set(item.id, pending);
      if (item.kind === 'permission') this.deferPermissionAttention(item.id);
      const directory = trimOptionalString(item.directory);
      if (directory) {
        this.setSessionDirectory(item.sessionID, directory);
      }
    }
  }

  replayBlockingRequests(
    post: (message: ExtensionMessage) => void,
    hiddenSessionIds: ReadonlySet<string>,
    options?: BlockingRequestReplayOptions
  ) {
    const currentRequests = [...this.pendingAttention.entries()]
      .map(([id, request]) => ({
        id,
        sessionID: request.sessionID,
        kind: request.kind,
        props: request.props,
        eventType: request.eventType,
      }))
      .filter(
        (item) =>
          !hiddenSessionIds.has(item.sessionID) &&
          this.isSessionAttentionVisibleInWorkspace(
            item.sessionID,
            options?.workspacePath,
            options?.workspaceDirectory,
            options?.workspaceDirectoryIsOpenRoot ?? false
          )
      );
    const currentRequestIds = new Set(currentRequests.map((item) => item.id));

    if (options?.clearResolvedEmbedded) {
      for (const item of options.previousRequests || []) {
        if (hiddenSessionIds.has(item.sessionID) || currentRequestIds.has(item.id)) continue;
        if (options.keepPendingRequestIds?.has(item.id) && this.pendingAttention.has(item.id)) {
          continue;
        }
        if (item.kind === 'question') {
          post({
            type: 'server/event',
            payload: {
              type: 'question.replied',
              properties: {
                id: item.id,
                requestID: item.id,
                sessionID: item.sessionID,
              },
            },
          });
          continue;
        }

        post(
          item.eventType === 'permission.v2.asked'
            ? {
                type: 'server/event',
                payload: {
                  type: 'permission.v2.replied',
                  properties: {
                    requestID: item.id,
                    sessionID: item.sessionID,
                    reply: null,
                  },
                },
              }
            : {
                type: 'server/event',
                payload: {
                  type: 'permission.replied',
                  properties: {
                    id: item.id,
                    permissionID: item.id,
                    requestID: item.id,
                    sessionID: item.sessionID,
                  },
                },
              }
        );
      }
    }

    for (const item of currentRequests) {
      if (item.kind === 'question') {
        post({
          type: 'server/event',
          payload: {
            type: 'question.asked',
            properties: item.props as QuestionRequest,
          },
        });
        continue;
      }

      post(
        item.eventType === 'permission.v2.asked'
          ? {
              type: 'server/event',
              payload: {
                type: 'permission.v2.asked',
                properties: item.props as PermissionV2AskedProperties,
              },
            }
          : {
              type: 'server/event',
              payload: {
                type: 'permission.asked',
                properties: item.props as PermissionEventProperties,
              },
            }
      );
    }
  }

  describeSessionSuffix(sessionID: string): string {
    const title = this.getSessionMetadata(this.sessionTitles, sessionID)?.trim();
    return title ? ` for "${title}"` : '';
  }

  private getInterruptedSessionSnapshots(): InterruptedSessionSnapshot[] {
    const snapshots = new Map(this.unclaimedInterruptedSessions);
    for (const id of this.busySessions) {
      if (this.isIgnoredBackgroundSession(id)) continue;
      const snapshot: InterruptedSessionSnapshot = {
        id,
        title: trimOptionalString(
          this.getSessionMetadata(this.sessionTitles, id)?.trim() || undefined
        ),
      };
      const directory = trimOptionalString(this.getSessionMetadata(this.sessionDirectories, id));
      if (directory) snapshot.directory = directory;
      snapshots.set(id, snapshot);
    }
    return [...snapshots.values()]
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .slice(0, MAX_PERSISTED_INTERRUPTED_SESSIONS)
      .map((session) => ({ ...session }));
  }

  private getBlockingRequestSnapshots(): BlockingRequestSnapshot[] {
    return [...this.pendingAttention.entries()]
      .map(([id, request]) => {
        const snapshot: BlockingRequestSnapshot = {
          id,
          sessionID: request.sessionID,
          kind: request.kind,
          props: this.serializeBlockingRequestProps(request.kind, request.props),
          directory: trimOptionalString(
            request.directory || this.getSessionMetadata(this.sessionDirectories, request.sessionID)
          ),
        };
        if (request.eventType) snapshot.eventType = request.eventType;
        if (this.workspaceScopeFor(request.sessionID) === 'workspace') {
          snapshot.workspaceScope = 'workspace';
        }
        return snapshot;
      })
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .slice(0, MAX_PERSISTED_BLOCKING_REQUESTS);
  }

  private serializeBlockingRequestProps(
    kind: PendingAttentionKind,
    props: Record<string, unknown>
  ): Record<string, unknown> {
    return kind === 'permission'
      ? serializePermissionRequestProps(props)
      : serializeQuestionRequestProps(props);
  }

  private rememberSessionMetadata(
    info: Record<string, unknown> | undefined,
    fallbackSessionID?: string,
    complete = false
  ): boolean {
    const sessionID = getString(info?.id) || fallbackSessionID;
    if (sessionID) this.touchSessionMetadata(sessionID);
    const agent = getString(info?.agent);
    let alertChanged = !!sessionID && !!agent && this.rememberSessionAgent(sessionID, agent);
    const title = normalizeSessionTitle(getString(info?.title));
    if (sessionID && title) {
      this.setSessionMetadata(this.sessionTitles, sessionID, title);
    }

    const directory = trimOptionalString(getString(info?.directory));
    if (sessionID && directory) {
      this.setSessionDirectory(sessionID, directory);
    }

    const parentID = getString(info?.parentID);
    if (sessionID && (parentID || complete)) {
      alertChanged = this.rememberSessionParent(sessionID, parentID) || alertChanged;
    }
    const workspaceScope = isSessionWorkspaceScope(info?.workspaceScope)
      ? info.workspaceScope
      : getSessionWorkspaceScopeFromMetadata(info?.metadata);
    if (sessionID && workspaceScope) {
      this.setSessionMetadata(this.sessionWorkspaceScopes, sessionID, workspaceScope);
    }
    if (sessionID && this.isIgnoredBackgroundSession(sessionID)) {
      alertChanged = this.deleteCompletedSession(sessionID) || alertChanged;
    }
    return alertChanged;
  }

  private rememberSessionAgent(sessionID: string, agent: string): boolean {
    const changed = this.sessionAgents.get(sessionID) !== agent;
    this.setSessionMetadata(this.sessionAgents, sessionID, agent);
    return changed && this.completedSessions.has(sessionID);
  }

  private rememberEventWorkspace(event: ServerEvent) {
    const directory = trimOptionalString(event.workspaceDirectory);
    if (!directory) return;
    const properties = asRecord(event.properties);
    const info = asRecord(properties?.info);
    const part = asRecord(properties?.part);
    const sessionID =
      getString(properties?.sessionID) ||
      getString(info?.sessionID) ||
      getString(part?.sessionID) ||
      (event.type === 'session.created' ||
      event.type === 'session.updated' ||
      event.type === 'session.deleted'
        ? getString(info?.id)
        : undefined);
    if (sessionID) this.setSessionDirectory(sessionID, directory);
  }

  private getSessionMetadata<T>(map: Map<string, T>, sessionID: string) {
    const value = map.get(sessionID);
    if (value === undefined) return undefined;
    map.delete(sessionID);
    map.set(sessionID, value);
    return value;
  }

  private touchSessionMetadata(sessionID: string) {
    this.getSessionMetadata(this.sessionAgents, sessionID);
    this.getSessionMetadata(this.sessionTitles, sessionID);
    this.getSessionMetadata(this.sessionDirectories, sessionID);
    this.getSessionMetadata(this.sessionWorkspaceScopes, sessionID);
    this.getSessionMetadata(this.sessionParentIDs, sessionID);
    this.getSessionMetadata(this.topLevelSessions, sessionID);
    this.getSessionMetadata(this.sessionModes, sessionID);
  }

  private setSessionMetadata<T>(map: Map<string, T>, sessionID: string, value: T) {
    map.delete(sessionID);
    map.set(sessionID, value);
    this.evictOldestSessionMetadata(map);
  }

  private addCompletedSession(sessionID: string, markerAt?: number): boolean {
    const changed = !this.completedSessions.has(sessionID);
    this.completedSessions.add(sessionID);
    if (markerAt !== undefined && Number.isFinite(markerAt)) {
      this.completedSessionMarkers.set(
        sessionID,
        Math.max(this.completedSessionMarkers.get(sessionID) ?? markerAt, markerAt)
      );
    }
    return changed;
  }

  private deleteCompletedSession(sessionID: string): boolean {
    this.completedSessionMarkers.delete(sessionID);
    return this.completedSessions.delete(sessionID);
  }

  private acknowledgeCompletedRoot(
    rootSessionID: string,
    kind: CompletionAlertKind,
    acknowledgedAt: number | undefined
  ) {
    if (acknowledgedAt === undefined) return;
    const current = this.acknowledgedCompletedRoots.get(rootSessionID) ?? {};
    const nextMarker = Math.max(current[kind] ?? acknowledgedAt, acknowledgedAt);
    if (current[kind] === nextMarker) {
      this.persistAcknowledgedCompletions();
      return;
    }
    this.acknowledgedCompletedRoots.delete(rootSessionID);
    this.acknowledgedCompletedRoots.set(rootSessionID, {
      ...current,
      [kind]: nextMarker,
    });
    while (this.acknowledgedCompletedRoots.size > MAX_SESSION_METADATA_ENTRIES) {
      const oldest = this.acknowledgedCompletedRoots.keys().next().value;
      if (oldest === undefined) break;
      this.acknowledgedCompletedRoots.delete(oldest);
    }
    this.acknowledgedCompletionRevision += 1;
    this.persistAcknowledgedCompletions();
  }

  private setSessionDirectory(sessionID: string, directory: string) {
    const previous = this.sessionDirectories.get(sessionID);
    this.setSessionMetadata(this.sessionDirectories, sessionID, directory);
    if (!isSameWorkspacePath(previous, directory)) this.listener.onSessionDirectoryChange?.();
  }

  private evictOldestSessionMetadata<T>(map: Map<string, T>) {
    if (map.size <= MAX_SESSION_METADATA_ENTRIES) return;
    // Attention outlives catalog pagination. Losing a completed chat's directory hides it
    // from workspace projections even while its unread marker is still present.
    const pinned = new Set([
      ...this.busySessions,
      ...this.completedSessions,
      ...this.failedSessions,
      ...[...this.pendingAttention.values()].map((request) => request.sessionID),
    ]);
    // Set iteration also visits added ancestors; cycles stop at already-present IDs.
    // Read the map directly so eviction cannot change LRU order while traversing it.
    for (const sessionID of pinned) {
      const parentID = this.sessionParentIDs.get(sessionID);
      if (parentID) pinned.add(parentID);
    }
    for (const sessionID of map.keys()) {
      if (map.size <= MAX_SESSION_METADATA_ENTRIES) break;
      if (!pinned.has(sessionID)) map.delete(sessionID);
    }
  }

  private trackBlockingRequest(
    kind: PendingAttentionKind,
    props: Record<string, unknown>,
    eventType?: PermissionAskEventType,
    recordEventMutation = true
  ): boolean {
    const requestID = getBlockingRequestID(props);
    const sessionID = getString(props.sessionID);
    if (!requestID || !sessionID) return false;
    this.resolvedPendingAttention[kind].delete(requestID);
    if (kind === 'question') this.questionResponsePendingRequests.delete(requestID);
    if (recordEventMutation) this.recordBlockingRequestMutation(kind, requestID);
    else if (
      !this.interruptedRecoveryLoaded ||
      this.recoverySnapshotPromise ||
      this.blockingRecoveryCleanupPending
    ) {
      this.blockingRequestMutations.add(requestID);
    }
    if (this.pendingAttention.has(requestID)) return false;

    const label =
      kind === 'question' ? describeQuestionRequest(props) : describePermissionRequest(props);
    this.clearBusy(sessionID);
    const pending: PendingAttentionEntry = {
      sessionID,
      kind,
      label,
      props: { ...props },
      directory: this.getSessionMetadata(this.sessionDirectories, sessionID),
    };
    if (eventType) pending.eventType = eventType;
    this.pendingAttention.set(requestID, pending);
    this.clearCompletedForSessionTree(sessionID);
    if (kind === 'permission') this.deferPermissionAttention(requestID);
    else this.showBlockingNotification(requestID, pending);
    return true;
  }

  private removeSession(sessionID: string) {
    this.recordPendingAttentionSessionDeletion(sessionID);
    if (this.recoverySnapshotPromise || this.blockingRecoveryCleanupPending) {
      this.recoveryDeletedSessionIDs.add(sessionID);
    }
    let changed = false;
    changed = this.busySessions.delete(sessionID) || changed;
    this.serverBusySessions.delete(sessionID);
    changed = this.deleteCompletedSession(sessionID) || changed;
    changed = this.deleteFailedSession(sessionID) || changed;
    changed = this.sessionAgents.delete(sessionID) || changed;
    changed = this.sessionTitles.delete(sessionID) || changed;
    this.sessionReads.delete(sessionID);
    changed = this.sessionDirectories.delete(sessionID) || changed;
    changed = this.sessionWorkspaceScopes.delete(sessionID) || changed;
    changed = this.sessionParentIDs.delete(sessionID) || changed;
    this.topLevelSessions.delete(sessionID);
    changed = this.sessionModes.delete(sessionID) || changed;
    changed = this.unclaimedInterruptedSessions.delete(sessionID) || changed;
    this.busyStartedAt.delete(sessionID);
    this.busyEvidenceRevisions.delete(sessionID);
    this.lastAnnouncedCompletions.delete(sessionID);
    this.trailingTerminalsWhileBusy.delete(sessionID);
    this.serverBusyTerminalEvidence.delete(sessionID);
    this.clearQuestionResponsePending(sessionID);
    this.clearBusyAttempts(sessionID);
    for (const [requestID, request] of this.pendingAttention.entries()) {
      if (request.sessionID !== sessionID) continue;
      this.recordBlockingRequestMutation(request.kind, requestID);
      this.clearDeferredPermissionAttention(requestID);
      this.pendingAttention.delete(requestID);
      changed = true;
    }
    return changed;
  }

  private clearBlockingRequest(
    kind: PendingAttentionKind,
    requestID: string | undefined,
    fallbackSessionID?: string
  ): boolean {
    if (!requestID) return false;
    const sessionID = this.pendingAttention.get(requestID)?.sessionID ?? fallbackSessionID;
    const wasResolved = this.resolvedPendingAttention[kind].has(requestID);
    this.recordBlockingRequestMutation(kind, requestID);
    this.rememberResolvedPendingAttention(kind, requestID);
    this.clearDeferredPermissionAttention(requestID);
    let changed = this.pendingAttention.delete(requestID);
    if (kind === 'question' && sessionID && !wasResolved) {
      changed = this.questionResponsePendingRequests.get(requestID) !== sessionID || changed;
      this.rememberQuestionResponsePending(requestID, sessionID);
      changed = this.clearCompletedForSessionTree(sessionID) || changed;
    }
    return changed;
  }

  private deferPermissionAttention(requestID: string): void {
    if (this.disposed || this.deferredPermissionAttention.has(requestID)) return;
    const timer = setTimeout(() => this.revealPermission(requestID), AUTO_APPROVE_JUDGE_TIMEOUT_MS);
    this.deferredPermissionAttention.set(requestID, timer);
  }

  private clearDeferredPermissionAttention(requestID: string): void {
    const timer = this.deferredPermissionAttention.get(requestID);
    if (timer) clearTimeout(timer);
    this.deferredPermissionAttention.delete(requestID);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessionReads.clear();
    for (const timer of this.deferredPermissionAttention.values()) clearTimeout(timer);
    this.deferredPermissionAttention.clear();
    this.resolvedPendingAttention.permission.clear();
    this.resolvedPendingAttention.question.clear();
    this.questionResponsePendingRequests.clear();
  }

  private recordBlockingRequestMutation(kind: PendingAttentionKind, requestID: string): void {
    const revision = this.pendingAttentionRevisions[kind] + 1;
    this.pendingAttentionRevisions[kind] = revision;
    this.pendingAttentionMutationRevisions[kind].set(requestID, revision);
    if (
      !this.interruptedRecoveryLoaded ||
      this.recoverySnapshotPromise ||
      this.blockingRecoveryCleanupPending
    ) {
      this.blockingRequestMutations.add(requestID);
    }
    this.prunePendingAttentionMutationMetadata(kind);
  }

  private recordPendingAttentionSessionDeletion(sessionID: string): void {
    for (const kind of ['permission', 'question'] as const) {
      const revision = this.pendingAttentionRevisions[kind] + 1;
      this.pendingAttentionRevisions[kind] = revision;
      this.pendingAttentionSessionDeletionRevisions[kind].set(sessionID, revision);
      this.prunePendingAttentionMutationMetadata(kind);
    }
  }

  private prunePendingAttentionMutationMetadata(kind: PendingAttentionKind): void {
    const activeRevisions = this.activePendingAttentionReconciliations[kind].values();
    let oldestActiveRevision = Number.POSITIVE_INFINITY;
    for (const revision of activeRevisions) {
      oldestActiveRevision = Math.min(oldestActiveRevision, revision);
    }
    if (!Number.isFinite(oldestActiveRevision)) {
      this.pendingAttentionMutationRevisions[kind].clear();
      this.pendingAttentionSessionDeletionRevisions[kind].clear();
      return;
    }
    for (const [requestID, revision] of this.pendingAttentionMutationRevisions[kind]) {
      if (revision <= oldestActiveRevision) {
        this.pendingAttentionMutationRevisions[kind].delete(requestID);
      }
    }
    for (const [sessionID, revision] of this.pendingAttentionSessionDeletionRevisions[kind]) {
      if (revision <= oldestActiveRevision) {
        this.pendingAttentionSessionDeletionRevisions[kind].delete(sessionID);
      }
    }
  }

  private hasPendingAttentionForSession(sessionID: string): boolean {
    for (const request of this.pendingAttention.values()) {
      if (request.sessionID === sessionID) return true;
    }
    return false;
  }

  private hasPendingAttentionForSessionTree(sessionID: string): boolean {
    const rootSessionID = this.rootSessionIdFor(sessionID);
    for (const request of this.pendingAttention.values()) {
      if (this.rootSessionIdFor(request.sessionID) === rootSessionID) return true;
    }
    return false;
  }

  private clearCompletedForSessionTree(sessionID: string): boolean {
    const rootSessionID = this.rootSessionIdFor(sessionID);
    let changed = false;
    for (const completedSessionID of this.completedSessions) {
      if (this.rootSessionIdFor(completedSessionID) !== rootSessionID) continue;
      changed = this.deleteCompletedSession(completedSessionID) || changed;
    }
    return changed;
  }

  private rememberResolvedPendingAttention(kind: PendingAttentionKind, requestID: string): void {
    const resolved = this.resolvedPendingAttention[kind];
    resolved.delete(requestID);
    resolved.add(requestID);
  }

  private rememberQuestionResponsePending(requestID: string, sessionID: string): void {
    this.questionResponsePendingRequests.set(requestID, sessionID);
  }

  private clearQuestionResponsePending(sessionID: string): void {
    for (const [requestID, pendingSessionID] of this.questionResponsePendingRequests) {
      if (pendingSessionID === sessionID) this.questionResponsePendingRequests.delete(requestID);
    }
  }

  private isQuestionResponsePending(sessionID: string): boolean {
    const rootSessionID = this.rootSessionIdFor(sessionID);
    for (const pendingSessionID of this.questionResponsePendingRequests.values()) {
      if (this.rootSessionIdFor(pendingSessionID) === rootSessionID) return true;
    }
    return false;
  }

  private clearBusy(sessionID: string): boolean {
    const wasBusy = this.busySessions.delete(sessionID);
    this.serverBusySessions.delete(sessionID);
    this.clearBusyAttempts(sessionID);
    if (wasBusy) this.busyStartedAt.delete(sessionID);
    this.trailingTerminalsWhileBusy.delete(sessionID);
    this.serverBusyTerminalEvidence.delete(sessionID);
    return wasBusy;
  }

  private clearBusyAttempts(sessionID: string): void {
    this.busyGenerations.delete(sessionID);
    for (const [attemptID, deferred] of this.deferredPromptFailures) {
      if (deferred.attempt.sessionID === sessionID) {
        this.deferredPromptFailures.delete(attemptID);
      }
    }
  }

  private addBusyGeneration(sessionID: string, attemptID?: number): void {
    const generations = this.busyGenerations.get(sessionID) ?? [];
    const startedAt = Date.now();
    generations.push({ attemptID, startedAt });
    this.busyGenerations.set(sessionID, generations);
    if (generations.length === 1) this.busyStartedAt.set(sessionID, startedAt);
  }

  private addServerBusyGeneration(sessionID: string): void {
    if ((this.busyGenerations.get(sessionID)?.length ?? 0) > 0) return;
    this.addBusyGeneration(sessionID);
  }

  private consumeBusyGeneration(
    sessionID: string,
    completedAt: number | undefined
  ): 'stale' | 'pending' | 'settled' {
    const generations = this.busyGenerations.get(sessionID);
    const startedAt = generations?.[0]?.startedAt ?? this.busyStartedAt.get(sessionID);
    if (this.isStaleCompletion(completedAt, startedAt)) return 'stale';
    if (!generations || generations.length === 0) return 'settled';

    const [completed] = generations.splice(0, 1);
    if (completed?.attemptID !== undefined) this.deferredPromptFailures.delete(completed.attemptID);
    if (generations.length > 0) {
      this.busyStartedAt.set(sessionID, generations[0]!.startedAt);
      return 'pending';
    }
    this.busyGenerations.delete(sessionID);
    return 'settled';
  }

  private markBusyInternal(sessionID: string): boolean {
    this.reconcileIdleSince.delete(sessionID);
    this.busyEvidenceRevisions.set(sessionID, (this.busyEvidenceRevisions.get(sessionID) ?? 0) + 1);
    let changed = !this.busySessions.has(sessionID);
    if (!this.busySessions.has(sessionID)) {
      this.busyStartedAt.set(sessionID, Date.now());
      this.serverBusyTerminalEvidence.delete(sessionID);
    }
    this.busySessions.add(sessionID);
    changed = this.deleteCompletedSession(sessionID) || changed;
    changed = this.deleteFailedSession(sessionID) || changed;
    return changed;
  }

  private finishBusySession(
    sessionID: string,
    evidence: TerminalEvidence,
    waitForServerIdle = false,
    clearStale = false
  ): boolean {
    if (!this.busySessions.has(sessionID)) return false;
    if (this.isDuplicateTrailingTerminal(sessionID, evidence)) return false;

    if (
      waitForServerIdle &&
      this.serverBusySessions.has(sessionID) &&
      (this.busyGenerations.get(sessionID)?.length ?? 0) <= 1
    ) {
      this.rememberServerBusyTerminalEvidence(sessionID, evidence);
      return false;
    }

    const completion = this.consumeBusyGeneration(sessionID, evidence.completedAt);
    if (completion === 'stale') return clearStale ? this.clearBusy(sessionID) : false;
    if (completion === 'pending') {
      this.trailingTerminalsWhileBusy.set(sessionID, terminalWaveFromEvidence(evidence));
      return false;
    }

    if (
      this.isIgnoredBackgroundSession(sessionID) ||
      this.hasPendingAttentionForSessionTree(sessionID) ||
      this.isQuestionResponsePending(sessionID) ||
      this.failedSessions.has(sessionID)
    ) {
      return this.clearBusy(sessionID);
    }

    this.clearBusy(sessionID);
    const previous = this.lastAnnouncedCompletions.get(sessionID);
    const seenAt = this.listener.sessionReadAt?.(sessionID);
    if (
      seenAt !== undefined &&
      evidence.completedAt !== undefined &&
      evidence.completedAt <= seenAt
    )
      return true;
    const hasDistinctAssistant =
      evidence.messageID !== undefined &&
      previous?.messageID !== undefined &&
      evidence.messageID !== previous.messageID &&
      (evidence.completedAt === undefined ||
        previous.completedAt === undefined ||
        evidence.completedAt > previous.completedAt);
    const hasNewerCompletion =
      evidence.completedAt !== undefined &&
      previous?.completedAt !== undefined &&
      evidence.completedAt > previous.completedAt &&
      (evidence.messageID === undefined || evidence.messageID !== previous.messageID);
    if (previous && !hasDistinctAssistant && !hasNewerCompletion) {
      // A status-only resume still updates the UI. It doesn't announce the same turn again.
      if (
        seenAt !== undefined &&
        previous.completedAt !== undefined &&
        previous.completedAt <= seenAt
      )
        return true;
      this.addCompletedSession(sessionID, previous.completedAt);
      this.setSessionMetadata(this.lastAnnouncedCompletions, sessionID, {
        messageID: previous.messageID ?? evidence.messageID,
        completedAt: previous.completedAt ?? evidence.completedAt,
        observedAt: previous.observedAt,
      });
      return true;
    }
    this.addCompletedSession(sessionID, evidence.completedAt);
    this.setSessionMetadata(this.lastAnnouncedCompletions, sessionID, {
      ...evidence,
      observedAt: Date.now(),
    });
    this.listener.onSessionCompleted?.(
      sessionID,
      this.isPlanSession(sessionID) ? 'plan-ready' : 'completed'
    );
    this.showCompletionNotification(sessionID);
    return true;
  }

  private rememberServerBusyTerminalEvidence(sessionID: string, evidence: TerminalEvidence): void {
    const current = this.serverBusyTerminalEvidence.get(sessionID);
    if (!current) {
      this.serverBusyTerminalEvidence.set(sessionID, evidence);
      return;
    }
    this.serverBusyTerminalEvidence.set(sessionID, {
      messageID: evidence.messageID ?? current.messageID,
      completedAt:
        evidence.completedAt === undefined
          ? current.completedAt
          : Math.max(current.completedAt ?? evidence.completedAt, evidence.completedAt),
      failureKey: evidence.failureKey ?? current.failureKey,
    });
  }

  private takeServerBusyTerminalEvidence(sessionID: string, idleAt?: number): TerminalEvidence {
    const evidence = this.serverBusyTerminalEvidence.get(sessionID) ?? {};
    this.serverBusyTerminalEvidence.delete(sessionID);
    if (evidence.completedAt === undefined && idleAt !== undefined && idleAt > 0)
      return { ...evidence, completedAt: idleAt };
    return evidence;
  }

  private isIgnoredBackgroundSession(sessionID: string): boolean {
    return (
      this.getSessionMetadata(this.sessionParentIDs, sessionID) !== undefined ||
      this.getSessionMetadata(this.sessionModes, sessionID) === 'subagent' ||
      isSubagentSessionTitle(this.getSessionMetadata(this.sessionTitles, sessionID))
    );
  }

  private isStaleCompletion(
    completedAt: number | undefined,
    startedAt: number | undefined
  ): boolean {
    if (completedAt === undefined || completedAt < MIN_EPOCH_MILLIS) return false;
    return (
      startedAt !== undefined && completedAt + COMPLETION_NOTIFICATION_CLOCK_SKEW_MS < startedAt
    );
  }

  private isDuplicateTrailingTerminal(sessionID: string, evidence: TerminalEvidence): boolean {
    const trailing = this.trailingTerminalsWhileBusy.get(sessionID);
    if (!trailing) return false;

    const sameMessage =
      evidence.messageID !== undefined && trailing.messageIDs.has(evidence.messageID);
    const olderTimestamp =
      evidence.completedAt !== undefined &&
      trailing.completedAt !== undefined &&
      evidence.completedAt <= trailing.completedAt;
    const sameFailure =
      evidence.failureKey !== undefined &&
      trailing.failureKey === evidence.failureKey &&
      (evidence.messageID === undefined ||
        trailing.messageIDs.size === 0 ||
        trailing.messageIDs.has(evidence.messageID));
    const unattributed =
      !trailing.successorProgress &&
      evidence.messageID === undefined &&
      evidence.completedAt === undefined &&
      evidence.failureKey === undefined;
    if (!sameMessage && !olderTimestamp && !sameFailure && !unattributed) return false;

    mergeTerminalEvidence(trailing, evidence);
    return true;
  }

  private noteSuccessorProgress(sessionID: string): void {
    const trailing = this.trailingTerminalsWhileBusy.get(sessionID);
    if (trailing) trailing.successorProgress = true;
  }

  busyEvidenceRevisionFor(sessionID: string): number {
    return this.busyEvidenceRevisions.get(sessionID) ?? 0;
  }

  busyStartedAtFor(sessionID: string): number | undefined {
    return this.busyStartedAt.get(sessionID);
  }

  /**
   * Compares locally-tracked busy sessions against server-authoritative status
   * (REST `/session/status`). Returns IDs of sessions the server has reported
   * idle for at least `graceMs` while we still track them as busy - strong
   * evidence the completion event was lost (e.g. during an SSE reconnect or
   * while the webview was hidden, where the webview-side watchdog cannot run).
   * Clears those sessions locally (mirroring the normal completion path) so
   * the caller can post synthetic idle events to recover the UI.
   *
   * The grace requirement protects against transient idle gaps between
   * agentic steps: a session that briefly reports idle before the next step
   * starts must remain busy. Only a sustained disagreement is reconciled.
   */
  reconcileStaleBusySessions(
    serverStatuses: Record<string, unknown>,
    graceMs: number,
    now: number = Date.now(),
    observedBusyRevisions?: ReadonlyMap<string, number>
  ): string[] {
    for (const deferred of this.deferredPromptFailures.values()) {
      const { attempt } = deferred;
      const serverStatus = serverStatuses[attempt.sessionID];
      const statusType = getString(asRecord(serverStatus)?.type);
      if (
        serverStatus === undefined ||
        statusType === 'idle' ||
        statusType === 'busy' ||
        statusType === 'retry'
      ) {
        this.reconcilePromptFailure(attempt, serverStatus);
      } else if (deferred.remainingReconciliations <= 1) {
        this.reconcilePromptFailure(attempt, undefined);
      } else {
        deferred.remainingReconciliations -= 1;
      }
    }
    if (this.busySessions.size === 0) {
      this.reconcileIdleSince.clear();
      return [];
    }
    const stale: string[] = [];
    for (const sessionID of this.busySessions) {
      if (
        observedBusyRevisions &&
        observedBusyRevisions.get(sessionID) !== this.busyEvidenceRevisionFor(sessionID)
      ) {
        continue;
      }
      if (this.hasPendingAttentionForSession(sessionID)) continue;
      const entry =
        serverStatuses[sessionID] && typeof serverStatuses[sessionID] === 'object'
          ? (serverStatuses[sessionID] as Record<string, unknown>)
          : null;
      const serverType = typeof entry?.type === 'string' ? entry.type : undefined;
      if (serverType === 'busy' || serverType === 'retry') {
        this.reconcileIdleSince.delete(sessionID);
        continue;
      }
      const since = this.reconcileIdleSince.get(sessionID);
      if (since === undefined) {
        this.reconcileIdleSince.set(sessionID, now);
        continue;
      }
      if (now - since < graceMs) continue;
      this.reconcileIdleSince.delete(sessionID);
      this.trailingTerminalsWhileBusy.delete(sessionID);
      if (this.finishBusySession(sessionID, {})) {
        stale.push(sessionID);
      }
    }
    for (const id of this.reconcileIdleSince.keys()) {
      if (!this.busySessions.has(id)) this.reconcileIdleSince.delete(id);
    }
    if (stale.length > 0) {
      this.listener.onStatusChange();
      void this.persist();
    }
    return stale;
  }

  private markSessionFailed(
    sessionID: string,
    error: Record<string, unknown> | undefined,
    failedAt?: number
  ): boolean {
    if (error && isAbortedErrorRecord(error)) return this.deleteFailedSession(sessionID);

    const wasFailed = this.failedSessions.has(sessionID);
    const previousMarker = this.failedSessionMarkers.get(sessionID);
    const marker = Math.max(previousMarker ?? 0, failedAt ?? previousMarker ?? Date.now());
    this.failedSessions.add(sessionID);
    this.failedSessionMarkers.set(sessionID, marker);
    this.deleteCompletedSession(sessionID);
    if (!wasFailed && !this.isIgnoredBackgroundSession(sessionID)) {
      this.showFailureNotification(sessionID, error ? describeFailure(error) : undefined);
    }
    return !wasFailed || previousMarker !== marker;
  }

  private deleteFailedSession(sessionID: string): boolean {
    this.failedSessionMarkers.delete(sessionID);
    return this.failedSessions.delete(sessionID);
  }

  private failBusySession(
    sessionID: string,
    error: Record<string, unknown> | undefined,
    evidence: TerminalEvidence
  ): boolean {
    if (this.busySessions.has(sessionID)) {
      if (this.isDuplicateTrailingTerminal(sessionID, evidence)) return false;
      const completion = this.consumeBusyGeneration(sessionID, evidence.completedAt);
      if (completion === 'stale') return false;
      if (completion === 'pending') {
        this.trailingTerminalsWhileBusy.set(sessionID, terminalWaveFromEvidence(evidence));
        return false;
      }
      this.clearBusy(sessionID);
    }
    return this.markSessionFailed(sessionID, error, evidence.completedAt);
  }

  private clearAbortedSession(sessionID: string): boolean {
    let changed = this.clearBusy(sessionID);
    changed = this.deleteFailedSession(sessionID) || changed;
    changed = this.deleteCompletedSession(sessionID) || changed;
    return changed;
  }

  /** Shows a toast about a top-level chat, unless the server says it is a subagent. */
  private notifyTopLevel(sessionID: string, show: () => void, isCurrent?: () => boolean): void {
    this.notifyWithTitle(
      sessionID,
      show,
      () => !this.isIgnoredBackgroundSession(sessionID) && (isCurrent?.() ?? true),
      () => this.loadParent(sessionID) ?? this.loadTitle(sessionID)
    );
  }

  /** Shows a toast, waiting for missing details only when this host can read them. */
  private notifyWithTitle(
    sessionID: string,
    show: () => void,
    isCurrent: () => boolean,
    load: () => Promise<void> | undefined = () => this.loadTitle(sessionID)
  ): void {
    if (!this.notificationGate.shouldShow(sessionID)) return;
    const read = load();
    if (!read) {
      show();
      return;
    }
    void read.then(() => {
      if (!this.disposed && isCurrent() && this.notificationGate.shouldShow(sessionID)) show();
    });
  }

  private openChatHandler(sessionID: string) {
    return (action: string | undefined) => {
      if (action === 'Open Chat' && !this.disposed) this.listener.onOpenSession?.(sessionID);
    };
  }

  private showBlockingNotification(requestID: string, request: PendingAttentionEntry): void {
    const { kind, sessionID } = request;
    this.notifyWithTitle(
      sessionID,
      () => {
        const prefix =
          kind === 'question'
            ? 'Varro is waiting for your input'
            : 'Varro needs permission approval';
        const message = `${prefix}${this.describeSessionSuffix(sessionID)}.`;
        void vscode.window
          .showWarningMessage(message, 'Open Chat')
          .then(this.openChatHandler(sessionID));
      },
      () => this.pendingAttention.get(requestID) === request
    );
  }

  private showCompletionNotification(sessionID: string): void {
    if (!this.isPlanSession(sessionID)) return;
    this.notifyTopLevel(
      sessionID,
      () => {
        const message = `Varro has a plan ready for review${this.describeSessionSuffix(sessionID)}.`;
        void vscode.window
          .showInformationMessage(message, 'Open Chat')
          .then(this.openChatHandler(sessionID));
      },
      () => this.completedSessions.has(sessionID)
    );
  }

  private showFailureNotification(sessionID: string, detail: string | undefined): void {
    this.notifyTopLevel(sessionID, () => {
      const suffix = this.describeSessionSuffix(sessionID);
      const message = detail?.trim()
        ? `Varro hit an error${suffix}: ${detail.trim()}`
        : `Varro hit an error${suffix}.`;
      void vscode.window
        .showErrorMessage(message, 'Open Chat')
        .then(this.openChatHandler(sessionID));
    });
  }
}

export function describeQuestionRequest(props: Record<string, unknown>): string {
  if (props.kind === 'native-form')
    return getString(asRecord(props.form)?.title) || 'User input required';
  const questions = Array.isArray(props.questions) ? props.questions : [];
  const firstQuestion = asRecord(questions[0]);
  return (
    getString(firstQuestion?.header) || getString(firstQuestion?.question) || 'User input required'
  );
}

export function describePermissionRequest(props: Record<string, unknown>): string {
  const title = getString(props.title)?.trim();
  if (title) return title;

  const permission = getString(props.permission);
  const patterns = Array.isArray(props.patterns)
    ? props.patterns.map((item) => getString(item)).filter((item): item is string => Boolean(item))
    : [];
  return (
    [permission, patterns.join(', ')].filter(Boolean).join(' ').trim() || 'Permission required'
  );
}

function describeFailure(error: Record<string, unknown>): string | undefined {
  const detail = asRecord(error.data);
  return getString(detail?.message) || friendlyErrorName(getString(error.name)) || undefined;
}

function isAbortedErrorRecord(error: Record<string, unknown>): boolean {
  const data = asRecord(error.data);
  return isAbortedAssistantError({
    name: getString(error.name) || '',
    data: data ? { message: getString(data.message) } : undefined,
  });
}

function isContinuationFinish(value: string | undefined): boolean {
  const finish = value?.toLowerCase().replace(/[\s-]+/g, '_');
  return (
    finish === 'tool' ||
    finish === 'tools' ||
    finish === 'tool_call' ||
    finish === 'tool_calls' ||
    finish === 'tool_use' ||
    finish === 'tool_uses' ||
    finish === 'function_call' ||
    finish === 'function_calls'
  );
}

function isSubagentSessionTitle(title: string | undefined): boolean {
  return !!title?.trim().match(/\(@[^)]*\bsubagent\)$/i);
}

function validateInterruptedSessionSnapshots(value: unknown): InterruptedSessionSnapshot[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is InterruptedSessionSnapshot =>
      typeof item?.id === 'string' &&
      item.id.trim().length > 0 &&
      (item.directory === undefined || typeof item.directory === 'string') &&
      !isSubagentSessionTitle(item.title)
  );
}

function validateBlockingRequestSnapshots(value: unknown): BlockingRequestSnapshot[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (item): item is BlockingRequestSnapshot =>
        typeof item?.id === 'string' &&
        item.id.trim().length > 0 &&
        typeof item?.sessionID === 'string' &&
        item.sessionID.trim().length > 0 &&
        (item.kind === 'permission' || item.kind === 'question') &&
        !!item.props &&
        typeof item.props === 'object' &&
        (item.eventType === undefined ||
          item.eventType === 'permission.asked' ||
          item.eventType === 'permission.v2.asked') &&
        (item.workspaceScope === undefined || isSessionWorkspaceScope(item.workspaceScope))
    )
    .slice(0, MAX_PERSISTED_BLOCKING_REQUESTS);
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getBlockingRequestID(props: Record<string, unknown>): string | undefined {
  return getString(props.id) || getString(props.permissionID) || getString(props.requestID);
}

function getNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function trimOptionalString(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.length > MAX_PERSISTED_STRING_LENGTH
    ? value.slice(0, MAX_PERSISTED_STRING_LENGTH)
    : value;
}

function trimRequiredString(value: string, fallback = ''): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.length > MAX_PERSISTED_STRING_LENGTH
    ? trimmed.slice(0, MAX_PERSISTED_STRING_LENGTH)
    : trimmed;
}

function serializePermissionRequestProps(props: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: getString(props.id) || getString(props.permissionID) || getString(props.requestID) || '',
    sessionID: getString(props.sessionID) || '',
    recoveredIncomplete: true,
  };

  const permission = trimOptionalString(getString(props.permission));
  if (permission) result.permission = permission;

  const type = trimOptionalString(getString(props.type));
  if (type) result.type = type;

  const title = trimOptionalString(getString(props.title));
  if (title) result.title = title;

  const patterns = Array.isArray(props.patterns)
    ? props.patterns
        .map((item) => getString(item))
        .filter((item): item is string => Boolean(item))
        .slice(0, MAX_PERSISTED_METADATA_ENTRIES)
        .map((item) => trimRequiredString(item))
    : typeof props.patterns === 'string'
      ? [trimRequiredString(props.patterns)]
      : [];
  if (patterns.length > 0) result.patterns = patterns;

  const pattern = serializePersistedStringOrArray(props.pattern);
  if (pattern !== undefined) result.pattern = pattern;

  const action = trimOptionalString(getString(props.action));
  if (action) result.action = action;

  const resources = serializePersistedStringArray(props.resources);
  if (resources.length > 0) result.resources = resources;

  const save = serializePersistedStringArray(props.save);
  if (save.length > 0) result.save = save;

  const messageID =
    getString(props.messageID) || getString(asRecord(props.tool)?.messageID) || undefined;
  const callID = getString(props.callID) || getString(asRecord(props.tool)?.callID) || undefined;
  if (messageID || callID) {
    const tool: { messageID?: string; callID?: string } = {};
    if (messageID) tool.messageID = trimRequiredString(messageID);
    if (callID) tool.callID = trimRequiredString(callID);
    result.tool = tool;
  }

  const source = asRecord(props.source);
  const sourceMessageID = trimOptionalString(getString(source?.messageID));
  const sourceCallID = trimOptionalString(getString(source?.callID));
  if (source?.type === 'tool' && sourceMessageID && sourceCallID) {
    result.source = { type: 'tool', messageID: sourceMessageID, callID: sourceCallID };
  }

  const metadata = asRecord(props.metadata);
  if (metadata) {
    const persistedMetadataEntries = Object.entries(metadata)
      .filter((entry): entry is [string, string | number | boolean] =>
        isPersistableMetadataValue(entry[1])
      )
      .slice(0, MAX_PERSISTED_METADATA_ENTRIES)
      .map(([key, value]) => [trimRequiredString(key), trimMetadataValue(value)] as const);
    if (persistedMetadataEntries.length > 0) {
      result.metadata = Object.fromEntries(persistedMetadataEntries);
    }
  }

  return result;
}

function serializePersistedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => getString(item))
    .filter((item): item is string => Boolean(item))
    .slice(0, MAX_PERSISTED_METADATA_ENTRIES)
    .map((item) => trimRequiredString(item));
}

function terminalWaveFromEvidence(evidence: TerminalEvidence): TerminalWave {
  return {
    messageIDs: new Set(evidence.messageID ? [evidence.messageID] : []),
    completedAt: evidence.completedAt,
    failureKey: evidence.failureKey,
    successorProgress: false,
  };
}

function mergeTerminalEvidence(wave: TerminalWave, evidence: TerminalEvidence): void {
  if (evidence.messageID) wave.messageIDs.add(evidence.messageID);
  if (
    evidence.completedAt !== undefined &&
    (wave.completedAt === undefined || evidence.completedAt > wave.completedAt)
  ) {
    wave.completedAt = evidence.completedAt;
  }
  if (evidence.failureKey) wave.failureKey = evidence.failureKey;
}

function terminalFailureKey(error: Record<string, unknown> | undefined): string | undefined {
  if (!error) return undefined;
  const data = asRecord(error.data);
  return JSON.stringify([
    getString(error.name),
    getString(error.message) || getString(data?.message),
    getString(error.code) || getString(data?.code),
  ]);
}

function validateAcknowledgedCompletions(
  value: unknown
): Map<string, AcknowledgedCompletionMarkers> {
  const record = asRecord(value);
  if (!record) return new Map();
  return new Map(
    Object.entries(record)
      .map(([rootSessionID, persistedValue]) => {
        if (rootSessionID.length === 0 || rootSessionID.length > MAX_PERSISTED_STRING_LENGTH) {
          return undefined;
        }
        const persistedMarkers = asRecord(persistedValue);
        if (!persistedMarkers) return undefined;
        const markers: AcknowledgedCompletionMarkers = {};
        const completedAt = getNumber(persistedMarkers.completed);
        const planReadyAt = getNumber(persistedMarkers['plan-ready']);
        if (completedAt !== undefined) markers.completed = completedAt;
        if (planReadyAt !== undefined) markers['plan-ready'] = planReadyAt;
        return completedAt !== undefined || planReadyAt !== undefined
          ? ([rootSessionID, markers] as const)
          : undefined;
      })
      .filter((entry): entry is readonly [string, AcknowledgedCompletionMarkers] => !!entry)
      .slice(-MAX_SESSION_METADATA_ENTRIES)
  );
}

function serializePersistedStringOrArray(value: unknown): string | string[] | undefined {
  if (typeof value === 'string') return trimRequiredString(value);
  const items = serializePersistedStringArray(value);
  return items.length > 0 ? items : undefined;
}

function serializeQuestionRequestProps(props: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: getString(props.id) || '',
    sessionID: getString(props.sessionID) || '',
  };
  if (props.kind === 'native-form') {
    const form = parseNativeForm(props.form);
    if (form) {
      result.kind = 'native-form';
      result.form = form;
    }
  }

  const questions = Array.isArray(props.questions)
    ? props.questions
        .map((item) => serializeQuestionDefinition(asRecord(item) ?? undefined))
        .filter((item): item is NonNullable<typeof item> => item !== null)
    : [];
  if (Array.isArray(props.questions)) {
    result.questions = questions;
  }

  const tool = asRecord(props.tool);
  const messageID = getString(tool?.messageID);
  const callID = getString(tool?.callID);
  if (messageID && callID) {
    result.tool = {
      messageID: trimRequiredString(messageID),
      callID: trimRequiredString(callID),
    };
  }

  return result;
}

function serializeQuestionDefinition(question: Record<string, unknown> | undefined) {
  if (!question) return null;
  const prompt = trimOptionalString(getString(question.question));
  const header = trimOptionalString(getString(question.header));
  const options = Array.isArray(question.options)
    ? question.options
        .map((item) => serializeQuestionOption(asRecord(item) ?? undefined))
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, MAX_PERSISTED_METADATA_ENTRIES)
    : [];

  if (!prompt && !header && options.length === 0) return null;
  const definition: PersistedQuestionDefinition = { options };
  if (prompt) definition.question = prompt;
  if (header) definition.header = header;
  if (typeof question.multiple === 'boolean') definition.multiple = question.multiple;
  if (typeof question.custom === 'boolean') definition.custom = question.custom;
  return definition;
}

function serializeQuestionOption(option: Record<string, unknown> | undefined) {
  if (!option) return null;
  const label = trimOptionalString(getString(option.label));
  if (!label) return null;
  const description = trimOptionalString(getString(option.description));
  const result: PersistedQuestionOption = { label };
  if (description) result.description = description;
  return result;
}

function isPersistableMetadataValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function trimMetadataValue(value: string | number | boolean): string | number | boolean {
  return typeof value === 'string' ? trimRequiredString(value) : value;
}
