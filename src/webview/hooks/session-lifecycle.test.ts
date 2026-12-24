import { describe, expect, it, vi } from 'vitest';
import type { MockedObject } from 'vitest';
import type * as StateModule from '../lib/state';
import type { Session, SessionStatus } from '../types';

// SAFETY: The fixture provides the complete domain shape read by this statement.
const {
  clearMessages,
  clearCurrentDocumentStateForSession,
  clearSelectedAgentForSession,
  clearSelectedMcpsForSession,
  clearSelectedModelForSession,
  clearSessionSeen,
  clearSkippedPlanSession,
  markSessionSeenState,
  persistActiveSessionId,
  removePermissionModeForSession,
  setSessionFailed,
  setSessionsState,
  setSessionUsageLimit,
  setState,
  state,
  stopLoading,
} = vi.hoisted(() => ({
  clearMessages: vi.fn(),
  clearCurrentDocumentStateForSession: vi.fn(),
  clearSelectedAgentForSession: vi.fn(),
  clearSelectedMcpsForSession: vi.fn(),
  clearSelectedModelForSession: vi.fn(),
  clearSessionSeen: vi.fn(),
  clearSkippedPlanSession: vi.fn(),
  markSessionSeenState: vi.fn(),
  persistActiveSessionId: vi.fn(),
  removePermissionModeForSession: vi.fn(),
  setSessionFailed: vi.fn(),
  setSessionsState: vi.fn(),
  setSessionUsageLimit: vi.fn(),
  setState: vi.fn(),
  state: {
    activeSessionId: null as string | null,
    transferredSessions: {} as Record<string, string>,
    sessions: [] as Session[],
    questionResponsePendingSessionIds: [] as string[],
  },
  stopLoading: vi.fn(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise session lifecycle integration with the state module. */
vi.mock('../lib/state', async () => {
  // SAFETY: The test installs the typed mock implementation before this statement.
  const actual = (await vi.importActual('../lib/state')) as MockedObject<typeof StateModule>;
  return {
    ...actual,
    clearMessages,
    clearCurrentDocumentStateForSession,
    clearSelectedAgentForSession,
    clearSelectedMcpsForSession,
    clearSelectedModelForSession,
    clearSessionSeen,
    clearSkippedPlanSession,
    markSessionSeen: markSessionSeenState,
    persistActiveSessionId,
    removePermissionModeForSession,
    setSessionFailed,
    setSessions: setSessionsState,
    setSessionUsageLimit,
    setState,
    state,
    stopLoading,
  };
});

import {
  applySessions,
  clearDeletedSessionState,
  getDeletedSessionTreeIds,
  getNextSessionIdAfterDeletion,
  hideDeletedSessionTree,
  isSessionInWorkspace,
  normalizeProjectPath,
  removeDeletedSessionTree,
  SessionLifecycleOperations,
  sortSessions,
  upsertSession,
  upsertSessionChain,
} from './session/session-lifecycle';
import { fixture } from '../test-fixtures';

function session(id: string, directory = '/repo', updated = 0, parentID?: string): Session {
  const value: Session = {
    id,
    projectID: 'project-1',
    directory,
    title: id,
    version: '1',
    time: { created: updated, updated },
  };
  if (parentID) value.parentID = parentID;
  return value;
}

function createDeps(overrides?: {
  activeSessionId?: string | null;
  sessions?: Session[];
  workspace?: string | null;
  workspacePaths?: string[];
  sessionListOwnsComposer?: boolean;
}) {
  const current = {
    activeSessionId: overrides?.activeSessionId ?? null,
    sessions: overrides?.sessions ?? [],
    sessionListOwnsComposer: overrides?.sessionListOwnsComposer ?? false,
  };
  const sessionStatus: Record<string, SessionStatus> = {};

  return {
    current,
    sessionStatus,
    calls: {
      clearActiveSessionState: vi.fn(() => {
        current.activeSessionId = null;
      }),
      markSessionSeen: vi.fn(),
      clearPendingAbort: vi.fn(),
      clearPendingAbortTree: vi.fn(),
      removePermissionModeForSession: vi.fn(),
      clearCurrentDocumentStateForSession: vi.fn(),
      clearSelectedAgentForSession: vi.fn(),
      clearSelectedMcpsForSession: vi.fn(),
      clearSkippedPlanSession: vi.fn(),
      clearSelectedModelForSession: vi.fn(),
      publishSessionModel: vi.fn(),
      clearSessionSeen: vi.fn(),
      setSessionUsageLimit: vi.fn(),
      setSessionFailed: vi.fn(),
      clearQueuedMessagesForSession: vi.fn(),
      filterQuestions: vi.fn(),
      filterPermissions: vi.fn(),
      filterPendingAttentionSessionIds: vi.fn(),
    },
    deps: {
      getState: () => current,
      getCurrentWorkspacePath: () => overrides?.workspace ?? '/repo',
      getOpenWorkspacePaths: () => overrides?.workspacePaths ?? [overrides?.workspace ?? '/repo'],
      setSessions: (sessions: Session[]) => {
        current.sessions = sessions;
      },
      clearSessionStatusEntry: (sessionId: string) => {
        delete sessionStatus[sessionId];
      },
      markSessionReferenceDeleted: vi.fn(),
      clearPendingAbort: vi.fn(),
      clearPendingAbortTree: vi.fn(),
      removePermissionModeForSession: vi.fn(),
      clearCurrentDocumentStateForSession: vi.fn(),
      clearSelectedAgentForSession: vi.fn(),
      clearSelectedMcpsForSession: vi.fn(),
      clearSkippedPlanSession: vi.fn(),
      clearSelectedModelForSession: vi.fn(),
      publishSessionModel: vi.fn(),
      clearSessionSeen: vi.fn(),
      setSessionUsageLimit: vi.fn(),
      setSessionFailed: vi.fn(),
      clearQueuedMessagesForSession: vi.fn(),
      filterQuestions: vi.fn(),
      filterPermissions: vi.fn(),
      filterPendingAttentionSessionIds: vi.fn(),
      clearActiveSessionState: vi.fn(() => {
        current.activeSessionId = null;
      }),
      markSessionSeen: vi.fn(),
    },
  };
}

describe('session-lifecycle helpers', () => {
  it.each([false, true])(
    'applies older catalog location metadata without regressing the conversation, worktree=%s',
    (isGitWorktree) => {
      const live = {
        ...session('moved', '/worktrees/feature', 110),
        title: 'Live conversation',
        transfer: { originDirectory: '/repo', available: true },
      };
      const setup = createDeps({ sessions: [live] });
      const annotated = { ...live, time: { created: 100, updated: 100 }, isGitWorktree };

      applySessions(setup.deps, [annotated]);

      expect(setup.current.sessions[0]?.title).toBe('Live conversation');
      expect(setup.current.sessions[0]?.time.updated).toBe(110);
      expect(setup.current.sessions[0]?.isGitWorktree).toBe(isGitWorktree);
    }
  );

  it('preserves verified worktree presentation across same-directory events but not a move', () => {
    const worktree = { ...session('moved', '/worktrees/feature', 100), isGitWorktree: true };
    const setup = createDeps({ sessions: [worktree] });
    upsertSession(setup.deps, session('moved', '/worktrees/feature', 110));
    expect(setup.current.sessions[0]?.isGitWorktree).toBe(true);
    upsertSession(setup.deps, session('moved', '/elsewhere', 120));
    expect(setup.current.sessions[0]?.isGitWorktree).toBeUndefined();
  });

  it('applies persisted link visibility from an older transfer summary without regressing live metadata', () => {
    const live = {
      ...session('moved', '/outside', 100),
      title: 'Live conversation',
      transfer: { originDirectory: '/repo', available: false },
    };
    const saved = {
      ...session('moved', '/outside', 5),
      transfer: {
        originDirectory: '/repo',
        available: false,
        hidden: true,
        hiddenOrigins: ['/repo'],
      },
    };
    const setup = createDeps({ activeSessionId: 'moved', sessions: [live] });
    applySessions(setup.deps, [saved]);
    expect(setup.current.sessions[0]).toEqual({ ...live, transfer: saved.transfer });
    expect(setup.current.activeSessionId).toBe('moved');
    expect(setup.deps.clearActiveSessionState).not.toHaveBeenCalled();
  });

  it('keeps an acknowledged hidden link hidden across stale snapshots and later live updates', () => {
    const hidden = {
      ...session('moved', '/outside', 100),
      transfer: {
        originDirectory: '/repo',
        available: false,
        hidden: true,
        hiddenOrigins: ['/repo'],
      },
    };
    const setup = createDeps({ sessions: [hidden] });
    applySessions(setup.deps, [
      {
        ...session('moved', '/outside', 5),
        transfer: { originDirectory: '/repo', available: false },
      },
    ]);
    expect(setup.current.sessions[0]?.transfer).toEqual(hidden.transfer);
    upsertSession(setup.deps, session('moved', '/outside', 110));
    expect(setup.current.sessions[0]?.transfer).toEqual(hidden.transfer);
    expect(setup.current.sessions[0]?.time.updated).toBe(110);
  });

  it('keeps inactive transferred sessions in the originating catalog after selection changes', () => {
    const moved = {
      ...session('moved', '/outside'),
      transfer: { originDirectory: '/repo', available: false },
    };
    const setup = createDeps({ activeSessionId: 'other', sessions: [moved, session('other')] });
    applySessions(setup.deps, [session('other')], true);
    expect(setup.current.sessions).toContainEqual(moved);
    expect(setup.current.activeSessionId).toBe('other');
  });
  it('retains an active transferred transcript when the old folder catalog refreshes', () => {
    const moved = session('moved', '/outside');
    const setup = createDeps({ activeSessionId: 'moved', sessions: [moved] });
    const deps = { ...setup.deps, isSessionTransferred: (id: string) => id === 'moved' };
    applySessions(deps, [session('other')], true);
    expect(setup.current.sessions).toContainEqual(moved);
    expect(setup.current.activeSessionId).toBe('moved');
    expect(deps.clearActiveSessionState).not.toHaveBeenCalled();
    clearDeletedSessionState(deps, 'moved');
    expect(deps.clearActiveSessionState).toHaveBeenCalledOnce();
  });
  it('normalizes workspace paths and trusts the scoped session catalog', () => {
    expect(normalizeProjectPath('/repo///')).toBe('/repo');
    expect(normalizeProjectPath('C:\\repo\\')).toBe('C:/repo');

    const setup = createDeps({
      activeSessionId: 'session-2',
      sessions: [session('session-1', '/repo-a', 1), session('session-2', '/repo-b', 2)],
      workspace: '/repo-a',
    });

    applySessions(setup.deps, setup.current.sessions);

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['session-2', 'session-1']);
    expect(setup.deps.clearActiveSessionState).not.toHaveBeenCalled();
  });

  it('keeps sessions from every open workspace root', () => {
    const setup = createDeps({
      activeSessionId: 'session-b',
      sessions: [
        session('session-a', '/repo-a', 1),
        session('session-b', '/repo-b', 2),
        session('session-closed', '/repo-closed', 3),
      ],
      workspace: '/repo-a',
      workspacePaths: ['/repo-a', '/repo-b'],
    });

    applySessions(setup.deps, setup.current.sessions);

    expect(setup.current.sessions.map((item) => item.id)).toEqual([
      'session-closed',
      'session-b',
      'session-a',
    ]);
    expect(setup.current.activeSessionId).toBe('session-b');
    expect(setup.deps.clearActiveSessionState).not.toHaveBeenCalled();
  });

  it('retains sessions archived by OpenCode without closing the active conversation', () => {
    const archived = session('archived', '/repo', 2);
    archived.time.archived = 3;
    const setup = createDeps({
      activeSessionId: 'archived',
      sessions: [session('active', '/repo', 1), archived],
    });

    applySessions(setup.deps, setup.current.sessions);

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['archived', 'active']);
    expect(setup.deps.clearActiveSessionState).not.toHaveBeenCalled();
  });

  it('keeps a scoped catalog with Windows path variants', () => {
    const setup = createDeps({
      sessions: [
        session('session-1', 'C:\\Users\\Andrew\\Projects\\Varro', 2),
        session('session-2', 'D:\\Other', 1),
      ],
      workspace: 'c:/users/andrew/projects/varro',
    });

    applySessions(setup.deps, setup.current.sessions);

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['session-1', 'session-2']);
    expect(setup.deps.clearActiveSessionState).not.toHaveBeenCalled();
  });

  it('keeps nested Windows sessions from the scoped catalog', () => {
    const setup = createDeps({
      sessions: [
        session('session-1', 'C:\\Users\\Andrew\\Projects\\Varro\\packages\\cli', 2),
        session('session-2', 'D:\\Other', 1),
      ],
      workspace: 'c:/users/andrew/projects/varro',
    });

    applySessions(setup.deps, setup.current.sessions);

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['session-1', 'session-2']);
  });

  it('keeps descendant sessions from the scoped catalog', () => {
    const setup = createDeps({
      sessions: [
        session('session-1', '/repo/project-a', 2),
        session('session-2', '/other/project-b', 1),
      ],
      workspace: '/repo',
    });

    applySessions(setup.deps, setup.current.sessions);

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['session-1', 'session-2']);
    expect(setup.deps.clearActiveSessionState).not.toHaveBeenCalled();
  });

  it('tracks deleted session trees and next selection candidates', () => {
    const sessions = [
      session('root', '/repo', 1),
      session('child', '/repo', 2, 'root'),
      session('other', '/repo', 3),
    ];

    expect(getDeletedSessionTreeIds('root', sessions)).toEqual(new Set(['root', 'child']));
    expect(
      getNextSessionIdAfterDeletion([session('child', '/repo', 2, 'root'), session('other')])
    ).toBe('other');
  });

  it.each([
    {
      name: 'traverses descendants of a missing root in deletion order',
      rootId: 'missing',
      sessions: [
        session('first', '/repo', 0, 'missing'),
        session('second', '/repo', 0, 'missing'),
        session('first-leaf', '/repo', 0, 'first'),
        session('second-leaf', '/repo', 0, 'second'),
      ],
      expected: ['missing', 'second', 'second-leaf', 'first', 'first-leaf'],
    },
    {
      name: 'terminates cycles and visits each ID once',
      rootId: 'a',
      sessions: [session('a', '/repo', 0, 'b'), session('b', '/repo', 0, 'a')],
      expected: ['a', 'b'],
    },
    {
      name: 'deduplicates duplicate session IDs',
      rootId: 'root',
      sessions: [
        session('root'),
        session('child', '/repo', 0, 'root'),
        session('child', '/repo', 0, 'root'),
        session('leaf', '/repo', 0, 'child'),
      ],
      expected: ['root', 'child', 'leaf'],
    },
  ])('$name', ({ rootId, sessions, expected }) => {
    expect([...getDeletedSessionTreeIds(rootId, sessions)]).toEqual(expected);
  });

  it('clears per-session state on permanent deletion', () => {
    const setup = createDeps({ activeSessionId: 'session-1', sessions: [session('session-1')] });

    clearDeletedSessionState(setup.deps, 'session-1');

    expect(setup.deps.clearPendingAbort).toHaveBeenCalledWith('session-1');
    expect(setup.deps.clearSelectedMcpsForSession).toHaveBeenCalledWith('session-1');
    expect(setup.deps.clearSessionSeen).toHaveBeenCalledWith('session-1');
    expect(setup.deps.clearQueuedMessagesForSession).toHaveBeenCalledWith('session-1');
    expect(setup.deps.publishSessionModel).toHaveBeenCalledWith('session-1', null);
    expect(setup.deps.clearActiveSessionState).toHaveBeenCalledTimes(1);
  });

  it('clears per-session state when hiding a deleted session tree', () => {
    const setup = createDeps({
      activeSessionId: 'root',
      sessions: [session('root'), session('child', '/repo', 1, 'root'), session('other')],
    });

    hideDeletedSessionTree(setup.deps, 'root', setup.current.sessions);

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['other']);
    expect(setup.deps.clearPendingAbort).toHaveBeenCalledWith('root');
    expect(setup.deps.clearPendingAbort).toHaveBeenCalledWith('child');
    expect(setup.deps.clearSessionSeen).toHaveBeenCalledWith('root');
    expect(setup.deps.clearSessionSeen).toHaveBeenCalledWith('child');
    expect(setup.deps.clearQueuedMessagesForSession).toHaveBeenCalledWith('root');
    expect(setup.deps.clearQueuedMessagesForSession).toHaveBeenCalledWith('child');
  });

  it('keeps session directory metadata available while clearing deletion markers', () => {
    const setup = createDeps({
      sessions: [session('session-b', '/repo-b', 1), session('session-a', '/repo-a', 2)],
      workspace: '/repo-a',
      workspacePaths: ['/repo-a', '/repo-b'],
    });
    setup.deps.clearSessionSeen = vi.fn((sessionId: string) => {
      expect(setup.current.sessions.find((item) => item.id === sessionId)?.directory).toBe(
        '/repo-b'
      );
    });

    removeDeletedSessionTree(setup.deps, 'session-b', setup.current.sessions);

    expect(setup.deps.clearSessionSeen).toHaveBeenCalledWith('session-b');
    expect(setup.current.sessions.map((item) => item.id)).toEqual(['session-a']);
  });

  it('upserts sessions inside the current workspace and marks the active one seen', () => {
    const setup = createDeps({
      activeSessionId: 'session-1',
      sessions: [session('session-2', '/repo', 1)],
    });

    upsertSession(setup.deps, session('session-1', '/repo', 3));

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['session-1', 'session-2']);
    expect(setup.deps.markSessionSeen).toHaveBeenCalledWith('session-1', 3);
  });

  it('does not mark the active session seen while the session list is open', () => {
    const setup = createDeps({
      activeSessionId: 'session-1',
      sessions: [session('session-1', '/repo', 1)],
      sessionListOwnsComposer: true,
    });

    upsertSession(setup.deps, session('session-1', '/repo', 3));

    expect(setup.deps.markSessionSeen).not.toHaveBeenCalled();
  });

  it('archives and unarchives a root without deleting its tree or clearing conversation state', () => {
    const archived = session('root', '/repo', 3);
    archived.time.archived = 4;
    const setup = createDeps({
      activeSessionId: 'root',
      sessions: [session('root'), session('child', '/repo', 2, 'root'), session('other')],
    });

    upsertSession(setup.deps, archived);

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['root', 'child', 'other']);
    expect(setup.current.sessions[0]?.time.archived).toBe(4);
    expect(setup.deps.clearPendingAbort).not.toHaveBeenCalled();
    upsertSession(setup.deps, session('root', '/repo', 3));
    expect(setup.current.sessions[0]?.time.archived).toBeUndefined();
    expect(setup.current.activeSessionId).toBe('root');
  });

  it('keeps newer session metadata when an older snapshot arrives later', () => {
    const newer = session('session-1', '/repo', 10);
    newer.title = 'Actual task title';
    const older = session('session-1', '/repo', 5);
    older.title = 'New Chat';
    const setup = createDeps({ sessions: [newer] });

    applySessions(setup.deps, [older]);

    expect(setup.current.sessions).toEqual([newer]);
  });

  it('keeps a title update from an older snapshot when the current title is a placeholder', () => {
    const existing = session('session-1', '/repo', 10);
    existing.title = 'New session - 2026-07-09T12:00:00.000Z';
    const olderWithTitle = session('session-1', '/repo', 5);
    olderWithTitle.title = 'Actual task title';
    const setup = createDeps({ sessions: [existing] });

    applySessions(setup.deps, [olderWithTitle]);

    expect(setup.current.sessions[0]?.title).toBe('Actual task title');
    expect(setup.current.sessions[0]?.time.updated).toBe(10);
  });

  it('normalizeProjectPath returns null for null, undefined, and empty string', () => {
    expect(normalizeProjectPath(null)).toBeNull();
    expect(normalizeProjectPath(undefined)).toBeNull();
    expect(normalizeProjectPath('')).toBeNull();
  });

  it('normalizeProjectPath returns an already-clean path as-is', () => {
    expect(normalizeProjectPath('/repo')).toBe('/repo');
    expect(normalizeProjectPath('/home/user/project')).toBe('/home/user/project');
  });

  it('isSessionInWorkspace returns false when session has null or empty directory', () => {
    // SAFETY: The fixture provides the unknown fields read by this statement.
    const nullDirSession = session('s1', fixture<string>(undefined));
    // SAFETY: The fixture provides the unknown fields read by this statement.
    nullDirSession.directory = fixture<string>(null);
    expect(isSessionInWorkspace(nullDirSession, '/repo')).toBe(false);

    const emptyDirSession = session('s2', '');
    expect(isSessionInWorkspace(emptyDirSession, '/repo')).toBe(false);
  });

  it('isSessionInWorkspace returns true when workspace is null (all sessions match)', () => {
    expect(isSessionInWorkspace(session('s1', '/any/path'), null)).toBe(true);
  });

  it('upsertSession keeps an authorized projected session outside the exact workspace root', () => {
    const setup = createDeps({
      activeSessionId: null,
      sessions: [session('session-1', '/repo', 1), session('session-2', '/other', 2)],
      workspace: '/repo',
    });

    upsertSession(setup.deps, session('session-2', '/other', 3));

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['session-2', 'session-1']);
    expect(setup.current.sessions[0]?.time.updated).toBe(3);
  });

  it('upsertSession is a no-op for a session outside workspace that does not exist in list', () => {
    const setup = createDeps({
      activeSessionId: null,
      sessions: [session('session-1', '/repo', 1)],
      workspace: '/repo',
    });

    upsertSession(setup.deps, session('session-new', '/other', 3));
    upsertSession(setup.deps, session('mismatched', '/other', 4), '/worktrees/feature');

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['session-1']);
  });

  it('upsertSession adds a new subagent of a listed conversation outside the workspace root', () => {
    const setup = createDeps({
      activeSessionId: 'moved',
      sessions: [session('moved', '/repo/.worktrees/chat', 1)],
      workspace: '/repo',
    });

    upsertSession(setup.deps, session('child', '/repo/.worktrees/chat', 2, 'moved'));
    upsertSession(setup.deps, session('orphan', '/repo/.worktrees/chat', 3, 'unknown-parent'));
    // Subagents start in their parent's location; one elsewhere is not admitted through it.
    upsertSession(setup.deps, session('stray', '/elsewhere', 4, 'moved'));

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['child', 'moved']);
  });

  it('upsertSessionChain admits a cold subagent chain ancestor-first in one update', () => {
    const worktree = '/repo/.worktrees/chat';
    const setup = createDeps({
      activeSessionId: 'moved',
      sessions: [session('moved', worktree, 1)],
      workspace: '/repo',
    });

    upsertSessionChain(setup.deps, [
      session('child', worktree, 2, 'moved'),
      session('grandchild', worktree, 3, 'child'),
    ]);
    upsertSessionChain(setup.deps, [
      session('stray', '/elsewhere', 4, 'moved'),
      session('stray-child', '/elsewhere', 5, 'stray'),
    ]);

    expect(setup.current.sessions.map((item) => item.id)).toEqual(['grandchild', 'child', 'moved']);
  });

  it('removeDeletedSessionTree removes tree and clears state', () => {
    const setup = createDeps({
      activeSessionId: 'root',
      sessions: [session('root'), session('child', '/repo', 1, 'root'), session('other')],
    });

    const deletedIds = removeDeletedSessionTree(setup.deps, 'root', setup.current.sessions);

    expect(deletedIds).toEqual(new Set(['root', 'child']));
    expect(setup.deps.markSessionReferenceDeleted.mock.calls).toEqual([['root'], ['child']]);
    expect(setup.current.sessions.map((item) => item.id)).toEqual(['other']);
    expect(setup.deps.clearPendingAbort).toHaveBeenCalledWith('root');
    expect(setup.deps.clearPendingAbort).toHaveBeenCalledWith('child');
    expect(setup.deps.clearActiveSessionState).toHaveBeenCalled();
  });

  it('getNextSessionIdAfterDeletion returns null for empty array', () => {
    expect(getNextSessionIdAfterDeletion([])).toBeNull();
  });

  it('never falls back to an archived conversation or its subagent after deletion', () => {
    const archived = session('archived');
    archived.time.archived = 10;
    const tree = [archived, session('child', '/repo', 2, archived.id)];
    expect(getNextSessionIdAfterDeletion(tree)).toBeNull();
    expect(getNextSessionIdAfterDeletion([...tree, session('available')])).toBe('available');
  });

  it('getNextSessionIdAfterDeletion returns first session when only child sessions exist', () => {
    const sessions = [
      session('child-1', '/repo', 1, 'root'),
      session('child-2', '/repo', 2, 'root'),
    ];
    expect(getNextSessionIdAfterDeletion(sessions)).toBe('child-1');
  });

  it('sortSessions sorts by updated time descending', () => {
    const sessions = [
      session('old', '/repo', 1),
      session('newest', '/repo', 3),
      session('mid', '/repo', 2),
    ];

    const sorted = sortSessions(sessions);

    expect(sorted.map((s) => s.id)).toEqual(['newest', 'mid', 'old']);
  });

  it('sortSessions uses creation order within the same activity age', () => {
    const now = 10 * 60_000;
    const olderCreated = session('older-created', '/repo', now - 5_000);
    olderCreated.time.created = now - 50_000;
    const newerCreated = session('newer-created', '/repo', now - 20_000);
    newerCreated.time.created = now - 30_000;
    const previousMinute = session('previous-minute', '/repo', now - 70_000);
    previousMinute.time.created = now - 80_000;

    const sorted = sortSessions([olderCreated, previousMinute, newerCreated], now);

    expect(sorted.map((item) => item.id)).toEqual([
      'newer-created',
      'older-created',
      'previous-minute',
    ]);
  });

  it('applySessions does not call clearActiveSessionState when active session is in the list', () => {
    const setup = createDeps({
      activeSessionId: 'session-1',
      sessions: [session('session-1', '/repo', 1), session('session-2', '/repo', 2)],
      workspace: '/repo',
    });

    applySessions(setup.deps, setup.current.sessions);

    expect(setup.deps.clearActiveSessionState).not.toHaveBeenCalled();
  });

  it('creates bound lifecycle operations from shared state dependencies', () => {
    const resetTodoSync = vi.fn();
    const resetToolCallExpansionState = vi.fn();
    const clearPendingAbort = vi.fn();
    const publishSessionModel = vi.fn();

    state.activeSessionId = 'session-2';
    state.sessions = [session('session-1', '/repo-a', 1), session('session-2', '/repo-b', 2)];

    const operations = new SessionLifecycleOperations({
      getCurrentWorkspacePath: () => '/repo-a',
      clearPendingAbort,
      clearPendingAbortTree: vi.fn(),
      resetTodoSync,
      resetToolCallExpansionState,
      publishSessionModel,
    });

    operations.applySessions(state.sessions);

    expect(setSessionsState).toHaveBeenCalledWith(
      [session('session-2', '/repo-b', 2), session('session-1', '/repo-a', 1)],
      false
    );
    expect(resetTodoSync).not.toHaveBeenCalled();
    expect(resetToolCallExpansionState).not.toHaveBeenCalled();
    expect(persistActiveSessionId).not.toHaveBeenCalled();
    expect(clearMessages).not.toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();

    state.activeSessionId = 'session-1';
    operations.clearDeletedSessionState('session-1');

    expect(clearPendingAbort).toHaveBeenCalledWith('session-1');
    expect(clearCurrentDocumentStateForSession).toHaveBeenCalledWith('session-1');
    expect(clearSelectedMcpsForSession).toHaveBeenCalledWith('session-1');
    expect(setSessionUsageLimit).toHaveBeenCalledWith('session-1', null);
    expect(setSessionFailed).toHaveBeenCalledWith('session-1', false);
    expect(publishSessionModel).toHaveBeenCalledWith('session-1', null);
  });
});
