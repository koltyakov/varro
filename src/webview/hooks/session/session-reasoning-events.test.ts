import { flush } from 'solid-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as messagesStore from '../../lib/state-messages';
import { state } from '../../lib/app-state';
import { waitFor } from '../wait-for.test-support';
import type { AssistantMessage, MessageEntry, Part } from '../../types';
import type { ServerEvent } from '../../../shared/protocol';

const { serverEventsOn, upsertPart, applyMessagePartDelta, markLoadingActivity } = vi.hoisted(
  () => ({
    serverEventsOn: vi.fn(),
    upsertPart: vi.fn(),
    applyMessagePartDelta: vi.fn(),
    markLoadingActivity: vi.fn(),
  })
);

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise reasoning-event integration across store modules. */
vi.mock('../../lib/client', () => ({ serverEvents: { on: serverEventsOn } }));
vi.mock('../../lib/stores/session-store', () => ({
  sessionStore: {
    upsertPart,
    applyMessagePartDelta,
    beginReasoningReplay: (messageId: string, partId: string) =>
      messagesStore.beginReasoningReplay(messageId, partId),
  },
}));
vi.mock('../../lib/stores/ui-store', () => ({ uiStore: { markLoadingActivity } }));

const { registerReasoningEventHandlers } = await import('./session-reasoning-events');

const SESSION_ID = 'session-1';
const MESSAGE_ID = 'assistant-1';
const REASONING_ID = 'reasoning-1';

function assistantInfo(id: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id,
    sessionID: SESSION_ID,
    role: 'assistant',
    time: { created: 0 },
    parentID: 'user-1',
    modelID: 'model-1',
    providerID: 'provider-1',
    mode: 'default',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  };
}

function entry(id: string, overrides: Partial<AssistantMessage> = {}, parts: Part[] = []) {
  return { info: assistantInfo(id, overrides), parts } satisfies MessageEntry;
}

type Options = {
  messages?: MessageEntry[];
  syncSessionMessages?: () => Promise<void>;
  inActiveTree?: boolean;
  ignoreCompleted?: boolean;
  ignoreFinished?: boolean;
  pendingMessageSync?: () => Promise<void> | undefined;
};

type EventProperties = NonNullable<ServerEvent['properties']>;

function install(options: Options = {}) {
  const handlers = new Map<string, (data: { properties: EventProperties }) => void>();
  serverEventsOn.mockImplementation((event: string, handler: never) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  });

  const messages: MessageEntry[] = options.messages ?? [entry(MESSAGE_ID)];
  const logError = vi.fn();
  const markSessionProgress = vi.fn();
  const recordSessionMessageSnapshotMutation = vi.fn();
  const syncSessionMessages = options.syncSessionMessages ?? vi.fn().mockResolvedValue(undefined);

  // Reflect part creation so a second event in the same stream sees it.
  upsertPart.mockImplementation((part: Part) => {
    const owner = messages.find((message) => message.info.id === part.messageID);
    if (owner && !owner.parts.some((existing) => existing.id === part.id)) owner.parts.push(part);
  });

  const cleanups = registerReasoningEventHandlers({
    getMessages: () => options.messages ?? messages,
    syncSessionMessages,
    pendingMessageSync: options.pendingMessageSync,
    logError,
    isSessionInActiveTree: () => options.inActiveTree !== false,
    markSessionProgress,
    ignoreStaleProgressForCompletedMessage: () => options.ignoreCompleted === true,
    ignoreStaleProgressAfterFinishedAssistant: () => options.ignoreFinished === true,
    recordSessionMessageSnapshotMutation,
  });

  const emit = (event: string, properties: EventProperties) =>
    handlers.get(event)?.({ properties });

  return { cleanups, emit, handlers, logError, markSessionProgress, messages, syncSessionMessages };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('reasoning handler registration', () => {
  it('registers and returns a cleanup for each reasoning event', () => {
    const { cleanups, handlers } = install();

    expect([...handlers.keys()]).toEqual([
      'session.next.reasoning.started',
      'session.next.reasoning.delta',
      'session.next.reasoning.ended',
    ]);
    expect(cleanups).toHaveLength(3);

    for (const cleanup of cleanups) cleanup();
    expect(handlers.size).toBe(0);
  });
});

describe('session.next.reasoning.started', () => {
  it('creates an empty reasoning part and marks progress', () => {
    const harness = install();
    harness.emit('session.next.reasoning.started', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
    });

    expect(harness.markSessionProgress).toHaveBeenCalledWith(SESSION_ID);
    expect(markLoadingActivity).toHaveBeenCalledTimes(1);
    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: REASONING_ID,
        type: 'reasoning',
        text: '',
        time: { start: 0 },
        messageID: MESSAGE_ID,
        sessionID: SESSION_ID,
      })
    );
  });

  it('does not recreate a reasoning part that already exists', () => {
    const existing: Part = {
      id: REASONING_ID,
      sessionID: SESSION_ID,
      messageID: MESSAGE_ID,
      type: 'reasoning',
      text: 'already here',
      time: { start: 0 },
    };
    const harness = install({ messages: [entry(MESSAGE_ID, {}, [existing])] });

    harness.emit('session.next.reasoning.started', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
    });

    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('ignores events with no session id', () => {
    const harness = install();
    harness.emit('session.next.reasoning.started', { reasoningID: REASONING_ID });

    expect(harness.markSessionProgress).not.toHaveBeenCalled();
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('marks progress but does not project when the session is outside the active tree', () => {
    const harness = install({ inActiveTree: false });
    harness.emit('session.next.reasoning.started', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
    });

    expect(harness.markSessionProgress).toHaveBeenCalledWith(SESSION_ID);
    expect(markLoadingActivity).not.toHaveBeenCalled();
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('drops stale progress for an already-completed assistant message', () => {
    const harness = install({ ignoreCompleted: true });
    harness.emit('session.next.reasoning.started', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
    });

    expect(harness.markSessionProgress).not.toHaveBeenCalled();
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('drops unattributed progress after the assistant has finished', () => {
    const harness = install({ ignoreFinished: true });
    harness.emit('session.next.reasoning.started', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
    });

    expect(harness.markSessionProgress).not.toHaveBeenCalled();
    expect(upsertPart).not.toHaveBeenCalled();
  });
});

describe('session.next.reasoning.ended', () => {
  it('writes the authoritative reasoning text, replacing accumulated deltas', () => {
    const harness = install();
    harness.emit('session.next.reasoning.delta', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
      delta: 'partial thought',
    });
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      MESSAGE_ID,
      REASONING_ID,
      'partial thought',
      SESSION_ID,
      'text',
      'reasoning'
    );
    upsertPart.mockClear();

    harness.emit('session.next.reasoning.ended', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
      text: 'the complete reasoning',
    });

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: REASONING_ID,
        type: 'reasoning',
        text: 'the complete reasoning',
        time: { start: 0, end: expect.any(Number) },
        messageID: MESSAGE_ID,
      })
    );
  });

  it('leaves streamed text untouched when the ended event carries no text', () => {
    const existing: Part = {
      id: REASONING_ID,
      sessionID: SESSION_ID,
      messageID: MESSAGE_ID,
      type: 'reasoning',
      text: 'streamed so far',
      time: { start: 0 },
    };
    const harness = install({ messages: [entry(MESSAGE_ID, {}, [existing])] });

    harness.emit('session.next.reasoning.ended', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
    });

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'streamed so far',
        time: { start: 0, end: expect.any(Number) },
      })
    );
  });

  it('requires a reasoning id', () => {
    const harness = install();
    harness.emit('session.next.reasoning.ended', {
      sessionID: SESSION_ID,
      assistantMessageID: MESSAGE_ID,
      text: 'orphan',
    });

    expect(harness.markSessionProgress).toHaveBeenCalledWith(SESSION_ID);
    expect(upsertPart).not.toHaveBeenCalled();
  });
});

describe('reasoning message resolution', () => {
  it('attaches to the named assistant message even when a newer one is streaming', () => {
    const harness = install({
      messages: [entry(MESSAGE_ID), entry('assistant-2')],
    });

    harness.emit('session.next.reasoning.ended', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
      text: 'attributed',
    });

    expect(upsertPart).toHaveBeenCalledWith(expect.objectContaining({ messageID: MESSAGE_ID }));
  });

  it('falls back to the latest unfinished assistant message when unattributed', () => {
    const harness = install({
      messages: [
        entry('assistant-old', { time: { created: 0, completed: 10 } }),
        entry('assistant-latest'),
      ],
    });

    harness.emit('session.next.reasoning.ended', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      text: 'unattributed',
    });

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({ messageID: 'assistant-latest' })
    );
  });

  it.each([
    { recovered: 'Planning', deltas: ['Planning'], expected: 'Planning' },
    { recovered: 'Plann', deltas: ['Plan', 'ning', 'ning'], expected: 'Planningning' },
  ])(
    'replays only reasoning beyond the recovered "$recovered" before completion',
    async ({ recovered, deltas, expected }) => {
      messagesStore.replaceMessages([]);
      flush();
      const owner = {
        sessionID: SESSION_ID,
        reasoningID: REASONING_ID,
        assistantMessageID: MESSAGE_ID,
      };
      const harness = install({
        get messages() {
          return state.messages;
        },
        syncSessionMessages: async () => {
          await Promise.resolve();
          messagesStore.replaceMessages([
            entry(MESSAGE_ID, {}, [
              {
                sessionID: SESSION_ID,
                messageID: MESSAGE_ID,
                id: REASONING_ID,
                type: 'reasoning',
                text: recovered,
                time: { start: 1 },
              },
            ]),
          ]);
          flush();
        },
      });
      upsertPart.mockImplementation(messagesStore.upsertPart);
      applyMessagePartDelta.mockImplementation(messagesStore.applyMessagePartDelta);
      for (const delta of deltas) harness.emit('session.next.reasoning.delta', { ...owner, delta });
      await waitFor(() => expect(applyMessagePartDelta).toHaveBeenCalledTimes(deltas.length));
      messagesStore.finishMessageStreaming(MESSAGE_ID);
      flush();
      expect(state.messages[0]?.parts[0]).toMatchObject({ text: expected });
      harness.emit('session.next.reasoning.ended', { ...owner, text: expected, timestamp: 2 });
      flush();
      expect(state.messages[0]?.parts[0]).toMatchObject({ text: expected, time: { end: 2 } });
      applyMessagePartDelta.mockReset();
      messagesStore.clearMessages();
      flush();
    }
  );

  it('loads the named message without attaching its reasoning to the previous step', async () => {
    const messages = [entry('assistant-latest')];
    const syncSessionMessages = vi.fn().mockImplementation(async () => {
      messages.push(entry('assistant-missing'));
    });
    const harness = install({ messages, syncSessionMessages });

    harness.emit('session.next.reasoning.ended', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: 'assistant-missing',
      text: 'recovered',
    });

    expect(upsertPart).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(upsertPart).toHaveBeenCalledWith(
        expect.objectContaining({ messageID: 'assistant-missing', text: 'recovered' })
      )
    );
    expect(messages[0]?.parts).toEqual([]);
  });

  it('syncs messages and retries when no assistant message is loaded yet', async () => {
    const messages: MessageEntry[] = [];
    const syncSessionMessages = vi.fn().mockImplementation(async () => {
      messages.push(entry(MESSAGE_ID));
    });
    const harness = install({ messages, syncSessionMessages });

    harness.emit('session.next.reasoning.ended', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
      text: 'arrived late',
    });

    expect(upsertPart).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(syncSessionMessages).toHaveBeenCalledWith(SESSION_ID, { newestOnly: true })
    );
    await waitFor(() =>
      expect(upsertPart).toHaveBeenCalledWith(
        expect.objectContaining({ id: REASONING_ID, text: 'arrived late' })
      )
    );
  });

  it('uses the load that the start of the step already requested', async () => {
    const messages: MessageEntry[] = [];
    const pending = Promise.resolve().then(() => void messages.push(entry(MESSAGE_ID)));
    const harness = install({ messages, pendingMessageSync: () => pending });

    harness.emit('session.next.reasoning.started', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
    });

    await waitFor(() =>
      expect(upsertPart).toHaveBeenCalledWith(expect.objectContaining({ id: REASONING_ID }))
    );
    expect(harness.syncSessionMessages).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'fails', pending: () => Promise.reject(new Error('load failed')) },
    { name: 'does not bring the message', pending: () => Promise.resolve() },
  ])('loads the message itself when the load of the step $name', async ({ pending }) => {
    const messages: MessageEntry[] = [];
    const syncSessionMessages = vi.fn().mockImplementation(async () => {
      messages.push(entry(MESSAGE_ID));
    });
    const harness = install({ messages, syncSessionMessages, pendingMessageSync: pending });

    harness.emit('session.next.reasoning.started', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
    });

    await waitFor(() =>
      expect(upsertPart).toHaveBeenCalledWith(expect.objectContaining({ id: REASONING_ID }))
    );
    expect(syncSessionMessages).toHaveBeenCalledExactlyOnceWith(SESSION_ID, { newestOnly: true });
    expect(harness.logError).not.toHaveBeenCalled();
  });

  it('logs and gives up when the resync fails', async () => {
    const failure = new Error('sync failed');
    const harness = install({
      messages: [],
      syncSessionMessages: vi.fn().mockRejectedValue(failure),
    });

    harness.emit('session.next.reasoning.started', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
    });

    await waitFor(() =>
      expect(harness.logError).toHaveBeenCalledWith('syncSessionMessages', failure)
    );
    expect(upsertPart).not.toHaveBeenCalled();
  });
});

describe('late reasoning completion', () => {
  it.each([
    { name: 'settles a live thought in a finished message', end: undefined, updates: 1 },
    { name: 'ignores an already finished thought', end: 5, updates: 0 },
  ])('$name without marking progress', ({ end, updates }) => {
    const part: Part = {
      id: REASONING_ID,
      sessionID: SESSION_ID,
      messageID: MESSAGE_ID,
      type: 'reasoning',
      text: '**Planning**',
      time: { start: 1, end },
    };
    const harness = install({
      messages: [entry(MESSAGE_ID, {}, [part])],
      ignoreCompleted: true,
    });
    harness.emit('session.next.reasoning.ended', {
      sessionID: SESSION_ID,
      reasoningID: REASONING_ID,
      assistantMessageID: MESSAGE_ID,
      text: '**Planning**',
      timestamp: 9,
    });

    expect(upsertPart).toHaveBeenCalledTimes(updates);
    if (updates)
      expect(upsertPart).toHaveBeenCalledWith(
        expect.objectContaining({ id: REASONING_ID, time: { start: 1, end: 9 } })
      );
    expect(harness.markSessionProgress).not.toHaveBeenCalled();
    expect(markLoadingActivity).not.toHaveBeenCalled();
  });
});
