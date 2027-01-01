import { createSignal, flush as flushSolid } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from './wait-for.test-support';
import type { MockedObject } from 'vitest';
import type * as StateModule from '../lib/state';
import type {
  AssistantMessage,
  Message,
  MessageEntry,
  Part,
  SessionStatus,
  UserMessage,
} from '../types';
import type { RetryReservation, ServerEvent } from '../../shared/protocol';
import {
  markSessionUnshared,
  resetSessionShareOverridesForTests,
} from '../lib/session-share-overrides';
import {
  cacheSessionHistoryPage,
  getSessionHistoryPrompts,
  resetMessageWindowState,
  setSessionHistoryPrompts,
  takeCachedSessionHistoryPage,
} from '../lib/message-window';

type MockState = Pick<
  StateModule.AppState,
  | 'activeSessionId'
  | 'completedSessionResponses'
  | 'failedSessionIds'
  | 'lastSeenSessions'
  | 'messages'
  | 'permissions'
  | 'questions'
  | 'sessions'
  | 'sessionStatus'
  | 'sessionUsageLimits'
>;

const {
  serverEventsOn,
  addPermission,
  clearStreamingState,
  finishMessageStreaming,
  markSessionSeen,
  markSessionResponseCompleted,
  markSessionResponseInterrupted,
  removePermission,
  removeMessage,
  removeMessagePart,
  removeResolvedQuestion,
  replaceMessages,
  setSessionCompactingStore,
  setSessionFailed,
  setSessionUsageLimit,
  startLoading,
  stopLoading,
  loadingStartedAt,
  upsertMessageInfo,
  upsertPart,
  upsertQuestion,
  applyMessagePartDelta,
  markLoadingActivity,
  setState,
  getPermissionModeForSession,
  setSelectedAgent,
  state,
} = vi.hoisted(() => {
  const mockState: MockState = {
    activeSessionId: null,
    completedSessionResponses: {},
    failedSessionIds: [],
    lastSeenSessions: {},
    messages: [],
    permissions: [],
    questions: [],
    sessions: [],
    sessionStatus: {},
    sessionUsageLimits: {},
  };

  return {
    serverEventsOn: vi.fn(),
    addPermission: vi.fn(),
    clearStreamingState: vi.fn(),
    finishMessageStreaming: vi.fn(),
    markSessionSeen: vi.fn(),
    markSessionResponseCompleted: vi.fn(),
    markSessionResponseInterrupted: vi.fn(),
    removePermission: vi.fn(),
    removeMessage: vi.fn(),
    removeMessagePart: vi.fn(),
    removeResolvedQuestion: vi.fn(),
    replaceMessages: vi.fn(),
    setSessionCompactingStore: vi.fn(),
    setSessionFailed: vi.fn(),
    setSessionUsageLimit: vi.fn(),
    startLoading: vi.fn(),
    stopLoading: vi.fn(),
    loadingStartedAt: vi.fn((): number | null => null),
    upsertMessageInfo: vi.fn(),
    upsertPart: vi.fn(),
    upsertQuestion: vi.fn(),
    applyMessagePartDelta: vi.fn(),
    markLoadingActivity: vi.fn(),
    setState: vi.fn(),
    getPermissionModeForSession: vi.fn(),
    setSelectedAgent: vi.fn(),
    state: mockState,
  };
});

const { logWarn } = vi.hoisted(() => ({ logWarn: vi.fn() }));

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise event-handler integration across state and store modules. */
vi.mock('../lib/log', () => ({ logWarn }));

vi.mock('../lib/client', () => ({
  serverEvents: {
    on: serverEventsOn,
  },
}));

vi.mock('../lib/state', async () => {
  // SAFETY: The test installs the typed mock implementation before this statement.
  const actual = (await vi.importActual('../lib/state')) as MockedObject<typeof StateModule>;
  return {
    ...actual,
    clearStreamingState,
    markSessionSeen,
    removeMessagePart,
    removeMessage,
    removeResolvedQuestion,
    replaceMessages,
    state,
    setSessionCompacting: setSessionCompactingStore,
    setSessionFailed,
    setSessionUsageLimit,
    addPermission,
    getPermissionModeForSession,
    setSelectedAgent,
    removePermission,
    setState,
    startLoading,
    stopLoading,
    upsertQuestion,
  };
});

vi.mock('../lib/stores/session-store', async () => {
  const actual = await vi.importActual('../lib/stores/session-store');
  // SAFETY: The fixture provides the complete domain shape read by this statement.
  return {
    ...(actual as object),
    sessionStore: {
      ...(actual as { sessionStore: object }).sessionStore,
      clearStreamingState,
      finishMessageStreaming,
      markSessionSeen,
      markSessionResponseCompleted,
      markSessionResponseInterrupted,
      removeMessage,
      removeMessagePart,
      replaceMessages,
      setSessionCompacting: setSessionCompactingStore,
      setSessionFailed,
      setSessionUsageLimit,
      upsertMessageInfo,
      upsertPart,
      applyMessagePartDelta,
    },
  };
});

vi.mock('../lib/stores/ui-store', async () => {
  const actual = await vi.importActual('../lib/stores/ui-store');
  // SAFETY: The fixture provides the complete domain shape read by this statement.
  return {
    ...(actual as object),
    uiStore: {
      ...(actual as { uiStore: object }).uiStore,
      markLoadingActivity,
      loadingStartedAt,
      startLoading,
      stopLoading,
    },
  };
});

import {
  registerSessionEventHandlers,
  SessionEventHandlerOperations,
} from './session/session-event-handlers';
import { setShowSessionPicker } from '../lib/state';

type EventData = {
  type?: string;
  properties?: EventProperties;
  seq?: number;
  sequenceOnly?: true;
  sequenceStart?: number;
};

type EventProperties = NonNullable<ServerEvent['properties']>;

function installHandlers() {
  const handlers = new Map<string, (data: EventData) => void>();
  serverEventsOn.mockReset();
  serverEventsOn.mockImplementation((event, handler) => {
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    handlers.set(event as string, handler as (data: EventData) => void);
    return () => {
      // SAFETY: The fixture provides the string fields read by this statement.
      handlers.delete(event as string);
    };
  });
  return handlers;
}

function emitServerEvent(
  handlers: Map<string, (data: EventData) => void>,
  eventName: string,
  data: Omit<EventData, 'type'>
) {
  const event = { ...data, type: eventName };
  handlers.get('*')?.(event);
  handlers.get(eventName)?.(event);
}

function createDefaultDeps(
  overrides: Partial<Parameters<typeof registerSessionEventHandlers>[0]> = {}
): Parameters<typeof registerSessionEventHandlers>[0] {
  const statuses: Record<string, SessionStatus> = {};
  const { setSessionStatusEntry: setSessionStatusOverride, ...rest } = overrides;
  const setSessionStatusEntry = vi.fn((sessionId: string, status: SessionStatus) => {
    statuses[sessionId] = status;
    setSessionStatusOverride?.(sessionId, status);
  });
  return {
    getActiveSessionId: () => null,
    getSessionStatus: (sessionId) => statuses[sessionId],
    isSessionTreeStatusWorking: (sessionId) =>
      Object.entries(statuses).some(
        ([candidateSessionId, status]) =>
          (candidateSessionId === sessionId ||
            overrides.isSessionInActiveTree?.(candidateSessionId) === true) &&
          (status.type === 'busy' || status.type === 'retry')
      ),
    getMessages: () => [],
    handoffTodosToMessages: vi.fn().mockReturnValue(true),
    upsertSession: vi.fn(),
    setSessionCompacting: vi.fn(),
    removeDeletedSessionTree: vi.fn(),
    shouldIgnorePendingAbortStatus: () => false,
    hasPendingAbort: () => false,
    markPendingAbort: vi.fn(),
    clearPendingAbort: vi.fn(),
    setSessionStatusEntry,
    clearUsageLimitOnResumedProgress: vi.fn(),
    updateUsageLimitState: vi.fn(),
    syncSession: vi.fn().mockResolvedValue(undefined),
    shouldResyncSessionAfterIdle: () => false,
    syncSessionMessages: vi.fn().mockResolvedValue(undefined),
    recheckSessionStatus: vi.fn().mockResolvedValue(undefined),
    applyUsageLimitNotice: vi.fn(),
    syncTodosFromMessages: vi.fn(),
    shouldAutoApprovePermissions: () => false,
    respondPermission: vi.fn().mockResolvedValue(undefined),
    setDiffs: vi.fn(),
    abortRemoteSession: vi.fn().mockResolvedValue(true),
    logError: vi.fn(),
    providerRetries: createProviderRetries(() => (rest.getMessages?.() ?? []).at(-1)?.info.id),
    ...rest,
  };
}

function failProvider(handlers: ReturnType<typeof installHandlers>) {
  handlers.get('session.error')?.({
    properties: {
      sessionID: 'session-1',
      error: { name: 'APIError', data: { message: 'Not Found', statusCode: 404 } },
    },
  });
}

/** What the host answers for one chat. The real budget has its own tests. */
function createProviderRetries(latestMessageID: () => string | undefined) {
  const failure = () => latestMessageID() ?? 'unloaded';
  let retry = { failed: '', attempt: 0, at: 0, claimed: false };
  return {
    reserve: vi.fn(async (_sessionId: string, unsent?: string): Promise<RetryReservation> => {
      if (unsent || retry.failed !== failure()) {
        if (retry.attempt >= 3) return { state: 'exhausted' };
        const attempt = retry.attempt + 1;
        const at = Date.now() + 5_000 * 2 ** (attempt - 1);
        retry = { failed: failure(), attempt, at, claimed: false };
      }
      if (retry.claimed) return { state: 'claimed' };
      return {
        state: 'scheduled',
        messageId: retry.failed,
        attempt: retry.attempt,
        at: retry.at,
      };
    }),
    claim: vi.fn(async () => {
      if (retry.claimed) return false;
      retry.claimed = true;
      return true;
    }),
  };
}

function createAssistantEntry(
  overrides: Partial<AssistantMessage> = {}
): MessageEntry<AssistantMessage> {
  return {
    info: {
      id: 'assistant-1',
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
      ...overrides,
    },
    parts: [],
  };
}

function createUserEntry(overrides: Partial<UserMessage> = {}): MessageEntry<UserMessage> {
  return {
    info: {
      id: 'user-1',
      sessionID: 'session-1',
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'openai', modelID: 'gpt-4o' },
      ...overrides,
    },
    parts: [],
  };
}

function createCompletedAssistantEntry(
  created: number,
  completed: number
): MessageEntry<AssistantMessage> {
  return createAssistantEntry({ time: { created, completed } });
}

/** First backoff of the missing-part and dirty-gap recovery retries in the handler. */
const FIRST_RECOVERY_RETRY_MS = 100;

describe('registerSessionEventHandlers', () => {
  afterEach(() => vi.useRealTimers());

  it.each(['steer', 'queue'] as const)(
    'reconciles idle with trailing pending %s even after native todo handoff',
    (delivery) => {
      const handlers = installHandlers();
      flushSolid();
      const assistant = createAssistantEntry();
      const steering = createUserEntry({ id: 'steering-1', pendingDelivery: delivery });
      const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
      const cleanups = registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => [assistant, steering],
          shouldResyncSessionAfterIdle: () => true,
          syncSessionMessages,
        })
      );
      try {
        emitServerEvent(handlers, 'session.status', {
          properties: { sessionID: 'session-1', status: { type: 'idle' } },
        });
        expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
        expect(steering.info.pendingDelivery).toBe(delivery);
      } finally {
        for (const cleanup of cleanups) cleanup();
      }
    }
  );

  it('attaches interruption to the assistant behind pending input, not another session', () => {
    const handlers = installHandlers();
    flushSolid();
    const assistant = createAssistantEntry();
    const steering = createUserEntry({ id: 'steering-1', pendingDelivery: 'steer' });
    const child = createAssistantEntry({ id: 'child-assistant', sessionID: 'child-1' });
    const error: AssistantMessage['error'] = { name: 'MessageAbortedError', data: {} };
    upsertMessageInfo.mockClear();
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistant, steering, child],
      })
    );
    try {
      emitServerEvent(handlers, 'session.error', {
        properties: { sessionID: 'session-1', error },
      });
      expect(upsertMessageInfo).toHaveBeenCalledWith({ ...assistant.info, error });
      expect(markSessionResponseInterrupted).toHaveBeenCalledWith('session-1', undefined);
      expect(steering.info.pendingDelivery).toBe('steer');
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  it('records an unread interruption from a background assistant update', () => {
    const handlers = installHandlers();
    flushSolid();
    const assistant = createAssistantEntry({
      time: { created: 100, completed: 500 },
      error: { name: 'MessageAbortedError', data: {} },
    });
    markSessionResponseInterrupted.mockClear();
    markSessionResponseCompleted.mockClear();
    const cleanups = registerSessionEventHandlers(createDefaultDeps());
    try {
      emitServerEvent(handlers, 'message.updated', { properties: { info: assistant.info } });
      expect(markSessionResponseInterrupted).toHaveBeenCalledWith('session-1', 500);
      expect(markSessionResponseCompleted).not.toHaveBeenCalled();
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  it('judges auto-approve permissions without showing a prompt', async () => {
    addPermission.mockClear();
    const handlers = installHandlers();
    flushSolid();
    const judgePermission = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        shouldAutoJudgePermissions: () => true,
        judgePermission,
      })
    );

    const payload = {
      id: 'perm-auto',
      sessionID: 'session-1',
      permission: 'bash',
      title: 'Run git status',
    };
    handlers.get('permission.asked')?.({ properties: payload });
    flushSolid();
    handlers.get('permission.updated')?.({ properties: payload });
    flushSolid();

    await waitFor(() => {
      expect(judgePermission).toHaveBeenCalledOnce();
      expect(judgePermission).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'perm-auto', sessionID: 'session-1', type: 'bash' })
      );
    });
    flushSolid();
    expect(addPermission).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'perm-auto' }));
  });

  it('never automates a recovered permission with incomplete details', async () => {
    addPermission.mockClear();
    const handlers = installHandlers();
    flushSolid();
    const judgePermission = vi.fn().mockResolvedValue(undefined);
    const respondPermission = vi.fn().mockResolvedValue(undefined);
    registerSessionEventHandlers(
      createDefaultDeps({
        shouldAutoApprovePermissions: () => true,
        shouldAutoJudgePermissions: () => true,
        judgePermission,
        respondPermission,
      })
    );

    handlers.get('permission.asked')?.({
      properties: {
        id: 'perm-restored',
        sessionID: 'session-1',
        permission: 'bash',
        title: 'Run truncated command',
        recoveredIncomplete: true,
      },
    });
    flushSolid();

    expect(addPermission).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'perm-restored', recoveredIncomplete: true })
    );
    expect(judgePermission).not.toHaveBeenCalled();
    expect(respondPermission).not.toHaveBeenCalled();
  });

  it('ignores a stale sequenced session deletion until canonical repair', () => {
    const handlers = installHandlers();
    flushSolid();
    const removeDeletedSessionTree = vi.fn();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    registerSessionEventHandlers(createDefaultDeps({ removeDeletedSessionTree, syncSession }));
    emitServerEvent(handlers, 'session.updated', {
      seq: 10,
      properties: { info: { id: 'session-1', title: 'Current' } },
    });

    emitServerEvent(handlers, 'session.deleted', {
      seq: 9,
      properties: { info: { id: 'session-1' } },
    });

    expect(removeDeletedSessionTree).not.toHaveBeenCalled();
    expect(syncSession).toHaveBeenCalledWith('session-1', expect.any(Object));
  });

  it('removes a gapped session deletion when canonical recovery reports it missing', async () => {
    const handlers = installHandlers();
    flushSolid();
    const removeDeletedSessionTree = vi.fn();
    const syncSession = vi.fn().mockRejectedValue(new Error('404 Session not found'));
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({ removeDeletedSessionTree, syncSession })
    );

    try {
      emitServerEvent(handlers, 'session.updated', {
        seq: 1,
        properties: { info: { id: 'session-1', title: 'Current' } },
      });
      emitServerEvent(handlers, 'session.deleted', {
        seq: 3,
        properties: { info: { id: 'session-1' } },
      });
      await waitFor(() => expect(syncSession).toHaveBeenCalledOnce());
      flushSolid();

      await waitFor(() => expect(removeDeletedSessionTree).toHaveBeenCalledWith('session-1'));
      flushSolid();
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  it('ignores a delayed not-found recovery after a newer gap supersedes it', async () => {
    const handlers = installHandlers();
    flushSolid();
    const removeDeletedSessionTree = vi.fn();
    let rejectRecovery!: (error: Error) => void;
    const recovery = new Promise<void>((_resolve, reject) => {
      rejectRecovery = reject;
    });
    const syncSession = vi
      .fn()
      .mockImplementationOnce(() => recovery)
      .mockResolvedValue(undefined);
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({ removeDeletedSessionTree, syncSession })
    );

    try {
      emitServerEvent(handlers, 'session.updated', {
        seq: 1,
        properties: { info: { id: 'session-1', title: 'Original' } },
      });
      emitServerEvent(handlers, 'session.deleted', {
        seq: 3,
        properties: { info: { id: 'session-1' } },
      });
      await waitFor(() => expect(syncSession).toHaveBeenCalledOnce());
      flushSolid();

      emitServerEvent(handlers, 'session.updated', {
        seq: 5,
        properties: { info: { id: 'session-1', title: 'Newer' } },
      });

      rejectRecovery(new Error('404 Session not found'));
      flushSolid();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSolid();

      expect(removeDeletedSessionTree).not.toHaveBeenCalled();
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  it.each(['todowrite', 'question'])(
    'directly allows %s without broadening Default',
    async (type) => {
      addPermission.mockClear();
      const handlers = installHandlers();
      flushSolid();
      const respondPermission = vi.fn().mockResolvedValue(undefined);

      registerSessionEventHandlers(createDefaultDeps({ respondPermission }));
      handlers.get('permission.asked')?.({
        properties: {
          id: `perm-${type}`,
          sessionID: 'session-1',
          permission: type,
          title: type,
        },
      });
      flushSolid();

      await waitFor(() => {
        expect(respondPermission).toHaveBeenCalledWith('session-1', `perm-${type}`, 'once', {
          rethrow: true,
        });
      });
      flushSolid();
      expect(addPermission).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: `perm-${type}` })
      );
    }
  );

  it('shows auto-approve permissions when judging fails', async () => {
    addPermission.mockClear();
    const handlers = installHandlers();
    flushSolid();
    const judgePermission = vi.fn().mockRejectedValue(new Error('judge failed'));

    registerSessionEventHandlers(
      createDefaultDeps({
        shouldAutoJudgePermissions: () => true,
        judgePermission,
      })
    );

    handlers.get('permission.asked')?.({
      properties: {
        id: 'perm-auto-failed',
        sessionID: 'session-1',
        permission: 'bash',
        title: 'Run git status',
      },
    });
    flushSolid();

    await waitFor(() => {
      expect(addPermission).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'perm-auto-failed', sessionID: 'session-1' })
      );
    });
    flushSolid();
  });

  it('keeps full-access permission prompts hidden when auto-approval races or fails', async () => {
    vi.useFakeTimers();
    const handlers = installHandlers();

    const respondPermission = vi
      .fn()
      .mockRejectedValue(new Error('Permission backend unavailable'));

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      setSessionStatusEntry: vi.fn(),
      shouldAutoApprovePermissions: () => true,
      respondPermission,
    });

    handlers.get('permission.asked')?.({
      properties: {
        id: 'perm-1',
        sessionID: 'session-1',
        permission: 'bash',
        title: 'Run Bash command',
      },
    });
    flushSolid();

    await vi.advanceTimersByTimeAsync(0);
    expect(respondPermission).toHaveBeenCalledWith('session-1', 'perm-1', 'once', {
      rethrow: true,
    });
    // Run past several animation frames so a deferred reveal would have happened.
    await vi.advanceTimersByTimeAsync(50);
    flushSolid();
    expect(addPermission).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'perm-1' }));
  });

  it('hands a failed full-access reply to bounded recovery while full access remains', async () => {
    vi.useFakeTimers();
    const handlers = installHandlers();
    const error = new Error('Permission backend unavailable');
    const fullAccessReplyFailed = vi.fn();

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      setSessionStatusEntry: vi.fn(),
      shouldAutoApprovePermissions: () => true,
      respondPermission: vi.fn().mockRejectedValue(error),
      fullAccessReplyFailed,
    });

    handlers.get('permission.asked')?.({
      properties: { id: 'perm-1', sessionID: 'session-1', permission: 'bash', title: 'Run' },
    });
    flushSolid();

    await vi.advanceTimersByTimeAsync(0);
    expect(fullAccessReplyFailed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'perm-1', sessionID: 'session-1' }),
      error
    );
    // Recovery owns the request: no prompt flashes on a later frame before its first retry.
    await vi.advanceTimersByTimeAsync(50);
    flushSolid();
    expect(addPermission).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'perm-1' }));
  });

  it('restores the permission prompt when auto-approval fails after leaving full access', async () => {
    const handlers = installHandlers();

    let fullAccess = true;
    const respondPermission = vi.fn().mockImplementation(async () => {
      fullAccess = false;
      throw new Error('Permission backend unavailable');
    });

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      setSessionStatusEntry: vi.fn(),
      shouldAutoApprovePermissions: () => fullAccess,
      respondPermission,
    });

    handlers.get('permission.asked')?.({
      properties: {
        id: 'perm-1',
        sessionID: 'session-1',
        permission: 'bash',
        title: 'Run Bash command',
      },
    });
    flushSolid();

    await waitFor(() => {
      expect(addPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'perm-1',
          sessionID: 'session-1',
          title: 'Run Bash command',
        })
      );
    });
    flushSolid();
  });

  it('removes permissions when a reply only includes id', () => {
    const handlers = installHandlers();

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      setSessionStatusEntry: vi.fn(),
    });

    handlers.get('permission.replied')?.({
      properties: {
        id: 'perm-1',
        sessionID: 'session-1',
      },
    });
    flushSolid();

    expect(removePermission).toHaveBeenCalledWith('perm-1');
  });

  it('handles v2 permission ask and reply events', () => {
    addPermission.mockClear();
    removePermission.mockClear();
    const handlers = installHandlers();
    flushSolid();

    registerSessionEventHandlers(createDefaultDeps());

    handlers.get('permission.v2.asked')?.({
      properties: {
        id: 'perm-v2',
        sessionID: 'session-1',
        action: 'edit',
        resources: ['src/app.ts'],
        source: { type: 'tool', messageID: 'msg-1', callID: 'call-1' },
      },
    });
    flushSolid();
    handlers.get('permission.v2.replied')?.({
      properties: {
        sessionID: 'session-1',
        requestID: 'perm-v2',
        reply: 'once',
      },
    });
    flushSolid();

    expect(addPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'perm-v2',
        sessionID: 'session-1',
        type: 'edit',
        pattern: ['src/app.ts'],
        messageID: 'msg-1',
        callID: 'call-1',
      })
    );
    expect(removePermission).toHaveBeenCalledWith('perm-v2', { rejected: false });
  });

  it('handles v2 question ask and completion events', () => {
    upsertQuestion.mockClear();
    removeResolvedQuestion.mockClear();
    const handlers = installHandlers();
    flushSolid();

    registerSessionEventHandlers(createDefaultDeps());

    const question = {
      id: 'question-v2',
      sessionID: 'session-1',
      questions: [
        {
          question: 'Choose one',
          header: 'Choice',
          options: [{ label: 'Yes', description: 'Proceed' }],
        },
      ],
    };
    handlers.get('question.v2.asked')?.({ properties: question });
    flushSolid();
    handlers.get('question.v2.replied')?.({
      properties: { sessionID: 'session-1', requestID: 'question-v2', answers: [] },
    });
    flushSolid();
    handlers.get('question.v2.rejected')?.({
      properties: { sessionID: 'session-1', requestID: 'question-v3' },
    });
    flushSolid();

    expect(upsertQuestion).toHaveBeenCalledWith(question);
    expect(removeResolvedQuestion).toHaveBeenNthCalledWith(1, 'question-v2');
    expect(removeResolvedQuestion).toHaveBeenNthCalledWith(2, 'question-v3');
  });

  it('syncs pending permissions after shell progress events in case permission events were missed', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncPendingPermissions = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        syncPendingPermissions,
      })
    );

    handlers.get('session.next.shell.started')?.({
      properties: { sessionID: 'session-1' },
    });
    flushSolid();

    expect(syncPendingPermissions).toHaveBeenCalledTimes(1);
  });

  it('reconciles server state after the event stream reconnects', async () => {
    const handlers = installHandlers();
    flushSolid();
    const reconcileServerState = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const expectMissedTranscript = vi.fn();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        reconcileServerState,
        syncSessionMessages,
        expectMissedTranscript,
      })
    );

    handlers.get('server.connected')?.({});
    flushSolid();
    handlers.get('server.connected')?.({});
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(reconcileServerState).toHaveBeenCalledTimes(1);
    expect(syncSessionMessages).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(expectMissedTranscript.mock.calls).toEqual([['session-1']]);
    expect(expectMissedTranscript.mock.invocationCallOrder[0]).toBeLessThan(
      syncSessionMessages.mock.invocationCallOrder[0]!
    );
  });

  it('marks session.error events failed and stops active loading', () => {
    const handlers = installHandlers();
    flushSolid();
    const deps = createDefaultDeps({ getActiveSessionId: () => 'session-1' });

    setSessionFailed.mockClear();
    setSessionUsageLimit.mockClear();
    stopLoading.mockClear();
    registerSessionEventHandlers(deps);

    handlers.get('session.error')?.({
      properties: {
        sessionID: 'session-1',
        error: { name: 'UnknownError', data: { message: 'Command failed' } },
      },
    });
    flushSolid();

    expect(deps.setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(deps.clearPendingAbort).toHaveBeenCalledWith('session-1');
    expect(setSessionFailed).toHaveBeenCalledWith('session-1', true);
    expect(setSessionUsageLimit).toHaveBeenCalledWith('session-1', null);
    expect(stopLoading).toHaveBeenCalledTimes(1);
    expect(deps.syncSession).toHaveBeenCalledWith('session-1');
    expect(deps.syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('waits and retries an interrupted turn after a transient connection failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    flushSolid();
    const handlers = installHandlers();
    flushSolid();
    const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
    const deps = createDefaultDeps({
      getActiveSessionId: () => 'session-1',
      continueInterruptedSession,
    });
    const cleanups = registerSessionEventHandlers(deps);

    try {
      handlers.get('session.error')?.({
        properties: {
          sessionID: 'session-1',
          error: {
            name: 'APIError',
            data: {
              message:
                'Cannot connect to API: Unable to connect. Is the computer able to access the url?',
              isRetryable: true,
            },
          },
        },
      });
      flushSolid();

      expect(deps.setSessionStatusEntry).toHaveBeenLastCalledWith('session-1', {
        type: 'retry',
        attempt: 1,
        message:
          'Cannot connect to API: Unable to connect. Is the computer able to access the url?',
        next: 5_000,
      });
      expect(setSessionFailed).toHaveBeenCalledWith('session-1', true);
      expect(continueInterruptedSession).not.toHaveBeenCalled();

      handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
      flushSolid();
      expect(deps.setSessionStatusEntry).not.toHaveBeenLastCalledWith('session-1', {
        type: 'idle',
      });

      await vi.advanceTimersByTimeAsync(5_000);
      flushSolid();
      expect(continueInterruptedSession).toHaveBeenCalledWith('session-1', {
        messageID: expect.stringMatching(/^msg_/),
      });
    } finally {
      for (const cleanup of cleanups) cleanup();
      vi.useRealTimers();
    }
  });

  it('retries a failed turn whose idle status Solid has not applied yet', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const handlers = installHandlers();
    const [status, setStatus] = createSignal<SessionStatus>({ type: 'busy' });
    const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
    const deps = createDefaultDeps({
      continueInterruptedSession,
      getSessionStatus: () => status(),
      setSessionStatusEntry: (_sessionId, next) => setStatus(next),
    });
    flushSolid();
    const cleanups = registerSessionEventHandlers(deps);
    try {
      failProvider(handlers);
      flushSolid();
      expect(status()).toMatchObject({ type: 'retry', attempt: 1, next: 5_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(continueInterruptedSession).toHaveBeenCalledOnce();
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it.each([
    ['retries when the failed reply loads after its error', 'msg_failed', 1],
    ['does not retry when the chat went on during the wait', 'msg_newer', 0],
  ])('%s', async (_name, loadedID, retries) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const handlers = installHandlers();
    flushSolid();
    let messages: MessageEntry[] = [createUserEntry()];
    const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
    const deps = createDefaultDeps({
      getActiveSessionId: () => 'session-1',
      getMessages: () => messages,
      continueInterruptedSession,
      providerRetries: createProviderRetries(() => 'msg_failed'),
    });
    const cleanups = registerSessionEventHandlers(deps);
    try {
      failProvider(handlers);
      await vi.advanceTimersByTimeAsync(0);
      messages = [createUserEntry(), createAssistantEntry({ id: loadedID })];
      await vi.advanceTimersByTimeAsync(5_000);
      flushSolid();
      expect(continueInterruptedSession).toHaveBeenCalledTimes(retries);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it('waits as long as the host says and stops when no attempt is left', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const handlers = installHandlers();
    flushSolid();
    let messages: MessageEntry[] = [createAssistantEntry()];
    const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
    const deps = createDefaultDeps({
      getActiveSessionId: () => 'session-1',
      getMessages: () => messages,
      continueInterruptedSession,
    });
    const cleanups = registerSessionEventHandlers(deps);
    const fail = async () => {
      failProvider(handlers);
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
    };
    try {
      for (const [index, delay] of [5_000, 10_000, 20_000].entries()) {
        await fail();
        expect(deps.getSessionStatus('session-1')).toMatchObject({
          type: 'retry',
          attempt: index + 1,
          next: Date.now() + delay,
        });
        await vi.advanceTimersByTimeAsync(delay - 1);
        // Duplicate error notifications must not postpone the retry or consume its budget.
        await fail();
        expect(continueInterruptedSession).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(1);
        flushSolid();
        expect(continueInterruptedSession).toHaveBeenCalledTimes(index + 1);
        messages = [createAssistantEntry({ id: `attempt-${index}` })];
        deps.setSessionStatusEntry('session-1', { type: 'idle' });
      }
      await fail();
      expect(deps.getSessionStatus('session-1')).toEqual({ type: 'idle' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(continueInterruptedSession).toHaveBeenCalledTimes(3);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it.each([
    ['another view continues the chat', { state: 'claimed' }, true],
    ['the chat was stopped in another app', { state: 'stopped' }, true],
    [
      'another view was faster',
      { state: 'scheduled', messageId: 'msg_failed', attempt: 1, at: 0 },
      false,
    ],
  ] as const)('does not retry when %s', async (_reason, reservation, claimed) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const handlers = installHandlers();
    flushSolid();
    const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
    const deps = createDefaultDeps({
      continueInterruptedSession,
      providerRetries: { reserve: async () => reservation, claim: async () => claimed },
    });
    const cleanups = registerSessionEventHandlers(deps);
    try {
      failProvider(handlers);
      await vi.advanceTimersByTimeAsync(60_000);
      flushSolid();
      expect(continueInterruptedSession).not.toHaveBeenCalled();
      expect(deps.getSessionStatus('session-1')).toEqual({ type: 'idle' });
      expect(deps.logError).not.toHaveBeenCalled();
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it.each([
    ['a new prompt', 'user', 'msg_new', 1],
    ['a queued prompt that a person resumed', 'user', 'msg_newVrAuto', 1],
    ['the result of a background command', 'synthetic', 'msg_new', 0],
  ] as const)(
    'after a Stop on v2, %s decides about retries',
    async (_name, type, messageID, retries) => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const handlers = installHandlers();
      flushSolid();
      const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
      const deps = createDefaultDeps({ continueInterruptedSession });
      const cleanups = registerSessionEventHandlers(deps);
      try {
        handlers.get('session.error')?.({
          type: 'session.error',
          properties: { sessionID: 'session-1', error: { name: 'MessageAbortedError', data: {} } },
        });
        handlers.get('session.next.prompt.admitted')?.({
          type: 'session.next.prompt.admitted',
          properties: { sessionID: 'session-1', messageID, item: { type } },
        });
        // The interrupted turn can report its end after the new prompt.
        handlers.get('session.error')?.({
          type: 'session.error',
          properties: { sessionID: 'session-1', error: { name: 'MessageAbortedError', data: {} } },
        });
        flushSolid();
        failProvider(handlers);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(continueInterruptedSession).toHaveBeenCalledTimes(retries);
      } finally {
        cleanups.forEach((cleanup) => cleanup());
        vi.useRealTimers();
      }
    }
  );

  it('does not retry when the host cannot be asked', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const handlers = installHandlers();
    flushSolid();
    const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
    const deps = createDefaultDeps({
      continueInterruptedSession,
      providerRetries: {
        reserve: () => Promise.reject(new Error('Timed out')),
        claim: async () => true,
      },
    });
    const cleanups = registerSessionEventHandlers(deps);
    try {
      failProvider(handlers);
      await vi.advanceTimersByTimeAsync(60_000);
      flushSolid();
      expect(continueInterruptedSession).not.toHaveBeenCalled();
      expect(deps.getSessionStatus('session-1')).toEqual({ type: 'idle' });
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it.each(['abort', 'new request', 'server retry', 'ownership loss', 'dispose'])(
    'cancels a pending provider retry on %s',
    async (reason) => {
      vi.useFakeTimers();
      const handlers = installHandlers();
      flushSolid();
      const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
      let aborted = false;
      let owner = true;
      const deps = createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        continueInterruptedSession,
        hasPendingAbort: () => aborted,
        isPermissionAutomationOwner: () => owner,
      });
      const cleanups = registerSessionEventHandlers(deps);
      try {
        handlers.get('session.error')?.({
          properties: {
            sessionID: 'session-1',
            error: {
              name: 'APIError',
              data: { message: 'Not Found', statusCode: 404, isRetryable: true },
            },
          },
        });
        flushSolid();
        if (reason === 'abort') {
          aborted = true;
          handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
          flushSolid();
        } else if (reason === 'new request') {
          handlers.get('message.updated')?.({ properties: { info: createUserEntry().info } });
          flushSolid();
        } else if (reason === 'server retry') {
          handlers.get('session.status')?.({
            properties: {
              sessionID: 'session-1',
              status: {
                type: 'retry',
                attempt: 1,
                next: Date.now() + 60_000,
                message: 'Server retry',
              },
            },
          });
          flushSolid();
        } else if (reason === 'ownership loss') owner = false;
        else cleanups.forEach((cleanup) => cleanup());
        flushSolid();
        await vi.advanceTimersByTimeAsync(60_000);
        flushSolid();
        expect(continueInterruptedSession).not.toHaveBeenCalled();
      } finally {
        cleanups.forEach((cleanup) => cleanup());
        vi.useRealTimers();
      }
    }
  );

  it('keeps the retry budget across automatically submitted continuation messages', async () => {
    vi.useFakeTimers();
    const handlers = installHandlers();
    flushSolid();
    let messages: MessageEntry[] = [createAssistantEntry()];
    const continueInterruptedSession = vi.fn(
      async (_sessionId: string, options?: { messageID: string }) => {
        expect(options?.messageID).toBeTruthy();
        const user = createUserEntry({ id: options!.messageID });
        messages = [...messages, user];
        handlers.get('message.updated')?.({ properties: { info: user.info } });
      }
    );
    const deps = createDefaultDeps({ getMessages: () => messages, continueInterruptedSession });
    const cleanups = registerSessionEventHandlers(deps);
    try {
      for (const [index, delay] of [5_000, 10_000, 20_000].entries()) {
        handlers.get('session.error')?.({
          properties: {
            sessionID: 'session-1',
            error: {
              name: 'APIError',
              data: { message: 'Not Found', statusCode: 404, isRetryable: true },
            },
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        flushSolid();
        expect(deps.getSessionStatus('session-1')).toMatchObject({
          type: 'retry',
          attempt: index + 1,
        });
        await vi.advanceTimersByTimeAsync(delay);
        flushSolid();
        messages = [...messages, createAssistantEntry({ id: `attempt-${index}` })];
      }
      handlers.get('session.error')?.({
        properties: {
          sessionID: 'session-1',
          error: {
            name: 'APIError',
            data: { message: 'Not Found', statusCode: 404, isRetryable: true },
          },
        },
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(60_000);
      flushSolid();
      expect(continueInterruptedSession).toHaveBeenCalledTimes(3);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it('bounds failed retry submissions', async () => {
    vi.useFakeTimers();
    flushSolid();
    const handlers = installHandlers();
    flushSolid();
    const continueInterruptedSession = vi.fn().mockRejectedValue(new Error('Connection refused'));
    const deps = createDefaultDeps({
      getMessages: () => [createAssistantEntry()],
      continueInterruptedSession,
    });
    const cleanups = registerSessionEventHandlers(deps);
    try {
      handlers.get('session.error')?.({
        properties: {
          sessionID: 'session-1',
          error: {
            name: 'APIError',
            data: { message: 'Not Found', statusCode: 404, isRetryable: true },
          },
        },
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(120_000);
      flushSolid();
      expect(continueInterruptedSession).toHaveBeenCalledTimes(3);
      expect(deps.getSessionStatus('session-1')).toEqual({ type: 'idle' });
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it('does not automatically retry authentication failures', async () => {
    vi.useFakeTimers();
    const handlers = installHandlers();
    flushSolid();
    const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({ continueInterruptedSession })
    );
    try {
      handlers.get('session.error')?.({
        properties: {
          sessionID: 'session-1',
          error: {
            name: 'APIError',
            data: { message: 'Unauthorized', statusCode: 401, isRetryable: true },
          },
        },
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(120_000);
      flushSolid();
      expect(continueInterruptedSession).not.toHaveBeenCalled();
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it.each([
    ['marked retryable', { isRetryable: true }],
    ['reported as HTTP 404', { statusCode: 404 }],
  ])('does not automatically retry a safeguard refusal %s', async (_name, details) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const handlers = installHandlers();
    flushSolid();
    const continueInterruptedSession = vi.fn().mockResolvedValue(undefined);
    const deps = createDefaultDeps({ continueInterruptedSession });
    const cleanups = registerSessionEventHandlers(deps);
    const refuse = () =>
      handlers.get('session.error')?.({
        properties: {
          sessionID: 'session-1',
          error: {
            name: 'APIError',
            data: {
              message:
                "API Error: Opus 5.6's safeguards flagged this message (https://www.anthropic.com/legal/aup).",
              ...details,
            },
          },
        },
      });
    try {
      refuse();
      flushSolid();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(continueInterruptedSession).not.toHaveBeenCalled();
      expect(setSessionFailed).toHaveBeenLastCalledWith('session-1', true);

      // A refusal also ends a retry that an earlier connection failure scheduled.
      failProvider(handlers);
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(deps.getSessionStatus('session-1')).toMatchObject({ type: 'retry' });
      refuse();
      flushSolid();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(continueInterruptedSession).not.toHaveBeenCalled();
      expect(deps.getSessionStatus('session-1')).toEqual({ type: 'idle' });
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      vi.useRealTimers();
    }
  });

  it('shows session.error on a completed assistant before message resync finishes', () => {
    const handlers = installHandlers();
    flushSolid();
    const assistant = createCompletedAssistantEntry(1, 2);
    const syncSessionMessages = vi.fn(() => new Promise<void>(() => {}));
    const deps = createDefaultDeps({
      getActiveSessionId: () => 'session-1',
      getMessages: () => [assistant],
      syncSessionMessages,
    });
    const error = {
      name: 'APIError',
      data: { message: 'The API Key appears to be invalid or may have expired.' },
    };

    upsertMessageInfo.mockClear();
    finishMessageStreaming.mockClear();
    registerSessionEventHandlers(deps);

    handlers.get('session.error')?.({
      properties: { sessionID: 'session-1', error },
    });
    flushSolid();

    expect(upsertMessageInfo).toHaveBeenCalledWith({ ...assistant.info, error });
    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('reconciles inactive session.error events against persisted messages', () => {
    const handlers = installHandlers();
    flushSolid();
    const deps = createDefaultDeps({ getActiveSessionId: () => 'session-2' });

    registerSessionEventHandlers(deps);

    handlers.get('session.error')?.({
      properties: {
        sessionID: 'session-1',
        error: { name: 'UnknownError', data: { message: 'Command failed' } },
      },
    });
    flushSolid();

    expect(deps.syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('binds event handlers to shared state-backed dependencies', async () => {
    const handlers = installHandlers();

    getPermissionModeForSession.mockReturnValue('full');
    state.activeSessionId = 'session-1';
    state.messages = [];
    const respondPermission = vi.fn().mockResolvedValue(undefined);
    const handoffTodosToMessages = vi.fn().mockReturnValue(true);
    const syncTodosFromMessages = vi.fn();
    const setSessionStatusEntry = vi.fn();

    const operations = new SessionEventHandlerOperations({
      todoSyncOperations: {
        handoffTodosToMessages,
        syncTodosFromMessages,
      },
      sessionLifecycleOperations: {
        upsertSession: vi.fn(),
        removeDeletedSessionTree: vi.fn(),
      },
      sessionStatusOperations: {
        shouldIgnorePendingAbortStatus: () => false,
        hasPendingAbort: () => false,
        markPendingAbort: vi.fn(),
        clearPendingAbort: vi.fn(),
        setSessionStatusEntry,
        clearUsageLimitOnResumedProgress: vi.fn(),
        updateUsageLimitState: vi.fn(),
        applyUsageLimitNotice: vi.fn(),
      },
      sessionSyncOperations: {
        syncSession: vi.fn().mockResolvedValue(undefined),
        syncSessionMessages: vi.fn().mockResolvedValue(undefined),
      },
      sessionApprovalOperations: {
        respondPermission,
      },
      abortRemoteSession: vi.fn().mockResolvedValue(true),
      providerRetries: createProviderRetries(() => undefined),
      continueInterruptedSession: vi.fn().mockResolvedValue(undefined),
      logError: vi.fn(),
    });

    operations.registerSessionEventHandlers();

    handlers.get('permission.asked')?.({
      properties: {
        id: 'perm-2',
        sessionID: 'session-1',
        permission: 'edit',
        title: 'Edit file',
      },
    });
    flushSolid();
    handlers.get('session.status')?.({
      properties: {
        sessionID: 'session-1',
        status: { type: 'busy' },
      },
    });
    flushSolid();

    await waitFor(() => {
      expect(respondPermission).toHaveBeenCalledWith('session-1', 'perm-2', 'once', {
        rethrow: true,
      });
    });
    flushSolid();
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
  });

  it('resyncs active messages for partial message.updated payloads', () => {
    const handlers = installHandlers();

    const handoffTodosToMessages = vi.fn().mockReturnValue(true);
    const applyUsageLimitNotice = vi.fn();
    const clearUsageLimitOnResumedProgress = vi.fn();
    const updateUsageLimitState = vi.fn();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-1',
      handoffTodosToMessages,
      setSessionStatusEntry: vi.fn(),
      clearUsageLimitOnResumedProgress,
      updateUsageLimitState,
      syncSessionMessages,
      applyUsageLimitNotice,
    });

    upsertMessageInfo.mockClear();
    markLoadingActivity.mockClear();

    handlers.get('message.updated')?.({
      properties: {
        info: {
          sessionID: 'session-1',
          role: 'assistant',
          error: { name: 'rate_limit_exceeded', data: { message: '429 usage limit reached' } },
        },
      },
    });
    flushSolid();

    expect(handoffTodosToMessages).not.toHaveBeenCalled();
    expect(applyUsageLimitNotice).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        source: 'message',
        sessionID: 'session-1',
        message: '429 usage limit reached',
      })
    );
    expect(clearUsageLimitOnResumedProgress).not.toHaveBeenCalled();
    expect(upsertMessageInfo).not.toHaveBeenCalled();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('does not treat an aborted message update with retained limit text as a new limit', () => {
    const handlers = installHandlers();
    flushSolid();
    const applyUsageLimitNotice = vi.fn();
    const cleanups = registerSessionEventHandlers(createDefaultDeps({ applyUsageLimitNotice }));
    setSessionUsageLimit.mockClear();

    try {
      emitServerEvent(handlers, 'message.updated', {
        properties: {
          info: createAssistantEntry({
            error: {
              name: 'MessageAbortedError',
              data: { message: 'The usage limit has been reached' },
            },
          }).info,
        },
      });
      flushSolid();

      expect(applyUsageLimitNotice).not.toHaveBeenCalled();
      expect(setSessionUsageLimit).toHaveBeenCalledWith('session-1', null);
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  it('rejects malformed user message.updated payloads with parent ids', () => {
    const handlers = installHandlers();

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-1',
      setSessionStatusEntry: vi.fn(),
    });

    handlers.get('message.updated')?.({
      properties: {
        info: {
          id: 'user-1',
          sessionID: 'session-1',
          role: 'user',
          time: { created: 1 },
          agent: 'build',
          model: { providerID: 'openai', modelID: 'gpt-4o' },
          parentID: 'assistant-1',
        },
      },
    });
    flushSolid();

    expect(setState).not.toHaveBeenCalledWith('messages', expect.any(Function));
  });

  it('resyncs completed active assistant messages when local parts are missing', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [],
        syncSessionMessages,
      })
    );

    upsertMessageInfo.mockClear();

    handlers.get('message.updated')?.({
      properties: {
        info: createAssistantEntry({ time: { created: 1, completed: 2 } }).info,
      },
    });
    flushSolid();

    expect(upsertMessageInfo).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'assistant-1', sessionID: 'session-1' })
    );
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('finishes streaming for partial active assistant completion updates without marking idle', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    finishMessageStreaming.mockClear();
    upsertMessageInfo.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createAssistantEntry()],
        setSessionStatusEntry,
      })
    );

    handlers.get('message.updated')?.({
      properties: {
        info: {
          sessionID: 'session-1',
          role: 'assistant',
          time: { completed: 2 },
        },
      },
    });
    flushSolid();

    expect(upsertMessageInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'assistant-1',
        time: expect.objectContaining({ completed: 2 }),
      })
    );
    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
    expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('resyncs active messages for partial message.part.updated payloads', () => {
    const handlers = installHandlers();

    const syncTodosFromMessages = vi.fn();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-1',
      setSessionStatusEntry: vi.fn(),
      syncSessionMessages,
      syncTodosFromMessages,
    });

    handlers.get('message.part.updated')?.({
      properties: {
        part: {
          sessionID: 'session-1',
          type: 'tool',
        },
      },
    });
    flushSolid();

    expect(syncTodosFromMessages).not.toHaveBeenCalled();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('resyncs before applying complete part updates when the parent message is missing', async () => {
    const handlers = installHandlers();
    flushSolid();
    const assistantEntry = createAssistantEntry({ id: 'assistant-2' });
    let messages: MessageEntry[] = [createUserEntry({ id: 'user-2' })];
    const syncSessionMessages = vi.fn(async () => {
      messages = [...messages, assistantEntry];
    });

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => messages,
        syncSessionMessages,
      })
    );

    upsertPart.mockClear();

    handlers.get('message.part.updated')?.({
      properties: {
        part: {
          id: 'part-1',
          sessionID: 'session-1',
          messageID: 'assistant-2',
          type: 'text',
          text: 'No action taken.',
        },
      },
    });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(upsertPart).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(upsertPart).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'part-1', messageID: 'assistant-2' })
      );
    });
    flushSolid();
  });

  it('recovers a missing child message before applying its part update', async () => {
    const handlers = installHandlers();
    flushSolid();
    const childEntry = createAssistantEntry({ id: 'child-assistant', sessionID: 'child-1' });
    let messages: MessageEntry[] = [createUserEntry({ id: 'parent-user', sessionID: 'session-1' })];
    const syncSessionMessages = vi.fn(async (sessionId: string) => {
      expect(sessionId).toBe('child-1');
      messages = [...messages, childEntry];
    });

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        isSessionInActiveTree: (sessionId) => sessionId === 'session-1' || sessionId === 'child-1',
        getMessages: () => messages,
        syncSessionMessages,
      })
    );

    upsertPart.mockClear();
    handlers.get('message.part.updated')?.({
      properties: {
        part: {
          id: 'child-text',
          sessionID: 'child-1',
          messageID: 'child-assistant',
          type: 'text',
          text: 'Recovered child response',
        },
      },
    });
    flushSolid();

    await waitFor(() => {
      expect(upsertPart).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'child-text', sessionID: 'child-1' })
      );
    });
    flushSolid();
    expect(syncSessionMessages).toHaveBeenCalledWith('child-1');
  });

  it('ignores a child part recovered after cleanup without restarting loading or status checks', async () => {
    vi.useFakeTimers();
    const handlers = installHandlers();
    const part: Part = {
      id: 'child-text',
      sessionID: 'child-1',
      messageID: 'child-assistant',
      type: 'text',
      text: 'Recovered child response',
    };
    const messages: MessageEntry[] = [];
    const deps = createDefaultDeps({
      getActiveSessionId: () => 'session-1',
      isSessionInActiveTree: (id) => id === 'session-1' || id === 'child-1',
      getMessages: () => messages,
    });
    const cleanups = registerSessionEventHandlers(deps);
    upsertPart.mockClear();
    startLoading.mockClear();
    handlers.get('message.part.updated')?.({ properties: { part } });
    expect(deps.syncSessionMessages).toHaveBeenCalledWith('child-1');
    for (const cleanup of cleanups) cleanup();

    // The session can still be active when the old handler's sync promise resumes.
    messages.push({
      ...createAssistantEntry({ id: part.messageID, sessionID: part.sessionID }),
      parts: [part],
    });
    await vi.runAllTimersAsync();
    expect(deps.recheckSessionStatus).not.toHaveBeenCalled();
    expect(upsertPart).not.toHaveBeenCalled();
    expect(startLoading).not.toHaveBeenCalled();
  });

  it('uses tool execution event timestamps when applying completed tool parts', () => {
    const handlers = installHandlers();
    flushSolid();
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
      })
    );

    upsertPart.mockClear();

    handlers.get('session.next.shell.started')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', timestamp: 1_000 },
    });
    flushSolid();
    handlers.get('session.next.shell.ended')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', timestamp: 12_380 },
    });
    flushSolid();
    handlers.get('message.part.updated')?.({
      properties: {
        part: {
          id: 'tool-1',
          sessionID: 'session-1',
          messageID: 'assistant-1',
          type: 'tool',
          callID: 'call-1',
          tool: 'bash',
          state: {
            status: 'completed',
            input: { command: 'rtk npm run test' },
            output: '> vitest run\nDuration 11.38s\n',
            title: 'Runs Vitest unit test suite',
            metadata: {},
            time: { start: 10_000, end: 10_005 },
          },
        },
      },
    });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'tool-1',
        state: expect.objectContaining({ time: { start: 1_000, end: 12_380 } }),
      })
    );
  });

  it('updates existing completed tool parts when execution end events arrive later', () => {
    const handlers = installHandlers();
    flushSolid();
    const toolPart: Part = {
      id: 'tool-1',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'bash',
      state: {
        status: 'completed',
        input: { command: 'rtk npm run test' },
        output: '> vitest run\nDuration 11.38s\n',
        title: 'Runs Vitest unit test suite',
        metadata: {},
        time: { start: 10_000, end: 10_005 },
      },
    };
    const assistantEntry = createAssistantEntry();
    assistantEntry.parts = [toolPart];

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
      })
    );

    upsertPart.mockClear();

    handlers.get('session.next.shell.started')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', timestamp: 1_000 },
    });
    flushSolid();
    handlers.get('session.next.shell.ended')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', timestamp: 12_380 },
    });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'tool-1',
        state: expect.objectContaining({ time: { start: 1_000, end: 12_380 } }),
      })
    );
  });

  it('does not reuse a settled execution end timestamp when a call ID starts again', () => {
    const handlers = installHandlers();
    flushSolid();
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
      })
    );

    handlers.get('session.next.shell.started')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', timestamp: 1_000 },
    });
    flushSolid();
    handlers.get('session.next.shell.ended')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', timestamp: 2_000 },
    });
    flushSolid();
    handlers.get('session.next.shell.started')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', timestamp: 3_000 },
    });
    flushSolid();
    upsertPart.mockClear();
    handlers.get('message.part.updated')?.({
      properties: {
        part: {
          id: 'tool-reused',
          sessionID: 'session-1',
          messageID: 'assistant-1',
          type: 'tool',
          callID: 'call-1',
          tool: 'bash',
          state: {
            status: 'completed',
            input: {},
            output: '',
            title: 'Reused call',
            metadata: {},
            time: { start: 30_000, end: 30_001 },
          },
        },
      },
    });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'tool-reused',
        state: expect.objectContaining({ time: { start: 30_000, end: 30_001 } }),
      })
    );
  });

  it('applies child-session message updates when they belong to the active session tree', () => {
    const handlers = installHandlers();

    const handoffTodosToMessages = vi.fn().mockReturnValue(true);

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-parent',
      isSessionInActiveTree: (sessionId) =>
        sessionId === 'session-parent' || sessionId === 'session-child',
      handoffTodosToMessages,
      setSessionStatusEntry: vi.fn(),
    });

    setState.mockClear();

    handlers.get('message.updated')?.({
      properties: {
        info: {
          id: 'assistant-child-1',
          sessionID: 'session-child',
          role: 'assistant',
          parentID: 'assistant-parent-1',
          modelID: 'glm-5.1',
          providerID: 'z-ai',
          mode: 'subagent',
          path: { cwd: '/repo', root: '/repo' },
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          time: { created: 1, completed: 2 },
        },
      },
    });
    flushSolid();

    expect(markLoadingActivity).toHaveBeenCalled();
    expect(upsertMessageInfo).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'assistant-child-1', sessionID: 'session-child' })
    );
    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-child-1');
    expect(handoffTodosToMessages).toHaveBeenCalledTimes(1);
  });

  it('resyncs a child transcript when that child becomes idle under the active parent', async () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        isSessionInActiveTree: (sessionId) =>
          sessionId === 'session-parent' || sessionId === 'session-child',
        shouldResyncSessionAfterIdle: () => true,
        syncSessionMessages,
      })
    );

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-child' } });
    flushSolid();

    await waitFor(() => expect(syncSessionMessages).toHaveBeenCalledWith('session-child'));
    flushSolid();
  });

  it('acknowledges the completed reply in the open chat before an idle event or refetch', () => {
    const handlers = installHandlers();
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
      })
    );
    markSessionSeen.mockClear();
    try {
      const info = createCompletedAssistantEntry(100, 200).info;
      emitServerEvent(handlers, 'message.updated', { properties: { info } });
      expect(markSessionSeen).toHaveBeenCalledWith('session-1', 200);
      markSessionSeen.mockClear();
      emitServerEvent(handlers, 'message.updated', {
        properties: { info: { ...info, finish: 'tool-calls' } },
      });
      expect(markSessionSeen).not.toHaveBeenCalled();
      setShowSessionPicker(true);
      flushSolid();
      emitServerEvent(handlers, 'message.updated', { properties: { info } });
      expect(markSessionSeen).not.toHaveBeenCalled();
    } finally {
      setShowSessionPicker(false);
      for (const cleanup of cleanups) cleanup();
      flushSolid();
    }
  });

  it('keeps completed inactive assistant messages running until session idle', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const handoffTodosToMessages = vi.fn().mockReturnValue(true);

    stopLoading.mockClear();
    markSessionResponseCompleted.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-2',
        setSessionStatusEntry,
        handoffTodosToMessages,
      })
    );

    handlers.get('message.updated')?.({
      properties: {
        info: {
          ...createAssistantEntry({ time: { created: 1, completed: 2 } }).info,
          sessionID: 'session-1',
        },
      },
    });
    flushSolid();

    expect(setSessionStatusEntry).not.toHaveBeenCalled();
    expect(markSessionResponseCompleted).toHaveBeenCalledWith('session-1', 2);
    expect(handoffTodosToMessages).not.toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('keeps partial inactive assistant completion updates running until session idle', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    stopLoading.mockClear();
    markSessionResponseCompleted.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-2',
        setSessionStatusEntry,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();
    handlers.get('message.updated')?.({
      properties: {
        info: {
          sessionID: 'session-1',
          role: 'assistant',
          time: { completed: 2 },
        },
      },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenLastCalledWith('session-1', { type: 'busy' });
    expect(markSessionResponseCompleted).toHaveBeenCalledWith('session-1', 2);
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('merges partial session title updates and partial completion updates for inactive sessions', () => {
    const handlers = installHandlers();
    flushSolid();
    const upsertSession = vi.fn();
    const setSessionStatusEntry = vi.fn();

    state.sessions = [
      {
        id: 'session-1',
        projectID: 'project-1',
        directory: '/repo',
        title: 'New Chat',
        version: '1',
        time: { created: 1, updated: 1 },
      },
      {
        id: 'session-2',
        projectID: 'project-1',
        directory: '/repo',
        title: 'Active Chat',
        version: '1',
        time: { created: 2, updated: 2 },
      },
    ];
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-2',
        upsertSession,
        setSessionStatusEntry,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();
    handlers.get('session.updated')?.({
      properties: {
        info: {
          id: 'session-1',
          title: 'Test message in Chat A',
          time: { updated: 3 },
        },
      },
    });
    flushSolid();
    handlers.get('message.updated')?.({
      properties: {
        info: {
          sessionID: 'session-1',
          role: 'assistant',
          time: { completed: 4 },
        },
      },
    });
    flushSolid();

    expect(upsertSession).toHaveBeenCalledWith({
      id: 'session-1',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Test message in Chat A',
      version: '1',
      time: { created: 1, updated: 3 },
    });
    expect(setSessionStatusEntry).toHaveBeenLastCalledWith('session-1', { type: 'busy' });
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it.each(['session.archived', 'session.unarchived'] as const)(
    'refreshes full session state without transcript work for %s',
    async (type) => {
      const handlers = installHandlers();
      flushSolid();
      const syncSession = vi.fn().mockResolvedValue(undefined);
      const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
      const setSessionStatusEntry = vi.fn();
      registerSessionEventHandlers(
        createDefaultDeps({ syncSession, syncSessionMessages, setSessionStatusEntry })
      );
      handlers.get(type)?.({ properties: { sessionID: 'session-1' } });
      flushSolid();
      expect(syncSession).toHaveBeenCalledWith('session-1', { shouldApply: expect.any(Function) });
      expect(syncSessionMessages).not.toHaveBeenCalled();
      expect(setSessionStatusEntry).not.toHaveBeenCalled();
    }
  );

  it('does not apply an older archive snapshot after restore, deletion, or disposal', () => {
    const handlers = installHandlers();
    flushSolid();
    const guards: Array<() => boolean> = [];
    const syncSession = vi.fn((_id: string, options?: { shouldApply(): boolean }) => {
      guards.push(options!.shouldApply);
      return new Promise<void>(() => {});
    });
    const dispose = registerSessionEventHandlers(createDefaultDeps({ syncSession }));
    handlers.get('session.archived')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();
    expect(guards[0]!()).toBe(true);
    handlers.get('session.unarchived')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();
    expect(guards[0]!()).toBe(false);
    expect(guards[1]!()).toBe(true);
    handlers.get('session.deleted')?.({
      properties: { sessionID: 'session-1', info: { id: 'session-1' } },
    });
    flushSolid();
    expect(guards[1]!()).toBe(false);
    handlers.get('session.unarchived')?.({ properties: { sessionID: 'session-2' } });
    flushSolid();
    dispose.forEach((cleanup) => cleanup());
    expect(guards[2]!()).toBe(false);
  });

  it('logs a failed archive refresh without changing session status', async () => {
    const handlers = installHandlers();
    flushSolid();
    const failure = new Error('network failed');
    const syncSession = vi.fn().mockRejectedValue(failure);
    const logError = vi.fn();
    registerSessionEventHandlers(createDefaultDeps({ syncSession, logError }));
    handlers.get('session.unarchived')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(logError).toHaveBeenCalledWith('syncSession after archive change', failure);
  });

  it('clears optional fields omitted from complete session updates', () => {
    const handlers = installHandlers();
    flushSolid();
    const upsertSession = vi.fn();

    state.sessions = [
      {
        id: 'session-1',
        projectID: 'project-1',
        directory: '/repo',
        title: 'Shared session',
        version: '1',
        share: { url: 'https://share.test/session-1' },
        time: { created: 1, updated: 1 },
      },
    ];

    registerSessionEventHandlers(createDefaultDeps({ upsertSession }));
    handlers.get('session.updated')?.({
      properties: {
        info: {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Shared session',
          version: '1',
          time: { created: 1, updated: 2 },
        },
      },
    });
    flushSolid();

    expect(upsertSession).toHaveBeenCalledWith({
      id: 'session-1',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Shared session',
      version: '1',
      time: { created: 1, updated: 2 },
    });
  });

  it('suppresses stale share URLs from complete events after unsharing', () => {
    const handlers = installHandlers();
    flushSolid();
    const upsertSession = vi.fn();
    markSessionUnshared('session-1');
    flushSolid();

    try {
      state.sessions = [
        {
          id: 'session-1',
          projectID: 'project-1',
          directory: '/repo',
          title: 'Shared session',
          version: '1',
          time: { created: 1, updated: 1 },
        },
      ];

      registerSessionEventHandlers(createDefaultDeps({ upsertSession }));
      handlers.get('session.updated')?.({
        properties: {
          info: {
            id: 'session-1',
            projectID: 'project-1',
            directory: '/repo',
            title: 'Shared session',
            version: '1',
            share: { url: 'https://share.test/session-1' },
            time: { created: 1, updated: 2 },
          },
        },
      });
      flushSolid();

      expect(upsertSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'session-1', share: undefined })
      );
    } finally {
      resetSessionShareOverridesForTests();
      flushSolid();
    }
  });

  it('applies child-session tool part updates when they belong to the active session tree', () => {
    const handlers = installHandlers();

    const syncTodosFromMessages = vi.fn();

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-parent',
      isSessionInActiveTree: (sessionId) =>
        sessionId === 'session-parent' || sessionId === 'session-child',
      getMessages: () => [
        createAssistantEntry({ id: 'assistant-child-1', sessionID: 'session-child' }),
      ],
      setSessionStatusEntry: vi.fn(),
      syncTodosFromMessages,
    });

    upsertPart.mockClear();
    markLoadingActivity.mockClear();
    startLoading.mockClear();

    handlers.get('message.part.updated')?.({
      properties: {
        part: {
          id: 'tool-1',
          sessionID: 'session-child',
          messageID: 'assistant-child-1',
          type: 'tool',
          callID: 'call-1',
          tool: 'task',
          state: {
            status: 'running',
            input: { subagent_type: 'explore', prompt: 'Inspect the repo' },
            title: 'Inspect the repo',
            metadata: {},
            time: { start: 1 },
          },
        },
      },
    });
    flushSolid();

    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tool-1', sessionID: 'session-child', type: 'tool' })
    );
    expect(syncTodosFromMessages).toHaveBeenCalledTimes(1);
  });

  it('applies child-session part deltas when they belong to the active session tree', () => {
    const handlers = installHandlers();

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-parent',
      isSessionInActiveTree: (sessionId) =>
        sessionId === 'session-parent' || sessionId === 'session-child',
      getMessages: () => [
        {
          info: createAssistantEntry({ id: 'assistant-child-1', sessionID: 'session-child' }).info,
          parts: [
            {
              id: 'reasoning-1',
              sessionID: 'session-child',
              messageID: 'assistant-child-1',
              type: 'reasoning',
              text: '',
              time: { start: 1 },
            },
          ],
        },
      ],
      setSessionStatusEntry: vi.fn(),
    });

    applyMessagePartDelta.mockClear();
    markLoadingActivity.mockClear();
    startLoading.mockClear();

    handlers.get('message.part.delta')?.({
      properties: {
        sessionID: 'session-child',
        messageID: 'assistant-child-1',
        partID: 'reasoning-1',
        delta: 'Planning',
        field: 'text',
      },
    });
    flushSolid();

    expect(markLoadingActivity).toHaveBeenCalledTimes(1);
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      'assistant-child-1',
      'reasoning-1',
      'Planning',
      'session-child',
      'text'
    );
  });

  it('uses indexed reads for part deltas instead of scanning the transcript', () => {
    const handlers = installHandlers();
    flushSolid();
    const message = createAssistantEntry({ id: 'assistant-1', sessionID: 'session-1' });
    const part: Part = {
      id: 'part-1',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'text',
      text: '',
    };
    message.parts.push(part);
    const getMessages = vi.fn(() =>
      Array.from({ length: 10_000 }, (_, index) =>
        createAssistantEntry({ id: `unrelated-${index}`, sessionID: 'session-1' })
      )
    );
    const findMessageById = vi.fn((messageId: string) =>
      messageId === message.info.id ? message : null
    );
    const findMessagePart = vi.fn((messageId: string, partId: string) =>
      messageId === message.info.id && partId === part.id ? part : null
    );

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages,
        findMessageById,
        findMessagePart,
      })
    );

    applyMessagePartDelta.mockClear();
    handlers.get('message.part.delta')?.({
      properties: {
        sessionID: 'session-1',
        messageID: 'assistant-1',
        partID: 'part-1',
        delta: 'A',
        field: 'text',
      },
    });
    flushSolid();

    expect(findMessageById).toHaveBeenCalledWith('assistant-1');
    expect(findMessagePart).toHaveBeenCalledWith('assistant-1', 'part-1');
    expect(getMessages).not.toHaveBeenCalled();
    expect(applyMessagePartDelta).toHaveBeenCalledTimes(1);
  });

  it('treats synchronized message parts as canonical when a delta targets a missing part', async () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const logError = vi.fn();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [],
        syncSessionMessages,
        logError,
      })
    );

    applyMessagePartDelta.mockClear();

    handlers.get('message.part.delta')?.({
      properties: {
        sessionID: 'session-1',
        messageID: 'assistant-1',
        partID: 'part-1',
        delta: 'still working',
        field: 'text',
      },
    });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(applyMessagePartDelta).not.toHaveBeenCalled();

    await waitFor(() => expect(syncSessionMessages).toHaveBeenCalledTimes(2));
    flushSolid();

    expect(applyMessagePartDelta).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it.each([
    { type: 'text' as const, canonicalText: '' },
    { type: 'reasoning' as const, canonicalText: '' },
    { type: 'text' as const, canonicalText: 'Opening paragraph.\n\n| Candidate | Files |\n' },
  ])(
    'recovers initial $type deltas without duplicating canonical text "$canonicalText"',
    async ({ type, canonicalText }) => {
      const handlers = installHandlers();
      flushSolid();
      const message = createAssistantEntry();
      let resolveInitialSync: (() => void) | undefined;
      const syncSessionMessages = vi
        .fn<() => Promise<void>>()
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolveInitialSync = () => {
                const common = {
                  id: 'part-1',
                  sessionID: 'session-1',
                  messageID: 'assistant-1',
                  text: canonicalText,
                };
                message.parts.push(
                  type === 'reasoning'
                    ? { ...common, type, time: { start: 0 } }
                    : { ...common, type }
                );
                resolve();
              };
            })
        )
        .mockResolvedValue(undefined);
      registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => [message],
          syncSessionMessages,
        })
      );
      applyMessagePartDelta.mockClear();
      const emitDelta = (delta: string) =>
        handlers.get('message.part.delta')?.({
          properties: {
            sessionID: 'session-1',
            messageID: 'assistant-1',
            partID: 'part-1',
            field: 'text',
            delta,
          },
        });
      emitDelta('Opening paragraph.\n\n');
      emitDelta('| Candidate | Files |\n');
      resolveInitialSync?.();
      flushSolid();
      await waitFor(() => expect(syncSessionMessages).toHaveBeenCalledTimes(2));
      flushSolid();
      if (canonicalText) {
        expect(applyMessagePartDelta).not.toHaveBeenCalled();
      } else {
        expect(applyMessagePartDelta).toHaveBeenCalledTimes(1);
        expect(applyMessagePartDelta).toHaveBeenCalledWith(
          'assistant-1',
          'part-1',
          'Opening paragraph.\n\n| Candidate | Files |\n',
          'session-1',
          'text'
        );
      }
      emitDelta('|---|---|\n');
      expect(applyMessagePartDelta).toHaveBeenLastCalledWith(
        'assistant-1',
        'part-1',
        '|---|---|\n',
        'session-1',
        'text'
      );
    }
  );

  it('backs off before recovering a delta that arrives after the follow-up snapshot', async () => {
    const handlers = installHandlers();
    flushSolid();
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let messages: ReturnType<typeof createAssistantEntry>[] = [];
    let serverText = 'first second';
    let resolveInitialSync: (() => void) | undefined;
    let resolveFollowUpSync: (() => void) | undefined;
    const syncSessionMessages = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveInitialSync = resolve;
          })
      )
      .mockImplementationOnce(() => {
        const snapshot = serverText;
        return new Promise<void>((resolve) => {
          resolveFollowUpSync = () => {
            messages = [
              {
                ...createAssistantEntry(),
                parts: [
                  {
                    id: 'part-1',
                    sessionID: 'session-1',
                    messageID: 'assistant-1',
                    type: 'text',
                    text: snapshot,
                  },
                ],
              },
            ];
            resolve();
          };
        });
      })
      .mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            messages = [
              {
                ...createAssistantEntry(),
                parts: [
                  {
                    id: 'part-1',
                    sessionID: 'session-1',
                    messageID: 'assistant-1',
                    type: 'text',
                    text: serverText,
                  },
                ],
              },
            ];
            resolve();
          })
      );

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => messages,
        syncSessionMessages,
      })
    );

    applyMessagePartDelta.mockClear();

    handlers.get('message.part.delta')?.({
      properties: {
        sessionID: 'session-1',
        messageID: 'assistant-1',
        partID: 'part-1',
        delta: 'first ',
        field: 'text',
      },
    });
    flushSolid();
    handlers.get('message.part.delta')?.({
      properties: {
        sessionID: 'session-1',
        messageID: 'assistant-1',
        partID: 'part-1',
        delta: 'second',
        field: 'text',
      },
    });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledTimes(1);
    expect(applyMessagePartDelta).not.toHaveBeenCalled();

    resolveInitialSync?.();
    flushSolid();
    await vi.advanceTimersByTimeAsync(0);
    flushSolid();
    expect(syncSessionMessages).toHaveBeenCalledTimes(2);

    serverText = 'first second third';
    handlers.get('message.part.delta')?.({
      properties: {
        sessionID: 'session-1',
        messageID: 'assistant-1',
        partID: 'part-1',
        delta: 'third',
        field: 'text',
      },
    });
    flushSolid();
    expect(syncSessionMessages).toHaveBeenCalledTimes(2);

    resolveFollowUpSync?.();
    flushSolid();
    await vi.advanceTimersByTimeAsync(0);
    flushSolid();
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), FIRST_RECOVERY_RETRY_MS);
    // The next recovery pass waits out the whole backoff.
    await vi.advanceTimersByTimeAsync(FIRST_RECOVERY_RETRY_MS - 1);
    flushSolid();
    expect(syncSessionMessages).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(syncSessionMessages).toHaveBeenCalledTimes(4);

    expect(messages[0]?.parts[0]).toMatchObject({ text: 'first second third' });
    expect(applyMessagePartDelta).not.toHaveBeenCalled();

    handlers.get('message.part.delta')?.({
      properties: {
        sessionID: 'session-1',
        messageID: 'assistant-1',
        partID: 'part-1',
        delta: ' fourth',
        field: 'text',
      },
    });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledTimes(4);
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      'assistant-1',
      'part-1',
      ' fourth',
      'session-1',
      'text'
    );
    setTimeoutSpy.mockRestore();
    vi.useRealTimers();
  });

  it('creates and streams reasoning parts from session.next reasoning events', () => {
    const handlers = installHandlers();
    flushSolid();
    state.messages = [createAssistantEntry({ id: 'assistant-2', sessionID: 'session-1' })];

    upsertPart.mockClear();
    applyMessagePartDelta.mockClear();
    markLoadingActivity.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => state.messages,
      })
    );

    handlers.get('session.next.reasoning.delta')?.({
      properties: {
        sessionID: 'session-1',
        reasoningID: 'reason-1',
        delta: 'Thinking through the change',
      },
    });
    flushSolid();

    expect(markLoadingActivity).toHaveBeenCalledTimes(1);
    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'reason-1',
        sessionID: 'session-1',
        messageID: 'assistant-2',
        type: 'reasoning',
        text: '',
      })
    );
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      'assistant-2',
      'reason-1',
      'Thinking through the change',
      'session-1',
      'text',
      'reasoning'
    );
  });

  it('attaches reasoning to the message named by assistantMessageID, not just the latest active assistant', () => {
    const handlers = installHandlers();
    flushSolid();
    state.messages = [
      createAssistantEntry({ id: 'assistant-early', sessionID: 'session-1' }),
      createAssistantEntry({ id: 'assistant-late', sessionID: 'session-1' }),
    ];

    upsertPart.mockClear();
    applyMessagePartDelta.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => state.messages,
      })
    );

    handlers.get('session.next.reasoning.delta')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-early',
        reasoningID: 'reason-early',
        delta: 'Reasoning for the earlier step',
      },
    });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'reason-early',
        messageID: 'assistant-early',
        type: 'reasoning',
      })
    );
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      'assistant-early',
      'reason-early',
      'Reasoning for the earlier step',
      'session-1',
      'text',
      'reasoning'
    );
  });

  it('syncs messages before applying session.next reasoning when no active assistant is loaded', async () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn(async () => {
      state.messages = [createAssistantEntry({ id: 'assistant-3', sessionID: 'session-1' })];
    });
    state.messages = [
      createAssistantEntry({
        id: 'assistant-old',
        sessionID: 'session-1',
        time: { created: 1, completed: 2 },
      }),
    ];

    upsertPart.mockClear();
    applyMessagePartDelta.mockClear();
    loadingStartedAt.mockReturnValueOnce(3);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => state.messages,
        syncSessionMessages,
      })
    );

    handlers.get('session.next.reasoning.delta')?.({
      properties: {
        sessionID: 'session-1',
        reasoningID: 'reason-2',
        delta: 'New thinking',
      },
    });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(applyMessagePartDelta).not.toHaveBeenCalled();

    await waitFor(() =>
      expect(upsertPart).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'reason-2', messageID: 'assistant-3', type: 'reasoning' })
      )
    );
    flushSolid();
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      'assistant-3',
      'reason-2',
      'New thinking',
      'session-1',
      'text',
      'reasoning'
    );
  });

  it('clears stale failures and marks progress without resyncing active messages', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();
    const setSessionStatusEntry = vi.fn();
    const clearUsageLimitOnResumedProgress = vi.fn();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSessionMessages,
        setSessionStatusEntry,
        clearUsageLimitOnResumedProgress,
      })
    );

    markLoadingActivity.mockClear();
    setSessionFailed.mockClear();
    startLoading.mockClear();

    handlers.get('session.next.text.delta')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        textID: 'text-1',
        delta: 'streaming response',
      },
    });
    flushSolid();

    expect(markLoadingActivity).toHaveBeenCalledTimes(1);
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
    expect(setSessionFailed).toHaveBeenCalledWith('session-1', false);
    expect(clearUsageLimitOnResumedProgress).toHaveBeenCalledWith('session-1', { type: 'busy' });
    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('starts loading for progress events from child sessions in the active tree', () => {
    const handlers = installHandlers();
    flushSolid();
    const assistantEntry = createAssistantEntry({
      id: 'assistant-child-1',
      sessionID: 'session-child',
    });

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        isSessionInActiveTree: (sessionId) =>
          sessionId === 'session-parent' || sessionId === 'session-child',
        getMessages: () => [assistantEntry],
      })
    );

    startLoading.mockClear();
    markLoadingActivity.mockClear();

    handlers.get('session.next.tool.called')?.({
      properties: {
        sessionID: 'session-child',
        assistantMessageID: 'assistant-child-1',
        callID: 'call-1',
        tool: 'bash',
      },
      seq: 1,
    });
    flushSolid();

    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(markLoadingActivity).toHaveBeenCalledTimes(1);
  });

  it('skips the defensive active-message resync for in-order v2 progress events (seq present)', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSessionMessages,
      })
    );

    handlers.get('session.next.tool.called')?.({
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-1' },
      seq: 1,
    });
    flushSolid();
    handlers.get('session.next.tool.called')?.({
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-2' },
      seq: 2,
    });
    flushSolid();

    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('refreshes the active inbox for a remote prompt without waiting for delivery', async () => {
    const handlers = installHandlers();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        syncSessionMessages,
      })
    );
    const admit = handlers.get('session.next.prompt.admitted')!;
    admit({ properties: { sessionID: 'session-1' } });
    admit({ properties: { sessionID: 'session-2', originSessionID: 'ses_source' } });
    expect(syncSessionMessages).not.toHaveBeenCalled();
    admit({ properties: { sessionID: 'session-1', originSessionID: 'ses_source' } });
    expect(syncSessionMessages).toHaveBeenCalledExactlyOnceWith('session-1');
    handlers.get('session.next.inbox.updated')!({
      properties: { sessionID: 'session-1', messageID: 'msg_other' },
    });
    await waitFor(() => expect(syncSessionMessages).toHaveBeenCalledTimes(2));
  });

  it('accepts a contiguous coalesced sequence range without gap recovery', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        syncSession,
        syncSessionMessages,
      })
    );

    handlers.get('*')?.({
      type: 'session.next.tool.called',
      properties: { sessionID: 'session-1', callID: 'call-1' },
      seq: 1,
    });
    flushSolid();
    handlers.get('*')?.({
      type: 'session.next.tool.progress',
      properties: { sessionID: 'session-1', callID: 'call-1' },
      seq: 1_000,
      sequenceOnly: true,
      sequenceStart: 2,
    });
    flushSolid();

    expect(syncSession).not.toHaveBeenCalled();
    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it.each([
    'session.next.prompted',
    'session.next.synthetic',
    'session.next.shell.started',
    'session.next.compaction.started',
    'session.next.compaction.ended',
  ])('resyncs transcript records for an in-order %s event', async (eventName) => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        syncSessionMessages,
      })
    );

    handlers.get(eventName)?.({
      properties: {
        sessionID: 'session-1',
        messageID: 'message-1',
        callID: 'call-1',
      },
      seq: 1,
    });
    flushSolid();

    await waitFor(() => {
      expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    });
    flushSolid();
  });

  it.each(['active', 'background'] as const)(
    'rechecks %s manual compaction completion without restarting progress',
    (view) => {
      const handlers = installHandlers();
      flushSolid();
      const syncSession = vi.fn().mockResolvedValue(undefined);
      const recheckSessionStatus = vi.fn().mockResolvedValue(undefined);
      const deps = createDefaultDeps({
        getActiveSessionId: () => (view === 'active' ? 'session-1' : 'other-session'),
        syncSession,
        recheckSessionStatus,
      });
      const cleanups = registerSessionEventHandlers(deps);
      try {
        startLoading.mockClear();
        markLoadingActivity.mockClear();
        setSessionCompactingStore.mockClear();
        handlers.get('session.next.compaction.ended')?.({
          properties: { sessionID: 'session-1', reason: 'manual' },
        });
        flushSolid();

        expect(setSessionCompactingStore).toHaveBeenCalledWith('session-1', false);
        expect(deps.setSessionStatusEntry).not.toHaveBeenCalled();
        expect(startLoading).not.toHaveBeenCalled();
        expect(markLoadingActivity).not.toHaveBeenCalled();
        expect(syncSession).toHaveBeenCalledWith('session-1');
        expect(recheckSessionStatus).toHaveBeenCalledWith('session-1');
      } finally {
        for (const cleanup of cleanups) cleanup();
      }
    }
  );

  it('preserves running work when automatic compaction ends', () => {
    const handlers = installHandlers();
    flushSolid();
    const deps = createDefaultDeps({ getActiveSessionId: () => 'session-1' });
    const cleanups = registerSessionEventHandlers(deps);
    try {
      handlers.get('session.next.compaction.started')?.({
        properties: { sessionID: 'session-1', reason: 'auto' },
      });
      flushSolid();
      vi.mocked(deps.setSessionStatusEntry).mockClear();
      stopLoading.mockClear();
      handlers.get('session.next.compaction.ended')?.({
        properties: { sessionID: 'session-1', reason: 'auto' },
      });
      flushSolid();

      expect(deps.getSessionStatus('session-1')).toEqual({ type: 'busy' });
      expect(deps.setSessionStatusEntry).not.toHaveBeenCalled();
      expect(stopLoading).not.toHaveBeenCalled();
      expect(deps.recheckSessionStatus).toHaveBeenCalledWith('session-1');
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  it('runs a trailing transcript sync when shell completion arrives during a sync', async () => {
    const handlers = installHandlers();
    flushSolid();
    let resolveFirstSync: (() => void) | undefined;
    const syncSessionMessages = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstSync = resolve;
          })
      )
      .mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        syncSessionMessages,
      })
    );

    handlers.get('session.next.shell.started')?.({
      properties: { sessionID: 'session-1', messageID: 'message-1', callID: 'call-1' },
      seq: 1,
    });
    flushSolid();
    handlers.get('session.next.shell.ended')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', output: 'done' },
      seq: 2,
    });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledTimes(1);
    resolveFirstSync?.();
    flushSolid();
    await waitFor(() => expect(syncSessionMessages).toHaveBeenCalledTimes(2));
    flushSolid();
  });

  it.each(['session.next.synthetic', 'session.next.shell.started', 'session.next.shell.ended'])(
    'fetches %s records even when the loaded assistant has finished',
    async (eventName) => {
      const handlers = installHandlers();
      flushSolid();
      const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
      loadingStartedAt.mockReturnValue(1);
      registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => [createCompletedAssistantEntry(1, 2)],
          syncSessionMessages,
        })
      );
      handlers.get(eventName)?.({ properties: { sessionID: 'session-1', timestamp: 3 }, seq: 1 });
      flushSolid();
      await waitFor(() => expect(syncSessionMessages).toHaveBeenCalledWith('session-1'));
      flushSolid();
      loadingStartedAt.mockReturnValue(null);
    }
  );

  it('does not run a trailing transcript sync after cleanup', async () => {
    const handlers = installHandlers();
    flushSolid();
    let resolveFirstSync: (() => void) | undefined;
    const syncSessionMessages = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstSync = resolve;
          })
      )
      .mockResolvedValue(undefined);
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        syncSessionMessages,
      })
    );

    handlers.get('session.next.shell.started')?.({
      properties: { sessionID: 'session-1', messageID: 'message-1', callID: 'call-1' },
      seq: 1,
    });
    flushSolid();
    handlers.get('session.next.shell.ended')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', output: 'done' },
      seq: 2,
    });
    flushSolid();
    for (const cleanup of cleanups) cleanup();

    resolveFirstSync?.();
    flushSolid();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledOnce();
  });

  it('reconciles session metadata and messages when a sequence gap reveals a missed event', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSession,
        syncSessionMessages,
      })
    );

    handlers.get('session.next.tool.called')?.({
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-1' },
      seq: 1,
    });
    flushSolid();
    // seq jumps from 1 to 3 - event 2 was missed, so a targeted resync is expected.
    handlers.get('session.next.tool.called')?.({
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-3' },
      seq: 3,
    });
    flushSolid();

    expect(syncSession).toHaveBeenCalledOnce();
    expect(syncSession).toHaveBeenCalledWith('session-1', expect.anything());
    expect(syncSessionMessages).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('reconciles a lower sequence as a reset, then accepts the new sequence', async () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(createDefaultDeps({ syncSession, syncSessionMessages }));

    for (const seq of [10, 1]) {
      emitServerEvent(handlers, 'session.next.step.started', {
        properties: { sessionID: 'session-1', assistantMessageID: `assistant-${seq}` },
        seq,
      });
    }
    await waitFor(() => expect(syncSession).toHaveBeenCalledOnce());
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-2' },
      seq: 2,
    });
    await Promise.resolve();
    flushSolid();

    expect(syncSession).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledOnce();
  });

  it('does not rewind the sequence cursor for a stale lower replay', async () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(createDefaultDeps({ syncSession, syncSessionMessages }));

    for (const seq of [10, 9]) {
      emitServerEvent(handlers, 'session.next.step.started', {
        properties: { sessionID: 'session-1', assistantMessageID: `assistant-${seq}` },
        seq,
      });
    }
    await waitFor(() => expect(syncSession).toHaveBeenCalledOnce());
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-11' },
      seq: 11,
    });
    await Promise.resolve();
    flushSolid();

    expect(syncSession).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledOnce();
  });

  it('reconciles a gap observed from sequence-only upgrades', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const upsertSession = vi.fn();

    registerSessionEventHandlers(
      createDefaultDeps({ syncSession, syncSessionMessages, upsertSession })
    );

    for (const seq of [1, 3]) {
      handlers.get('*')?.({
        type: 'session.updated',
        properties: { sessionID: 'session-1', info: { id: 'session-1' } },
        seq,
        sequenceOnly: true,
      });
      flushSolid();
    }

    expect(syncSession).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledOnce();
    expect(upsertSession).not.toHaveBeenCalled();
  });

  it('keeps a failed gap dirty and retries both reconciliations on a later durable event', async () => {
    const handlers = installHandlers();
    flushSolid();
    vi.useFakeTimers();
    const failure = new Error('metadata unavailable');
    const syncSession = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const logError = vi.fn();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSession,
        syncSessionMessages,
        logError,
      })
    );

    emitServerEvent(handlers, 'session.next.step.started', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-1' },
      seq: 3,
    });

    try {
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(syncSession).toHaveBeenCalledOnce();
      expect(syncSessionMessages).toHaveBeenCalledOnce();
      expect(logError).toHaveBeenCalledWith('syncSession', failure);
      // The failed gap stays dirty without retrying before its backoff.
      await vi.advanceTimersByTimeAsync(FIRST_RECOVERY_RETRY_MS - 1);
      flushSolid();
      expect(syncSession).toHaveBeenCalledOnce();
      expect(syncSessionMessages).toHaveBeenCalledOnce();

      // The later durable event arrives during the backoff; both reconciliations retry once the
      // backoff ends (the pending retry timer, not the event, starts them).
      emitServerEvent(handlers, 'session.next.step.started', {
        properties: { sessionID: 'background-session', assistantMessageID: 'assistant-2' },
        seq: 4,
      });
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(syncSession).toHaveBeenCalledTimes(2);
      expect(syncSessionMessages).toHaveBeenCalledTimes(2);

      emitServerEvent(handlers, 'session.next.step.ended', {
        properties: { sessionID: 'background-session', assistantMessageID: 'assistant-2' },
        seq: 5,
      });
      await Promise.resolve();
      flushSolid();

      expect(syncSession).toHaveBeenCalledTimes(2);
      expect(syncSessionMessages).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces later durable events while gap reconciliation is in flight', async () => {
    const handlers = installHandlers();
    flushSolid();
    vi.useFakeTimers();
    let rejectSession: ((error: Error) => void) | undefined;
    let resolveMessages: (() => void) | undefined;
    const syncSession = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSession = reject;
          })
      )
      .mockResolvedValue(undefined);
    const syncSessionMessages = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveMessages = resolve;
          })
      )
      .mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSession,
        syncSessionMessages,
      })
    );

    for (const seq of [1, 3, 4, 5]) {
      emitServerEvent(handlers, 'session.next.step.started', {
        properties: { sessionID: 'background-session', assistantMessageID: `assistant-${seq}` },
        seq,
      });
    }

    expect(syncSession).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledOnce();

    try {
      rejectSession?.(new Error('offline'));
      flushSolid();
      resolveMessages?.();
      flushSolid();
      // The coalesced events produce one retry after the failure's backoff, not one each.
      await vi.advanceTimersByTimeAsync(FIRST_RECOVERY_RETRY_MS - 1);
      flushSolid();
      expect(syncSession).toHaveBeenCalledOnce();
      expect(syncSessionMessages).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(syncSession).toHaveBeenCalledTimes(2);
      expect(syncSessionMessages).toHaveBeenCalledTimes(2);

      emitServerEvent(handlers, 'session.next.step.ended', {
        properties: { sessionID: 'background-session', assistantMessageID: 'assistant-5' },
        seq: 6,
      });

      expect(syncSession).toHaveBeenCalledTimes(2);
      expect(syncSessionMessages).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs one trailing reconciliation after a durable event arrives during success', async () => {
    const handlers = installHandlers();
    flushSolid();
    let resolveSession: (() => void) | undefined;
    let resolveMessages: (() => void) | undefined;
    const syncSession = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSession = resolve;
          })
      )
      .mockResolvedValue(undefined);
    const syncSessionMessages = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveMessages = resolve;
          })
      )
      .mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSession,
        syncSessionMessages,
      })
    );

    for (const seq of [1, 3, 4]) {
      emitServerEvent(handlers, 'session.next.step.started', {
        properties: { sessionID: 'background-session', assistantMessageID: `assistant-${seq}` },
        seq,
      });
    }

    resolveSession?.();
    flushSolid();
    resolveMessages?.();
    flushSolid();
    await waitFor(() => {
      expect(syncSession).toHaveBeenCalledTimes(2);
      expect(syncSessionMessages).toHaveBeenCalledTimes(2);
    });
    flushSolid();

    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-4' },
      seq: 5,
    });

    expect(syncSession).toHaveBeenCalledTimes(2);
    expect(syncSessionMessages).toHaveBeenCalledTimes(2);
  });

  it('retries terminal gap failures with bounded backoff without another event', async () => {
    vi.useFakeTimers();
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline-1'))
      .mockRejectedValueOnce(new Error('offline-2'))
      .mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSession,
        syncSessionMessages,
      })
    );
    emitServerEvent(handlers, 'session.next.step.started', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-1' },
      seq: 3,
    });
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    await vi.advanceTimersByTimeAsync(99);
    flushSolid();
    expect(syncSession).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(syncSession).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(199);
    flushSolid();
    expect(syncSession).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(syncSession).toHaveBeenCalledTimes(3);
    expect(syncSessionMessages).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it('cancels a scheduled terminal gap retry on cleanup', async () => {
    vi.useFakeTimers();
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockRejectedValue(new Error('offline'));
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({ syncSession, syncSessionMessages })
    );
    emitServerEvent(handlers, 'session.next.step.started', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1' },
      seq: 3,
    });
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();
    for (const cleanup of cleanups) cleanup();

    await vi.advanceTimersByTimeAsync(10_000);
    flushSolid();

    expect(syncSession).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('guards metadata application after cleanup', async () => {
    const handlers = installHandlers();
    flushSolid();
    let finishMetadataSync: (() => void) | undefined;
    const applied = vi.fn();
    const syncSession = vi.fn(
      (
        _sessionId: string,
        options?: {
          shouldApply(): boolean;
        }
      ) =>
        new Promise<void>((resolve) => {
          finishMetadataSync = () => {
            if (options?.shouldApply() ?? true) applied();
            resolve();
          };
        })
    );
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSession,
        syncSessionMessages: vi.fn().mockResolvedValue(undefined),
      })
    );
    emitServerEvent(handlers, 'session.next.step.started', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-1' },
      seq: 3,
    });
    for (const cleanup of cleanups) cleanup();

    finishMetadataSync?.();
    await Promise.resolve();
    flushSolid();

    expect(applied).not.toHaveBeenCalled();
  });

  it('does not retry dirty gap reconciliation after cleanup', async () => {
    const handlers = installHandlers();
    flushSolid();
    let resolveSession: (() => void) | undefined;
    let resolveMessages: (() => void) | undefined;
    const syncSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSession = resolve;
        })
    );
    const syncSessionMessages = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveMessages = resolve;
        })
    );
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSession,
        syncSessionMessages,
      })
    );

    for (const seq of [1, 3, 5]) {
      emitServerEvent(handlers, 'session.next.step.started', {
        properties: { sessionID: 'background-session', assistantMessageID: `assistant-${seq}` },
        seq,
      });
    }
    for (const cleanup of cleanups) cleanup();

    resolveSession?.();
    flushSolid();
    resolveMessages?.();
    flushSolid();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSolid();

    expect(syncSession).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledOnce();
  });

  it('reconciles a session when its bounded sequence cursor was evicted', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    registerSessionEventHandlers(createDefaultDeps({ syncSession, syncSessionMessages }));

    for (let index = 0; index <= 512; index += 1) {
      handlers.get('*')?.({
        type: 'session.updated',
        properties: { sessionID: `session-${index}`, info: { id: `session-${index}` } },
        seq: 1,
        sequenceOnly: true,
      });
      flushSolid();
    }
    handlers.get('*')?.({
      type: 'session.updated',
      properties: { sessionID: 'session-0', info: { id: 'session-0' } },
      seq: 2,
      sequenceOnly: true,
    });
    flushSolid();

    expect(syncSession).toHaveBeenCalledOnce();
    expect(syncSession).toHaveBeenCalledWith('session-0', expect.anything());
    expect(syncSessionMessages).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-0');
  });

  it('does not evict unresolved dirty sessions when dirty tracking reaches capacity', async () => {
    vi.useFakeTimers();
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockRejectedValue(new Error('offline'));
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    registerSessionEventHandlers(
      createDefaultDeps({ syncSession, syncSessionMessages, logError: vi.fn() })
    );

    for (let index = 0; index <= 256; index += 1) {
      for (const seq of [1, 3]) {
        handlers.get('*')?.({
          type: 'session.updated',
          properties: { sessionID: `session-${index}`, info: { id: `session-${index}` } },
          seq,
          sequenceOnly: true,
        });
        flushSolid();
      }
    }
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();

    const sessionZeroCalls = syncSession.mock.calls.filter(
      ([sessionId]) => sessionId === 'session-0'
    );
    expect(sessionZeroCalls).toHaveLength(2);
    vi.useRealTimers();
  });

  it('advances one session sequence across message and v2 progress events', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSessionMessages,
      })
    );

    emitServerEvent(handlers, 'session.next.tool.called', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'message.updated', {
      properties: { sessionID: 'session-1', info: assistantEntry.info },
      seq: 2,
    });
    emitServerEvent(handlers, 'session.next.tool.called', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-3' },
      seq: 3,
    });

    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('advances the sequence for durable session events without dedicated handlers', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSessionMessages,
      })
    );

    emitServerEvent(handlers, 'session.next.tool.called', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'session.next.context.updated', {
      properties: { sessionID: 'session-1', messageID: 'message-1', text: 'context' },
      seq: 2,
    });
    emitServerEvent(handlers, 'session.next.tool.called', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-3' },
      seq: 3,
    });

    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('advances the shared sequence through reasoning events', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSessionMessages,
      })
    );

    emitServerEvent(handlers, 'session.next.tool.called', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'session.next.reasoning.started', {
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        reasoningID: 'reasoning-1',
      },
      seq: 2,
    });
    emitServerEvent(handlers, 'session.next.tool.called', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-3' },
      seq: 3,
    });

    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('recovers a sequence gap on message.part.updated', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSessionMessages,
      })
    );

    emitServerEvent(handlers, 'message.updated', {
      properties: { sessionID: 'session-1', info: assistantEntry.info },
      seq: 1,
    });
    emitServerEvent(handlers, 'message.part.updated', {
      properties: {
        sessionID: 'session-1',
        part: {
          id: 'part-1',
          sessionID: 'session-1',
          messageID: 'assistant-1',
          type: 'text',
          text: 'recovered',
        },
      },
      seq: 3,
    });

    expect(syncSessionMessages).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('recovers a sequence gap before stale progress returns early', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    loadingStartedAt.mockReturnValue(null);
    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
        syncSessionMessages,
      })
    );

    emitServerEvent(handlers, 'session.next.text.started', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', textID: 'text-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'session.next.text.ended', {
      properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', textID: 'text-1' },
      seq: 3,
    });

    expect(syncSessionMessages).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('recovers a sequence gap for an inactive session before returning', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSessionMessages,
      })
    );

    emitServerEvent(handlers, 'session.next.step.started', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-1' },
      seq: 1,
    });
    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'background-session', assistantMessageID: 'assistant-1' },
      seq: 3,
    });

    expect(syncSessionMessages).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledWith('background-session');
  });

  it('keeps the defensive resync for ephemeral progress events that carry no seq', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        syncSessionMessages,
      })
    );

    // Ephemeral streaming fragments (e.g. tool input deltas) carry no seq, so we cannot
    // reason about gaps and keep the defensive resync.
    handlers.get('session.next.tool.input.delta')?.({
      properties: { sessionID: 'session-1', callID: 'call-1', delta: '{' },
    });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('projects v2 text deltas without defensive message resync when the assistant exists', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSessionMessages,
      })
    );

    upsertPart.mockClear();
    applyMessagePartDelta.mockClear();

    handlers.get('session.next.text.delta')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        textID: 'text-1',
        delta: 'Hello',
      },
    });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'text-1',
        sessionID: 'session-1',
        messageID: 'assistant-1',
        type: 'text',
        text: '',
      })
    );
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      'assistant-1',
      'text-1',
      'Hello',
      'session-1',
      'text'
    );
    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('projects v2 tool calls without defensive message resync when the assistant exists', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const assistantEntry = createAssistantEntry();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        syncSessionMessages,
      })
    );

    upsertPart.mockClear();

    handlers.get('session.next.tool.called')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        callID: 'call-1',
        tool: 'bash',
        input: { command: 'npm test' },
        timestamp: 10,
      },
    });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'call-1',
        sessionID: 'session-1',
        messageID: 'assistant-1',
        type: 'tool',
        callID: 'call-1',
        tool: 'bash',
        state: expect.objectContaining({
          status: 'running',
          input: { command: 'npm test' },
          time: { start: 10 },
        }),
      })
    );
    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it.each([
    { loaded: 'running', event: 'session.next.tool.success', status: 'completed' },
    { loaded: 'running', event: 'session.next.tool.failed', status: 'error' },
    { loaded: 'missing', event: 'session.next.tool.success', status: 'completed' },
  ] as const)(
    'finishes a $loaded tool whose $event arrived before its step message loaded',
    async ({ loaded, event, status }) => {
      const handlers = installHandlers();
      flushSolid();
      const input = { command: 'npm test' };
      let finishLoad = () => {};
      const load = new Promise<void>((resolve) => (finishLoad = resolve));
      let messages: MessageEntry[] = [createCompletedAssistantEntry(1, 2)];
      const syncSessionMessages = vi.fn(() => load);
      const cleanups = registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => messages,
          syncSessionMessages,
        })
      );
      const properties = { sessionID: 'session-1', assistantMessageID: 'assistant-2' };
      const tool = { ...properties, callID: 'call-1' };
      upsertPart.mockClear();

      emitServerEvent(handlers, 'session.next.step.started', {
        seq: 10,
        properties: { ...properties, executionContinues: true },
      });
      emitServerEvent(handlers, 'session.next.tool.called', {
        seq: 11,
        properties: { ...tool, tool: 'bash', input, timestamp: 10 },
      });
      emitServerEvent(handlers, event, {
        seq: 12,
        properties: { ...tool, content: [{ type: 'text', text: 'ok' }], timestamp: 30 },
      });
      expect(upsertPart).not.toHaveBeenCalled();

      // The server answered before the tool finished, so its history is already out of date.
      messages = [
        ...messages,
        {
          ...createAssistantEntry({ id: 'assistant-2', time: { created: 3 } }),
          parts:
            loaded === 'missing'
              ? []
              : [
                  {
                    id: 'call-1',
                    sessionID: 'session-1',
                    messageID: 'assistant-2',
                    type: 'tool',
                    callID: 'call-1',
                    tool: 'bash',
                    state: { status: 'running', input, time: { start: 10 } },
                  },
                ],
        },
      ];
      finishLoad();
      await load;
      await Promise.resolve();
      flushSolid();

      expect(upsertPart).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: 'call-1',
          messageID: 'assistant-2',
          tool: 'bash',
          state: expect.objectContaining({ status, input, time: { start: 10, end: 30 } }),
        })
      );
      // The events already say how the tool ended, so its step needs no second load.
      expect(syncSessionMessages).toHaveBeenCalledOnce();
      for (const cleanup of cleanups) cleanup();
    }
  );

  it('loads the next v2 step after a completed tool step and streams its final answer', async () => {
    const handlers = installHandlers();
    flushSolid();
    const completed = createCompletedAssistantEntry(1, 2);
    const next = createAssistantEntry({ id: 'assistant-2', time: { created: 3 } });
    let messages = [completed];
    const syncSessionMessages = vi.fn(async () => {
      messages = [completed, next];
    });
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => messages,
        syncSessionMessages,
      })
    );
    loadingStartedAt.mockReturnValue(1);
    applyMessagePartDelta.mockClear();

    emitServerEvent(handlers, 'session.next.step.ended', {
      seq: 10,
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        executionContinues: true,
      },
    });
    emitServerEvent(handlers, 'session.next.step.started', {
      seq: 11,
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-2',
        executionContinues: true,
      },
    });
    await Promise.resolve();
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    emitServerEvent(handlers, 'session.next.text.delta', {
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-2',
        textID: 'text-final',
        delta: 'Fixed.',
      },
    });
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      'assistant-2',
      'text-final',
      'Fixed.',
      'session-1',
      'text'
    );
    applyMessagePartDelta.mockClear();
    emitServerEvent(handlers, 'session.next.text.delta', {
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        textID: 'text-old',
        delta: 'Stale replay',
      },
    });
    expect(applyMessagePartDelta).not.toHaveBeenCalled();
    for (const cleanup of cleanups) cleanup();
    loadingStartedAt.mockReturnValue(null);
  });

  it('ignores stale active progress events after the assistant already completed', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const clearUsageLimitOnResumedProgress = vi.fn();

    loadingStartedAt.mockReturnValue(null);
    markLoadingActivity.mockClear();
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
        setSessionStatusEntry,
        clearUsageLimitOnResumedProgress,
      })
    );

    handlers.get('session.next.text.ended')?.({
      properties: { sessionID: 'session-1' },
    });
    flushSolid();

    expect(setSessionStatusEntry).not.toHaveBeenCalled();
    expect(clearUsageLimitOnResumedProgress).not.toHaveBeenCalled();
    expect(markLoadingActivity).not.toHaveBeenCalled();
    expect(startLoading).not.toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('reconciles final server text after local completion without reviving busy state', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const message = createCompletedAssistantEntry(1, 2);
    loadingStartedAt.mockReturnValue(null);
    upsertPart.mockClear();
    startLoading.mockClear();
    const cleanups = registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [message],
        setSessionStatusEntry,
        syncSessionMessages,
      })
    );
    emitServerEvent(handlers, 'session.next.text.ended', {
      properties: {
        sessionID: 'session-1',
        assistantMessageID: message.info.id,
        textID: 'text-final',
        text: 'Complete response including FINAL_MARKER',
      },
      seq: 1,
    });
    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        messageID: message.info.id,
        id: 'text-final',
        text: 'Complete response including FINAL_MARKER',
      })
    );
    emitServerEvent(handlers, 'session.next.step.ended', {
      properties: { sessionID: 'session-1', assistantMessageID: message.info.id, finish: 'stop' },
      seq: 2,
    });
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(setSessionStatusEntry).not.toHaveBeenCalled();
    expect(startLoading).not.toHaveBeenCalled();
    for (const cleanup of cleanups) cleanup();
  });

  it('does not mark active full assistant completion updates idle', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    finishMessageStreaming.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [],
        setSessionStatusEntry,
        syncSessionMessages,
      })
    );

    handlers.get('message.updated')?.({
      properties: {
        info: createAssistantEntry({ time: { created: 1, completed: 2 } }).info,
      },
    });
    flushSolid();

    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('accepts busy status after the latest reply completed', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    loadingStartedAt.mockReturnValue(1);
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
        setSessionStatusEntry,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
    expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();

    loadingStartedAt.mockReturnValue(null);
  });

  it('marks the session busy on a fresh busy status before the reply has finished', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    loadingStartedAt.mockReturnValue(5);
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        // Latest assistant finished at t=2, before the current loading window (t=5):
        // a genuinely new turn, so the busy status must stand.
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
        setSessionStatusEntry,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
    expect(startLoading).toHaveBeenCalledTimes(1);

    loadingStartedAt.mockReturnValue(null);
  });

  it('keeps an already-working session busy when a completed assistant step is followed by busy status', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    let messages: MessageEntry[] = [createAssistantEntry()];

    loadingStartedAt.mockReturnValue(1);
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => messages,
        setSessionStatusEntry,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();
    setSessionStatusEntry.mockClear();
    startLoading.mockClear();
    messages = [createCompletedAssistantEntry(1, 2)];

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
    expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();

    loadingStartedAt.mockReturnValue(null);
  });

  it.each(['idle', 'busy', 'retry'] as const)(
    'accepts busy after a terminal assistant finish when the previous status is %s',
    (previousStatus) => {
      const handlers = installHandlers();
      flushSolid();
      const setSessionStatusEntry = vi.fn();
      const terminalAssistant = createCompletedAssistantEntry(1, 2);
      terminalAssistant.info.finish = 'stop';

      loadingStartedAt.mockReturnValue(1);
      startLoading.mockClear();
      stopLoading.mockClear();

      registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => [terminalAssistant],
          getSessionStatus: () =>
            previousStatus === 'retry'
              ? { type: 'retry', attempt: 1, next: 5, message: 'Retrying' }
              : { type: previousStatus },
          setSessionStatusEntry,
        })
      );

      handlers.get('session.status')?.({
        properties: { sessionID: 'session-1', status: { type: 'busy' } },
      });
      flushSolid();

      expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
      expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
      expect(startLoading).toHaveBeenCalledTimes(1);
      expect(stopLoading).not.toHaveBeenCalled();

      setSessionStatusEntry.mockClear();
      handlers.get('session.status')?.({
        properties: { sessionID: 'session-1', status: { type: 'idle' } },
      });
      flushSolid();
      expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });

      loadingStartedAt.mockReturnValue(null);
    }
  );

  it('keeps a terminal response pending when background work is reported', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const terminalAssistant = createCompletedAssistantEntry(1, 2);
    terminalAssistant.info.finish = 'stop';
    loadingStartedAt.mockReturnValue(1);
    startLoading.mockClear();
    stopLoading.mockClear();
    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [terminalAssistant],
        getSessionStatus: () => ({ type: 'busy' }),
        setSessionStatusEntry,
      })
    );
    handlers.get('session.status')?.({
      properties: {
        sessionID: 'session-1',
        status: {
          type: 'busy',
          background: true,
          backgroundStartedAt: 1,
          backgroundCommand: 'python3 tools/serve.py 18765',
        },
      },
    });
    flushSolid();
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', {
      type: 'busy',
      background: true,
      backgroundStartedAt: 1,
      backgroundCommand: 'python3 tools/serve.py 18765',
    });
    expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(startLoading).toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();
    loadingStartedAt.mockReturnValue(null);
  });

  it('retains validated background work kinds and subagent sessions', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    registerSessionEventHandlers(
      createDefaultDeps({ getActiveSessionId: () => 'session-1', setSessionStatusEntry })
    );
    for (const backgroundKind of ['subagent', 'task', 'shell'])
      handlers.get('session.status')?.({
        properties: {
          sessionID: 'session-1',
          status: {
            type: 'busy',
            background: true,
            backgroundKind,
            backgroundSessionID: 'ses_child',
          },
        },
      });
    flushSolid();
    expect(setSessionStatusEntry.mock.calls.map(([, status]) => status)).toEqual([
      {
        type: 'busy',
        background: true,
        backgroundKind: 'subagent',
        backgroundSessionID: 'ses_child',
      },
      { type: 'busy', background: true, backgroundKind: 'task' },
      { type: 'busy', background: true },
    ]);
  });

  it('retains a bounded stuck reason only on background work', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    registerSessionEventHandlers(
      createDefaultDeps({ getActiveSessionId: () => 'session-1', setSessionStatusEntry })
    );
    for (const status of [
      { type: 'busy', background: true, backgroundStuck: 'x'.repeat(500) },
      { type: 'busy', background: true, backgroundStuck: '   ' },
      { type: 'busy', background: true, backgroundStuck: 42 },
      { type: 'busy', backgroundStuck: 'not waiting' },
    ])
      handlers.get('session.status')?.({ properties: { sessionID: 'session-1', status } });
    flushSolid();
    expect(setSessionStatusEntry.mock.calls.map(([, status]) => status)).toEqual([
      { type: 'busy', background: true, backgroundStuck: 'x'.repeat(240) },
      { type: 'busy', background: true },
      { type: 'busy', background: true },
      { type: 'busy' },
    ]);
  });

  it.each(['idle', 'busy'] as const)('retains validated service counts in %s events', (type) => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        setSessionStatusEntry,
      })
    );
    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type, backgroundServices: 2 } },
    });
    flushSolid();
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', {
      type,
      backgroundServices: 2,
    });
    setSessionStatusEntry.mockClear();
    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type, backgroundServices: 0 } },
    });
    flushSolid();
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', {
      type,
      backgroundServices: 0,
    });
    setSessionStatusEntry.mockClear();
    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type, backgroundServices: -1 } },
    });
    flushSolid();
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type });
  });

  it('rechecks status after the final text quiets without clearing active loading', () => {
    vi.useFakeTimers();
    try {
      const handlers = installHandlers();
      flushSolid();
      const setSessionStatusEntry = vi.fn();
      const recheckSessionStatus = vi.fn().mockResolvedValue(undefined);
      let assistantEntry: MessageEntry = {
        ...createAssistantEntry(),
        parts: [
          {
            id: 'text-1',
            sessionID: 'session-1',
            messageID: 'assistant-1',
            type: 'text',
            text: 'Hello there',
          },
        ],
      };

      upsertMessageInfo.mockClear();
      upsertMessageInfo.mockImplementation((info: Message) => {
        assistantEntry = { ...assistantEntry, info };
      });
      finishMessageStreaming.mockClear();
      startLoading.mockClear();
      stopLoading.mockClear();

      registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => [assistantEntry],
          setSessionStatusEntry,
          recheckSessionStatus,
        })
      );

      handlers.get('session.next.text.ended')?.({
        properties: { sessionID: 'session-1' },
      });
      flushSolid();

      // Nothing rechecks until the quiet window elapses.
      expect(finishMessageStreaming).not.toHaveBeenCalled();
      expect(recheckSessionStatus).not.toHaveBeenCalled();
      setSessionStatusEntry.mockClear();
      startLoading.mockClear();

      vi.advanceTimersByTime(600);
      flushSolid();

      expect(finishMessageStreaming).not.toHaveBeenCalled();
      expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
      expect(stopLoading).not.toHaveBeenCalled();
      expect(recheckSessionStatus).toHaveBeenCalledWith('session-1');

      handlers.get('session.next.tool.called')?.({
        properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-1' },
      });
      flushSolid();

      expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
      expect(startLoading).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the streamed-completion recheck when a tool starts after the text', () => {
    vi.useFakeTimers();
    try {
      const handlers = installHandlers();
      flushSolid();
      const recheckSessionStatus = vi.fn().mockResolvedValue(undefined);
      const assistantEntry: MessageEntry = {
        ...createAssistantEntry(),
        parts: [
          {
            id: 'text-1',
            sessionID: 'session-1',
            messageID: 'assistant-1',
            type: 'text',
            text: 'Working on it',
          },
        ],
      };

      finishMessageStreaming.mockClear();

      registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => [assistantEntry],
          recheckSessionStatus,
        })
      );

      handlers.get('session.next.text.ended')?.({
        properties: { sessionID: 'session-1' },
      });
      flushSolid();
      // A tool call arrives before the quiet window elapses - the turn is not done.
      handlers.get('session.next.tool.called')?.({
        properties: { sessionID: 'session-1', assistantMessageID: 'assistant-1', callID: 'call-1' },
      });
      flushSolid();

      vi.advanceTimersByTime(600);
      flushSolid();

      expect(finishMessageStreaming).not.toHaveBeenCalled();
      expect(recheckSessionStatus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles a terminal v2 step end when no idle event arrives', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const updateUsageLimitState = vi.fn();
    const clearPendingAbort = vi.fn();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    let assistantEntry: MessageEntry = createAssistantEntry();

    upsertMessageInfo.mockClear();
    upsertMessageInfo.mockImplementation((info: Message) => {
      assistantEntry = { ...assistantEntry, info };
    });
    finishMessageStreaming.mockClear();
    markLoadingActivity.mockClear();
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        setSessionStatusEntry,
        updateUsageLimitState,
        clearPendingAbort,
        syncSession,
        shouldResyncSessionAfterIdle: () => true,
        syncSessionMessages,
      })
    );

    handlers.get('session.next.step.ended')?.({
      seq: 1,
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        finish: 'stop',
        cost: 0.25,
        tokens: {
          input: 10,
          output: 2,
          reasoning: 1,
          cache: { read: 3, write: 4 },
          total: 20,
        },
        timestamp: 3,
      },
    });
    flushSolid();

    expect(upsertMessageInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'assistant-1',
        cost: 0.25,
        finish: 'stop',
        tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 }, total: 20 },
        time: { created: 1, completed: 3 },
      })
    );
    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(clearPendingAbort).toHaveBeenCalledWith('session-1');
    expect(updateUsageLimitState).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(syncSession).toHaveBeenCalledWith('session-1');
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(markLoadingActivity).not.toHaveBeenCalled();
    expect(startLoading).not.toHaveBeenCalled();
    expect(stopLoading).toHaveBeenCalledTimes(1);

    upsertMessageInfo.mockReset();
  });

  it('settles a terminal step-finish part when no idle event arrives', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const updateUsageLimitState = vi.fn();
    const clearPendingAbort = vi.fn();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    let assistantEntry: MessageEntry = createAssistantEntry();

    upsertMessageInfo.mockClear();
    upsertMessageInfo.mockImplementation((info: Message) => {
      assistantEntry = { ...assistantEntry, info };
    });
    upsertPart.mockClear();
    finishMessageStreaming.mockClear();
    markLoadingActivity.mockClear();
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        setSessionStatusEntry,
        updateUsageLimitState,
        clearPendingAbort,
        syncSession,
        shouldResyncSessionAfterIdle: () => true,
        syncSessionMessages,
      })
    );

    handlers.get('message.part.updated')?.({
      properties: {
        timestamp: 3,
        part: {
          id: 'step-finish-1',
          sessionID: 'session-1',
          messageID: 'assistant-1',
          type: 'step-finish',
          reason: 'stop',
          cost: 0.5,
          tokens: { input: 15, output: 3, reasoning: 2, cache: { read: 4, write: 5 } },
        },
      },
    });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'step-finish-1',
        type: 'step-finish',
        reason: 'stop',
      })
    );
    expect(upsertMessageInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'assistant-1',
        cost: 0.5,
        finish: 'stop',
        tokens: { input: 15, output: 3, reasoning: 2, cache: { read: 4, write: 5 } },
        time: { created: 1, completed: 3 },
      })
    );
    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(clearPendingAbort).toHaveBeenCalledWith('session-1');
    expect(updateUsageLimitState).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(syncSession).toHaveBeenCalledWith('session-1');
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(startLoading).not.toHaveBeenCalled();
    expect(stopLoading).toHaveBeenCalledTimes(1);

    upsertMessageInfo.mockReset();
  });

  it.each(['step-finish', 'step-ended', 'native-step-ended'] as const)(
    'does not let terminal %s end known busy or retrying execution',
    (event) => {
      const handlers = installHandlers();
      flushSolid();
      let assistantEntry: MessageEntry = createAssistantEntry();
      const recheckSessionStatus = vi.fn().mockResolvedValue(undefined);
      const setSessionStatusEntry = vi.fn();
      const cleanups = registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => [assistantEntry],
          getSessionStatus: () => ({ type: 'busy' }),
          setSessionStatusEntry,
          recheckSessionStatus,
        })
      );
      upsertMessageInfo.mockImplementation((info: Message) => {
        assistantEntry = { ...assistantEntry, info };
      });
      finishMessageStreaming.mockClear();
      stopLoading.mockClear();
      try {
        if (event === 'step-finish') {
          emitServerEvent(handlers, 'message.part.updated', {
            properties: {
              timestamp: 3,
              part: {
                id: 'terminal-step',
                sessionID: 'session-1',
                messageID: 'assistant-1',
                type: 'step-finish',
                reason: 'stop',
                cost: 0,
                tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
              },
            },
          });
        } else {
          emitServerEvent(handlers, 'session.next.step.ended', {
            properties: {
              sessionID: 'session-1',
              assistantMessageID: 'assistant-1',
              finish: 'stop',
              executionContinues: event === 'native-step-ended',
              timestamp: 3,
            },
          });
        }
        expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
        expect(stopLoading).not.toHaveBeenCalled();
        if (event !== 'native-step-ended') {
          expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
          expect(recheckSessionStatus).toHaveBeenCalledWith('session-1');
        }

        const retry = { type: 'retry', attempt: 1, next: 10, message: 'Retrying' } as const;
        emitServerEvent(handlers, 'session.status', {
          properties: { sessionID: 'session-1', status: retry },
        });
        expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', retry);
        expect(stopLoading).not.toHaveBeenCalled();

        emitServerEvent(handlers, 'session.status', {
          properties: { sessionID: 'session-1', status: { type: 'idle' } },
        });
        expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
      } finally {
        upsertMessageInfo.mockReset();
        for (const cleanup of cleanups) cleanup();
      }
    }
  );

  it('keeps tool-call step-finish parts in progress', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    let assistantEntry: MessageEntry = createAssistantEntry();

    upsertMessageInfo.mockClear();
    upsertMessageInfo.mockImplementation((info: Message) => {
      assistantEntry = { ...assistantEntry, info };
    });
    upsertPart.mockClear();
    finishMessageStreaming.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        setSessionStatusEntry,
      })
    );

    handlers.get('message.part.updated')?.({
      properties: {
        part: {
          id: 'step-finish-1',
          sessionID: 'session-1',
          messageID: 'assistant-1',
          type: 'step-finish',
          reason: 'tool-calls',
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'step-finish-1',
        type: 'step-finish',
        reason: 'tool-calls',
      })
    );
    expect(upsertMessageInfo).not.toHaveBeenCalled();
    expect(finishMessageStreaming).not.toHaveBeenCalled();
    expect(setSessionStatusEntry).not.toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();

    upsertMessageInfo.mockReset();
  });

  it('ignores replayed v2 parts after a terminal step completes the assistant message', () => {
    const handlers = installHandlers();
    flushSolid();
    let assistantEntry: MessageEntry = createAssistantEntry();

    upsertMessageInfo.mockClear();
    upsertMessageInfo.mockImplementation((info: Message) => {
      assistantEntry = { ...assistantEntry, info };
    });
    upsertPart.mockClear();
    markLoadingActivity.mockClear();
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
      })
    );

    handlers.get('session.next.step.ended')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        finish: 'stop',
        timestamp: 3,
      },
    });
    flushSolid();
    upsertPart.mockClear();
    markLoadingActivity.mockClear();
    startLoading.mockClear();
    stopLoading.mockClear();

    handlers.get('session.next.text.ended')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        textID: 'text-replay',
        text: 'stale replay',
      },
    });
    flushSolid();

    expect(upsertPart).not.toHaveBeenCalled();
    expect(markLoadingActivity).not.toHaveBeenCalled();
    expect(startLoading).not.toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();

    upsertMessageInfo.mockReset();
  });

  it('keeps tool-call v2 step ends in progress', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        setSessionStatusEntry,
        syncSessionMessages,
      })
    );

    handlers.get('session.next.step.ended')?.({
      seq: 1,
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        finish: 'tool_calls',
      },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();
    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'does not settle a newer assistant from a delayed terminal step (older loaded: %s)',
    (olderLoaded) => {
      const handlers = installHandlers();
      flushSolid();
      const setSessionStatusEntry = vi.fn();
      const assistantEntry = createAssistantEntry();
      assistantEntry.info.time.created = 10;
      const olderEntry = createAssistantEntry();
      olderEntry.info.id = 'older-assistant';
      upsertMessageInfo.mockClear();
      finishMessageStreaming.mockClear();
      stopLoading.mockClear();
      registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => (olderLoaded ? [olderEntry, assistantEntry] : [assistantEntry]),
          setSessionStatusEntry,
        })
      );

      handlers.get('session.next.step.ended')?.({
        properties: {
          sessionID: 'session-1',
          assistantMessageID: 'older-assistant',
          finish: 'stop',
          timestamp: 3,
        },
      });
      flushSolid();

      expect(upsertMessageInfo).not.toHaveBeenCalled();
      expect(finishMessageStreaming).not.toHaveBeenCalled();
      expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
      expect(stopLoading).not.toHaveBeenCalled();
    }
  );

  it('settles terminal v2 step ends against the latest legacy assistant when ids differ', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const updateUsageLimitState = vi.fn();
    const clearPendingAbort = vi.fn();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    let assistantEntry: MessageEntry = createAssistantEntry();

    upsertMessageInfo.mockClear();
    upsertMessageInfo.mockImplementation((info: Message) => {
      assistantEntry = { ...assistantEntry, info };
    });
    finishMessageStreaming.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [assistantEntry],
        setSessionStatusEntry,
        updateUsageLimitState,
        clearPendingAbort,
        syncSession,
        shouldResyncSessionAfterIdle: () => true,
        syncSessionMessages,
      })
    );

    handlers.get('session.next.step.ended')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'v2-assistant-1',
        finish: 'stop',
        timestamp: 3,
      },
    });
    flushSolid();

    expect(upsertMessageInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'assistant-1',
        time: { created: 1, completed: 3 },
      })
    );
    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(clearPendingAbort).toHaveBeenCalledWith('session-1');
    expect(updateUsageLimitState).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(syncSession).toHaveBeenCalledWith('session-1');
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(stopLoading).toHaveBeenCalledTimes(1);

    upsertMessageInfo.mockReset();
  });

  it('completes a pending terminal step after sync without ending newer execution', async () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const updateUsageLimitState = vi.fn();
    const clearPendingAbort = vi.fn();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const recheckSessionStatus = vi.fn().mockResolvedValue(undefined);
    let messages: MessageEntry[] = [createUserEntry()];
    const assistantEntry = createAssistantEntry();
    const syncSessionMessages = vi.fn(async () => {
      messages = [assistantEntry];
    });

    upsertMessageInfo.mockClear();
    upsertMessageInfo.mockImplementation((info: Message) => {
      messages = [{ ...assistantEntry, info }];
    });
    finishMessageStreaming.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => messages,
        setSessionStatusEntry,
        updateUsageLimitState,
        clearPendingAbort,
        syncSession,
        shouldResyncSessionAfterIdle: () => true,
        syncSessionMessages,
        recheckSessionStatus,
      })
    );

    handlers.get('session.next.step.ended')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'v2-assistant-1',
        finish: 'stop',
        timestamp: 3,
      },
    });
    flushSolid();

    await waitFor(() => {
      expect(upsertMessageInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'assistant-1',
          time: { created: 1, completed: 3 },
        })
      );
    });
    flushSolid();
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
    expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(clearPendingAbort).not.toHaveBeenCalled();
    expect(updateUsageLimitState).not.toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(syncSession).not.toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();
    expect(recheckSessionStatus).toHaveBeenCalledWith('session-1');

    upsertMessageInfo.mockReset();
  });

  it('does not settle an older assistant when a newer user prompt is latest', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    upsertMessageInfo.mockClear();
    finishMessageStreaming.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createAssistantEntry(), createUserEntry({ id: 'user-2' })],
        setSessionStatusEntry,
        syncSessionMessages,
      })
    );

    handlers.get('session.next.step.ended')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'v2-assistant-1',
        finish: 'stop',
      },
    });
    flushSolid();

    expect(upsertMessageInfo).not.toHaveBeenCalled();
    expect(finishMessageStreaming).not.toHaveBeenCalled();
    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'busy' });
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('marks inactive sessions busy from progress events without active message work', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const setSessionStatusEntry = vi.fn();
    const clearUsageLimitOnResumedProgress = vi.fn();

    markLoadingActivity.mockClear();
    startLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSessionMessages,
        setSessionStatusEntry,
        clearUsageLimitOnResumedProgress,
      })
    );

    handlers.get('session.next.text.delta')?.({
      properties: {
        sessionID: 'background-session',
        text: 'streaming response',
      },
    });
    flushSolid();
    handlers.get('session.next.reasoning.delta')?.({
      properties: {
        sessionID: 'reasoning-session',
        reasoningID: 'reasoning-1',
        delta: 'thinking',
      },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenNthCalledWith(1, 'background-session', {
      type: 'busy',
    });
    expect(setSessionStatusEntry).toHaveBeenNthCalledWith(2, 'reasoning-session', {
      type: 'busy',
    });
    expect(clearUsageLimitOnResumedProgress).toHaveBeenNthCalledWith(1, 'background-session', {
      type: 'busy',
    });
    expect(clearUsageLimitOnResumedProgress).toHaveBeenNthCalledWith(2, 'reasoning-session', {
      type: 'busy',
    });
    expect(markLoadingActivity).not.toHaveBeenCalled();
    expect(startLoading).not.toHaveBeenCalled();
    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('re-syncs todos from messages when todo.updated arrives for an active reply', () => {
    const handlers = installHandlers();

    const syncTodosFromMessages = vi.fn();

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-1',
      getSessionStatus: () => undefined,
      isSessionTreeStatusWorking: () => false,
      getMessages: () => [
        {
          info: {
            id: 'assistant-1',
            sessionID: 'session-1',
            role: 'assistant',
            time: { created: 0 },
            parentID: 'user-1',
            modelID: 'model-1',
            providerID: 'provider-1',
            mode: 'default',
            path: { cwd: '/', root: '/' },
            cost: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
          parts: [],
        },
      ],
      syncTodosFromMessages,
    });

    handlers.get('todo.updated')?.({
      properties: {
        sessionID: 'session-1',
        todos: [{ id: 'todo-1', content: 'sync me', status: 'pending', priority: 'medium' }],
      },
    });
    flushSolid();

    expect(syncTodosFromMessages).toHaveBeenCalledTimes(1);
  });

  it('marks the session idle and resyncs messages when the active reply still looks unfinished', () => {
    const handlers = installHandlers();

    const setSessionStatusEntry = vi.fn();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const handoffTodosToMessages = vi.fn().mockReturnValue(true);

    markSessionSeen.mockClear();

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-1',
      getSessionStatus: () => undefined,
      isSessionTreeStatusWorking: () => false,
      getMessages: () => [createAssistantEntry()],
      handoffTodosToMessages,
      setSessionStatusEntry,
      shouldResyncSessionAfterIdle: () => true,
      syncSessionMessages,
    });

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(markSessionSeen).toHaveBeenCalledWith('session-1');
    expect(handoffTodosToMessages).toHaveBeenCalledTimes(1);
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('refreshes todos when the active session becomes idle', () => {
    const handlers = installHandlers();
    flushSolid();
    const messages = [createCompletedAssistantEntry(1, 2)];
    const syncTodosForSession = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => messages,
        syncTodosForSession,
      })
    );

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(syncTodosForSession).toHaveBeenCalledWith('session-1', messages);
  });

  it('settles the status idle and legacy idle completion wave once', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const repairSessionTitle = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);
    const handoffTodosToMessages = vi.fn().mockReturnValue(true);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createAssistantEntry()],
        syncSession,
        repairSessionTitle,
        shouldResyncSessionAfterIdle: () => true,
        syncSessionMessages,
        handoffTodosToMessages,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'idle' } },
    });
    flushSolid();
    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(syncSession).toHaveBeenCalledOnce();
    expect(repairSessionTitle).toHaveBeenCalledOnce();
    expect(syncSessionMessages).toHaveBeenCalledOnce();
    expect(handoffTodosToMessages).toHaveBeenCalledOnce();
  });

  it('settles the latest active assistant message when the session becomes idle', () => {
    const handlers = installHandlers();
    flushSolid();

    upsertMessageInfo.mockClear();
    finishMessageStreaming.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createAssistantEntry()],
      })
    );

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(upsertMessageInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'assistant-1',
        time: expect.objectContaining({ completed: expect.any(Number) }),
      })
    );
    expect(finishMessageStreaming).toHaveBeenCalledWith('assistant-1');
  });

  it('does not settle an older assistant when the latest session message is a user prompt', () => {
    const handlers = installHandlers();
    flushSolid();

    upsertMessageInfo.mockClear();
    finishMessageStreaming.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createAssistantEntry(), createUserEntry()],
      })
    );

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(upsertMessageInfo).not.toHaveBeenCalled();
    expect(finishMessageStreaming).not.toHaveBeenCalled();
  });

  it('does not mark the active session seen on idle while the session list is open', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const handoffTodosToMessages = vi.fn().mockReturnValue(true);

    markSessionSeen.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        handoffTodosToMessages,
        setSessionStatusEntry,
      })
    );

    setShowSessionPicker(true);
    flushSolid();
    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();
    setShowSessionPicker(false);
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(markSessionSeen).not.toHaveBeenCalled();
    expect(handoffTodosToMessages).toHaveBeenCalledTimes(1);
  });

  it('marks the active editor session seen on idle while the session list is open', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    // SAFETY: The fixture provides the initial host state read by the event handler.
    (window as { __initialWebviewState?: unknown }).__initialWebviewState = {
      webviewContext: {
        viewId: 'editor-1',
        surface: 'editor',
        initialRoute: { type: 'session', sessionId: 'session-1' },
      },
    };
    markSessionSeen.mockClear();
    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        setSessionStatusEntry,
      })
    );

    setShowSessionPicker(true);
    flushSolid();
    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();
    setShowSessionPicker(false);
    flushSolid();
    // SAFETY: The test removes the optional host-provided initial state from the window fixture.
    delete (window as { __initialWebviewState?: unknown }).__initialWebviewState;

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-1', { type: 'idle' });
    expect(markSessionSeen).toHaveBeenCalledWith('session-1');
  });

  it('does not resync messages on idle when the active session already looks settled', () => {
    const handlers = installHandlers();

    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-1',
      getSessionStatus: () => undefined,
      isSessionTreeStatusWorking: () => false,
      getMessages: () => [
        {
          info: {
            id: 'assistant-1',
            sessionID: 'session-1',
            role: 'assistant',
            time: { created: 1, completed: 2 },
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
          },
          parts: [],
        },
      ],
      shouldResyncSessionAfterIdle: () => true,
      syncSessionMessages,
    });

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('resyncs messages on idle when the active chat is empty', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [],
        shouldResyncSessionAfterIdle: () => true,
        syncSessionMessages,
      })
    );

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('resyncs messages on idle when todo handoff cannot reconcile local state', () => {
    const handlers = installHandlers();

    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    registerSessionEventHandlers({
      ...createDefaultDeps(),
      getActiveSessionId: () => 'session-1',
      getSessionStatus: () => undefined,
      isSessionTreeStatusWorking: () => false,
      getMessages: () => [
        {
          info: {
            id: 'user-1',
            sessionID: 'session-1',
            role: 'user',
            time: { created: 1 },
            agent: 'build',
            model: { providerID: 'openai', modelID: 'gpt-4o' },
          },
          parts: [],
        },
      ],
      handoffTodosToMessages: vi.fn().mockReturnValue(false),
      shouldResyncSessionAfterIdle: () => true,
      syncSessionMessages,
    });

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('keeps loading for a busy follow-up sent after the previous assistant completed', () => {
    const handlers = installHandlers();
    flushSolid();

    loadingStartedAt.mockReturnValueOnce(3);
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();

    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('keeps active parent loading when a child session is still working', () => {
    const handlers = installHandlers();
    flushSolid();

    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        isSessionInActiveTree: (sessionId) =>
          sessionId === 'session-parent' || sessionId === 'session-child',
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-child', status: { type: 'busy' } },
    });
    flushSolid();
    handlers.get('message.updated')?.({
      properties: {
        info: {
          ...createAssistantEntry({
            id: 'assistant-parent-1',
            sessionID: 'session-parent',
            time: { created: 1, completed: 2 },
          }).info,
        },
      },
    });
    flushSolid();

    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('does not treat the completed parent transcript tail as a completed child turn', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    loadingStartedAt.mockReturnValue(1);
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
        getSessionStatus: () => ({ type: 'idle' }),
        isSessionInActiveTree: (sessionId) =>
          sessionId === 'session-parent' || sessionId === 'session-child',
        setSessionStatusEntry,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-child', status: { type: 'busy' } },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-child', { type: 'busy' });
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();

    loadingStartedAt.mockReturnValue(null);
  });

  it('does not drop child progress because the parent transcript tail is completed', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    loadingStartedAt.mockReturnValue(1);
    startLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
        isSessionInActiveTree: (sessionId) =>
          sessionId === 'session-parent' || sessionId === 'session-child',
        setSessionStatusEntry,
      })
    );

    handlers.get('session.next.text.delta')?.({
      properties: { sessionID: 'session-child', text: 'child progress' },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-child', { type: 'busy' });
    expect(startLoading).toHaveBeenCalledTimes(1);

    loadingStartedAt.mockReturnValue(null);
  });

  it('accepts busy for a child session whose latest assistant already completed', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    loadingStartedAt.mockReturnValue(1);
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        getMessages: () => [
          createAssistantEntry({
            sessionID: 'session-child',
            time: { created: 1, completed: 2 },
            finish: 'stop',
          }),
        ],
        getSessionStatus: () => ({ type: 'idle' }),
        isSessionInActiveTree: (sessionId) =>
          sessionId === 'session-parent' || sessionId === 'session-child',
        setSessionStatusEntry,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-child', status: { type: 'busy' } },
    });
    flushSolid();

    expect(setSessionStatusEntry).toHaveBeenCalledWith('session-child', { type: 'busy' });
    expect(setSessionStatusEntry).not.toHaveBeenCalledWith('session-child', { type: 'idle' });
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();

    loadingStartedAt.mockReturnValue(null);
  });

  it('stops active parent loading when the last working child session becomes idle', () => {
    const handlers = installHandlers();
    flushSolid();

    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        isSessionInActiveTree: (sessionId) =>
          sessionId === 'session-parent' || sessionId === 'session-child',
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-child', status: { type: 'busy' } },
    });
    flushSolid();
    handlers.get('message.updated')?.({
      properties: {
        info: {
          ...createAssistantEntry({
            id: 'assistant-parent-1',
            sessionID: 'session-parent',
            time: { created: 1, completed: 2 },
          }).info,
        },
      },
    });
    flushSolid();

    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-child' } });
    flushSolid();

    expect(stopLoading).toHaveBeenCalledTimes(1);
  });

  it('uses snapshot status changes when checking whether the active tree is working', () => {
    const handlers = installHandlers();
    flushSolid();
    const statuses = new Map<string, SessionStatus>([['session-child', { type: 'busy' }]]);
    const activeTreeIds = new Set(['session-parent', 'session-child']);

    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        getSessionStatus: (sessionId) => statuses.get(sessionId),
        isSessionInActiveTree: (sessionId) => activeTreeIds.has(sessionId),
        isSessionTreeStatusWorking: () =>
          [...activeTreeIds].some((sessionId) => {
            const status = statuses.get(sessionId);
            return status?.type === 'busy' || status?.type === 'retry';
          }),
      })
    );

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-parent' } });
    flushSolid();

    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(stopLoading).not.toHaveBeenCalled();

    statuses.set('session-child', { type: 'idle' });
    flushSolid();
    handlers.get('session.idle')?.({ properties: { sessionID: 'session-parent' } });
    flushSolid();

    expect(stopLoading).toHaveBeenCalledTimes(1);
  });

  it('keeps loading for busy status when synced assistant already completed', () => {
    const handlers = installHandlers();
    flushSolid();

    loadingStartedAt.mockReturnValue(1);
    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();

    expect(stopLoading).not.toHaveBeenCalled();
    expect(startLoading).toHaveBeenCalledTimes(1);
    loadingStartedAt.mockReturnValue(null);
  });

  it('applies late part updates after completion without restarting loading', () => {
    const handlers = installHandlers();
    flushSolid();
    const completedAssistant = createCompletedAssistantEntry(1, 2);
    const latePart: Part = {
      id: 'text-1',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'text',
      text: 'done',
    };
    completedAssistant.parts = [latePart];

    loadingStartedAt.mockReturnValue(1);
    upsertPart.mockClear();
    startLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [completedAssistant],
      })
    );

    handlers.get('message.part.updated')?.({ properties: { part: latePart } });
    flushSolid();

    expect(upsertPart).toHaveBeenCalledWith(latePart);
    expect(startLoading).not.toHaveBeenCalled();
    loadingStartedAt.mockReturnValue(null);
  });

  it('applies late part deltas after completion without marking the session busy', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const completedAssistant = createCompletedAssistantEntry(1, 2);
    completedAssistant.parts = [
      {
        id: 'text-1',
        sessionID: 'session-1',
        messageID: 'assistant-1',
        type: 'text',
        text: 'done',
      },
    ];

    loadingStartedAt.mockReturnValueOnce(1);
    applyMessagePartDelta.mockClear();
    markLoadingActivity.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [completedAssistant],
        setSessionStatusEntry,
      })
    );

    handlers.get('message.part.delta')?.({
      properties: {
        sessionID: 'session-1',
        messageID: 'assistant-1',
        partID: 'text-1',
        delta: 'late',
        field: 'text',
      },
    });
    flushSolid();

    expect(setSessionStatusEntry).not.toHaveBeenCalled();
    expect(markLoadingActivity).not.toHaveBeenCalled();
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      'assistant-1',
      'text-1',
      'late',
      'session-1',
      'text'
    );
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('ignores late reasoning deltas after the assistant message already completed', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();

    loadingStartedAt.mockReturnValueOnce(1);
    applyMessagePartDelta.mockClear();
    markLoadingActivity.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [createCompletedAssistantEntry(1, 2)],
        setSessionStatusEntry,
      })
    );

    handlers.get('session.next.reasoning.delta')?.({
      properties: {
        sessionID: 'session-1',
        assistantMessageID: 'assistant-1',
        reasoningID: 'reasoning-1',
        delta: 'late',
      },
    });
    flushSolid();

    expect(setSessionStatusEntry).not.toHaveBeenCalled();
    expect(markLoadingActivity).not.toHaveBeenCalled();
    expect(applyMessagePartDelta).not.toHaveBeenCalled();
    expect(stopLoading).not.toHaveBeenCalled();
  });

  it('tracks session lifecycle events and active status transitions', () => {
    const handlers = installHandlers();
    flushSolid();
    const upsertSession = vi.fn();
    const removeDeletedSessionTree = vi.fn();
    const setSessionCompacting = vi.fn();
    const setSessionStatusEntry = vi.fn();
    const clearUsageLimitOnResumedProgress = vi.fn();
    const updateUsageLimitState = vi.fn();
    const clearPendingAbort = vi.fn();

    startLoading.mockClear();
    stopLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        upsertSession,
        setSessionCompacting,
        removeDeletedSessionTree,
        setSessionStatusEntry,
        clearUsageLimitOnResumedProgress,
        updateUsageLimitState,
        hasPendingAbort: (sessionId) => sessionId === 'session-1',
        clearPendingAbort,
      })
    );

    handlers.get('session.created')?.({
      properties: { info: { id: 'session-1', time: { compacting: true } } },
    });
    flushSolid();
    handlers.get('session.updated')?.({
      properties: { info: { id: 'session-1', time: { compacting: false } } },
    });
    flushSolid();
    handlers.get('session.deleted')?.({ properties: { info: { id: 'session-1' } } });
    flushSolid();
    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();
    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'idle' } },
    });
    flushSolid();

    expect(upsertSession).toHaveBeenCalledTimes(2);
    expect(setSessionCompacting).toHaveBeenCalledWith('session-1', false);
    expect(removeDeletedSessionTree).toHaveBeenCalledWith('session-1');
    expect(setSessionStatusEntry).toHaveBeenNthCalledWith(1, 'session-1', { type: 'busy' });
    expect(setSessionStatusEntry).toHaveBeenNthCalledWith(2, 'session-1', { type: 'idle' });
    expect(clearUsageLimitOnResumedProgress).toHaveBeenCalledWith('session-1', { type: 'busy' });
    expect(updateUsageLimitState).toHaveBeenCalledTimes(1);
    expect(startLoading).toHaveBeenCalledTimes(1);
    expect(clearPendingAbort).toHaveBeenCalledWith('session-1');
    expect(stopLoading).toHaveBeenCalledTimes(1);
  });

  it('syncs session state when OpenCode reports compaction completion', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncSession = vi.fn().mockResolvedValue(undefined);
    const syncSessionMessages = vi.fn().mockResolvedValue(undefined);

    setSessionCompactingStore.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        syncSession,
        syncSessionMessages,
      })
    );

    handlers.get('session.compacted')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();

    expect(setSessionCompactingStore).toHaveBeenCalledWith('session-1', false);
    expect(syncSession).toHaveBeenCalledWith('session-1');
    expect(syncSessionMessages).toHaveBeenCalledWith('session-1');
  });

  it('warns when post-event syncSession calls fail', async () => {
    const handlers = installHandlers();
    flushSolid();
    const failure = new Error('offline');
    const syncSession = vi.fn().mockRejectedValue(failure);
    logWarn.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'active-session',
        syncSession,
        syncSessionMessages: vi.fn().mockResolvedValue(undefined),
      })
    );

    handlers.get('session.idle')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();
    handlers.get('session.error')?.({
      properties: {
        sessionID: 'session-1',
        error: { name: 'UnknownError', data: { message: 'Command failed' } },
      },
    });
    flushSolid();
    handlers.get('session.compacted')?.({ properties: { sessionID: 'session-1' } });
    flushSolid();
    handlers.get('message.updated')?.({
      properties: {
        sessionID: 'background-session',
        info: {
          id: 'assistant-1',
          sessionID: 'background-session',
          role: 'assistant',
          time: { completed: 2 },
        },
      },
    });
    flushSolid();
    handlers.get('message.updated')?.({
      properties: {
        sessionID: 'active-session',
        info: {
          id: 'assistant-2',
          sessionID: 'active-session',
          role: 'assistant',
          time: { completed: 2 },
        },
      },
    });
    flushSolid();

    await waitFor(() => {
      expect(logWarn).toHaveBeenCalledWith('session-event syncSession after session.idle', failure);
      expect(logWarn).toHaveBeenCalledWith(
        'session-event syncSession after session.error',
        failure
      );
      expect(logWarn).toHaveBeenCalledWith(
        'session-event syncSession after session.compacted',
        failure
      );
      expect(logWarn).toHaveBeenCalledWith(
        'session-event syncSession after message.updated',
        failure
      );
      expect(logWarn).toHaveBeenCalledWith(
        'session-event syncSession after active message.updated',
        failure
      );
    });
    flushSolid();
  });

  it('merges sync session updates by sessionID without overwriting existing fields with nulls', () => {
    const handlers = installHandlers();
    flushSolid();
    const upsertSession = vi.fn();
    const setSessionCompacting = vi.fn();

    state.sessions = [
      {
        id: 'session-1',
        projectID: 'project-1',
        directory: '/repo',
        title: 'New Chat',
        version: '1',
        time: { created: 1, updated: 1 },
      },
    ];
    setState.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        upsertSession,
        setSessionCompacting,
      })
    );

    handlers.get('session.updated')?.({
      properties: {
        sessionID: 'session-1',
        info: {
          title: 'Updated title',
          version: null,
          agent: 'plan',
          time: { created: null, updated: 2 },
        },
      },
    });
    flushSolid();

    expect(upsertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'session-1',
        title: 'Updated title',
        version: '1',
        time: { created: 1, updated: 2 },
      })
    );
    expect(setSelectedAgent).toHaveBeenCalledWith('plan', {
      sessionId: 'session-1',
      persistGlobal: false,
      updateSelection: false,
      publishHost: false,
    });
  });

  it('routes message and agent-switch events through guarded agent synchronization', () => {
    const handlers = installHandlers();
    flushSolid();
    registerSessionEventHandlers(createDefaultDeps());
    setSelectedAgent.mockClear();

    emitServerEvent(handlers, 'message.updated', {
      properties: {
        info: { id: 'assistant-1', sessionID: 'session-1', role: 'assistant', agent: 'ask' },
      },
    });
    emitServerEvent(handlers, 'session.next.agent.switched', {
      properties: { sessionID: 'session-1', agent: 'build' },
    });

    expect(setSelectedAgent.mock.calls).toEqual(
      ['ask', 'build'].map((agent) => [
        agent,
        {
          sessionId: 'session-1',
          persistGlobal: false,
          updateSelection: false,
          publishHost: false,
        },
      ])
    );
  });

  it('ignores pending-abort status events before mutating state', () => {
    const handlers = installHandlers();
    flushSolid();
    const setSessionStatusEntry = vi.fn();
    const updateUsageLimitState = vi.fn();

    startLoading.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        shouldIgnorePendingAbortStatus: () => true,
        setSessionStatusEntry,
        updateUsageLimitState,
      })
    );

    handlers.get('session.status')?.({
      properties: { sessionID: 'session-1', status: { type: 'busy' } },
    });
    flushSolid();

    expect(setSessionStatusEntry).not.toHaveBeenCalled();
    expect(updateUsageLimitState).not.toHaveBeenCalled();
    expect(startLoading).not.toHaveBeenCalled();
  });

  it('aborts late-created child sessions when their parent is already stopping', async () => {
    const handlers = installHandlers();
    flushSolid();
    const upsertSession = vi.fn();
    const markPendingAbort = vi.fn();
    const setSessionStatusEntry = vi.fn();
    const abortRemoteSession = vi.fn(async () => true);

    registerSessionEventHandlers(
      createDefaultDeps({
        upsertSession,
        hasPendingAbort: (sessionId) => sessionId === 'session-1',
        markPendingAbort,
        setSessionStatusEntry,
        abortRemoteSession,
      })
    );

    handlers.get('session.created')?.({
      properties: {
        info: {
          id: 'child-1',
          projectID: 'project-1',
          directory: '/repo',
          parentID: 'session-1',
          title: 'Child',
          version: '1',
          time: { created: 0, updated: 0 },
        },
      },
    });
    flushSolid();

    expect(upsertSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'child-1', parentID: 'session-1' })
    );
    expect(markPendingAbort).toHaveBeenCalledWith('child-1');
    expect(setSessionStatusEntry).toHaveBeenCalledWith('child-1', { type: 'idle' });
    expect(abortRemoteSession).toHaveBeenCalledWith('child-1', '/repo');
  });

  it('clears session usage-limit state for non-limit errors and resumed assistant progress', () => {
    const handlers = installHandlers();
    flushSolid();
    const clearUsageLimitOnResumedProgress = vi.fn();
    const applyUsageLimitNotice = vi.fn();

    setSessionFailed.mockClear();
    setSessionUsageLimit.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        clearUsageLimitOnResumedProgress,
        applyUsageLimitNotice,
      })
    );

    handlers.get('message.updated')?.({
      properties: {
        info: {
          sessionID: 'session-1',
          role: 'assistant',
          error: { name: 'UnexpectedFailure' },
        },
      },
    });
    flushSolid();
    handlers.get('message.updated')?.({
      properties: {
        info: {
          sessionID: 'session-1',
          role: 'assistant',
        },
      },
    });
    flushSolid();

    expect(setSessionFailed).toHaveBeenNthCalledWith(1, 'session-1', true);
    expect(setSessionFailed).toHaveBeenNthCalledWith(2, 'session-1', false);
    expect(setSessionUsageLimit).toHaveBeenCalledWith('session-1', null);
    expect(clearUsageLimitOnResumedProgress).toHaveBeenCalledWith('session-1');
    expect(applyUsageLimitNotice).not.toHaveBeenCalled();
  });

  it('removes active-tree parts and messages and re-syncs todos from remaining messages', () => {
    const handlers = installHandlers();
    flushSolid();
    const remainingMessage = createUserEntry({ id: 'keep-message' });
    const removedMessage = createAssistantEntry({ id: 'remove-message' });
    const syncTodosFromMessages = vi.fn();

    removeMessage.mockClear();
    removeMessagePart.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [remainingMessage, removedMessage],
        syncTodosFromMessages,
      })
    );

    handlers.get('message.part.removed')?.({
      properties: { sessionID: 'session-1', messageID: 'remove-message', partID: 'part-1' },
    });
    flushSolid();
    handlers.get('message.removed')?.({
      properties: { sessionID: 'session-1', messageID: 'remove-message' },
    });
    flushSolid();

    expect(removeMessagePart).toHaveBeenCalledWith('session-1', 'remove-message', 'part-1');
    expect(removeMessage).toHaveBeenCalledWith('session-1', 'remove-message');
    expect(syncTodosFromMessages).toHaveBeenCalledTimes(2);
    expect(syncTodosFromMessages).toHaveBeenLastCalledWith();
  });

  it('defers local message removal while an edited replacement is pending', () => {
    const handlers = installHandlers();
    flushSolid();
    const remainingMessage = createUserEntry({ id: 'keep-message' });
    const removedMessage = createAssistantEntry({ id: 'remove-message' });
    const syncSessionMessages = vi.fn(async () => {});

    clearStreamingState.mockClear();
    replaceMessages.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        getMessages: () => [remainingMessage, removedMessage],
        isMessageRemovalDeferred: (_sessionId, messageId) => messageId === 'remove-message',
        syncSessionMessages,
      })
    );

    handlers.get('message.removed')?.({
      properties: { sessionID: 'session-1', messageID: 'remove-message' },
    });
    flushSolid();

    expect(clearStreamingState).not.toHaveBeenCalled();
    expect(replaceMessages).not.toHaveBeenCalled();
    expect(syncSessionMessages).not.toHaveBeenCalled();
  });

  it('removes a deleted message from cached pages and prompt history', () => {
    const handlers = installHandlers();
    flushSolid();
    const removedMessage = createUserEntry({ id: 'remove-message' });
    resetMessageWindowState();
    flushSolid();
    cacheSessionHistoryPage('session-1', 'page-cursor', [removedMessage]);
    setSessionHistoryPrompts('session-1', [removedMessage]);
    flushSolid();

    try {
      registerSessionEventHandlers(
        createDefaultDeps({
          getActiveSessionId: () => 'session-1',
          getMessages: () => [removedMessage],
        })
      );

      handlers.get('message.removed')?.({
        properties: { sessionID: 'session-1', messageID: 'remove-message' },
      });
      flushSolid();

      expect(takeCachedSessionHistoryPage('session-1', 'page-cursor')).toBeUndefined();
      expect(getSessionHistoryPrompts('session-1')).toEqual([]);
    } finally {
      resetMessageWindowState();
      flushSolid();
    }
  });

  it('normalizes fallback permission ids and tracks question lifecycle updates', () => {
    const handlers = installHandlers();
    flushSolid();
    const question = {
      id: 'question-1',
      sessionID: 'session-1',
      questions: [
        {
          question: 'Continue?',
          header: 'Confirm',
          options: [{ label: 'Yes', description: 'Proceed' }],
        },
      ],
    };

    addPermission.mockClear();
    removePermission.mockClear();
    upsertQuestion.mockClear();
    removeResolvedQuestion.mockClear();

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-1',
        shouldAutoApprovePermissions: () => false,
      })
    );

    handlers.get('permission.updated')?.({
      properties: {
        permissionID: 'perm-fallback',
        sessionID: 'session-1',
        permission: 'edit',
        patterns: ['src/app.ts'],
        tool: { messageID: 'msg-1', callID: 'call-1' },
      },
    });
    flushSolid();
    handlers.get('permission.replied')?.({ properties: { requestID: 'perm-fallback' } });
    flushSolid();
    handlers.get('question.asked')?.({ properties: question });
    flushSolid();
    handlers.get('question.replied')?.({ properties: { requestID: 'question-1' } });
    flushSolid();
    handlers.get('question.rejected')?.({ properties: { requestID: 'question-2' } });
    flushSolid();

    expect(addPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'perm-fallback',
        sessionID: 'session-1',
        title: 'edit src/app.ts',
        messageID: 'msg-1',
      })
    );
    expect(removePermission).toHaveBeenCalledWith('perm-fallback');
    expect(upsertQuestion).toHaveBeenCalledWith(question);
    expect(removeResolvedQuestion).toHaveBeenNthCalledWith(1, 'question-1');
    expect(removeResolvedQuestion).toHaveBeenNthCalledWith(2, 'question-2');
  });

  it('ignores settled todo updates and filters session diffs to the active tree', () => {
    const handlers = installHandlers();
    flushSolid();
    const syncTodosFromMessages = vi.fn();
    const setDiffs = vi.fn();
    const diff = {
      file: 'src/app.ts',
      before: 'before',
      after: 'after',
      additions: 1,
      deletions: 0,
    };

    registerSessionEventHandlers(
      createDefaultDeps({
        getActiveSessionId: () => 'session-parent',
        isSessionInActiveTree: (sessionId) =>
          sessionId === 'session-parent' || sessionId === 'session-child',
        getMessages: () => [
          createAssistantEntry({
            sessionID: 'session-child',
            time: { created: 1, completed: 2 },
          }),
        ],
        syncTodosFromMessages,
        setDiffs,
      })
    );

    handlers.get('todo.updated')?.({ properties: { sessionID: 'session-child', todos: [] } });
    flushSolid();
    handlers.get('session.diff')?.({
      properties: { sessionID: 'session-child', diff: [diff] },
    });
    flushSolid();
    handlers.get('session.diff')?.({
      properties: { sessionID: 'session-other', diff: [{ ...diff, file: 'src/other.ts' }] },
    });
    flushSolid();

    expect(syncTodosFromMessages).toHaveBeenCalledTimes(1);
    expect(syncTodosFromMessages).toHaveBeenCalledWith(undefined, {
      sessionID: 'session-child',
      todos: [],
    });
    expect(setDiffs).toHaveBeenCalledTimes(1);
    expect(setDiffs).toHaveBeenCalledWith([diff]);
  });
});
