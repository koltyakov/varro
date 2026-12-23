import { describe, expect, it, vi } from 'vitest';
import type { Message, Session, SessionStatus } from '../types';
import {
  selectSessionWithDependencies,
  syncSessionMessagesWithDependencies,
} from './session/session-selection';
import { setHostAttention } from '../lib/view-attention';
import { deferred } from '../test-fixtures';
import { waitFor } from './wait-for.test-support';

// docs/windows-startup.md: the goal and quota reads each hold the transcript reveal for at most one
// second. This stays independent of the shared constants so that shortening them fails here.
const STARTUP_REVEAL_BUDGET_MS = 1_000;

function assistantMessage(id: string): Extract<Message, { role: 'assistant' }> {
  return {
    id,
    sessionID: 'session-1',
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

function selectedModelFromSession(session: Session) {
  if (!session.model) return null;
  return {
    providerID: session.model.providerID,
    modelID: session.model.id,
    variant: session.model.variant,
  };
}

type SelectionDependencies = Parameters<typeof selectSessionWithDependencies>[0];

function loadedSession(id: string) {
  return {
    session: {
      id,
      projectID: 'project-1',
      directory: '/repo',
      title: `Session ${id}`,
      version: '1',
      time: { created: 0, updated: 1 },
    } satisfies Session,
    messages: [],
  };
}

function createSelectionDependencies(
  overrides: Partial<SelectionDependencies> = {}
): SelectionDependencies {
  return {
    getActiveSessionId: () => null,
    loadingStartedAt: () => null,
    setActiveSessionId: vi.fn(),
    clearPendingAbort: vi.fn(),
    persistActiveSessionId: vi.fn(),
    markSessionSeen: vi.fn(),
    clearDraftCurrentDocumentState: vi.fn(),
    resetToolCallExpansionState: vi.fn(),
    resolvePersistedAgent: () => ({ persistedAgent: null, fallbackAgent: 'build' }),
    applySelectedAgent: vi.fn(),
    getSession: () => undefined,
    resolveSessionModel: selectedModelFromSession,
    resolvePersistedModel: () => null,
    resolveFallbackModel: () => null,
    applySelectedModel: vi.fn(),
    getConnectedMcpNames: () => [],
    hasSelectedMcps: () => false,
    setSelectedMcpsForSession: vi.fn(),
    syncSessionMcps: vi.fn(async () => {}),
    resetTodoSync: vi.fn(),
    clearMessages: vi.fn(),
    setMessagesLoading: vi.fn(),
    loadSession: async (id) => loadedSession(id),
    isCurrentSelectionGeneration: () => true,
    upsertSession: vi.fn(),
    setMessagesIncremental: vi.fn(),
    syncFailedSessionsFromMessages: vi.fn(),
    requestMessageListScrollToBottom: vi.fn(),
    deriveSelectedAgentFromMessages: () => null,
    deriveSelectedModelFromMessages: () => null,
    syncTodosForSession: vi.fn(async () => {}),
    loadQuestions: vi.fn(async () => {}),
    loadSessionStatuses: vi.fn(async () => ({})),
    mergeSessionStatuses: vi.fn((statuses: Record<string, SessionStatus>) => statuses),
    getSessionStatus: vi.fn(() => undefined),
    updateUsageLimitState: vi.fn(),
    startLoading: vi.fn(),
    stopLoading: vi.fn(),
    setError: vi.fn(),
    ...overrides,
  };
}

describe('selection outcomes', () => {
  it('releases local loading on a switch before the transcript or status resolves', async () => {
    const pending = deferred<Awaited<ReturnType<SelectionDependencies['loadSession']>>>();
    let active = 'busy';
    const deps = createSelectionDependencies({
      getActiveSessionId: () => active,
      loadingStartedAt: () => 123,
      setActiveSessionId: (id) => {
        active = id;
      },
      loadSession: () => pending.promise,
      loadSessionStatuses: async () => {
        throw new Error('Snapshot unavailable');
      },
    });
    const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'idle');
    expect(deps.stopLoading).toHaveBeenCalledOnce();
    expect(deps.setMessagesLoading).toHaveBeenLastCalledWith(true);
    pending.resolve(loadedSession('idle'));
    expect(await selection).toEqual({ state: 'loaded' });
    expect(deps.startLoading).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'opens at the latest message without a saved reading position', saved: false },
    { name: 'leaves a saved reading position to the transcript', saved: true },
  ])('$name', async ({ saved }) => {
    let active: string | null = null;
    const deps = createSelectionDependencies({
      getActiveSessionId: () => active,
      setActiveSessionId: (id) => {
        active = id;
      },
      hasReadingPosition: (id) => saved && id === 'read',
    });
    expect(await selectSessionWithDependencies(deps, { next: () => 1 }, 'read')).toEqual({
      state: 'loaded',
    });
    expect(deps.requestMessageListScrollToBottom).toHaveBeenCalledTimes(saved ? 0 : 1);
  });

  it.each([true, false])(
    'reads waiting questions before revealing a saved reading position, saved=%s',
    async (saved) => {
      const questions = deferred<void>();
      const deps = createSelectionDependencies({
        getActiveSessionId: () => 'read',
        hasReadingPosition: () => saved,
        loadQuestions: vi.fn(() => questions.promise),
      });
      const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'read');
      await vi.waitFor(() => expect(deps.loadQuestions).toHaveBeenCalledOnce());
      expect(deps.setMessagesLoading).toHaveBeenLastCalledWith(saved);
      questions.resolve();
      await selection;
      expect(deps.setMessagesLoading).toHaveBeenLastCalledWith(false);
      expect(deps.loadQuestions).toHaveBeenCalledOnce();
    }
  );

  it.each([true, false])(
    'acknowledges an automatically opened chat only while attended, attended=%s',
    async (attended) => {
      const deps = createSelectionDependencies({ getActiveSessionId: () => 'session-1' });
      setHostAttention({ present: attended, active: attended });
      try {
        await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1', {
          markSeen: 'attended',
        });
        expect(deps.markSessionSeen).toHaveBeenCalledTimes(attended ? 1 : 0);
      } finally {
        setHostAttention({ present: true, active: true });
      }
    }
  );

  it('opens with the saved model instead of the one its list row shows', async () => {
    const saved = { providerID: 'openai', modelID: 'saved' };
    const lastRun = { providerID: 'openai', modelID: 'last-run' };
    const loaded = loadedSession('session-1');
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      resolveSavedModel: () => saved,
      resolvePersistedModel: () => lastRun,
      loadSession: async () => ({
        ...loaded,
        session: {
          ...loaded.session,
          metadata: { varro: { model: { provider: 'openai', model: 'saved' } } },
        },
      }),
    });
    await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1', {
      selectedModel: lastRun,
    });
    expect(vi.mocked(deps.applySelectedModel).mock.calls.map(([model]) => model)).toEqual([
      saved,
      saved,
    ]);
  });

  it('captures unread intent before activation and seen acknowledgement', async () => {
    const calls: string[] = [];
    const deps = createSelectionDependencies({
      captureFollowupOpening: () => {
        calls.push('capture');
      },
      setActiveSessionId: () => {
        calls.push('active');
      },
      getActiveSessionId: () => 'session-1',
      markSessionSeen: () => {
        calls.push('seen');
      },
    });
    await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');
    expect(calls).toEqual(['capture', 'active', 'seen']);
  });
  it('reports missing-folder recovery without removing or importing the conversation', async () => {
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      getSession: () => loadedSession('session-1').session,
      loadSession: async () => {
        throw new Error('404 Location not found');
      },
      removeUnavailableSession: vi.fn(),
      importLegacySession: vi.fn(),
    });
    expect(
      await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1', {
        directory: '/old/repo',
      })
    ).toEqual({ state: 'unavailable' });
    expect(deps.setError).toHaveBeenCalledWith(
      expect.stringContaining('Workspace folder unavailable: /old/repo')
    );
    expect(deps.setMessagesLoading).toHaveBeenLastCalledWith(false);
    expect(deps.removeUnavailableSession).not.toHaveBeenCalled();
    expect(deps.importLegacySession).not.toHaveBeenCalled();
    expect(deps.persistActiveSessionId).not.toHaveBeenCalled();
  });

  it('refreshes a transferred session without clearing its transcript, draft state, or scroll anchor', async () => {
    const pending = deferred<Awaited<ReturnType<SelectionDependencies['loadSession']>>>();
    const loadSession = vi.fn(() => pending.promise);
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      loadSession,
    });
    const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1', {
      preserveTranscript: true,
      directory: '/repo',
    });
    expect(loadSession).toHaveBeenCalledWith('session-1', expect.any(Function), '/repo');
    expect(deps.clearMessages).not.toHaveBeenCalled();
    expect(deps.clearDraftCurrentDocumentState).not.toHaveBeenCalled();
    expect(deps.resetToolCallExpansionState).not.toHaveBeenCalled();
    pending.resolve(loadedSession('session-1'));
    expect(await selection).toEqual({ state: 'loaded' });
    expect(deps.setMessagesIncremental).toHaveBeenCalled();
    expect(deps.requestMessageListScrollToBottom).not.toHaveBeenCalled();
  });
  it('reports a missed transfer without removing the session as unavailable', async () => {
    const message = 'Conversation moved to /outside. Try again.';
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      loadSession: async () => {
        throw new Error(message);
      },
      removeUnavailableSession: vi.fn(),
    });
    expect(await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1')).toEqual({
      state: 'failed',
    });
    expect(deps.setError).toHaveBeenCalledWith(message);
    expect(deps.removeUnavailableSession).not.toHaveBeenCalled();
  });
  it('does not report an active ID as successful hydration after a history failure', async () => {
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      loadSession: async () => {
        throw new Error('503 history unavailable');
      },
    });
    await expect(
      selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1')
    ).resolves.toEqual({ state: 'failed' });
    expect(deps.setMessagesLoading).toHaveBeenLastCalledWith(false);
    expect(deps.persistActiveSessionId).not.toHaveBeenCalled();
  });

  it('reports successful and superseded hydration separately', async () => {
    const deps = createSelectionDependencies({ getActiveSessionId: () => 'session-1' });
    await expect(
      selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1')
    ).resolves.toEqual({ state: 'loaded' });
    const stale = createSelectionDependencies({ isCurrentSelectionGeneration: () => false });
    await expect(
      selectSessionWithDependencies(stale, { next: () => 1 }, 'session-1')
    ).resolves.toEqual({ state: 'superseded' });
    expect(stale.persistActiveSessionId).not.toHaveBeenCalled();
  });
});

describe('session-selection helpers', () => {
  it('restores startup history and questions without waiting for MCP reconciliation', async () => {
    const mcp = deferred<void>();
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      syncSessionMcps: vi.fn(() => mcp.promise),
    });
    await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1', {
      waitForMcpSync: false,
    });
    expect(deps.syncSessionMcps).toHaveBeenCalledWith('session-1');
    expect(deps.setMessagesIncremental).toHaveBeenCalled();
    expect(deps.mergeSessionStatuses).toHaveBeenCalled();
    expect(deps.loadQuestions).toHaveBeenCalled();
    mcp.resolve();
  });

  it('continues to await MCP reconciliation for ordinary session selections', async () => {
    const mcp = deferred<void>();
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      syncSessionMcps: vi.fn(() => mcp.promise),
    });
    let settled = false;
    const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1').then(
      () => {
        settled = true;
      }
    );
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(deps.setMessagesIncremental).toHaveBeenCalled();
    expect(settled).toBe(false);
    mcp.resolve();
    await selection;
    expect(settled).toBe(true);
  });

  it('removes a confirmed unavailable catalog entry and reports it', async () => {
    const removeUnavailableSession = vi.fn();
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      loadSession: async () => {
        throw new Error('404 Session not found: session-1');
      },
      removeUnavailableSession,
    });
    await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');
    expect(removeUnavailableSession).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(deps.setError).toHaveBeenCalledWith(
      'This conversation is unavailable on the connected OpenCode server.'
    );
    expect(deps.persistActiveSessionId).not.toHaveBeenCalled();
  });

  it('requests a copy import when v2 cannot load a cataloged v1 session', async () => {
    const importLegacySession = vi.fn();
    const removeUnavailableSession = vi.fn();
    const legacy = loadedSession('session-1').session;
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      getSession: () => legacy,
      loadSession: async () => {
        throw new Error('404 Session not found: session-1');
      },
      importLegacySession,
      removeUnavailableSession,
    });

    await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');

    expect(removeUnavailableSession).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(importLegacySession).toHaveBeenCalledExactlyOnceWith('session-1', '/repo');
    expect(deps.setError).not.toHaveBeenCalled();
    expect(deps.persistActiveSessionId).not.toHaveBeenCalled();
  });
  it('restores metadata ahead of stale local and message selections even while busy', async () => {
    const model = { providerID: 'openai', modelID: 'saved-model' };
    const oldModel = { providerID: 'openai', modelID: 'old-model', variant: 'high' };
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      resolvePersistedAgent: () => ({ persistedAgent: 'build', fallbackAgent: 'build' }),
      resolvePersistedModel: () => oldModel,
      deriveSelectedAgentFromMessages: () => 'build',
      deriveSelectedModelFromMessages: () => oldModel,
      loadSession: async (id) => ({
        ...loadedSession(id),
        session: {
          ...loadedSession(id).session,
          metadata: {
            varro: {
              schemaVersion: 1,
              model: { provider: model.providerID, model: model.modelID },
              agent: 'plan',
            },
          },
        },
      }),
      loadSessionStatuses: async () => ({ 'session-1': { type: 'busy' } }),
    });
    await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');
    expect(deps.applySelectedModel).toHaveBeenLastCalledWith(model, 'session-1');
    expect(deps.applySelectedAgent).toHaveBeenLastCalledWith('plan', 'session-1');
  });

  it('keeps a persisted selection over session and message models', async () => {
    // SAFETY: The fixture provides the string | null fields read by this statement.
    const activeSession = { value: 'session-0' as string | null };
    const startLoading = vi.fn();
    const stopLoading = vi.fn();
    const clearMessages = vi.fn();
    const persistActiveSessionId = vi.fn();
    const markSessionSeen = vi.fn();
    const syncSessionMcps = vi.fn(async () => {});
    const applySelectedModel = vi.fn();
    const resolvePersistedModel = vi.fn(() => ({
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'high',
    }));
    const resolveFallbackModel = vi.fn(() => ({
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'high',
    }));
    const deriveSelectedModelFromMessages = vi.fn(() => ({
      providerID: 'openai',
      modelID: 'gpt-5.6-codex',
      variant: 'low',
    }));
    const externalSession: Session = {
      id: 'session-1',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Session 1',
      version: '1',
      model: { providerID: 'openai', id: 'gpt-5.6-luna', variant: 'max' },
      time: { created: 0, updated: 2 },
    };

    await selectSessionWithDependencies(
      createSelectionDependencies({
        getActiveSessionId: () => activeSession.value,
        setActiveSessionId: (id) => {
          activeSession.value = id;
        },
        persistActiveSessionId,
        markSessionSeen,
        getSession: () => externalSession,
        resolvePersistedModel,
        resolveFallbackModel,
        applySelectedModel,
        getConnectedMcpNames: () => ['docs'],
        syncSessionMcps,
        clearMessages,
        loadSession: vi.fn(async () => ({
          session: externalSession,
          messages: [{ info: assistantMessage('assistant-1'), parts: [] }],
        })),
        deriveSelectedAgentFromMessages: () => 'build',
        deriveSelectedModelFromMessages,
        loadSessionStatuses: vi.fn(async () => ({ 'session-1': { type: 'busy' as const } })),
        mergeSessionStatuses: vi.fn((statuses) => statuses),
        startLoading,
        stopLoading,
      }),
      { next: () => 1 },
      'session-1'
    );

    expect(activeSession.value).toBe('session-1');
    const clearMessagesCallOrder = clearMessages.mock.invocationCallOrder[0];
    const syncSessionMcpsCallOrder = syncSessionMcps.mock.invocationCallOrder[0];
    if (clearMessagesCallOrder === undefined || syncSessionMcpsCallOrder === undefined) {
      throw new Error('Expected clearMessages and syncSessionMcps to be called');
    }
    expect(clearMessagesCallOrder).toBeLessThan(syncSessionMcpsCallOrder);
    expect(persistActiveSessionId).toHaveBeenCalledWith('session-1');
    expect(markSessionSeen).toHaveBeenCalledWith('session-1');
    expect(applySelectedModel).toHaveBeenNthCalledWith(
      1,
      {
        providerID: 'openai',
        modelID: 'gpt-5.6-sol',
        variant: 'high',
      },
      'session-1'
    );
    expect(applySelectedModel).toHaveBeenNthCalledWith(
      2,
      {
        providerID: 'openai',
        modelID: 'gpt-5.6-sol',
        variant: 'high',
      },
      'session-1'
    );
    expect(resolvePersistedModel).toHaveBeenCalledWith('session-1');
    expect(resolveFallbackModel).not.toHaveBeenCalled();
    expect(deriveSelectedModelFromMessages).not.toHaveBeenCalled();
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('does not let a fallback model override a session model during overlapping selection', async () => {
    // SAFETY: The fixture provides the string | null fields read by this statement.
    const activeSession = { value: null as string | null };
    const generation = { value: 0 };
    const firstResponse = deferred<ReturnType<typeof loadedSession>>();
    const secondResponse = deferred<ReturnType<typeof loadedSession>>();
    const sessionModels: Record<string, { providerID: string; modelID: string; variant?: string }> =
      {};
    const fallbackModel = {
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'low',
    };
    const restoredModel = {
      providerID: 'openai',
      modelID: 'gpt-5.6-luna',
      variant: 'xhigh',
    };
    const applySelectedModel = vi.fn((model: typeof fallbackModel, sessionId: string | null) => {
      if (sessionId) sessionModels[sessionId] = model;
    });
    const loadSession = vi
      .fn<SelectionDependencies['loadSession']>()
      .mockReturnValueOnce(firstResponse.promise)
      .mockReturnValueOnce(secondResponse.promise);
    const deps = createSelectionDependencies({
      getActiveSessionId: () => activeSession.value,
      setActiveSessionId: (id) => {
        activeSession.value = id;
      },
      resolvePersistedModel: (id) => sessionModels[id] ?? null,
      resolveFallbackModel: () => fallbackModel,
      applySelectedModel,
      loadSession,
      isCurrentSelectionGeneration: (value) => value === generation.value,
      deriveSelectedModelFromMessages: () => restoredModel,
    });

    const firstSelection = selectSessionWithDependencies(
      deps,
      { next: () => ++generation.value },
      'session-1'
    );
    const secondSelection = selectSessionWithDependencies(
      deps,
      { next: () => ++generation.value },
      'session-1'
    );

    secondResponse.resolve(loadedSession('session-1'));
    await secondSelection;
    firstResponse.resolve(loadedSession('session-1'));
    await firstSelection;

    expect(applySelectedModel).toHaveBeenNthCalledWith(1, fallbackModel, null);
    expect(applySelectedModel).toHaveBeenNthCalledWith(2, fallbackModel, null);
    expect(applySelectedModel).toHaveBeenNthCalledWith(3, restoredModel, 'session-1');
    expect(sessionModels['session-1']).toEqual(restoredModel);
  });

  it('flags messages as loading until the session messages and todos are applied', async () => {
    let resolveLoad!: (value: {
      session: {
        id: string;
        projectID: string;
        directory: string;
        title: string;
        version: string;
        time: { created: number; updated: number };
      };
      messages: { info: Message; parts: never[] }[];
    }) => void;
    const loadPromise = new Promise<Parameters<typeof resolveLoad>[0]>((resolve) => {
      resolveLoad = resolve;
    });
    const setMessagesLoading = vi.fn();
    const setMessagesIncremental = vi.fn();
    const todos = deferred<void>();
    const requestMessageListScrollToBottom = vi.fn();

    vi.useFakeTimers();
    try {
      const selection = selectSessionWithDependencies(
        createSelectionDependencies({
          getActiveSessionId: () => 'session-1',
          setMessagesLoading,
          loadSession: vi.fn(() => loadPromise),
          setMessagesIncremental,
          requestMessageListScrollToBottom,
          syncTodosForSession: vi.fn(() => todos.promise),
          mergeSessionStatuses: vi.fn((statuses) => statuses),
        }),
        { next: () => 1 },
        'session-1'
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(setMessagesLoading).toHaveBeenCalledWith(true);
      expect(setMessagesLoading).not.toHaveBeenCalledWith(false);

      resolveLoad({
        session: {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Session 1',
          version: '1',
          time: { created: 0, updated: 2 },
        },
        messages: [{ info: assistantMessage('assistant-1'), parts: [] }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(setMessagesIncremental).toHaveBeenCalledTimes(1);
      // Loading and the initial scroll wait for the todo read, not only for the messages.
      await vi.advanceTimersByTimeAsync(50);

      expect(setMessagesLoading).not.toHaveBeenCalledWith(false);
      expect(requestMessageListScrollToBottom).not.toHaveBeenCalled();

      todos.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await selection;
    } finally {
      vi.useRealTimers();
    }

    expect(setMessagesLoading.mock.lastCall).toEqual([false]);
    const loadingCompleteCallOrder = setMessagesLoading.mock.invocationCallOrder[1];
    const messagesAppliedCallOrder = setMessagesIncremental.mock.invocationCallOrder[0];
    const initialScrollCallOrder = requestMessageListScrollToBottom.mock.invocationCallOrder[0];
    if (
      loadingCompleteCallOrder === undefined ||
      messagesAppliedCallOrder === undefined ||
      initialScrollCallOrder === undefined
    ) {
      throw new Error('Expected messages and todos to be applied before loading completed');
    }
    expect(loadingCompleteCallOrder).toBeGreaterThan(messagesAppliedCallOrder);
    expect(initialScrollCallOrder).toBeGreaterThan(loadingCompleteCallOrder);
  });

  it('starts the native todo read after reset and before the transcript load settles', async () => {
    const calls: string[] = [];
    const load = deferred<ReturnType<typeof loadedSession>>();
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      resetTodoSync: () => {
        calls.push('reset');
      },
      prefetchTodosForSession: (id, directory) => {
        calls.push(`prefetch:${id}:${directory}`);
      },
      loadSession: () => {
        calls.push('load');
        return load.promise;
      },
      syncTodosForSession: async () => {
        calls.push('sync');
      },
    });

    const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1', {
      directory: '/repo',
    });
    expect(calls).toEqual(['reset', 'prefetch:session-1:/repo', 'load']);

    load.resolve(loadedSession('session-1'));
    await selection;
    expect(calls).toEqual(['reset', 'prefetch:session-1:/repo', 'load', 'sync']);
  });

  it('keeps messages loading until the goal read started with selection settles', async () => {
    vi.useFakeTimers();
    const goal = deferred<null>();
    const setMessagesLoading = vi.fn();
    const loadSessionGoal = vi.fn(
      (_id: string, _directory: string | undefined, _signal: AbortSignal) => goal.promise
    );
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      setMessagesLoading,
      loadSessionGoal,
    });

    const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1', {
      directory: '/repo',
    });
    expect(loadSessionGoal).toHaveBeenCalledWith('session-1', '/repo', expect.any(AbortSignal));
    const signal = loadSessionGoal.mock.calls[0]?.[2];
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(deps.setMessagesIncremental).toHaveBeenCalled();
      // Loading holds for the goal read's whole reveal budget.
      await vi.advanceTimersByTimeAsync(STARTUP_REVEAL_BUDGET_MS - 1);
      expect(setMessagesLoading).not.toHaveBeenCalledWith(false);

      goal.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      await selection;
      expect(setMessagesLoading.mock.lastCall).toEqual([false]);
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps messages loading until an unknown quota for the loaded model is read', async () => {
    vi.useFakeTimers();
    const quota = deferred<undefined>();
    const calls: string[] = [];
    const setMessagesLoading = vi.fn();
    const load = deferred<ReturnType<typeof loadedSession>>();
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      setMessagesLoading,
      loadSession: () => {
        calls.push('load');
        return load.promise;
      },
      applySelectedModel: (model) => {
        calls.push(`model:${model.modelID}`);
      },
      deriveSelectedModelFromMessages: () => ({ providerID: 'openai', modelID: 'loaded' }),
      loadProviderLimitForReveal: () => {
        calls.push('quota');
        return quota.promise;
      },
    });

    const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');
    // The read starts before the transcript load so its latency overlaps.
    expect(calls).toEqual(['quota', 'load']);
    try {
      load.resolve(loadedSession('session-1'));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual(['quota', 'load', 'model:loaded', 'quota']);
      // Loading holds for the quota read's whole reveal budget.
      await vi.advanceTimersByTimeAsync(STARTUP_REVEAL_BUDGET_MS - 1);
      expect(setMessagesLoading).not.toHaveBeenCalledWith(false);

      quota.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      await selection;
      expect(setMessagesLoading.mock.lastCall).toEqual([false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reveals the session when the quota read outlasts its deadline', async () => {
    vi.useFakeTimers();
    try {
      const setMessagesLoading = vi.fn();
      const deps = createSelectionDependencies({
        getActiveSessionId: () => 'session-1',
        setMessagesLoading,
        loadProviderLimitForReveal: () => new Promise(() => {}),
      });
      const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');
      await vi.advanceTimersByTimeAsync(1_000);
      await selection;
      expect(setMessagesLoading.mock.lastCall).toEqual([false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a failed quota read fail session opening', async () => {
    const deps = createSelectionDependencies({
      getActiveSessionId: () => 'session-1',
      loadProviderLimitForReveal: () => Promise.reject(new Error('quota unavailable')),
    });
    await expect(
      selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1')
    ).resolves.toEqual({ state: 'loaded' });
  });

  it('reveals the session when the goal read outlasts its deadline', async () => {
    vi.useFakeTimers();
    try {
      const setMessagesLoading = vi.fn();
      const deps = createSelectionDependencies({
        getActiveSessionId: () => 'session-1',
        setMessagesLoading,
        loadSessionGoal: () => new Promise(() => {}),
      });
      const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');
      await vi.advanceTimersByTimeAsync(1_000);
      await selection;
      expect(setMessagesLoading.mock.lastCall).toEqual([false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the loading flag and reports an error when the session load fails', async () => {
    const setMessagesLoading = vi.fn();
    const setError = vi.fn();

    await selectSessionWithDependencies(
      createSelectionDependencies({
        getActiveSessionId: () => 'session-1',
        setMessagesLoading,
        loadSession: vi.fn(async () => {
          throw new Error('load failed');
        }),
        mergeSessionStatuses: vi.fn((statuses) => statuses),
        setError,
      }),
      { next: () => 1 },
      'session-1'
    );

    expect(setMessagesLoading).toHaveBeenNthCalledWith(1, true);
    expect(setMessagesLoading).toHaveBeenNthCalledWith(2, false);
    expect(setError).toHaveBeenCalledWith('Failed to load messages');
  });

  it('does not persist, mark seen, or surface an error for stale selection failures', async () => {
    const persistActiveSessionId = vi.fn();
    const markSessionSeen = vi.fn();
    const setError = vi.fn();

    await selectSessionWithDependencies(
      createSelectionDependencies({
        getActiveSessionId: () => 'session-2',
        persistActiveSessionId,
        markSessionSeen,
        resolveFallbackModel: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        getConnectedMcpNames: () => ['docs'],
        loadSession: vi.fn(async () => {
          throw new Error('offline');
        }),
        isCurrentSelectionGeneration: () => false,
        mergeSessionStatuses: vi.fn((statuses) => statuses),
        setError,
      }),
      { next: () => 1 },
      'session-1'
    );

    expect(persistActiveSessionId).not.toHaveBeenCalled();
    expect(markSessionSeen).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'] as const)(
    'clears message loading after a current-generation selection is abandoned before load %s',
    async (outcome) => {
      // SAFETY: The fixture provides the string | null fields read by this statement.
      const activeSession = { value: null as string | null };
      const response = deferred<ReturnType<typeof loadedSession>>();
      const setMessagesLoading = vi.fn();
      const setError = vi.fn();
      const selection = selectSessionWithDependencies(
        createSelectionDependencies({
          getActiveSessionId: () => activeSession.value,
          setActiveSessionId: (id) => {
            activeSession.value = id;
          },
          setMessagesLoading,
          loadSession: () => response.promise,
          setError,
        }),
        { next: () => 1 },
        'session-1'
      );

      await waitFor(() => expect(setMessagesLoading).toHaveBeenCalledWith(true));
      activeSession.value = null;
      if (outcome === 'success') {
        response.resolve(loadedSession('session-1'));
      } else {
        response.reject(new Error('offline'));
      }
      await selection;

      expect(setMessagesLoading.mock.calls).toEqual([[true], [false]]);
      expect(setError).not.toHaveBeenCalled();
    }
  );

  it.each(['success', 'failure'] as const)(
    'does not let an older load %s clear a newer selection loading state',
    async (outcome) => {
      // SAFETY: The fixture provides the string | null fields read by this statement.
      const activeSession = { value: null as string | null };
      const generation = { value: 0 };
      const firstResponse = deferred<ReturnType<typeof loadedSession>>();
      const secondResponse = deferred<ReturnType<typeof loadedSession>>();
      const setMessagesLoading = vi.fn();
      const loadSession = vi
        .fn<SelectionDependencies['loadSession']>()
        .mockReturnValueOnce(firstResponse.promise)
        .mockReturnValueOnce(secondResponse.promise);
      const deps = createSelectionDependencies({
        getActiveSessionId: () => activeSession.value,
        setActiveSessionId: (id) => {
          activeSession.value = id;
        },
        setMessagesLoading,
        loadSession,
        isCurrentSelectionGeneration: (value) => value === generation.value,
      });

      const firstSelection = selectSessionWithDependencies(
        deps,
        { next: () => ++generation.value },
        'session-1'
      );
      const secondSelection = selectSessionWithDependencies(
        deps,
        { next: () => ++generation.value },
        'session-2'
      );
      if (outcome === 'success') {
        firstResponse.resolve(loadedSession('session-1'));
      } else {
        firstResponse.reject(new Error('offline'));
      }
      await firstSelection;

      expect(setMessagesLoading.mock.calls).toEqual([[true], [true]]);

      secondResponse.resolve(loadedSession('session-2'));
      await secondSelection;
      expect(setMessagesLoading.mock.lastCall).toEqual([false]);
    }
  );

  it('does not block message loading on MCP reconciliation', async () => {
    let resolveMcpSync!: () => void;
    const mcpSync = new Promise<void>((resolve) => {
      resolveMcpSync = resolve;
    });
    const setMessagesIncremental = vi.fn();
    const syncTodosForSession = vi.fn(async () => {});
    const selection = selectSessionWithDependencies(
      createSelectionDependencies({
        getActiveSessionId: () => 'session-1',
        syncSessionMcps: vi.fn(() => mcpSync),
        loadSession: vi.fn(async () => ({
          session: {
            id: 'session-1',
            projectID: 'project-1',
            directory: '/repo',
            title: 'Session 1',
            version: '1',
            time: { created: 0, updated: 2 },
          },
          messages: [{ info: assistantMessage('assistant-1'), parts: [] }],
        })),
        setMessagesIncremental,
        syncTodosForSession,
        mergeSessionStatuses: vi.fn((statuses) => statuses),
      }),
      { next: () => 1 },
      'session-1'
    );

    await waitFor(() => expect(setMessagesIncremental).toHaveBeenCalledTimes(1));
    expect(syncTodosForSession).toHaveBeenCalledWith('session-1', [
      { info: assistantMessage('assistant-1'), parts: [] },
    ]);
    resolveMcpSync();
    await selection;
  });

  it('reconciles status before startup synchronization completes', async () => {
    // SAFETY: The fixture provides the string | null fields read by this statement.
    const activeSession = { value: null as string | null };
    const loaded = deferred<ReturnType<typeof loadedSession>>();
    const statuses = deferred<Record<string, SessionStatus>>();
    const mcpSync = deferred<void>();
    const mergeSessionStatuses = vi.fn((reconciled: Record<string, SessionStatus>) => reconciled);
    const loadSessionStatuses = vi.fn(() => statuses.promise);
    const deps = createSelectionDependencies({
      getActiveSessionId: () => activeSession.value,
      setActiveSessionId: (id) => {
        activeSession.value = id;
      },
      loadSession: () => loaded.promise,
      loadSessionStatuses,
      syncSessionMcps: () => mcpSync.promise,
      mergeSessionStatuses,
    });

    const selection = selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');

    await waitFor(() => expect(loadSessionStatuses).toHaveBeenCalledTimes(1));
    statuses.resolve({ 'session-1': { type: 'idle' } });
    loaded.resolve(loadedSession('session-1'));

    await waitFor(() => {
      expect(mergeSessionStatuses).toHaveBeenCalledWith(
        { 'session-1': { type: 'idle' } },
        { snapshotStartedAt: expect.any(Number) }
      );
    });

    mcpSync.resolve();
    await selection;
  });

  it('uses the current retry when an older status snapshot is rejected', async () => {
    // SAFETY: The fixture provides the string | null fields read by this statement.
    const activeSession = { value: null as string | null };
    const retryStatus = {
      type: 'retry',
      attempt: 2,
      message: '429 usage limit reached',
      next: 8_000,
    } satisfies SessionStatus;
    const updateUsageLimitState = vi.fn();
    const startLoading = vi.fn();
    const stopLoading = vi.fn();
    const completedAssistant = {
      ...assistantMessage('assistant-1'),
      time: { created: 1, completed: 2 },
    };
    const deps = createSelectionDependencies({
      getActiveSessionId: () => activeSession.value,
      setActiveSessionId: (id) => {
        activeSession.value = id;
      },
      loadSession: async (id) => ({
        ...loadedSession(id),
        messages: [{ info: completedAssistant, parts: [] }],
      }),
      loadSessionStatuses: async () => ({ 'session-1': { type: 'busy' } }),
      mergeSessionStatuses: () => null,
      getSessionStatus: () => retryStatus,
      updateUsageLimitState,
      startLoading,
      stopLoading,
    });

    await selectSessionWithDependencies(deps, { next: () => 1 }, 'session-1');

    expect(updateUsageLimitState).toHaveBeenCalledWith('session-1', retryStatus, expect.any(Array));
    expect(startLoading).toHaveBeenCalledOnce();
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('does not report loaded messages as failed when follow-up startup sync fails', async () => {
    // SAFETY: The fixture provides the string | null fields read by this statement.
    const activeSession = { value: null as string | null };
    const setMessagesIncremental = vi.fn();
    const setError = vi.fn();
    const messages = [{ info: assistantMessage('assistant-1'), parts: [] }];

    await selectSessionWithDependencies(
      createSelectionDependencies({
        getActiveSessionId: () => activeSession.value,
        setActiveSessionId: (id) => {
          activeSession.value = id;
        },
        resolveFallbackModel: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        loadSession: vi.fn(async () => ({
          session: {
            id: 'session-1',
            projectID: 'project-1',
            directory: '/repo',
            title: 'Session 1',
            version: '1',
            time: { created: 0, updated: 2 },
          },
          messages,
        })),
        setMessagesIncremental,
        syncTodosForSession: vi.fn(async () => {
          throw new Error('todos unavailable');
        }),
        loadQuestions: vi.fn(async () => {
          throw new Error('questions unavailable');
        }),
        loadSessionStatuses: vi.fn(async () => {
          throw new Error('statuses unavailable');
        }),
        mergeSessionStatuses: vi.fn((statuses) => statuses),
        setError,
      }),
      { next: () => 1 },
      'session-1'
    );

    expect(setMessagesIncremental).toHaveBeenCalledWith(messages);
    expect(setError).not.toHaveBeenCalled();
  });

  it('syncs active-session messages only for the latest generation', async () => {
    const setMessagesIncremental = vi.fn();
    const stopLoading = vi.fn();
    const messages = [{ info: assistantMessage('assistant-1'), parts: [] }];
    const currentGeneration = { value: 0 };

    await syncSessionMessagesWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        getSessionStatus: () => ({ type: 'idle' }) satisfies SessionStatus,
        isSessionInActiveTree: () => true,
        loadingStartedAt: () => null,
        loadSessionMessages: vi.fn(async () => messages),
        updateUsageLimitState: vi.fn(),
        setSessionStatusEntry: vi.fn(),
        setSessionMessagesIncremental: setMessagesIncremental,
        stopLoading,
        syncFailedSessionsFromMessages: vi.fn(),
        handoffTodosToMessages: vi.fn(),
      },
      {
        next: () => ++currentGeneration.value,
        isCurrent: (generation) => generation === currentGeneration.value,
      },
      'session-1'
    );

    expect(setMessagesIncremental).toHaveBeenCalledWith('session-1', messages, {
      preserveExtraParts: true,
    });
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('keeps loading when synced active messages complete while status is still busy', async () => {
    const setMessagesIncremental = vi.fn();
    const stopLoading = vi.fn();
    const completed = assistantMessage('assistant-1');
    completed.time.completed = 2;

    await syncSessionMessagesWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        getSessionStatus: () => ({ type: 'busy' }) satisfies SessionStatus,
        isSessionInActiveTree: () => true,
        loadingStartedAt: () => null,
        loadSessionMessages: vi.fn(async () => [{ info: completed, parts: [] }]),
        updateUsageLimitState: vi.fn(),
        setSessionStatusEntry: vi.fn(),
        setSessionMessagesIncremental: setMessagesIncremental,
        stopLoading,
        syncFailedSessionsFromMessages: vi.fn(),
        handoffTodosToMessages: vi.fn(),
      },
      {
        next: () => 1,
        isCurrent: () => true,
      },
      'session-1'
    );

    expect(setMessagesIncremental).toHaveBeenCalledWith(
      'session-1',
      [{ info: completed, parts: [] }],
      { preserveExtraParts: false }
    );
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('stops loading when synced active messages complete after status is idle', async () => {
    const setMessagesIncremental = vi.fn();
    const stopLoading = vi.fn();
    const completed = assistantMessage('assistant-1');
    completed.time.completed = 2;

    await syncSessionMessagesWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        getSessionStatus: () => ({ type: 'idle' }) satisfies SessionStatus,
        isSessionInActiveTree: () => true,
        loadingStartedAt: () => null,
        loadSessionMessages: vi.fn(async () => [{ info: completed, parts: [] }]),
        updateUsageLimitState: vi.fn(),
        setSessionStatusEntry: vi.fn(),
        setSessionMessagesIncremental: setMessagesIncremental,
        stopLoading,
        syncFailedSessionsFromMessages: vi.fn(),
        handoffTodosToMessages: vi.fn(),
      },
      {
        next: () => 1,
        isCurrent: () => true,
      },
      'session-1'
    );

    expect(setMessagesIncremental).toHaveBeenCalledWith(
      'session-1',
      [{ info: completed, parts: [] }],
      { preserveExtraParts: false }
    );
    expect(stopLoading).toHaveBeenCalledTimes(1);
  });

  it('keeps retry sessions loading even when the latest assistant message has an error', async () => {
    // SAFETY: The fixture provides the string | null fields read by this statement.
    const activeSession = { value: null as string | null };
    const startLoading = vi.fn();
    const stopLoading = vi.fn();
    const failed = assistantMessage('assistant-1');
    failed.error = { name: 'ProviderError', data: { message: '429 usage limit reached' } };

    await selectSessionWithDependencies(
      createSelectionDependencies({
        getActiveSessionId: () => activeSession.value,
        setActiveSessionId: (id) => {
          activeSession.value = id;
        },
        resolveFallbackModel: () => ({ providerID: 'openai', modelID: 'gpt-4o' }),
        loadSession: vi.fn(async () => ({
          session: {
            id: 'session-1',
            projectID: 'project-1',
            directory: '/repo',
            title: 'Session 1',
            version: '1',
            time: { created: 0, updated: 2 },
          },
          messages: [{ info: failed, parts: [] }],
        })),
        loadSessionStatuses: vi.fn(async () => ({
          'session-1': {
            type: 'retry' as const,
            attempt: 1,
            message: 'Retrying',
            next: 2,
          },
        })),
        mergeSessionStatuses: vi.fn((statuses) => statuses),
        startLoading,
        stopLoading,
      }),
      { next: () => 1 },
      'session-1'
    );

    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('keeps inactive sessions running when synced messages show completion', async () => {
    const setSessionStatusEntry = vi.fn();
    const syncFailedSessionsFromMessages = vi.fn();
    const completed = assistantMessage('assistant-1');
    completed.time.completed = 2;

    await syncSessionMessagesWithDependencies(
      {
        getActiveSessionId: () => 'session-2',
        getSessionStatus: () => ({ type: 'busy' }) satisfies SessionStatus,
        isSessionInActiveTree: () => false,
        loadingStartedAt: () => null,
        loadSessionMessages: vi.fn(async () => [{ info: completed, parts: [] }]),
        updateUsageLimitState: vi.fn(),
        setSessionStatusEntry,
        setSessionMessagesIncremental: vi.fn(),
        stopLoading: vi.fn(),
        syncFailedSessionsFromMessages,
        handoffTodosToMessages: vi.fn(),
      },
      {
        next: () => 1,
        isCurrent: () => true,
      },
      'session-1'
    );

    expect(syncFailedSessionsFromMessages).toHaveBeenCalledWith([{ info: completed, parts: [] }]);
    expect(setSessionStatusEntry).not.toHaveBeenCalled();
  });

  it('applies watchdog-style syncs to a child in the active session tree', async () => {
    const setSessionMessagesIncremental = vi.fn();
    const childMessage = assistantMessage('child-assistant');
    childMessage.sessionID = 'child-1';

    await syncSessionMessagesWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        getSessionStatus: () => ({ type: 'busy' }) satisfies SessionStatus,
        isSessionInActiveTree: (sessionId) => sessionId === 'child-1',
        loadingStartedAt: () => null,
        loadSessionMessages: vi.fn(async () => [{ info: childMessage, parts: [] }]),
        updateUsageLimitState: vi.fn(),
        setSessionStatusEntry: vi.fn(),
        setSessionMessagesIncremental,
        stopLoading: vi.fn(),
        syncFailedSessionsFromMessages: vi.fn(),
        handoffTodosToMessages: vi.fn(),
      },
      {
        next: () => 1,
        isCurrent: () => true,
      },
      'child-1'
    );

    expect(setSessionMessagesIncremental).toHaveBeenCalledWith(
      'child-1',
      [{ info: childMessage, parts: [] }],
      { preserveExtraParts: true }
    );
  });

  it('reconciles stale failures for completed inactive idle sessions', async () => {
    const setSessionStatusEntry = vi.fn();
    const syncFailedSessionsFromMessages = vi.fn();
    const completed = assistantMessage('assistant-1');
    completed.time.completed = 2;
    const messages = [{ info: completed, parts: [] }];

    await syncSessionMessagesWithDependencies(
      {
        getActiveSessionId: () => 'session-2',
        getSessionStatus: () => ({ type: 'idle' }) satisfies SessionStatus,
        isSessionInActiveTree: () => false,
        loadingStartedAt: () => null,
        loadSessionMessages: vi.fn(async () => messages),
        updateUsageLimitState: vi.fn(),
        setSessionStatusEntry,
        setSessionMessagesIncremental: vi.fn(),
        stopLoading: vi.fn(),
        syncFailedSessionsFromMessages,
        handoffTodosToMessages: vi.fn(),
      },
      {
        next: () => 1,
        isCurrent: () => true,
      },
      'session-1'
    );

    expect(syncFailedSessionsFromMessages).toHaveBeenCalledWith(messages);
    expect(setSessionStatusEntry).not.toHaveBeenCalled();
  });

  it('keeps loading when synced messages predate the current loading turn', async () => {
    const stopLoading = vi.fn();
    const completed = assistantMessage('assistant-1');
    completed.time.completed = 2;

    await syncSessionMessagesWithDependencies(
      {
        getActiveSessionId: () => 'session-1',
        getSessionStatus: () => ({ type: 'busy' }) satisfies SessionStatus,
        isSessionInActiveTree: () => true,
        loadingStartedAt: () => 3,
        loadSessionMessages: vi.fn(async () => [{ info: completed, parts: [] }]),
        updateUsageLimitState: vi.fn(),
        setSessionStatusEntry: vi.fn(),
        setSessionMessagesIncremental: vi.fn(),
        stopLoading,
        syncFailedSessionsFromMessages: vi.fn(),
        handoffTodosToMessages: vi.fn(),
      },
      {
        next: () => 1,
        isCurrent: () => true,
      },
      'session-1'
    );

    expect(stopLoading).not.toHaveBeenCalled();
  });
});
