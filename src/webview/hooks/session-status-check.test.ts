import { storePath } from '@solidjs/signals';
import { flush as flushSolid } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isLoading,
  loadingLastActivityAt,
  resetDefaultAppState,
  setState,
  startLoading,
  state,
} from '../lib/state';
import { captureSessionStatusSnapshotTime, sessionStore } from '../lib/stores/session-store';
import type { MessageEntry, SessionStatus } from '../types';
import { createSessionMessageSyncCoordinator } from './session/session-effects';
import { SessionStatusOperations } from './session/session-status';

type Dependencies = ConstructorParameters<typeof SessionStatusOperations>[0];
type Statuses = Record<string, SessionStatus>;

const ID = 'session-1';

function turn(completed?: number): MessageEntry[] {
  return [
    {
      info: {
        id: 'user-1',
        sessionID: ID,
        role: 'user',
        time: { created: 1 },
        agent: 'build',
        model: { providerID: 'openai', modelID: 'gpt-4o' },
      },
      parts: [],
    },
    {
      info: {
        id: 'assistant-1',
        sessionID: ID,
        role: 'assistant',
        time: { created: 2, completed },
        parentID: 'user-1',
        modelID: 'gpt-4o',
        providerID: 'openai',
        mode: 'default',
        path: { cwd: '/repo', root: '/repo' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [],
    },
  ];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setMessages(messages: MessageEntry[]) {
  setState(storePath('messages', messages));
  flushSolid();
}

const snapshot = async (statuses: Statuses | Promise<Statuses>) => {
  const startedAt = captureSessionStatusSnapshotTime();
  return { statuses: await statuses, startedAt };
};

/** Uses the real stores: these cases depend on what they keep when an answer contradicts them. */
function operations(overrides: Partial<Dependencies>) {
  return new SessionStatusOperations({
    pendingAbortRetryAttempts: new Map(),
    deriveUsageLimitNoticeContext: () => null,
    refreshProviderLimit: async () => {},
    isDocumentVisible: () => true,
    shouldResyncSessionAfterIdle: () => true,
    syncSession: async () => {},
    syncSessionMessages: async () => {},
    restartSessionMessages: overrides.syncSessionMessages ?? (async () => {}),
    loadSessionStatuses: async () => ({}),
    loadFreshSessionStatusSnapshot: () => snapshot({}),
    loadSeparateSessionStatusSnapshot: () => snapshot({}),
    isActiveSession: (id) => state.activeSessionId === id,
    getMessages: () => state.messages,
    logError: vi.fn(),
    ...overrides,
  });
}

describe('session status checks', () => {
  let startedAt: number;

  beforeEach(() => {
    resetDefaultAppState();
    flushSolid();
    setState(storePath('activeSessionId', ID));
    setMessages(turn());
    sessionStore.setSessionStatusEntry(ID, { type: 'busy' });
    startedAt = Date.now() - 95_000;
    startLoading(startedAt);
    flushSolid();
  });

  afterEach(() => {
    resetDefaultAppState();
    flushSolid();
  });

  it('settles a missed completion once the finished reply loads', async () => {
    const { recheckSessionStatus } = operations({
      syncSessionMessages: async () => setMessages(turn(Date.now())),
    });
    await expect(recheckSessionStatus(ID)).resolves.toEqual({ state: 'idle' });
    flushSolid();
    expect(state.sessionStatus[ID]?.type).toBe('idle');
    expect(isLoading()).toBe(false);
  });

  it('keeps an unfinished turn without confirming it when the server is idle', async () => {
    await expect(operations({}).recheckSessionStatus(ID)).resolves.toEqual({
      state: 'inconclusive',
    });
    flushSolid();
    expect(state.sessionStatus[ID]?.type).toBe('busy');
    expect(isLoading()).toBe(true);
  });

  it('keeps a turn that started while the finished reply loaded', async () => {
    const { recheckSessionStatus } = operations({
      syncSessionMessages: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        sessionStore.setSessionStatusEntry(ID, { type: 'busy' });
        setMessages(turn(Date.now()));
      },
    });
    const { state: result } = await recheckSessionStatus(ID);
    flushSolid();
    expect(result).not.toBe('idle');
    expect(state.sessionStatus[ID]?.type).toBe('busy');
    expect(isLoading()).toBe(true);
  });

  it('does not count a check without the messages as activity', async () => {
    const { recheckSessionStatus } = operations({
      syncSessionMessages: async () => {
        throw new Error('offline');
      },
    });
    await expect(recheckSessionStatus(ID)).resolves.toEqual({ state: 'failed' });
    flushSolid();
    expect(isLoading()).toBe(true);
    expect(loadingLastActivityAt()).toBe(startedAt);
  });

  it('answers a separate check while a shared request and a message load are stuck', async () => {
    const stuck = deferred<Statuses>();
    const messages = deferred<void>();
    const loadSeparateSessionStatusSnapshot = vi.fn(() => snapshot({ [ID]: { type: 'busy' } }));
    const { recheckSessionStatus } = operations({
      loadSessionStatusSnapshot: () => snapshot(stuck.promise),
      loadSeparateSessionStatusSnapshot,
      syncBusySessionMessages: () => messages.promise,
    });
    const poll = recheckSessionStatus(ID);
    expect(recheckSessionStatus(ID)).toBe(poll);

    const { signal } = new AbortController();
    await expect(recheckSessionStatus(ID, { signal })).resolves.toEqual({ state: 'running' });
    expect(loadSeparateSessionStatusSnapshot).toHaveBeenCalledExactlyOnceWith(signal);
    messages.resolve();
    stuck.resolve({});
    await poll;
  });

  it('ignores a stuck answer that arrives after a separate check', async () => {
    const stuck = deferred<Statuses>();
    const { recheckSessionStatus } = operations({
      loadSessionStatusSnapshot: () => snapshot(stuck.promise),
      syncSessionMessages: async () => setMessages(turn(Date.now())),
    });
    const poll = recheckSessionStatus(ID);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const { signal } = new AbortController();
    await expect(recheckSessionStatus(ID, { signal })).resolves.toEqual({ state: 'idle' });

    stuck.resolve({ [ID]: { type: 'busy' } });
    await expect(poll).resolves.toEqual({ state: 'inconclusive' });
    flushSolid();
    expect(state.sessionStatus[ID]?.type).toBe('idle');
    expect(isLoading()).toBe(false);
  });

  it('settles a finished turn while an older message load and the metadata are stuck', async () => {
    const signals: AbortSignal[] = [];
    const messageSync = createSessionMessageSyncCoordinator((_id, _reasons, signal) => {
      signals.push(signal);
      if (signals.length === 1) return new Promise<void>(() => {});
      setMessages(turn(Date.now()));
      return Promise.resolve();
    });
    void messageSync.sync(ID);
    const { recheckSessionStatus } = operations({
      syncSession: () => new Promise<void>(() => {}),
      syncSessionMessages: (id) => messageSync.sync(id),
      restartSessionMessages: (id) => messageSync.restart(id),
    });
    const check = recheckSessionStatus(ID, { signal: new AbortController().signal });
    await expect(check).resolves.toEqual({ state: 'idle' });
    flushSolid();
    expect(isLoading()).toBe(false);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });
});
