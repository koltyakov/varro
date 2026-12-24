import { storePath } from '@solidjs/signals';

import { isPlaceholderSessionTitle } from '../../../shared/session-title';
import { appStore } from '../../lib/stores/app-store';
import { composerStore } from '../../lib/stores/composer-store';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { compareSessionsByActivity } from '../../lib/session-order';
import { markSessionReferenceDeleted } from '../../lib/session-reference-lookups';
import { collectSessionTreeIds } from '../../lib/session-tree-index';
import { permissionsStore } from '../../lib/stores/permissions-store';
import { routingStore } from '../../lib/stores/routing-store';
import { sessionStore } from '../../lib/stores/session-store';
import { uiStore } from '../../lib/stores/ui-store';
import { clearQueuedMessagesForSession } from '../../lib/state-queued-messages';
import { clearSessionMessageWindowState } from '../../lib/message-window';
import type { Session } from '../../types';
import type { SelectedModel } from '../../lib/app-state-types';
import { isNumber } from '../../lib/runtime-values';
import { isViewAttended } from '../../lib/view-attention';
import { reconcileStoreField } from '../../lib/store-reconcile';

type LifecycleState = {
  activeSessionId: string | null;
  sessions: Session[];
  /** True only when the open session list replaces the visible chat. */
  sessionListOwnsComposer: boolean;
};

type LifecycleDependencies = {
  getState(): LifecycleState;
  getCurrentWorkspacePath(): string | null;
  getOpenWorkspacePaths(): string[];
  isSessionTransferred?(sessionId: string): boolean;
  setSessions(sessions: Session[], complete?: boolean): void;
  reconcileTransferredSessions?(sessions: Session[]): void;
  clearSessionStatusEntry(sessionId: string): void;
  markSessionReferenceDeleted(sessionId: string): void;
  clearPendingAbort(sessionId: string | null | undefined): void;
  clearPendingAbortTree(sessionIds: string[]): void;
  removePermissionModeForSession(sessionId: string): void;
  clearCurrentDocumentStateForSession(sessionId: string): void;
  clearSelectedAgentForSession(sessionId: string): void;
  clearSelectedMcpsForSession(sessionId: string): void;
  clearSkippedPlanSession(sessionId: string): void;
  clearSelectedModelForSession(sessionId: string): void;
  publishSessionModel(sessionId: string, model: SelectedModel | null): void;
  clearSessionSeen(sessionId: string): void;
  setSessionUsageLimit(sessionId: string, notice: null): void;
  setSessionFailed(sessionId: string, failed: boolean): void;
  clearQueuedMessagesForSession(sessionId: string): void;
  filterQuestions(predicate: (sessionId: string) => boolean): void;
  filterPermissions(predicate: (sessionId: string) => boolean): void;
  clearActiveSessionState(): void;
  markSessionSeen(sessionId: string, updatedAt?: number): void;
};

type SessionLifecycleDependencies = {
  getCurrentWorkspacePath(): string | null;
  clearPendingAbort(sessionId: string | null | undefined): void;
  clearPendingAbortTree(sessionIds: string[]): void;
  resetTodoSync(): void;
  resetToolCallExpansionState(): void;
  publishSessionModel(sessionId: string, model: SelectedModel | null): void;
};

export class SessionLifecycleOperations {
  private readonly lifecycleDeps: LifecycleDependencies;

  constructor(private readonly deps: SessionLifecycleDependencies) {
    this.lifecycleDeps = {
      getState: () => ({
        activeSessionId: appStore.state.activeSessionId,
        sessions: appStore.state.sessions,
        sessionListOwnsComposer: uiStore.sessionListOwnsComposer(),
      }),
      getCurrentWorkspacePath: deps.getCurrentWorkspacePath,
      isSessionTransferred: (sessionId) =>
        Boolean(
          appStore.state.transferredSessions[sessionId] ||
          appStore.state.sessions.find((session) => session.id === sessionId)?.transfer
        ),
      getOpenWorkspacePaths: () =>
        [
          ...(appStore.state.editorContext?.workspaceFolders ?? []).map((folder) => folder.path),
          appStore.state.editorContext?.workspaceDirectory,
        ].filter((path): path is string => Boolean(path)),
      setSessions: sessionStore.setSessions,
      reconcileTransferredSessions: (sessions) => {
        const entries = Object.entries(appStore.state.transferredSessions);
        if (entries.length === 0) return;
        const available = new Map(
          sessions
            .filter((session) => session.transfer?.available === true)
            .map((session) => [session.id, session.directory])
        );
        const pending = entries.filter(
          ([id, directory]) => !isSameWorkspacePath(available.get(id), directory)
        );
        if (pending.length !== entries.length) {
          appStore.setState((draft) =>
            reconcileStoreField(draft, 'transferredSessions', Object.fromEntries(pending))
          );
        }
      },
      clearSessionStatusEntry: sessionStore.clearSessionStatusEntry,
      markSessionReferenceDeleted,
      clearPendingAbort: deps.clearPendingAbort,
      clearPendingAbortTree: deps.clearPendingAbortTree,
      removePermissionModeForSession: permissionsStore.removePermissionModeForSession,
      clearCurrentDocumentStateForSession: composerStore.clearCurrentDocumentStateForSession,
      clearSelectedAgentForSession: routingStore.clearSelectedAgentForSession,
      clearSelectedMcpsForSession: routingStore.clearSelectedMcpsForSession,
      clearSkippedPlanSession: sessionStore.clearSkippedPlanSession,
      clearSelectedModelForSession: routingStore.clearSelectedModelForSession,
      publishSessionModel: deps.publishSessionModel,
      clearSessionSeen: sessionStore.clearSessionSeen,
      setSessionUsageLimit: sessionStore.setSessionUsageLimit,
      setSessionFailed: sessionStore.setSessionFailed,
      clearQueuedMessagesForSession,
      filterQuestions: (predicate: (sessionId: string) => boolean) =>
        appStore.setState(
          storePath('questions', (items) => items.filter((item) => predicate(item.sessionID)))
        ),
      filterPermissions: (predicate: (sessionId: string) => boolean) =>
        appStore.setState(
          storePath('permissions', (items) => items.filter((item) => predicate(item.sessionID)))
        ),
      clearActiveSessionState: this.clearActiveSessionState,
      markSessionSeen: sessionStore.markSessionSeen,
    };
  }

  readonly clearActiveSessionState = () => {
    this.deps.resetTodoSync();
    this.deps.resetToolCallExpansionState();
    sessionStore.setActiveSessionId(null);
    sessionStore.persistActiveSessionId(null);
    sessionStore.clearMessages();
    appStore.setState(storePath('messagesLoading', false));
    uiStore.stopLoading();
  };

  readonly applySessions = (sessions: Session[], complete = false) =>
    applySessions(this.lifecycleDeps, sessions, complete);

  readonly clearDeletedSessionState = (id: string) =>
    clearDeletedSessionState(this.lifecycleDeps, id);

  readonly hideDeletedSessionTree = (id: string, sessions = appStore.state.sessions) =>
    hideDeletedSessionTree(this.lifecycleDeps, id, sessions);

  readonly removeDeletedSessionTree = this.hideDeletedSessionTree;

  readonly upsertSession = (session: Session, createdIn?: string) =>
    upsertSession(this.lifecycleDeps, session, createdIn);

  readonly upsertSessionChain = (chain: readonly Session[]) =>
    upsertSessionChain(this.lifecycleDeps, chain);
}

export function normalizeProjectPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const normalizedPath = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalizedPath || null;
}

export function isSessionInWorkspace(
  session: Session,
  workspacePath: string | null | undefined
): boolean {
  const normalizedWorkspace = normalizeProjectPath(workspacePath);
  if (!normalizedWorkspace) return true;
  const normalizedSessionDirectory = normalizeProjectPath(session.directory);
  if (!normalizedSessionDirectory) return false;
  return isSameWorkspacePath(normalizedSessionDirectory, normalizedWorkspace);
}

export function isSessionInOpenWorkspace(
  session: Session,
  workspacePaths: readonly string[],
  fallbackWorkspacePath: string | null | undefined
) {
  return workspacePaths.length > 0
    ? workspacePaths.some((workspacePath) => isSessionInWorkspace(session, workspacePath))
    : isSessionInWorkspace(session, fallbackWorkspacePath);
}

export function sortSessions(sessions: Session[], now = Date.now()) {
  return [...sessions].toSorted((a, b) => compareSessionsByActivity(a, b, now));
}

function mergeFreshSession(existing: Session | undefined, incoming: Session) {
  if (!existing) return incoming;
  if (
    existing.projectID === incoming.projectID &&
    isSameWorkspacePath(existing.directory, incoming.directory)
  ) {
    // Location metadata is verified separately from the conversation timestamp.
    if (incoming.isGitWorktree !== undefined) {
      existing = { ...existing, isGitWorktree: incoming.isGitWorktree };
    } else if (existing.isGitWorktree !== undefined) {
      incoming = { ...incoming, isGitWorktree: existing.isGitWorktree };
    }
  }
  let transfer = incoming.transfer ?? existing.transfer;
  if (transfer && existing.transfer?.hiddenOrigins?.length && incoming.transfer) {
    transfer = {
      ...transfer,
      hidden: transfer.hidden || (existing.transfer.hidden && !transfer.available),
      hiddenOrigins: [
        ...new Set([...existing.transfer.hiddenOrigins, ...(transfer.hiddenOrigins ?? [])]),
      ],
    };
  }
  // Link visibility is local metadata, independent of the conversation timestamp.
  // A saved transfer summary can be older than the live conversation it describes.
  if (transfer !== incoming.transfer) incoming = { ...incoming, transfer };
  if (transfer !== existing.transfer) existing = { ...existing, transfer };
  const existingUpdated = existing.time?.updated ?? 0;
  const incomingUpdated = incoming.time?.updated ?? 0;
  if (existingUpdated > incomingUpdated) {
    if (!isPlaceholderSessionTitle(incoming.title) && isPlaceholderSessionTitle(existing.title)) {
      return { ...existing, title: incoming.title };
    }
    return existing;
  }
  if (incomingUpdated > existingUpdated) return incoming;

  const merged = {
    ...existing,
    ...incoming,
    time: { ...existing.time, ...incoming.time },
  };
  // A full snapshot can clear the archive flag without advancing the activity clock.
  if (!isNumber(incoming.time.archived)) delete merged.time.archived;
  if (!isPlaceholderSessionTitle(existing.title) && isPlaceholderSessionTitle(incoming.title)) {
    merged.title = existing.title;
  }
  return merged;
}

export function applySessions(deps: LifecycleDependencies, sessions: Session[], complete = false) {
  const { activeSessionId, sessions: existingSessions } = deps.getState();
  const existingById = new Map(existingSessions.map((session) => [session.id, session]));
  const incomingIds = new Set(sessions.map((session) => session.id));
  const retainedSessions = [
    ...sessions,
    ...existingSessions.filter(
      (session) =>
        !incomingIds.has(session.id) &&
        ((session.transfer &&
          deps
            .getOpenWorkspacePaths()
            .some((root) => isSameWorkspacePath(root, session.transfer?.originDirectory))) ||
          (session.id === activeSessionId && deps.isSessionTransferred?.(session.id)))
    ),
  ];
  const nextSessions = sortSessions(
    retainedSessions.map((session) => mergeFreshSession(existingById.get(session.id), session))
  );
  deps.setSessions(nextSessions, complete);
  deps.reconcileTransferredSessions?.(nextSessions);

  if (
    activeSessionId &&
    !deps.isSessionTransferred?.(activeSessionId) &&
    !nextSessions.some((session) => session.id === activeSessionId)
  ) {
    deps.clearActiveSessionState();
  }
}

export function clearDeletedSessionState(deps: LifecycleDependencies, id: string) {
  deps.clearPendingAbort(id);
  deps.removePermissionModeForSession(id);
  deps.clearCurrentDocumentStateForSession(id);
  deps.clearSelectedAgentForSession(id);
  deps.clearSelectedMcpsForSession(id);
  deps.clearSkippedPlanSession(id);
  deps.clearSelectedModelForSession(id);
  deps.publishSessionModel(id, null);
  deps.clearSessionSeen(id);
  deps.clearSessionStatusEntry(id);
  deps.setSessionUsageLimit(id, null);
  deps.setSessionFailed(id, false);
  deps.clearQueuedMessagesForSession(id);
  clearSessionMessageWindowState(id);
  deps.filterQuestions((sessionId) => sessionId !== id);
  deps.filterPermissions((sessionId) => sessionId !== id);

  if (deps.getState().activeSessionId === id) {
    deps.clearActiveSessionState();
  }
}

export function hideDeletedSessionTree(
  deps: LifecycleDependencies,
  id: string,
  sessions = deps.getState().sessions
) {
  const deletedIds = getDeletedSessionTreeIds(id, sessions);

  for (const deletedId of deletedIds) {
    deps.markSessionReferenceDeleted(deletedId);
    clearDeletedSessionState(deps, deletedId);
  }
  deps.setSessions(sessions.filter((session) => !deletedIds.has(session.id)));

  return deletedIds;
}

export function getDeletedSessionTreeIds(rootId: string, sessions: Session[]) {
  return new Set(collectSessionTreeIds(rootId, sessions));
}

export function getNextSessionIdAfterDeletion(sessions: Session[]) {
  const root = sessions.find((session) => !session.parentID && !isNumber(session.time.archived));
  if (root) return root.id;
  // An archived root's children can still be present in the catalog.
  if (sessions.some((session) => !session.parentID)) return null;
  return sessions.find((session) => !isNumber(session.time.archived))?.id ?? null;
}

export const removeDeletedSessionTree = hideDeletedSessionTree;

export function upsertSession(deps: LifecycleDependencies, session: Session, createdIn?: string) {
  const { activeSessionId, sessions, sessionListOwnsComposer } = deps.getState();
  const existing = sessions.find((item) => item.id === session.id);
  // A host-confirmed creation can target a worktree outside the open folders.
  // Keep its directory available to the first prompt before the catalog refreshes.
  const matchesCreationTarget = createdIn && isSameWorkspacePath(session.directory, createdIn);
  if (!existing && !matchesCreationTarget && !isNewSessionAdmitted(deps, session, sessions)) return;

  applySessions(deps, [session, ...sessions.filter((item) => item.id !== session.id)]);

  if (session.id === activeSessionId && !sessionListOwnsComposer && isViewAttended()) {
    deps.markSessionSeen(session.id, session.time.updated);
  }
}

/**
 * A new session belongs in this view when it is in an open folder, or when it is a subagent of
 * a conversation the view already lists. A subagent may run in that conversation's worktree or
 * moved location rather than an open folder, but it starts in its parent's location, so one
 * elsewhere is not admitted through its parent.
 */
function isNewSessionAdmitted(
  deps: LifecycleDependencies,
  session: Session,
  sessions: readonly Session[]
) {
  const parent = session.parentID
    ? sessions.find((item) => item.id === session.parentID)
    : undefined;
  return (
    Boolean(parent && isSameWorkspacePath(parent.directory, session.directory)) ||
    isSessionInOpenWorkspace(session, deps.getOpenWorkspacePaths(), deps.getCurrentWorkspacePath())
  );
}

/**
 * Upserts an ancestor-first chain of fetched sessions in one store update, so each subagent is
 * admitted against the parent added just before it.
 */
export function upsertSessionChain(deps: LifecycleDependencies, chain: readonly Session[]) {
  const { sessions } = deps.getState();
  const known = [...sessions];
  const admitted = new Map<string, Session>();
  for (const session of chain) {
    const existing = known.some((item) => item.id === session.id);
    if (!existing && !isNewSessionAdmitted(deps, session, known)) continue;
    admitted.set(session.id, session);
    if (!existing) known.push(session);
  }
  if (admitted.size === 0) return;
  applySessions(deps, [...admitted.values(), ...sessions.filter((item) => !admitted.has(item.id))]);
}
