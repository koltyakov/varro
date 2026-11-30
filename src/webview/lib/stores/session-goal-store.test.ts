import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerEvent } from '../../../shared/protocol';
import type { SessionGoal } from '../../../shared/session-goal';
import { client } from '../client';
import {
  readSessionGoal,
  resetSessionGoalStoreForTests,
  takeSettledSessionGoal,
} from './session-goal-store';

const goal: SessionGoal = {
  id: 'goal-1',
  objective: 'Ship it',
  status: 'active',
  rounds: 0,
  maxRounds: 50,
  updatedAt: 1,
};

function dispatch(event: ServerEvent) {
  window.dispatchEvent(
    new MessageEvent('message', { data: { type: 'server/event', payload: event } })
  );
}

function emit(next: SessionGoal | null, sessionID = 'ses_one') {
  dispatch({ type: 'session.goal.updated', properties: { sessionID, goal: next } });
}

function pendingGoal() {
  let resolve!: (value: SessionGoal | null) => void;
  const promise = new Promise<SessionGoal | null>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  resetSessionGoalStoreForTests();
});

afterEach(() => {
  resetSessionGoalStoreForTests();
  vi.restoreAllMocks();
});

describe('readSessionGoal', () => {
  it('shares one in-flight read between callers for the same session and directory', async () => {
    const pending = pendingGoal();
    const read = vi.spyOn(client.session, 'goal').mockReturnValue(pending.promise);
    const first = readSessionGoal('ses_one', '/repo', { signal: new AbortController().signal });
    const second = readSessionGoal('ses_one', '/repo', { signal: new AbortController().signal });
    void readSessionGoal('ses_one', '/other', { signal: new AbortController().signal });

    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0]?.[1]?.directory).toBe('/repo');
    pending.resolve(goal);
    await expect(first).resolves.toEqual(goal);
    await expect(second).resolves.toEqual(goal);

    void readSessionGoal('ses_one', '/repo', { signal: new AbortController().signal });
    // A settled read is not cached; the next caller asks the server again.
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('cancels the read only after every caller releases it', () => {
    const read = vi.spyOn(client.session, 'goal').mockReturnValue(pendingGoal().promise);
    const opening = new AbortController();
    const row = new AbortController();
    void readSessionGoal('ses_one', '/repo', { signal: opening.signal });
    void readSessionGoal('ses_one', '/repo', { signal: row.signal });
    const signal = read.mock.calls[0]?.[1]?.signal;

    opening.abort();
    expect(signal?.aborted).toBe(false);
    row.abort();
    expect(signal?.aborted).toBe(true);

    void readSessionGoal('ses_one', '/repo', { signal: new AbortController().signal });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('hands a completed read to one later goal row, kept current by events', async () => {
    vi.spyOn(client.session, 'goal').mockResolvedValue(goal);
    await readSessionGoal('ses_one', '/repo', { signal: new AbortController().signal });

    emit({ ...goal, status: 'paused' });
    expect(takeSettledSessionGoal('ses_one', '/other')).toBeUndefined();
    expect(takeSettledSessionGoal('ses_one', '/repo')).toEqual({ ...goal, status: 'paused' });
    expect(takeSettledSessionGoal('ses_one', '/repo')).toBeUndefined();
  });

  it('does not keep a completed read that an event or reconnect superseded', async () => {
    const pending = pendingGoal();
    vi.spyOn(client.session, 'goal').mockReturnValueOnce(pending.promise).mockResolvedValue(goal);
    const read = readSessionGoal('ses_one', '/repo', { signal: new AbortController().signal });
    emit(null);
    pending.resolve(goal);
    await read;
    expect(takeSettledSessionGoal('ses_one', '/repo')).toBeUndefined();

    await readSessionGoal('ses_one', '/repo', { signal: new AbortController().signal });
    dispatch({ type: 'server.connected' });
    expect(takeSettledSessionGoal('ses_one', '/repo')).toBeUndefined();
  });

  it('starts a separate read when a fresh snapshot is required', () => {
    const read = vi.spyOn(client.session, 'goal').mockReturnValue(pendingGoal().promise);
    void readSessionGoal('ses_one', '/repo', { signal: new AbortController().signal });
    void readSessionGoal('ses_one', '/repo', {
      signal: new AbortController().signal,
      fresh: true,
    });
    expect(read).toHaveBeenCalledTimes(2);
  });
});
