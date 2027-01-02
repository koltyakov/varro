import { describe, expect, it, vi } from 'vitest';
import type { RecycleBinEntry } from '../../shared/protocol';
import type { Session } from '../types';
import {
  createSessionWithDependencies,
  deleteSessionPermanentlyWithDependencies,
  deleteSessionWithDependencies,
  emptyRecycleBinWithDependencies,
  forkSessionWithDependencies,
  renameSessionWithDependencies,
  restoreSessionWithDependencies,
  SessionManagementOperations,
} from './session/session-management';
import { deferred, fixture } from '../test-fixtures';
import { waitFor } from './wait-for.test-support';

function session(id = 'session-1', overrides?: Partial<Session>): Session {
  return {
    id,
    projectID: 'project-1',
    directory: '/repo',
    title: 'Session',
    version: '1',
    time: { created: 0, updated: 0 },
    ...overrides,
  };
}

type OperationsDependencies = ConstructorParameters<typeof SessionManagementOperations>[0];

describe('session list actions', () => {
  it('reports partial success and stops before writing a session that started running', async () => {
    const deleteRemoteSession = vi.fn().mockResolvedValue(true);
    const hideDeletedSessionTree = vi.fn();
    const loadRecycleBin = vi.fn();
    const forgetSession = vi.fn();
    const deps = {
      getSessions: () => [session('one'), session('two')],
      getActiveSessionId: () => null,
      getNewChatDraftGeneration: () => 0,
      getDeletedSessionTreeIds: (id: string) => new Set([id, `${id}-child`]),
      deleteRemoteSession,
      hideDeletedSessionTree,
      forgetSession,
      loadRecycleBin,
    };
    const operations = new SessionManagementOperations(fixture<OperationsDependencies>(deps));
    await expect(
      operations.applySessionListAction('delete', ['one', 'two'], (id) => id !== 'two')
    ).rejects.toThrow('1 of 2 updated. A selected session is no longer eligible.');
    expect(deleteRemoteSession).toHaveBeenCalledExactlyOnceWith('one');
    expect(hideDeletedSessionTree).toHaveBeenCalledExactlyOnceWith('one');
    expect(forgetSession.mock.calls).toEqual([['one'], ['one-child']]);
    expect(loadRecycleBin).toHaveBeenCalledOnce();
  });

  it('does not delete a chat that was binned again while the batch was running', async () => {
    const entry = (id: string, deletedAt: number): RecycleBinEntry => ({
      rootID: id,
      deletedAt,
      expiresAt: 1_000,
      root: session(id),
      sessions: [session(id)],
    });
    let entries = [entry('one', 100), entry('two', 100)];
    const deleteRecycleBinEntry = vi.fn(async () => {
      entries = [entry('two', 200)];
      return true;
    });
    const deps = {
      getSessions: () => [],
      getActiveSessionId: () => null,
      getNewChatDraftGeneration: () => 0,
      getRecycleBinEntries: () => entries,
      deleteRecycleBinEntry,
      clearDeletedSessionState: vi.fn(),
      forgetSession: vi.fn(),
      loadRecycleBin: vi.fn(),
    };
    const operations = new SessionManagementOperations(fixture<OperationsDependencies>(deps));

    await expect(
      operations.applySessionListAction('delete-permanently', ['one', 'two'], () => true)
    ).rejects.toThrow('1 of 2 updated. A selected session changed in the Recycle Bin.');

    expect(deleteRecycleBinEntry).toHaveBeenCalledExactlyOnceWith(entry('one', 100));
    expect(deps.forgetSession.mock.calls).toEqual([['one']]);
  });

  it('requires an archive acknowledgement and discards replies after a workspace change', async () => {
    let workspace = 1;
    const pending = deferred<Session>();
    const deps = {
      getWorkspaceGeneration: () => workspace,
      getNewChatDraftGeneration: () => 0,
      getActiveSessionId: () => null,
      getSessions: () => [session('one'), session('two')],
      setArchived: vi.fn().mockResolvedValueOnce(session('one')).mockReturnValue(pending.promise),
      upsertSession: vi.fn(),
    };
    const operations = new SessionManagementOperations(fixture<OperationsDependencies>(deps));
    await expect(operations.applySessionListAction('archive', ['one'], () => true)).rejects.toThrow(
      'OpenCode did not confirm archive'
    );
    const request = operations.applySessionListAction('archive', ['one', 'two'], () => true);
    workspace++;
    pending.resolve(session('one', { time: { created: 0, updated: 1, archived: 1 } }));
    await expect(request).resolves.toBe(false);
    expect(deps.setArchived.mock.calls).toEqual([
      ['one', true],
      ['one', true],
    ]);
    expect(deps.upsertSession).not.toHaveBeenCalled();
  });
});

function renameOperations(
  deps: Pick<
    OperationsDependencies,
    'updateRemoteSession' | 'getSessions' | 'upsertSession' | 'setError'
  >
): SessionManagementOperations {
  // SAFETY: These are all dependencies accessed by renameSession; other operations are not invoked.
  return new SessionManagementOperations(deps as OperationsDependencies);
}

type CreateSessionDependencies = Parameters<typeof createSessionWithDependencies>[0];

function createSessionDeps(
  overrides: Partial<CreateSessionDependencies> &
    Pick<CreateSessionDependencies, 'createRemoteSession' | 'buildCreatePermission'>
): CreateSessionDependencies {
  return {
    getActiveSessionId: () => null,
    getNewChatDraftGeneration: () => 0,
    upsertSession: vi.fn(),
    resetToolCallExpansionState: vi.fn(),
    setActiveSessionId: vi.fn(),
    clearDraftCurrentDocumentState: vi.fn(),
    adoptDraftCurrentDocumentState: vi.fn(),
    setSessionStatusEntry: vi.fn(),
    setSessionUsageLimit: vi.fn(),
    persistActiveSessionId: vi.fn(),
    markSessionSeen: vi.fn(),
    getDefaultSelectedModel: () => null,
    setSelectedModel: vi.fn(),
    publishSessionModel: vi.fn(),
    resolveDefaultAgent: () => null,
    setSelectedAgent: vi.fn(),
    getInitialMcpNames: () => [],
    setSelectedMcpsForSession: vi.fn(),
    resetDraftSelectedMcps: vi.fn(),
    setPermissionModeForSession: vi.fn(),
    resetDraftPermissionMode: vi.fn(),
    resetTodoSync: vi.fn(),
    clearMessages: vi.fn(),
    stopLoading: vi.fn(),
    setError: vi.fn(),
    ...overrides,
  };
}

type ForkSessionDependencies = Parameters<typeof forkSessionWithDependencies>[0];

function forkSessionDeps(
  overrides: Partial<ForkSessionDependencies> &
    Pick<ForkSessionDependencies, 'forkRemoteSession' | 'selectSession'>
): ForkSessionDependencies {
  return {
    getActiveSessionId: () => 'session-1',
    getNewChatDraftGeneration: () => 0,
    getEffectiveSessionModel: () => null,
    setSelectedModel: vi.fn(),
    publishSessionModel: vi.fn(),
    getPermissionModeForSession: () => 'default',
    setPermissionModeForSession: vi.fn(),
    upsertSession: vi.fn(),
    setError: vi.fn(),
    ...overrides,
  };
}

describe('session management helpers', () => {
  it('coalesces repeated fork actions until the fork has opened and allows a later fork', async () => {
    const remoteFork = deferred<Session>();
    const selection = deferred<void>();
    const forkRemoteSession = vi.fn(() => remoteFork.promise);
    const selectSession = vi.fn(() => selection.promise);
    const deps = forkSessionDeps({
      forkRemoteSession,
      selectSession,
    });
    // SAFETY: Only forkSession is invoked, and all of its dependencies are supplied.
    const operations = new SessionManagementOperations(deps as OperationsDependencies);

    const first = operations.forkSession('session-1', 'message-2');
    const repeated = operations.forkSession('session-1', 'message-2');
    expect(forkRemoteSession).toHaveBeenCalledTimes(1);

    remoteFork.resolve(session('fork-1'));
    await waitFor(() => expect(selectSession).toHaveBeenCalledWith('fork-1'));
    const whileOpening = operations.forkSession('session-1', 'message-2');
    expect(forkRemoteSession).toHaveBeenCalledTimes(1);
    selection.resolve();
    expect(await Promise.all([first, repeated, whileOpening])).toEqual([
      'fork-1',
      'fork-1',
      'fork-1',
    ]);
    expect(selectSession).toHaveBeenCalledTimes(1);

    await operations.forkSession('session-1', 'message-2');
    expect(forkRemoteSession).toHaveBeenCalledTimes(2);

    forkRemoteSession.mockRejectedValueOnce(new Error('fork failed'));
    await expect(operations.forkSession('session-1', 'message-2')).resolves.toBeNull();
    await expect(operations.forkSession('session-1', 'message-2')).resolves.toBe('fork-1');
    expect(forkRemoteSession).toHaveBeenCalledTimes(4);
  });

  it('coalesces background forks separately from forks that select their new session', async () => {
    const remoteFork = deferred<Session>();
    const forkRemoteSession = vi.fn(() => remoteFork.promise);
    const selectSession = vi.fn(async () => {});
    const deps = forkSessionDeps({
      forkRemoteSession,
      selectSession,
    });
    // SAFETY: Only forkSession is invoked, and all of its dependencies are supplied.
    const operations = new SessionManagementOperations(deps as OperationsDependencies);
    const background = operations.forkSession('session-1', undefined, { select: false });
    const repeated = operations.forkSession('session-1', undefined, { select: false });
    expect(forkRemoteSession).toHaveBeenCalledTimes(1);
    const foreground = operations.forkSession('session-1');
    expect(background).toBe(repeated);
    expect(background).not.toBe(foreground);
    expect(forkRemoteSession).toHaveBeenCalledTimes(2);
    remoteFork.resolve(session('fork-1'));
    expect(await Promise.all([background, repeated, foreground])).toEqual([
      'fork-1',
      'fork-1',
      'fork-1',
    ]);
    expect(selectSession).toHaveBeenCalledExactlyOnceWith('fork-1');
  });

  it.each([{ names: ['browser-bridge'] }, { names: [] }, { names: null }])(
    'creates a session and preserves the draft MCP override $names',
    async ({ names }) => {
      const setSelectedModel = vi.fn();
      const publishSessionModel = vi.fn();
      const setSelectedAgent = vi.fn();
      const setSelectedMcpsForSession = vi.fn();
      const resetDraftSelectedMcps = vi.fn();

      const result = await createSessionWithDependencies(
        createSessionDeps({
          createRemoteSession: vi.fn(async () => session('session-2')),
          buildCreatePermission: () => [{ permission: 'read', pattern: '*', action: 'allow' }],
          getDefaultSelectedModel: () => ({ providerID: 'openai', modelID: 'gpt-5' }),
          setSelectedModel,
          publishSessionModel,
          resolveDefaultAgent: () => 'build',
          setSelectedAgent,
          getInitialMcpNames: () => names,
          setSelectedMcpsForSession,
          resetDraftSelectedMcps,
        }),
        undefined,
        'default'
      );

      expect(result).toBe('session-2');
      expect(setSelectedModel).toHaveBeenCalledWith(
        { providerID: 'openai', modelID: 'gpt-5' },
        { sessionId: 'session-2', persistGlobal: false }
      );
      expect(publishSessionModel).toHaveBeenCalledWith('session-2', {
        providerID: 'openai',
        modelID: 'gpt-5',
      });
      expect(setSelectedAgent).toHaveBeenCalledWith('build', {
        sessionId: 'session-2',
        persistGlobal: false,
      });
      if (names) expect(setSelectedMcpsForSession).toHaveBeenCalledWith('session-2', names);
      else expect(setSelectedMcpsForSession).not.toHaveBeenCalled();
      expect(resetDraftSelectedMcps).toHaveBeenCalledTimes(1);
    }
  );

  it('publishes a new session mode as pending until the host confirms it', async () => {
    const setPermissionModeForSession = vi.fn();
    const setPendingSessionPermissionMode = vi.fn(() => 7);
    const confirmation = deferred<void>();
    const persistConfirmedPermissionModeForSession = vi.fn(() => confirmation.promise);

    const pending = createSessionWithDependencies(
      createSessionDeps({
        createRemoteSession: vi.fn(async () => session('session-auto')),
        buildCreatePermission: () => [{ permission: 'bash', pattern: '*', action: 'ask' }],
        setPermissionModeForSession,
        setPendingSessionPermissionMode,
        persistConfirmedPermissionModeForSession,
      }),
      undefined,
      'auto'
    );

    await waitFor(() =>
      expect(setPermissionModeForSession).toHaveBeenCalledWith('session-auto', 'auto')
    );
    expect(setPendingSessionPermissionMode).toHaveBeenCalledWith('session-auto', 'auto');
    expect(persistConfirmedPermissionModeForSession).toHaveBeenCalledWith(
      'session-auto',
      'auto',
      '/repo'
    );

    confirmation.resolve();
    const result = await pending;

    expect(result).toBe('session-auto');
    expect(setPendingSessionPermissionMode).toHaveBeenLastCalledWith('session-auto', null, 7);
  });

  it('rolls back and reports a failed new-session confirmation', async () => {
    const setError = vi.fn();
    const setPendingSessionPermissionMode = vi.fn().mockReturnValueOnce(4).mockReturnValueOnce(4);

    const result = await createSessionWithDependencies(
      createSessionDeps({
        createRemoteSession: vi.fn(async () => session('session-auto')),
        buildCreatePermission: () => [{ permission: 'bash', pattern: '*', action: 'ask' }],
        setPendingSessionPermissionMode,
        persistConfirmedPermissionModeForSession: vi.fn(async () => {
          throw new Error('Permission mode was not saved; safe default recovery is in progress');
        }),
        setError,
      }),
      undefined,
      'auto'
    );

    expect(result).toBe('session-auto');
    expect(setPendingSessionPermissionMode).toHaveBeenLastCalledWith('session-auto', null, 4);
    expect(setError).toHaveBeenCalledWith(
      'Permission mode was not saved; safe default recovery is in progress'
    );
  });

  it('omits session permission overrides in default mode', async () => {
    const createRemoteSession = vi.fn(async () => session('session-default'));

    const result = await createSessionWithDependencies(
      createSessionDeps({
        createRemoteSession,
        buildCreatePermission: () => [],
      }),
      undefined,
      'default'
    );

    expect(result).toBe('session-default');
    expect(createRemoteSession).toHaveBeenCalledWith({});
  });

  it('does not replace a session selected while remote creation is pending', async () => {
    let activeSessionId: string | null = null;
    let initialMcpNames = ['draft-mcp'];
    const remoteSession = deferred<Session>();
    const setActiveSessionId = vi.fn((sessionId: string) => {
      activeSessionId = sessionId;
    });
    const setSelectedModel = vi.fn();
    const publishSessionModel = vi.fn();
    const setSelectedAgent = vi.fn();
    const setSelectedMcpsForSession = vi.fn();
    const adoptDraftCurrentDocumentState = vi.fn();
    const persistActiveSessionId = vi.fn();
    const clearMessages = vi.fn();

    const pending = createSessionWithDependencies(
      createSessionDeps({
        getActiveSessionId: () => activeSessionId,
        createRemoteSession: vi.fn(() => remoteSession.promise),
        buildCreatePermission: () => [{ permission: 'read', pattern: '*', action: 'allow' }],
        setActiveSessionId,
        adoptDraftCurrentDocumentState,
        persistActiveSessionId,
        getDefaultSelectedModel: () => ({ providerID: 'openai', modelID: 'draft-model' }),
        setSelectedModel,
        publishSessionModel,
        resolveDefaultAgent: () => 'plan',
        setSelectedAgent,
        getInitialMcpNames: () => initialMcpNames,
        setSelectedMcpsForSession,
        clearMessages,
      }),
      undefined,
      'default'
    );

    activeSessionId = 'session-selected';
    initialMcpNames = ['selected-session-mcp'];
    remoteSession.resolve(session('session-created'));

    await expect(pending).resolves.toBe('session-created');
    expect(activeSessionId).toBe('session-selected');
    expect(setActiveSessionId).not.toHaveBeenCalled();
    expect(adoptDraftCurrentDocumentState).not.toHaveBeenCalled();
    expect(persistActiveSessionId).not.toHaveBeenCalled();
    expect(clearMessages).not.toHaveBeenCalled();
    expect(setSelectedModel).not.toHaveBeenCalled();
    expect(publishSessionModel).toHaveBeenCalledWith('session-created', {
      providerID: 'openai',
      modelID: 'draft-model',
    });
    expect(setSelectedAgent).not.toHaveBeenCalled();
    expect(setSelectedMcpsForSession).toHaveBeenCalledWith('session-created', ['draft-mcp']);
  });

  it.each(['success', 'failure'] as const)(
    'does not affect the replacement null draft after stale creation %s',
    async (outcome) => {
      let activeSessionId: string | null = null;
      let draftGeneration = 0;
      const remoteSession = deferred<Session>();
      const setActiveSessionId = vi.fn((sessionId: string) => {
        activeSessionId = sessionId;
      });
      const adoptDraftCurrentDocumentState = vi.fn();
      const persistActiveSessionId = vi.fn();
      const clearMessages = vi.fn();
      const setError = vi.fn();

      const pending = createSessionWithDependencies(
        createSessionDeps({
          getActiveSessionId: () => activeSessionId,
          getNewChatDraftGeneration: () => draftGeneration,
          createRemoteSession: vi.fn(() => remoteSession.promise),
          buildCreatePermission: () => [{ permission: 'read', pattern: '*', action: 'allow' }],
          setActiveSessionId,
          adoptDraftCurrentDocumentState,
          persistActiveSessionId,
          clearMessages,
          setError,
        }),
        undefined,
        'default'
      );

      draftGeneration += 1;
      if (outcome === 'success') {
        remoteSession.resolve(session('session-abandoned'));
      } else {
        remoteSession.reject(new Error('stale failure'));
      }

      await expect(pending).resolves.toBe(outcome === 'success' ? 'session-abandoned' : null);
      expect(activeSessionId).toBeNull();
      expect(setActiveSessionId).not.toHaveBeenCalled();
      expect(adoptDraftCurrentDocumentState).not.toHaveBeenCalled();
      expect(persistActiveSessionId).not.toHaveBeenCalled();
      expect(clearMessages).not.toHaveBeenCalled();
      expect(setError).not.toHaveBeenCalled();
    }
  );

  it('deletes a session and selects the next visible session when needed', async () => {
    let activeSessionId: string | null = 'session-1';
    const selectSession = vi.fn(async () => {});

    await deleteSessionWithDependencies(
      {
        getSessions: () => [session('session-1'), session('session-2')],
        getActiveSessionId: () => activeSessionId,
        getWorkspaceGeneration: () => 0,
        getDeletedSessionTreeIds: () => new Set(['session-1']),
        getNextSessionIdAfterDeletion: () => 'session-2',
        deleteRemoteSession: vi.fn(async () => true),
        hideDeletedSessionTree: vi.fn(() => {
          activeSessionId = null;
        }),
        loadRecycleBin: vi.fn(async () => {}),
        selectSession,
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(selectSession).toHaveBeenCalledWith('session-2', { markSeen: false });
  });

  it('does not replace a newer session selection when deletion finishes late', async () => {
    let activeSessionId: string | null = 'session-1';
    const remoteDelete = deferred<void>();
    const selectSession = vi.fn(async () => {});
    const pending = deleteSessionWithDependencies(
      {
        getSessions: () => [session('session-1'), session('session-2'), session('session-3')],
        getActiveSessionId: () => activeSessionId,
        getWorkspaceGeneration: () => 0,
        getDeletedSessionTreeIds: () => new Set(['session-1']),
        getNextSessionIdAfterDeletion: () => 'session-2',
        deleteRemoteSession: vi.fn(() => remoteDelete.promise),
        hideDeletedSessionTree: vi.fn(),
        loadRecycleBin: vi.fn(async () => {}),
        selectSession,
        logError: vi.fn(),
      },
      'session-1'
    );

    activeSessionId = 'session-3';
    remoteDelete.resolve();
    await pending;

    expect(selectSession).not.toHaveBeenCalled();
  });

  it('does not replace a new-chat draft when deletion finishes late', async () => {
    let activeSessionId: string | null = 'session-1';
    let draftGeneration = 0;
    const remoteDelete = deferred<void>();
    const selectSession = vi.fn(async () => {});
    const pending = deleteSessionWithDependencies(
      {
        getSessions: () => [session('session-1'), session('session-2')],
        getActiveSessionId: () => activeSessionId,
        getNewChatDraftGeneration: () => draftGeneration,
        getDeletedSessionTreeIds: () => new Set(['session-1']),
        getNextSessionIdAfterDeletion: () => 'session-2',
        deleteRemoteSession: vi.fn(() => remoteDelete.promise),
        hideDeletedSessionTree: vi.fn(),
        loadRecycleBin: vi.fn(async () => {}),
        selectSession,
        logError: vi.fn(),
      },
      'session-1'
    );

    activeSessionId = null;
    draftGeneration += 1;
    remoteDelete.resolve();
    await pending;

    expect(selectSession).not.toHaveBeenCalled();
  });

  it('does not select a replacement session removed while deletion is pending', async () => {
    let sessions = [session('session-1'), session('session-2')];
    const remoteDelete = deferred<void>();
    const selectSession = vi.fn(async () => {});
    const pending = deleteSessionWithDependencies(
      {
        getSessions: () => sessions,
        getActiveSessionId: () => 'session-1',
        getDeletedSessionTreeIds: () => new Set(['session-1']),
        getNextSessionIdAfterDeletion: (remaining) => remaining[0]?.id ?? null,
        deleteRemoteSession: vi.fn(() => remoteDelete.promise),
        hideDeletedSessionTree: vi.fn(),
        loadRecycleBin: vi.fn(async () => {}),
        selectSession,
        logError: vi.fn(),
      },
      'session-1'
    );

    sessions = [session('session-1')];
    remoteDelete.resolve();
    await pending;

    expect(selectSession).not.toHaveBeenCalled();
  });

  it('restores recycle-bin entries by refreshing sessions, recycle bin, and statuses', async () => {
    const loadSessions = vi.fn(async () => {});
    const loadRecycleBin = vi.fn(async () => {});
    const hydrateSessionStatuses = vi.fn(async () => {});

    await restoreSessionWithDependencies(
      {
        restoreRecycleBinEntry: vi.fn(async () => true),
        loadSessions,
        loadRecycleBin,
        hydrateSessionStatuses,
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(loadSessions).toHaveBeenCalledTimes(1);
    expect(loadRecycleBin).toHaveBeenCalledTimes(1);
    expect(hydrateSessionStatuses).toHaveBeenCalledTimes(1);
  });

  it('deletes recycle-bin entries permanently and clears deleted session state', async () => {
    const clearDeletedSessionState = vi.fn();
    const entries: RecycleBinEntry[] = [
      {
        rootID: 'session-1',
        deletedAt: 1,
        expiresAt: 2,
        root: session('session-1'),
        sessions: [session('child-1')],
      },
    ];

    await deleteSessionPermanentlyWithDependencies(
      {
        getRecycleBinEntries: () => entries,
        deleteRecycleBinEntry: vi.fn(async () => true),
        loadRecycleBin: vi.fn(async () => {}),
        clearDeletedSessionState,
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(clearDeletedSessionState).toHaveBeenCalledWith('child-1');
  });

  it('surfaces an error when permanent delete fails', async () => {
    const setError = vi.fn();
    const entries: RecycleBinEntry[] = [
      {
        rootID: 'session-1',
        deletedAt: 1,
        expiresAt: 2,
        root: session('session-1'),
        sessions: [session('session-1')],
      },
    ];

    await deleteSessionPermanentlyWithDependencies(
      {
        getRecycleBinEntries: () => entries,
        deleteRecycleBinEntry: vi.fn(async () => {
          throw new Error('delete failed');
        }),
        loadRecycleBin: vi.fn(async () => {}),
        clearDeletedSessionState: vi.fn(),
        setError,
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(setError).toHaveBeenCalledWith('delete failed');
  });

  it('empties the recycle bin and clears state for every deleted session', async () => {
    const clearDeletedSessionState = vi.fn();
    const entries: RecycleBinEntry[] = [
      {
        rootID: 'session-1',
        deletedAt: 1,
        expiresAt: 2,
        root: session('session-1'),
        sessions: [session('session-1'), session('child-1')],
      },
    ];

    const restoredElsewhere: RecycleBinEntry = {
      ...entries[0]!,
      rootID: 'session-2',
      root: session('session-2'),
      sessions: [session('session-2')],
    };
    const emptyRecycleBin = vi.fn(async () => ['session-1']);

    await emptyRecycleBinWithDependencies(
      {
        emptyRecycleBin,
        loadRecycleBin: vi.fn(async () => {}),
        clearDeletedSessionState,
        logError: vi.fn(),
      },
      [...entries, restoredElsewhere]
    );

    expect(emptyRecycleBin).toHaveBeenCalledWith([...entries, restoredElsewhere]);
    expect(clearDeletedSessionState.mock.calls).toEqual([['session-1'], ['child-1']]);
  });

  it('reloads the recycle bin when emptying it fails part way', async () => {
    const entry = (id: string): RecycleBinEntry => ({
      rootID: id,
      deletedAt: 1,
      expiresAt: 2,
      root: session(id),
      sessions: [session(id)],
    });
    let remoteEntries = [entry('session-1'), entry('session-2')];
    let shownEntries = remoteEntries;
    const setError = vi.fn();

    await emptyRecycleBinWithDependencies(
      {
        emptyRecycleBin: async () => {
          remoteEntries = remoteEntries.slice(1);
          throw new Error('busy');
        },
        loadRecycleBin: async () => {
          shownEntries = remoteEntries;
        },
        clearDeletedSessionState: vi.fn(),
        setError,
        logError: vi.fn(),
      },
      shownEntries
    );

    expect(setError).toHaveBeenCalledWith('busy');
    expect(shownEntries.map((item) => item.rootID)).toEqual(['session-2']);
  });

  it('keeps the state of a chat that the host declined to delete', async () => {
    const clearDeletedSessionState = vi.fn();
    const loadRecycleBin = vi.fn(async () => {});
    const setError = vi.fn();
    const entry: RecycleBinEntry = {
      rootID: 'session-1',
      deletedAt: 1,
      expiresAt: 2,
      root: session('session-1'),
      sessions: [session('session-1')],
    };

    await deleteSessionPermanentlyWithDependencies(
      {
        getRecycleBinEntries: () => [entry],
        deleteRecycleBinEntry: vi.fn(async () => false),
        loadRecycleBin,
        clearDeletedSessionState,
        setError,
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(loadRecycleBin).toHaveBeenCalledOnce();
    expect(setError).toHaveBeenCalledWith(expect.stringContaining('changed in the Recycle Bin'));
    expect(clearDeletedSessionState).not.toHaveBeenCalled();
  });

  it('returns null and reports a create error', async () => {
    const setError = vi.fn();

    const result = await createSessionWithDependencies(
      createSessionDeps({
        createRemoteSession: vi.fn(async () => {
          throw new Error('create failed');
        }),
        buildCreatePermission: () => [],
        setError,
      }),
      undefined,
      'default'
    );

    expect(result).toBeNull();
    expect(setError).toHaveBeenCalledWith('create failed');
  });

  it.each([true, false])(
    'forks a session with its model and permission mode, select=%s',
    async (select) => {
      const upsertSession = vi.fn();
      const selectSession = vi.fn(async () => {});
      const setPermissionModeForSession = vi.fn();
      const setPendingSessionPermissionMode = vi.fn(() => 9);
      const persistConfirmedPermissionModeForSession = vi.fn(async () => {});
      const setSelectedModel = vi.fn();
      const publishSessionModel = vi.fn();
      const sourceModel = { providerID: 'openai', modelID: 'gpt-5', variant: 'high' };
      const forkRemoteSession = vi.fn(async () =>
        session('session-3', { title: 'Session (fork #1)' })
      );

      const result = await forkSessionWithDependencies(
        {
          // Another chat is open, with its own model and mode.
          getActiveSessionId: () => 'session-2',
          getWorkspaceGeneration: () => 0,
          getNewChatDraftGeneration: () => 0,
          forkRemoteSession,
          getEffectiveSessionModel: (id) =>
            id === 'session-1' ? sourceModel : { providerID: 'anthropic', modelID: 'claude' },
          setSelectedModel,
          publishSessionModel,
          getPermissionModeForSession: (id) => (id === 'session-1' ? 'full' : 'auto'),
          setPermissionModeForSession,
          setPendingSessionPermissionMode,
          persistConfirmedPermissionModeForSession,
          upsertSession,
          selectSession,
          setError: vi.fn(),
        },
        'session-1',
        'message-2',
        { select }
      );

      expect(result).toBe('session-3');
      expect(forkRemoteSession).toHaveBeenCalledWith('session-1', 'message-2');
      expect(upsertSession).toHaveBeenCalledWith(
        session('session-3', { title: 'Session (fork #1)' })
      );
      expect(setPermissionModeForSession).toHaveBeenCalledWith('session-3', 'full');
      expect(setPendingSessionPermissionMode.mock.calls).toEqual([
        ['session-3', 'full'],
        ['session-3', null, 9],
      ]);
      expect(persistConfirmedPermissionModeForSession).toHaveBeenCalledWith(
        'session-3',
        'full',
        '/repo'
      );
      expect(setSelectedModel).toHaveBeenCalledWith(sourceModel, {
        sessionId: 'session-3',
        persistGlobal: false,
      });
      expect(publishSessionModel).toHaveBeenCalledWith('session-3', sourceModel);
      if (select) expect(selectSession).toHaveBeenCalledWith('session-3');
      else expect(selectSession).not.toHaveBeenCalled();
    }
  );

  it('does not fork while the source permission mode is unsettled', async () => {
    const forkRemoteSession = vi.fn(async () => session('session-3'));
    const setError = vi.fn();

    const result = await forkSessionWithDependencies(
      forkSessionDeps({
        forkRemoteSession,
        getPermissionModeForSession: () => 'full',
        isPermissionModeStable: () => false,
        selectSession: vi.fn(),
        setError,
      }),
      'session-1'
    );

    expect(result).toBeNull();
    expect(forkRemoteSession).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith(
      'Wait for the permission mode update to finish before forking'
    );
  });

  it('does not replace a newer session selection when a fork finishes late', async () => {
    let activeSessionId: string | null = 'session-1';
    const remoteFork = deferred<Session>();
    const selectSession = vi.fn(async () => {});
    const upsertSession = vi.fn();
    const pending = forkSessionWithDependencies(
      forkSessionDeps({
        getActiveSessionId: () => activeSessionId,
        getWorkspaceGeneration: () => 0,
        forkRemoteSession: vi.fn(() => remoteFork.promise),
        upsertSession,
        selectSession,
      }),
      'session-1'
    );

    activeSessionId = 'session-2';
    remoteFork.resolve(session('session-fork'));
    await expect(pending).resolves.toBe('session-fork');

    expect(upsertSession).toHaveBeenCalledWith(session('session-fork'));
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('does not replace a newer session selection after navigating away and back', async () => {
    let activeSessionId: string | null = 'session-1';
    let selectionGeneration = 0;
    const remoteFork = deferred<Session>();
    const selectSession = vi.fn(async () => {});
    const pending = forkSessionWithDependencies(
      forkSessionDeps({
        getActiveSessionId: () => activeSessionId,
        getSessionSelectionGeneration: () => selectionGeneration,
        forkRemoteSession: vi.fn(() => remoteFork.promise),
        selectSession,
      }),
      'session-1'
    );

    activeSessionId = 'session-2';
    selectionGeneration += 1;
    activeSessionId = 'session-1';
    selectionGeneration += 1;
    remoteFork.resolve(session('session-fork'));
    await pending;

    expect(selectSession).not.toHaveBeenCalled();
  });

  it('does not write a permission mode for forks of default-mode sessions', async () => {
    const setPermissionModeForSession = vi.fn();

    await forkSessionWithDependencies(
      forkSessionDeps({
        getWorkspaceGeneration: () => 0,
        forkRemoteSession: vi.fn(async () => session('session-3')),
        setPermissionModeForSession,
        selectSession: vi.fn(async () => {}),
      }),
      'session-1'
    );

    expect(setPermissionModeForSession).not.toHaveBeenCalled();
  });

  it('returns null and reports a fork error', async () => {
    const setError = vi.fn();

    const result = await forkSessionWithDependencies(
      forkSessionDeps({
        getWorkspaceGeneration: () => 0,
        forkRemoteSession: vi.fn(async () => {
          throw new Error('fork failed');
        }),
        getPermissionModeForSession: () => 'full',
        selectSession: vi.fn(async () => {}),
        setError,
      }),
      'session-1'
    );

    expect(result).toBeNull();
    expect(setError).toHaveBeenCalledWith('fork failed');
  });

  it('trims and applies a manual session title', async () => {
    const current = session('session-1', {
      title: 'Old title',
      time: { created: 0, updated: 10 },
    });
    const updated = session('session-1', {
      title: 'Renamed session',
      time: { created: 0, updated: 5 },
    });
    const updateRemoteSession = vi.fn(async () => updated);
    const upsertSession = vi.fn();

    const result = await renameSessionWithDependencies(
      { updateRemoteSession, getSessions: () => [current], upsertSession, setError: vi.fn() },
      'session-1',
      '  Renamed session  '
    );

    expect(result).toBe(true);
    expect(updateRemoteSession).toHaveBeenCalledWith('session-1', { title: 'Renamed session' });
    expect(upsertSession).toHaveBeenCalledWith({ ...current, title: 'Renamed session' });
  });

  it('applies only the newest concurrent rename when the older response resolves first', async () => {
    const firstResponse = deferred<Session>();
    const secondResponse = deferred<Session>();
    const responses = [firstResponse, secondResponse];
    let responseIndex = 0;
    let sessions = [session('session-1', { title: 'Old title' })];
    const upsertSession = vi.fn((updated: Session) => {
      sessions = [updated];
    });
    const operations = renameOperations({
      updateRemoteSession: vi.fn(() => responses[responseIndex++]!.promise),
      getSessions: () => sessions,
      upsertSession,
      setError: vi.fn(),
    });

    const firstRename = operations.renameSession('session-1', 'First title');
    const secondRename = operations.renameSession('session-1', 'Second title');
    firstResponse.resolve(session('session-1', { title: 'First title' }));

    await expect(firstRename).resolves.toBe(true);
    expect(upsertSession).not.toHaveBeenCalled();

    secondResponse.resolve(session('session-1', { title: 'Second title' }));
    await expect(secondRename).resolves.toBe(true);
    expect(sessions[0]?.title).toBe('Second title');
  });

  it('does not report an error from a superseded rename request', async () => {
    const firstResponse = deferred<Session>();
    const secondResponse = deferred<Session>();
    const responses = [firstResponse, secondResponse];
    let responseIndex = 0;
    let sessions = [session('session-1', { title: 'Old title' })];
    const setError = vi.fn();
    const operations = renameOperations({
      updateRemoteSession: vi.fn(() => responses[responseIndex++]!.promise),
      getSessions: () => sessions,
      upsertSession: (updated) => {
        sessions = [updated];
      },
      setError,
    });

    const firstRename = operations.renameSession('session-1', 'First title');
    const secondRename = operations.renameSession('session-1', 'Second title');
    secondResponse.resolve(session('session-1', { title: 'Second title' }));
    await expect(secondRename).resolves.toBe(true);

    firstResponse.reject(new Error('First rename failed'));
    await expect(firstRename).resolves.toBe(false);
    expect(setError).not.toHaveBeenCalled();
  });

  it('does not reuse a rename generation while an older request is pending', async () => {
    const firstResponse = deferred<Session>();
    const secondResponse = deferred<Session>();
    const thirdResponse = deferred<Session>();
    const responses = [firstResponse, secondResponse, thirdResponse];
    let responseIndex = 0;
    let sessions = [session('session-1', { title: 'Old title' })];
    const setError = vi.fn();
    const operations = renameOperations({
      updateRemoteSession: vi.fn(() => responses[responseIndex++]!.promise),
      getSessions: () => sessions,
      upsertSession: (updated) => {
        sessions = [updated];
      },
      setError,
    });

    const firstRename = operations.renameSession('session-1', 'First title');
    const secondRename = operations.renameSession('session-1', 'Second title');
    secondResponse.resolve(session('session-1', { title: 'Second title' }));
    await expect(secondRename).resolves.toBe(true);

    const thirdRename = operations.renameSession('session-1', 'Third title');
    firstResponse.reject(new Error('First rename failed'));
    await expect(firstRename).resolves.toBe(false);
    expect(setError).not.toHaveBeenCalled();

    thirdResponse.resolve(session('session-1', { title: 'Third title' }));
    await expect(thirdRename).resolves.toBe(true);
    expect(sessions[0]?.title).toBe('Third title');
  });

  it('does not overwrite a newer local title when a rename response resolves', async () => {
    const response = deferred<Session>();
    let sessions = [session('session-1', { title: 'Old title' })];
    const upsertSession = vi.fn((updated: Session) => {
      sessions = [updated];
    });
    const pending = renameSessionWithDependencies(
      {
        updateRemoteSession: vi.fn(() => response.promise),
        getSessions: () => sessions,
        upsertSession,
        setError: vi.fn(),
      },
      'session-1',
      'Requested title'
    );

    sessions = [session('session-1', { title: 'Newer event title' })];
    response.resolve(session('session-1', { title: 'Requested title' }));

    await expect(pending).resolves.toBe(true);
    expect(sessions[0]?.title).toBe('Newer event title');
    expect(upsertSession).not.toHaveBeenCalled();
  });

  it('does not reinsert a session deleted while a rename request is pending', async () => {
    const response = deferred<Session>();
    let sessions = [session('session-1', { title: 'Old title' })];
    const upsertSession = vi.fn();
    const pending = renameSessionWithDependencies(
      {
        updateRemoteSession: vi.fn(() => response.promise),
        getSessions: () => sessions,
        upsertSession,
        setError: vi.fn(),
      },
      'session-1',
      'Requested title'
    );

    sessions = [];
    response.resolve(session('session-1', { title: 'Requested title' }));

    await expect(pending).resolves.toBe(true);
    expect(upsertSession).not.toHaveBeenCalled();
  });

  it('rejects an empty manual session title without making a request', async () => {
    const updateRemoteSession = vi.fn();
    const result = await renameSessionWithDependencies(
      {
        updateRemoteSession,
        getSessions: () => [],
        upsertSession: vi.fn(),
        setError: vi.fn(),
      },
      'session-1',
      '   '
    );

    expect(result).toBe(false);
    expect(updateRemoteSession).not.toHaveBeenCalled();
  });

  it('keeps rename editing available after a request error', async () => {
    const setError = vi.fn();
    const result = await renameSessionWithDependencies(
      {
        updateRemoteSession: vi.fn(async () => {
          throw new Error('rename failed');
        }),
        getSessions: () => [],
        upsertSession: vi.fn(),
        setError,
      },
      'session-1',
      'New name'
    );

    expect(result).toBe(false);
    expect(setError).toHaveBeenCalledWith('rename failed');
  });
});
