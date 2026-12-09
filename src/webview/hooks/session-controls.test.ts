import { flush as flushSolid } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message, Session } from '../types';
import { setSessionHistoryPrompts } from '../lib/message-window';
import {
  abortSessionWithDependencies,
  interruptChildWithDependencies,
  compactSessionWithDependencies,
  editMessageWithDependencies,
  redoSessionWithDependencies,
  reviewSessionWithDependencies,
  undoSessionWithDependencies,
} from './session/session-controls';
import { deferred } from '../test-fixtures';
import { waitFor } from './wait-for.test-support';

function userMessage(id: string): Message {
  return {
    id,
    sessionID: 'session-1',
    role: 'user',
    time: { created: 0 },
    agent: 'build',
    model: { providerID: 'openai', modelID: 'gpt-4o' },
  };
}

function assistantMessage(id: string, sessionID = 'session-1'): Message {
  return {
    id,
    sessionID,
    role: 'assistant',
    time: { created: 1 },
    parentID: 'user-1',
    modelID: 'gpt-4o',
    providerID: 'openai',
    mode: 'default',
    path: { cwd: '/repo', root: '/repo' },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  };
}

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

function completedTaskPart(id: string, sessionId = id) {
  return {
    id: `task-part-${id}`,
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'tool' as const,
    callID: `task-call-${id}`,
    tool: 'task',
    state: {
      status: 'completed' as const,
      input: { description: `Task ${id}` },
      output: 'Done',
      title: `Task ${id}`,
      metadata: { sessionId },
      time: { start: 1, end: 2 },
    },
  };
}

type EditMessageDependencies = Parameters<typeof editMessageWithDependencies>[0];

/** Required edit dependencies only; optional tree and recycle-bin hooks stay opt-in per test. */
function editDeps(
  overrides: Partial<EditMessageDependencies> & Pick<EditMessageDependencies, 'getMessages'>
): EditMessageDependencies {
  return {
    getActiveSessionId: () => 'session-1',
    isSessionWorking: () => false,
    abortSession: vi.fn(async () => {}),
    startLoading: vi.fn(),
    deleteMessage: vi.fn(async () => {}),
    syncSessionMessages: vi.fn(async () => {}),
    sendEditedMessage: vi.fn(async () => true),
    stopLoading: vi.fn(),
    setError: vi.fn(),
    ...overrides,
  };
}

describe('session-controls helpers', () => {
  it.each([true, false])(
    'interrupts exactly child A with native interrupted=%s',
    async (interrupted) => {
      const reconcile = vi.fn(async () => {});
      const markPendingAbort = vi.fn();
      const clearPendingAbort = vi.fn();
      const interruptChild = vi.fn(async () => ({ interrupted }));
      await expect(
        interruptChildWithDependencies(
          {
            isCurrent: () => true,
            markPendingAbort,
            interruptChild,
            reconcile,
            logError: vi.fn(),
          },
          'child-a'
        )
      ).resolves.toEqual({ interrupted });
      flushSolid();
      expect(markPendingAbort.mock.calls).toEqual(interrupted ? [['child-a']] : []);
      expect(interruptChild.mock.calls).toEqual([['child-a']]);
      expect(reconcile.mock.calls).toEqual([['child-a']]);
      expect(clearPendingAbort).not.toHaveBeenCalled();
    }
  );

  it('keeps an uncertain child stop scoped and reconciles without changing parent status', async () => {
    const reconcile = vi.fn(async () => {});
    const clearPendingAbort = vi.fn();
    await expect(
      interruptChildWithDependencies(
        {
          isCurrent: () => true,
          markPendingAbort: vi.fn(),
          interruptChild: vi.fn().mockRejectedValue(new Error('connection lost')),
          reconcile,
          logError: vi.fn(),
        },
        'child-a'
      )
    ).rejects.toThrow('connection lost');
    flushSolid();
    expect(clearPendingAbort).not.toHaveBeenCalled();
    expect(reconcile.mock.calls).toEqual([['child-a']]);
  });

  it('ignores late child completion after workspace replacement', async () => {
    const reconcile = vi.fn(async () => {});
    const clearPendingAbort = vi.fn();
    const result = deferred<{ interrupted: boolean }>();
    let current = true;
    const stop = interruptChildWithDependencies(
      {
        isCurrent: () => current,
        markPendingAbort: vi.fn(),
        interruptChild: () => result.promise,
        reconcile,
        logError: vi.fn(),
      },
      'child-a'
    );
    current = false;
    result.resolve({ interrupted: false });
    flushSolid();
    await stop;
    flushSolid();
    expect(reconcile).not.toHaveBeenCalled();
    expect(clearPendingAbort).not.toHaveBeenCalled();
  });

  it('preserves whole-tree stopping from a grandchild view', async () => {
    const abortRemoteSession = vi.fn(async () => true);
    const ids = ['root', 'child-a', 'child-b', 'grandchild'];
    const markPendingAbortTree = vi.fn();
    await abortSessionWithDependencies({
      getActiveSessionId: () => 'grandchild',
      getSessionTreeRootId: () => 'root',
      getSessionTreeIds: () => ids,
      getSelectedAgentForSession: () => 'build',
      skipPlanSession: vi.fn(),
      getSessionStatus: () => ({ type: 'busy' }),
      getSessionUsageLimit: () => null,
      markPendingAbortTree,
      setSessionStatusEntry: vi.fn(),
      stopLoading: vi.fn(),
      abortRemoteSession,
      clearPendingAbortTree: vi.fn(),
      setSessionUsageLimit: vi.fn(),
      logError: vi.fn(),
    });
    flushSolid();
    expect(markPendingAbortTree).toHaveBeenCalledWith(ids);
    expect(abortRemoteSession.mock.calls).toEqual(ids.map((id) => [id]));
  });
  afterEach(() => setSessionHistoryPrompts('session-1', []));
  it('sends the review prompt so the send path can create a session', async () => {
    const sendMessage = vi.fn(async () => {});

    await reviewSessionWithDependencies({
      sendMessage,
    });
    flushSolid();

    expect(sendMessage).toHaveBeenCalledWith(
      'review the current changes in my code and provide feedback'
    );
  });

  it('marks aborting sessions idle and preserves previous limits on failure', async () => {
    const setSessionStatusEntry = vi.fn();
    const setSessionUsageLimit = vi.fn();
    const setError = vi.fn();
    const logError = vi.fn();

    await expect(
      abortSessionWithDependencies({
        getActiveSessionId: () => 'session-1',
        getSessionTreeRootId: () => null,
        getSessionTreeIds: () => ['session-1', 'child-1'],
        getSelectedAgentForSession: () => 'plan',
        skipPlanSession: vi.fn(),
        getSessionStatus: (sessionId) =>
          sessionId === 'session-1'
            ? { type: 'retry', attempt: 1, message: 'retry', next: 3 }
            : { type: 'busy' },
        getSessionUsageLimit: (sessionId) => ({ sessionID: sessionId, attempt: 1 }),
        markPendingAbortTree: vi.fn(),
        setSessionStatusEntry,
        stopLoading: vi.fn(),
        abortRemoteSession: vi.fn(async () => {
          throw new Error('abort failed');
        }),
        clearPendingAbortTree: vi.fn(),
        setSessionUsageLimit,
        setError,
        logError,
      })
    ).rejects.toThrow('abort failed');
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenNthCalledWith(1, 'session-1', { type: 'idle' });
    expect(setSessionStatusEntry).toHaveBeenNthCalledWith(2, 'child-1', { type: 'idle' });
    expect(setSessionStatusEntry).toHaveBeenNthCalledWith(3, 'session-1', {
      type: 'retry',
      attempt: 1,
      message: 'retry',
      next: 3,
    });
    expect(setSessionStatusEntry).toHaveBeenNthCalledWith(4, 'child-1', { type: 'busy' });
    expect(setSessionUsageLimit).toHaveBeenNthCalledWith(1, 'session-1', {
      sessionID: 'session-1',
      attempt: 1,
    });
    expect(setSessionUsageLimit).toHaveBeenNthCalledWith(2, 'child-1', {
      sessionID: 'child-1',
      attempt: 1,
    });
    expect(setError).toHaveBeenCalledWith('Failed to stop the run: abort failed');
    expect(logError).toHaveBeenCalledWith('abortSession', expect.any(Error));
  });

  it.each([false, true])(
    'refreshes acknowledged aborts without restoring busy on refresh failure (%s)',
    async (refreshFails) => {
      const acknowledgement = deferred<void>();
      const syncSessionMessages = refreshFails
        ? vi.fn().mockRejectedValue(new Error('refresh failed'))
        : vi.fn().mockResolvedValue(undefined);
      const clearPendingAbortTree = vi.fn();
      const logError = vi.fn();
      const stop = abortSessionWithDependencies({
        getActiveSessionId: () => 'session-1',
        getSessionTreeRootId: () => null,
        getSessionTreeIds: () => ['session-1', 'child-1'],
        getSelectedAgentForSession: () => 'build',
        skipPlanSession: vi.fn(),
        getSessionStatus: () => ({ type: 'busy' }),
        getSessionUsageLimit: () => null,
        markPendingAbortTree: vi.fn(),
        setSessionStatusEntry: vi.fn(),
        stopLoading: vi.fn(),
        abortRemoteSession: () => acknowledgement.promise,
        clearPendingAbortTree,
        setSessionUsageLimit: vi.fn(),
        syncSessionMessages,
        logError,
      });
      expect(syncSessionMessages).not.toHaveBeenCalled();
      acknowledgement.resolve();
      flushSolid();
      await stop;
      flushSolid();
      expect(syncSessionMessages.mock.calls).toEqual([['session-1'], ['child-1']]);
      expect(clearPendingAbortTree).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledTimes(refreshFails ? 2 : 0);
    }
  );

  it('rewinds every assistant step of the latest response at its parent prompt', async () => {
    const revertSession = vi.fn(async () => {});

    await undoSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      getMessages: () => [
        { info: userMessage('user-1') },
        { info: assistantMessage('assistant-tool-step') },
        { info: assistantMessage('assistant-final-text') },
      ],
      getSession: () => undefined,
      loadOlderSessionHistoryPage: vi.fn(async () => false),
      startLoading: vi.fn(() => () => true),
      revertSession,
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading: vi.fn(),
      setError: vi.fn(),
    });
    flushSolid();

    expect(revertSession).toHaveBeenCalledWith('session-1', 'user-1');
  });

  it('uses the active response parent even when the prompt is on an older page', async () => {
    const revertSession = vi.fn(async () => {});

    await undoSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      getMessages: () => [
        { info: assistantMessage('assistant-active') },
        { info: { ...assistantMessage('assistant-child', 'child-1'), parentID: 'child-prompt' } },
      ],
      getSession: () => undefined,
      loadOlderSessionHistoryPage: vi.fn(async () => false),
      startLoading: vi.fn(() => () => true),
      revertSession,
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading: vi.fn(),
      setError: vi.fn(),
    });
    flushSolid();

    expect(revertSession).toHaveBeenCalledWith('session-1', 'user-1');
  });

  describe('repeated undo', () => {
    const answer = (id: string, parentID: string) => ({
      info: { ...assistantMessage(id), parentID },
    });

    /** Stages and clears rewinds like the server, which keeps the rewound messages. */
    function createChat(
      loaded: Array<{ info: Message }>,
      olderPages: Array<Array<{ info: Message }>> = []
    ) {
      let messages = loaded;
      let current: Session = session('session-1');
      const deps = {
        getActiveSessionId: () => 'session-1',
        getMessages: () => messages,
        getSession: () => current,
        loadOlderSessionHistoryPage: vi.fn(async () => {
          const page = olderPages.shift();
          if (page) messages = [...page, ...messages];
          return !!page;
        }),
        startLoading: vi.fn(() => () => true),
        revertSession: vi.fn(async (_sessionId: string, messageID: string) => {
          current = { ...current, revert: { messageID } };
        }),
        unrevertSession: vi.fn(async () => session('session-1')),
        upsertSession: (next: Session) => {
          current = next;
        },
        syncSession: vi.fn(async () => {}),
        syncSessionMessages: vi.fn(async () => {}),
        stopLoading: vi.fn(),
        setError: vi.fn(),
      };
      return {
        deps,
        boundary: () => current.revert?.messageID,
        undo: () => undoSessionWithDependencies(deps),
        restore: () => redoSessionWithDependencies(deps),
      };
    }

    it('steps back one turn at a time, stops at the first, and starts over after Restore', async () => {
      const chat = createChat([
        { info: userMessage('msg_01') },
        answer('msg_02', 'msg_01'),
        answer('msg_03', 'msg_01'),
        { info: userMessage('msg_04') },
        answer('msg_05', 'msg_04'),
      ]);

      await chat.undo();
      expect(chat.boundary()).toBe('msg_04');
      await chat.undo();
      expect(chat.boundary()).toBe('msg_01');
      await chat.undo();
      expect(chat.boundary()).toBe('msg_01');
      expect(chat.deps.revertSession).toHaveBeenCalledTimes(2);
      expect(chat.deps.stopLoading).toHaveBeenCalledTimes(3);
      expect(chat.deps.setError).not.toHaveBeenCalled();

      await chat.restore();
      expect(chat.boundary()).toBeUndefined();
      await chat.undo();
      expect(chat.boundary()).toBe('msg_04');
    });

    it('orders the copied messages of a fork by their position', async () => {
      const chat = createChat([
        { info: userMessage('msg_0a_8') },
        answer('msg_0a_9', 'msg_0a_8'),
        { info: userMessage('msg_0a_10') },
        answer('msg_0a_11', 'msg_0a_10'),
        { info: userMessage('msg_0b') },
        answer('msg_0c', 'msg_0b'),
      ]);

      const boundaries = [];
      for (let count = 0; count < 3; count += 1) {
        await chat.undo();
        boundaries.push(chat.boundary());
      }
      expect(boundaries).toEqual(['msg_0b', 'msg_0a_10', 'msg_0a_8']);
    });

    it('loads older pages until one has a turn before the rewind', async () => {
      const chat = createChat(
        [answer('msg_09', 'msg_05')],
        [
          [{ info: userMessage('msg_05') }, answer('msg_06', 'msg_05')],
          [answer('msg_04', 'msg_01')],
          [{ info: userMessage('msg_01') }, answer('msg_02', 'msg_01')],
        ]
      );

      await chat.undo();
      expect(chat.boundary()).toBe('msg_05');
      expect(chat.deps.loadOlderSessionHistoryPage).not.toHaveBeenCalled();
      await chat.undo();
      expect(chat.boundary()).toBe('msg_01');
      expect(chat.deps.loadOlderSessionHistoryPage).toHaveBeenCalledTimes(2);
    });

    it('does not rewind again when the rewind was restored while a page loaded', async () => {
      const chat = createChat([answer('msg_09', 'msg_05')]);
      await chat.undo();
      chat.deps.loadOlderSessionHistoryPage.mockImplementationOnce(async () => {
        await chat.restore();
        return true;
      });

      await chat.undo();

      expect(chat.boundary()).toBeUndefined();
      expect(chat.deps.revertSession).toHaveBeenCalledTimes(1);
    });
  });

  it('edits a user message by deleting its history tail and resending the new text', async () => {
    const callOrder: string[] = [];
    const deleteMessage = vi.fn(async (_sessionId: string, messageId: string) => {
      callOrder.push(`delete:${messageId}`);
    });
    const syncSessionMessages = vi.fn(async () => {
      callOrder.push('sync-messages');
    });
    const sendEditedMessage = vi.fn(async () => {
      callOrder.push('send');
      return true;
    });
    const abortSession = vi.fn(async () => {});
    const invalidateMessageSync = vi.fn(() => {
      callOrder.push('invalidate-sync');
    });
    const pruneMessagesFrom = vi.fn(() => {
      callOrder.push('prune');
      return vi.fn();
    });
    const deferMessageRemovals = vi.fn((_sessionId: string, _messageIds: string[]) => {
      callOrder.push('defer-removals');
      return () => callOrder.push('release-removals');
    });

    await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1') },
          { info: assistantMessage('assistant-1') },
        ],
        abortSession,
        startLoading: vi.fn(() => {
          callOrder.push('loading');
        }),
        invalidateMessageSync,
        deferMessageRemovals,
        pruneMessagesFrom,
        deleteMessage,
        syncSessionMessages,
        sendEditedMessage,
      }),
      'user-1',
      'updated prompt',
      { onOptimisticPublish: () => callOrder.push('publish') }
    );
    flushSolid();

    expect(abortSession).not.toHaveBeenCalled();
    expect(invalidateMessageSync).toHaveBeenCalledTimes(1);
    expect(deferMessageRemovals).toHaveBeenCalledWith('session-1', ['assistant-1', 'user-1']);
    expect(pruneMessagesFrom).toHaveBeenCalledWith('session-1', 'user-1');
    expect(deleteMessage.mock.calls).toEqual([
      ['session-1', 'assistant-1'],
      ['session-1', 'user-1'],
    ]);
    expect(syncSessionMessages).not.toHaveBeenCalled();
    expect(sendEditedMessage).toHaveBeenCalledWith('updated prompt', 'session-1', undefined);
    expect(callOrder).toEqual([
      'loading',
      'invalidate-sync',
      'defer-removals',
      'delete:assistant-1',
      'delete:user-1',
      'publish',
      'prune',
      'release-removals',
      'send',
    ]);
  });

  it('deletes only parent message ids when child rows are interleaved in the edited tail', async () => {
    const deleteMessage = vi.fn(async () => {});
    const child = { info: assistantMessage('child-assistant', 'child-1') };

    await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1') },
          child,
          { info: assistantMessage('assistant-1') },
        ],
        deferMessageRemovals: vi.fn(() => vi.fn()),
        pruneMessagesFrom: vi.fn(),
        deleteMessage,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(deleteMessage.mock.calls).toEqual([
      ['session-1', 'assistant-1'],
      ['session-1', 'user-1'],
    ]);
  });

  it.each([false, true])(
    'blocks a delivered steering edit before side effects, prefetched history=%s',
    async (prefetched) => {
      const startLoading = vi.fn();
      const abortSession = vi.fn(async () => {});
      const deleteMessage = vi.fn(async () => {});
      const sendEditedMessage = vi.fn(async () => true);
      const setError = vi.fn();
      if (prefetched)
        setSessionHistoryPrompts('session-1', [
          {
            info: userMessage('user-1'),
            parts: [
              {
                id: 'prompt-text',
                messageID: 'user-1',
                sessionID: 'session-1',
                type: 'text',
                text: 'Original task',
              },
            ],
          },
          { info: assistantMessage('assistant-1'), parts: [] },
        ]);
      flushSolid();
      const result = await editMessageWithDependencies(
        editDeps({
          getMessages: () =>
            prefetched
              ? [{ info: userMessage('steer') }]
              : [
                  { info: userMessage('user-1') },
                  { info: assistantMessage('assistant-1') },
                  { info: userMessage('steer') },
                ],
          startLoading,
          abortSession,
          deleteMessage,
          sendEditedMessage,
          setError,
        }),
        'steer',
        'Revised instruction'
      );
      flushSolid();
      expect(result).toBe(false);
      expect(setError).toHaveBeenCalledWith(
        expect.stringContaining('steering messages cannot be edited')
      );
      expect(startLoading).not.toHaveBeenCalled();
      expect(abortSession).not.toHaveBeenCalled();
      expect(deleteMessage).not.toHaveBeenCalled();
      expect(sendEditedMessage).not.toHaveBeenCalled();
    }
  );

  it('aborts and recycles task child trees before deleting their launch history', async () => {
    const order: string[] = [];
    const taskPart = {
      id: 'task-part',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'tool' as const,
      callID: 'task-call',
      tool: 'task',
      state: {
        status: 'completed' as const,
        input: { description: 'Inspect the repo' },
        output: 'Done',
        title: 'Inspect the repo',
        metadata: { sessionId: 'child-1' },
        time: { start: 1, end: 2 },
      },
    };

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          { info: assistantMessage('assistant-1'), parts: [taskPart] },
        ],
        getSessions: () => [
          session('session-1'),
          session('child-1', { parentID: 'session-1', time: { created: 1, updated: 1 } }),
          session('grandchild-1', {
            parentID: 'child-1',
            time: { created: 2, updated: 2 },
          }),
        ],
        getSessionTreeIds: (id) => (id === 'child-1' ? ['child-1', 'grandchild-1'] : [id]),
        abortActiveSessionTree: vi.fn(async (id) => {
          order.push(`abort:${id}`);
        }),
        moveSessionTreeToRecycleBin: vi.fn(async (id) => {
          order.push(`recycle:${id}`);
        }),
        restoreSessionTreeFromRecycleBin: vi.fn(async () => {}),
        deleteMessage: vi.fn(async (_sessionId, id) => {
          order.push(`delete:${id}`);
        }),
        sendEditedMessage: vi.fn(async () => {
          order.push('send');
          return true;
        }),
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(true);
    expect(order).toEqual([
      'abort:child-1',
      'recycle:child-1',
      'delete:assistant-1',
      'delete:user-1',
      'send',
    ]);
  });

  it('keeps launch history and reports a failed child recycle operation', async () => {
    const deleteMessage = vi.fn(async () => {});
    const setError = vi.fn();
    const restore = vi.fn(async () => false);
    const sync = vi.fn(async () => {});
    const taskPart = {
      id: 'task-part',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'tool' as const,
      callID: 'task-call',
      tool: 'task',
      state: {
        status: 'running' as const,
        input: { description: 'Inspect the repo' },
        title: 'Inspect the repo',
        metadata: { sessionId: 'child-1' },
        time: { start: 1 },
      },
    };

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          { info: assistantMessage('assistant-1'), parts: [taskPart] },
        ],
        getSessions: () => [session('session-1'), session('child-1', { parentID: 'session-1' })],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {
          throw new Error('recycle failed');
        }),
        restoreSessionTreeFromRecycleBin: restore,
        deleteMessage,
        syncSessionMessages: sync,
        setError,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledWith('child-1');
    expect(sync.mock.calls).toEqual([['session-1']]);
    expect(setError).toHaveBeenCalledWith('recycle failed');
  });

  it('restores a child tree after the recycle request loses its response', async () => {
    const restore = vi.fn(async () => true);
    const sync = vi.fn(async () => {});
    const setError = vi.fn();

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          {
            info: assistantMessage('assistant-1'),
            parts: [completedTaskPart('child-1')],
          },
        ],
        getSessions: () => [session('session-1'), session('child-1', { parentID: 'session-1' })],
        getSessionTreeIds: (id) => [id],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {
          throw new Error('recycle response lost');
        }),
        restoreSessionTreeFromRecycleBin: restore,
        syncSessionMessages: sync,
        setError,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(restore).toHaveBeenCalledWith('child-1');
    expect(sync.mock.calls).toEqual([['session-1'], ['child-1']]);
    expect(setError).toHaveBeenCalledWith('recycle response lost');
  });

  it('ignores unknown and unrelated task session ids from metadata', async () => {
    const recycle = vi.fn(async () => {});

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          {
            info: assistantMessage('assistant-1'),
            parts: [
              completedTaskPart('unknown', 'missing-child'),
              completedTaskPart('sibling', 'sibling-child'),
            ],
          },
        ],
        getSessions: () => [
          session('session-1'),
          session('other-parent'),
          session('sibling-child', { parentID: 'other-parent' }),
        ],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: recycle,
        restoreSessionTreeFromRecycleBin: vi.fn(async () => {}),
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(true);
    expect(recycle).not.toHaveBeenCalled();
  });

  it('restores confirmed and ambiguous child recycle attempts when a later recycle fails', async () => {
    const restore = vi.fn(async () => {});
    const sync = vi.fn(async () => {});

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          {
            info: assistantMessage('assistant-1'),
            parts: [completedTaskPart('child-1'), completedTaskPart('child-2')],
          },
        ],
        getSessions: () => [
          session('session-1'),
          session('child-1', { parentID: 'session-1' }),
          session('child-2', { parentID: 'session-1' }),
        ],
        getSessionTreeIds: (id) => [id],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async (id) => {
          if (id === 'child-2') throw new Error('second recycle failed');
        }),
        restoreSessionTreeFromRecycleBin: restore,
        syncSessionMessages: sync,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(restore.mock.calls).toEqual([['child-2'], ['child-1']]);
    expect(sync).toHaveBeenCalledWith('session-1');
    expect(sync).toHaveBeenCalledWith('child-1');
    expect(sync).toHaveBeenCalledWith('child-2');
  });

  it('reports a false restore response for a confirmed recycle as a rollback failure', async () => {
    const setError = vi.fn();
    const stopLoading = vi.fn();
    const sync = vi.fn(async () => {});

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          {
            info: assistantMessage('assistant-1'),
            parts: [completedTaskPart('child-1')],
          },
        ],
        getSessions: () => [session('session-1'), session('child-1', { parentID: 'session-1' })],
        getSessionTreeIds: (id) => [id],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {}),
        restoreSessionTreeFromRecycleBin: vi.fn(async () => false),
        deleteMessage: vi.fn(async () => {
          throw new Error('delete failed');
        }),
        syncSessionMessages: sync,
        stopLoading,
        setError,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(stopLoading).toHaveBeenCalledOnce();
    expect(sync.mock.calls).toEqual([['session-1']]);
    expect(setError).toHaveBeenCalledWith(
      'delete failed. Rollback also failed: Rollback failed for recycled child sessions (restore child-1: restore returned false). Check the recycle bin and reload the affected sessions.'
    );
  });

  it('surfaces a thrown child restore failure with the original edit failure', async () => {
    const setError = vi.fn();
    const stopLoading = vi.fn();

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          {
            info: assistantMessage('assistant-1'),
            parts: [completedTaskPart('child-1')],
          },
        ],
        getSessions: () => [session('session-1'), session('child-1', { parentID: 'session-1' })],
        getSessionTreeIds: (id) => [id],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {}),
        restoreSessionTreeFromRecycleBin: vi.fn(async () => {
          throw new Error('restore request failed');
        }),
        deleteMessage: vi.fn(async () => {
          throw new Error('delete failed');
        }),
        stopLoading,
        setError,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(stopLoading).toHaveBeenCalledOnce();
    expect(setError).toHaveBeenCalledWith(
      'delete failed. Rollback also failed: Rollback failed for recycled child sessions (restore child-1: restore request failed). Check the recycle bin and reload the affected sessions.'
    );
  });

  it('attempts every child rollback and syncs the restored trees when one restore fails', async () => {
    const restore = vi.fn(async (id: string) => {
      if (id === 'child-2') throw new Error('restore unavailable');
    });
    const sync = vi.fn(async () => {});
    const setError = vi.fn();

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          {
            info: assistantMessage('assistant-1'),
            parts: [completedTaskPart('child-1'), completedTaskPart('child-2')],
          },
        ],
        getSessions: () => [
          session('session-1'),
          session('child-1', { parentID: 'session-1' }),
          session('grandchild-1', { parentID: 'child-1' }),
          session('child-2', { parentID: 'session-1' }),
        ],
        getSessionTreeIds: (id) => (id === 'child-1' ? ['child-1', 'grandchild-1'] : [id]),
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {}),
        restoreSessionTreeFromRecycleBin: restore,
        deleteMessage: vi.fn(async () => {
          throw new Error('delete failed');
        }),
        syncSessionMessages: sync,
        setError,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(restore.mock.calls).toEqual([['child-2'], ['child-1']]);
    expect(sync.mock.calls).toEqual([['session-1'], ['child-1'], ['grandchild-1']]);
    expect(setError).toHaveBeenCalledWith(
      'delete failed. Rollback also failed: Rollback failed for recycled child sessions (restore child-2: restore unavailable). Check the recycle bin and reload the affected sessions.'
    );
  });

  it('keeps recycled child trees trashed when the replacement send fails', async () => {
    const restore = vi.fn(async () => {});
    const sync = vi.fn(async () => {});

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          {
            info: assistantMessage('assistant-1'),
            parts: [completedTaskPart('child-1')],
          },
        ],
        getSessions: () => [session('session-1'), session('child-1', { parentID: 'session-1' })],
        getSessionTreeIds: (id) => [id],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {}),
        restoreSessionTreeFromRecycleBin: restore,
        syncSessionMessages: sync,
        sendEditedMessage: vi.fn(async () => false),
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(restore).not.toHaveBeenCalled();
    expect(sync.mock.calls).toEqual([['session-1']]);
  });

  it('restores a child tree and syncs every descendant when the first parent delete fails', async () => {
    const restore = vi.fn(async () => {});
    const sync = vi.fn(async () => {});

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [
          { info: userMessage('user-1'), parts: [] },
          {
            info: assistantMessage('assistant-1'),
            parts: [completedTaskPart('child-1')],
          },
        ],
        getSessions: () => [
          session('session-1'),
          session('child-1', { parentID: 'session-1' }),
          session('grandchild-1', { parentID: 'child-1' }),
        ],
        getSessionTreeIds: (id) => (id === 'child-1' ? ['child-1', 'grandchild-1'] : [id]),
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {}),
        restoreSessionTreeFromRecycleBin: restore,
        deleteMessage: vi.fn(async () => {
          throw new Error('delete failed');
        }),
        syncSessionMessages: sync,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(restore).toHaveBeenCalledWith('child-1');
    expect(sync.mock.calls).toEqual([['session-1'], ['child-1'], ['grandchild-1']]);
  });

  it('leaves child trees trashed and resyncs the parent after a partial parent deletion', async () => {
    const restore = vi.fn(async () => {});
    const sync = vi.fn(async () => {});
    let messages = [
      { info: userMessage('user-1'), parts: [] },
      {
        info: assistantMessage('assistant-1'),
        parts: [completedTaskPart('child-1')],
      },
    ];
    const deleteMessage = vi.fn(async (_sessionId: string, messageId: string) => {
      if (messageId === 'user-1') throw new Error('delete failed');
      messages = messages.filter((message) => message.info.id !== messageId);
    });

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => messages,
        getSessions: () => [session('session-1'), session('child-1', { parentID: 'session-1' })],
        getSessionTreeIds: (id) => [id],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {}),
        restoreSessionTreeFromRecycleBin: restore,
        deleteMessage,
        syncSessionMessages: sync,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(deleteMessage.mock.calls).toEqual([
      ['session-1', 'assistant-1'],
      ['session-1', 'user-1'],
    ]);
    expect(restore).not.toHaveBeenCalled();
    expect(sync.mock.calls).toEqual([['session-1']]);
  });

  it('restores a child when a later deletion succeeded but its launch message remains', async () => {
    const restore = vi.fn(async () => true);
    const sync = vi.fn(async () => {});
    let messages = [
      { info: userMessage('user-1'), parts: [] },
      {
        info: assistantMessage('assistant-1'),
        parts: [completedTaskPart('child-1')],
      },
      { info: { ...userMessage('user-2'), time: { created: 2 } }, parts: [] },
      {
        info: { ...assistantMessage('assistant-2'), time: { created: 3 } },
        parts: [],
      },
    ];
    const deleteMessage = vi.fn(async (_sessionId: string, messageId: string) => {
      if (messageId === 'user-2') throw new Error('delete failed');
      messages = messages.filter((message) => message.info.id !== messageId);
    });

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => messages,
        getSessions: () => [session('session-1'), session('child-1', { parentID: 'session-1' })],
        getSessionTreeIds: (id) => [id],
        abortActiveSessionTree: vi.fn(async () => {}),
        moveSessionTreeToRecycleBin: vi.fn(async () => {}),
        restoreSessionTreeFromRecycleBin: restore,
        deleteMessage,
        syncSessionMessages: sync,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(deleteMessage.mock.calls).toEqual([
      ['session-1', 'assistant-2'],
      ['session-1', 'user-2'],
    ]);
    expect(restore).toHaveBeenCalledWith('child-1');
    expect(sync.mock.calls).toEqual([['session-1'], ['child-1']]);
  });

  it('keeps the edited history truncated when the replacement send fails', async () => {
    const restorePrunedMessages = vi.fn();
    const stopLoading = vi.fn();
    const onOptimisticPublish = vi.fn();
    const releaseRemovals = vi.fn();
    const pruneMessagesFrom = vi.fn(() => restorePrunedMessages);
    const prepareEditedMessageSend = vi.fn(() => async () => false);

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [{ info: userMessage('user-1') }],
        deferMessageRemovals: vi.fn(() => releaseRemovals),
        pruneMessagesFrom,
        sendEditedMessage: vi.fn(async () => false),
        prepareEditedMessageSend,
        stopLoading,
      }),
      'user-1',
      'updated prompt',
      { onOptimisticPublish }
    );
    flushSolid();

    expect(result).toBe(false);
    expect(prepareEditedMessageSend).toHaveBeenCalledWith(
      'updated prompt',
      'session-1',
      undefined,
      { providerID: 'openai', modelID: 'gpt-4o' },
      'build'
    );
    expect(pruneMessagesFrom).toHaveBeenCalledWith('session-1', 'user-1');
    expect(restorePrunedMessages).not.toHaveBeenCalled();
    expect(onOptimisticPublish).not.toHaveBeenCalled();
    expect(releaseRemovals).toHaveBeenCalledOnce();
    expect(stopLoading).toHaveBeenCalledOnce();
  });

  it('aborts a working session before deleting the edited history tail', async () => {
    const callOrder: string[] = [];

    await editMessageWithDependencies(
      editDeps({
        getMessages: () => [{ info: userMessage('user-1') }],
        isSessionWorking: () => true,
        abortSession: vi.fn(async () => {
          callOrder.push('abort');
        }),
        deleteMessage: vi.fn(async () => {
          callOrder.push('delete');
        }),
        sendEditedMessage: vi.fn(async () => {
          callOrder.push('send');
          return true;
        }),
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(callOrder).toEqual(['abort', 'delete', 'send']);
  });

  it('does not delete or resend an edit when stopping the active run fails', async () => {
    const deleteMessage = vi.fn(async () => {});
    const sendEditedMessage = vi.fn(async () => true);
    const syncSessionMessages = vi.fn(async () => {});

    const result = await editMessageWithDependencies(
      editDeps({
        getMessages: () => [{ info: userMessage('user-1') }],
        isSessionWorking: () => true,
        abortSession: vi.fn(async () => {
          throw new Error('abort failed');
        }),
        deleteMessage,
        syncSessionMessages,
        sendEditedMessage,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(result).toBe(false);
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(sendEditedMessage).not.toHaveBeenCalled();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('keeps an edit targeted to its captured session when the active session changes', async () => {
    const abortGate = deferred<void>();
    let activeSessionId = 'session-1';
    const abortSession = vi.fn(async (_sessionId: string) => abortGate.promise);
    const deleteMessage = vi.fn(async () => {});
    const sendEditedMessage = vi.fn(async () => true);

    const edit = editMessageWithDependencies(
      editDeps({
        getActiveSessionId: () => activeSessionId,
        getMessages: () => [{ info: userMessage('user-1') }],
        isSessionWorking: () => true,
        abortSession,
        deleteMessage,
        sendEditedMessage,
      }),
      'user-1',
      'updated prompt',
      {
        queuedAttachments: {
          droppedFiles: [{ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' }],
          clipboardImages: [],
          terminalSelection: null,
        },
      }
    );

    await waitFor(() => expect(abortSession).toHaveBeenCalledWith('session-1'));
    flushSolid();
    activeSessionId = 'session-2';
    abortGate.resolve();
    flushSolid();

    await expect(edit).resolves.toBe(true);
    flushSolid();
    expect(deleteMessage).toHaveBeenCalledWith('session-1', 'user-1');
    expect(sendEditedMessage).toHaveBeenCalledWith('updated prompt', 'session-1', {
      droppedFiles: [{ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' }],
      clipboardImages: [],
      terminalSelection: null,
    });
  });

  it('editMessage returns early for blank text, missing messages, and inactive sessions', async () => {
    const deleteMessage = vi.fn(async () => {});
    const startLoading = vi.fn();
    const makeDeps = (overrides?: {
      getActiveSessionId?: () => string | null;
      getMessages?: () => Array<{ info: Message }>;
    }) => ({
      getActiveSessionId: () => 'session-1',
      getMessages: () => [{ info: userMessage('user-1') }],
      isSessionWorking: () => false,
      abortSession: vi.fn(async () => {}),
      startLoading,
      deleteMessage,
      syncSessionMessages: vi.fn(async () => {}),
      sendEditedMessage: vi.fn(async () => true),
      stopLoading: vi.fn(),
      setError: vi.fn(),
      ...overrides,
    });

    await editMessageWithDependencies(makeDeps(), 'user-1', '   ');
    flushSolid();
    await editMessageWithDependencies(
      makeDeps({ getActiveSessionId: () => null }),
      'user-1',
      'updated'
    );
    flushSolid();
    await editMessageWithDependencies(makeDeps(), 'missing-message', 'updated');
    flushSolid();
    await editMessageWithDependencies(
      makeDeps({ getMessages: () => [{ info: assistantMessage('assistant-1') }] }),
      'assistant-1',
      'updated'
    );
    flushSolid();
    await editMessageWithDependencies(
      makeDeps({
        getMessages: () => [{ info: { ...userMessage('user-1'), sessionID: 'session-2' } }],
      }),
      'user-1',
      'updated'
    );
    flushSolid();

    expect(startLoading).not.toHaveBeenCalled();
    expect(deleteMessage).not.toHaveBeenCalled();
  });

  it('editMessage can resend attachment-only edits with empty text', async () => {
    const deleteMessage = vi.fn(async () => {});
    const sendEditedMessage = vi.fn(async () => true);

    await editMessageWithDependencies(
      editDeps({
        getMessages: () => [{ info: userMessage('user-1') }],
        deleteMessage,
        sendEditedMessage,
      }),
      'user-1',
      '',
      { allowEmptyText: true }
    );
    flushSolid();

    expect(deleteMessage).toHaveBeenCalledWith('session-1', 'user-1');
    expect(sendEditedMessage).toHaveBeenCalledWith('', 'session-1', undefined);
  });

  it('resyncs history and reports errors without sending when deletion fails', async () => {
    const stopLoading = vi.fn();
    const setError = vi.fn();
    const sendEditedMessage = vi.fn(async () => true);
    const syncSessionMessages = vi.fn(async () => {});
    const releaseRemovals = vi.fn();

    await editMessageWithDependencies(
      editDeps({
        getMessages: () => [{ info: userMessage('user-1') }],
        deferMessageRemovals: vi.fn(() => releaseRemovals),
        pruneMessagesFrom: vi.fn(),
        deleteMessage: vi.fn(async () => {
          throw new Error('delete failed');
        }),
        syncSessionMessages,
        sendEditedMessage,
        stopLoading,
        setError,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(stopLoading).toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith('delete failed');
    expect(sendEditedMessage).not.toHaveBeenCalled();
    expect(releaseRemovals).toHaveBeenCalledOnce();
  });

  it('editMessage reports a generic message when a non-Error is thrown', async () => {
    const setError = vi.fn();

    await editMessageWithDependencies(
      editDeps({
        getMessages: () => [{ info: userMessage('user-1') }],
        deleteMessage: vi.fn(async () => {
          throw 'oops';
        }),
        setError,
      }),
      'user-1',
      'updated prompt'
    );
    flushSolid();

    expect(setError).toHaveBeenCalledWith('Failed to edit message');
  });

  it('redos through unrevert and upserts the session', async () => {
    const upsertSession = vi.fn();

    await redoSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      startLoading: vi.fn(() => () => true),
      unrevertSession: vi.fn(async () => session('session-1')),
      upsertSession,
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading: vi.fn(),
      setError: vi.fn(),
    });
    flushSolid();

    expect(upsertSession).toHaveBeenCalledWith(session('session-1'));
  });

  it('requires a selected model before compacting', async () => {
    const setError = vi.fn();

    await compactSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      clearPendingAbort: vi.fn(),
      resolveSelectedModel: () => null,
      setError,
      setSessionCompacting: vi.fn(),
      startLoading: vi.fn(() => () => true),
      compactRemoteSession: vi.fn(async () => {}),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      getSession: () => undefined,
      stopLoading: vi.fn(),
    });
    flushSolid();

    expect(setError).toHaveBeenCalledWith('Select a model before compacting the session');
  });

  it('compacts the active session with the resolved model', async () => {
    const compactRemoteSession = vi.fn(async () => {});
    const setSessionCompacting = vi.fn();

    await compactSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      clearPendingAbort: vi.fn(),
      resolveSelectedModel: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
      setError: vi.fn(),
      setSessionCompacting,
      startLoading: vi.fn(() => () => true),
      compactRemoteSession,
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      getSession: () => session('session-1'),
      stopLoading: vi.fn(),
    });
    flushSolid();

    expect(setSessionCompacting).toHaveBeenNthCalledWith(1, 'session-1', true);
    expect(setSessionCompacting).toHaveBeenNthCalledWith(2, 'session-1', false);
    expect(compactRemoteSession).toHaveBeenCalledWith('session-1', {
      providerID: 'openai',
      modelID: 'gpt-4o',
    });
  });

  it('abortSession returns early when no active session', async () => {
    const markPendingAbortTree = vi.fn();
    const stopLoading = vi.fn();

    await abortSessionWithDependencies({
      getActiveSessionId: () => null,
      getSessionTreeRootId: vi.fn(),
      getSessionTreeIds: vi.fn(),
      getSelectedAgentForSession: vi.fn(),
      skipPlanSession: vi.fn(),
      getSessionStatus: vi.fn(),
      getSessionUsageLimit: vi.fn(),
      markPendingAbortTree,
      setSessionStatusEntry: vi.fn(),
      stopLoading,
      abortRemoteSession: vi.fn(async () => {}),
      clearPendingAbortTree: vi.fn(),
      setSessionUsageLimit: vi.fn(),
      logError: vi.fn(),
    });
    flushSolid();

    expect(markPendingAbortTree).not.toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('undoSession returns early when no active session', async () => {
    const startLoading = vi.fn();

    await undoSessionWithDependencies({
      getActiveSessionId: () => null,
      getMessages: vi.fn(),
      getSession: () => undefined,
      loadOlderSessionHistoryPage: vi.fn(async () => false),
      startLoading,
      revertSession: vi.fn(async () => {}),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading: vi.fn(),
      setError: vi.fn(),
    });
    flushSolid();

    expect(startLoading).not.toHaveBeenCalled();
  });

  it('undoSession returns early when no assistant messages exist', async () => {
    const startLoading = vi.fn();

    await undoSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      getMessages: () => [{ info: userMessage('user-1') }],
      getSession: () => undefined,
      loadOlderSessionHistoryPage: vi.fn(async () => false),
      startLoading,
      revertSession: vi.fn(async () => {}),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading: vi.fn(),
      setError: vi.fn(),
    });
    flushSolid();

    expect(startLoading).not.toHaveBeenCalled();
  });

  it('undoSession calls stopLoading and setError when revert throws an Error', async () => {
    const stopLoading = vi.fn();
    const setError = vi.fn();

    await undoSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      getMessages: () => [
        { info: userMessage('user-1') },
        { info: assistantMessage('assistant-1') },
      ],
      getSession: () => undefined,
      loadOlderSessionHistoryPage: vi.fn(async () => false),
      startLoading: vi.fn(() => () => true),
      revertSession: vi.fn(async () => {
        throw new Error('revert failed');
      }),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading,
      setError,
    });
    flushSolid();

    expect(stopLoading).toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith('revert failed');
  });

  it('undoSession calls setError with generic message when non-Error is thrown', async () => {
    const setError = vi.fn();

    await undoSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      getMessages: () => [
        { info: userMessage('user-1') },
        { info: assistantMessage('assistant-1') },
      ],
      getSession: () => undefined,
      loadOlderSessionHistoryPage: vi.fn(async () => false),
      startLoading: vi.fn(() => () => true),
      revertSession: vi.fn(async () => {
        throw 'something went wrong';
      }),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading: vi.fn(),
      setError,
    });
    flushSolid();

    expect(setError).toHaveBeenCalledWith('Failed to undo');
  });

  it('redoSession returns early when no active session', async () => {
    const startLoading = vi.fn();

    await redoSessionWithDependencies({
      getActiveSessionId: () => null,
      startLoading,
      unrevertSession: vi.fn(async () => session('session-1')),
      upsertSession: vi.fn(),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading: vi.fn(),
      setError: vi.fn(),
    });
    flushSolid();

    expect(startLoading).not.toHaveBeenCalled();
  });

  it('redoSession calls stopLoading and setError when unrevert throws an Error', async () => {
    const stopLoading = vi.fn();
    const setError = vi.fn();

    await redoSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      startLoading: vi.fn(() => () => true),
      unrevertSession: vi.fn(async () => {
        throw new Error('unrevert failed');
      }),
      upsertSession: vi.fn(),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading,
      setError,
    });
    flushSolid();

    expect(stopLoading).toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith('unrevert failed');
  });

  it('redoSession calls setError with generic message when non-Error is thrown', async () => {
    const setError = vi.fn();

    await redoSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      startLoading: vi.fn(() => () => true),
      unrevertSession: vi.fn(async () => {
        throw 42;
      }),
      upsertSession: vi.fn(),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      stopLoading: vi.fn(),
      setError,
    });
    flushSolid();

    expect(setError).toHaveBeenCalledWith('Failed to redo');
  });

  it('compactSession returns early when no active session', async () => {
    const startLoading = vi.fn();

    await compactSessionWithDependencies({
      getActiveSessionId: () => null,
      clearPendingAbort: vi.fn(),
      resolveSelectedModel: vi.fn(),
      setError: vi.fn(),
      setSessionCompacting: vi.fn(),
      startLoading,
      compactRemoteSession: vi.fn(async () => {}),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      getSession: () => undefined,
      stopLoading: vi.fn(),
    });
    flushSolid();

    expect(startLoading).not.toHaveBeenCalled();
  });

  it('compactSession calls stopLoading, setSessionCompacting(false), and setError when compact throws an Error', async () => {
    const stopLoading = vi.fn();
    const setSessionCompacting = vi.fn();
    const setError = vi.fn();

    await compactSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      clearPendingAbort: vi.fn(),
      resolveSelectedModel: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
      setError,
      setSessionCompacting,
      startLoading: vi.fn(() => () => true),
      compactRemoteSession: vi.fn(async () => {
        throw new Error('compact failed');
      }),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      getSession: () => undefined,
      stopLoading,
    });
    flushSolid();

    expect(stopLoading).toHaveBeenCalled();
    expect(setSessionCompacting).toHaveBeenCalledWith('session-1', false);
    expect(setError).toHaveBeenCalledWith('compact failed');
  });

  it('compactSession calls setError with generic message when non-Error is thrown', async () => {
    const setError = vi.fn();

    await compactSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      clearPendingAbort: vi.fn(),
      resolveSelectedModel: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
      setError,
      setSessionCompacting: vi.fn(),
      startLoading: vi.fn(() => () => true),
      compactRemoteSession: vi.fn(async () => {
        throw 'oops';
      }),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      getSession: () => undefined,
      stopLoading: vi.fn(),
    });
    flushSolid();

    expect(setError).toHaveBeenCalledWith('Failed to compact session');
  });

  it('compactSession does not call setSessionCompacting(false) when session has time.compacting set', async () => {
    const setSessionCompacting = vi.fn();

    await compactSessionWithDependencies({
      getActiveSessionId: () => 'session-1',
      clearPendingAbort: vi.fn(),
      resolveSelectedModel: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
      setError: vi.fn(),
      setSessionCompacting,
      startLoading: vi.fn(() => () => true),
      compactRemoteSession: vi.fn(async () => {}),
      syncSession: vi.fn(async () => {}),
      syncSessionMessages: vi.fn(async () => {}),
      getSession: () =>
        session('session-1', { time: { created: 0, updated: 0, compacting: Date.now() } }),
      stopLoading: vi.fn(),
    });
    flushSolid();

    // Only called once to set compacting to true; never called with false
    expect(setSessionCompacting).toHaveBeenCalledTimes(1);
    expect(setSessionCompacting).toHaveBeenCalledWith('session-1', true);
  });

  it('aborts the root session tree when a subagent session is active', async () => {
    const abortRemoteSession = vi.fn(async () => true);
    const skipPlanSession = vi.fn();

    await abortSessionWithDependencies({
      getActiveSessionId: () => 'child-1',
      getSessionTreeRootId: (sessionId) => (sessionId === 'child-1' ? 'session-1' : null),
      getSessionTreeIds: (sessionId) =>
        sessionId === 'session-1' ? ['session-1', 'child-1', 'child-2'] : [sessionId],
      getSelectedAgentForSession: () => 'build',
      skipPlanSession,
      getSessionStatus: () => ({ type: 'busy' }),
      getSessionUsageLimit: () => null,
      markPendingAbortTree: vi.fn(),
      setSessionStatusEntry: vi.fn(),
      stopLoading: vi.fn(),
      abortRemoteSession,
      clearPendingAbortTree: vi.fn(),
      setSessionUsageLimit: vi.fn(),
      logError: vi.fn(),
    });
    flushSolid();

    expect(skipPlanSession).not.toHaveBeenCalled();
    expect(abortRemoteSession).toHaveBeenCalledTimes(3);
    expect(abortRemoteSession).toHaveBeenNthCalledWith(1, 'session-1');
    expect(abortRemoteSession).toHaveBeenNthCalledWith(2, 'child-1');
    expect(abortRemoteSession).toHaveBeenNthCalledWith(3, 'child-2');
  });
});
