import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Persistence } from '../shared/persistence';
import { QuotaContinuations } from './quota-continuations';

function setup() {
  const storage = new Map<string, unknown>();
  const persistence: Persistence = {
    // SAFETY: The Memento test double has the same generic read boundary as HostPersistence.
    get: <T>(key: string) => storage.get(key) as T | undefined,
    set(key, value) {
      storage.set(key, value);
    },
    remove(key) {
      storage.delete(key);
    },
  };
  const send = vi.fn(async () => {});
  const deps = {
    connected: vi.fn(() => true),
    prepare: vi.fn(async () => send),
    changed: vi.fn(),
    report: vi.fn(),
  };
  const entry = {
    sessionId: 'session-1',
    messageId: 'failed',
    resetAt: Date.now() + 60_000,
    model: { providerID: 'anthropic', modelID: 'model', variant: 'high' },
    agent: 'build',
    directory: '/repo',
  };
  const restore = () => new QuotaContinuations(persistence, deps);
  return { restore, entry, deps, send, persistence };
}

describe('scheduled quota continuation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('restores after reload, waits for reconnection and consumes once even if admission fails', async () => {
    const { restore, entry, deps, send } = setup();
    const original = restore();
    await original.update(entry);
    await original.dispose();
    deps.connected.mockReturnValue(false);
    const reopened = restore();
    expect(reopened.list()).toEqual([entry]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(deps.prepare).not.toHaveBeenCalled();
    deps.connected.mockReturnValue(true);
    send.mockRejectedValueOnce(new Error('response lost'));
    reopened.wake();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledOnce();
    expect(deps.report).toHaveBeenCalledOnce();
    await reopened.dispose();
    expect(restore().list()).toEqual([]);
  });

  it('can cancel after reload, then re-arm the same stopped turn', async () => {
    const { restore, entry, send } = setup();
    const original = restore();
    await original.update(entry);
    await original.dispose();
    const reopened = restore();
    await reopened.update({ ...entry, resetAt: null });
    await reopened.dispose();
    const cancelled = restore();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
    await cancelled.update({ ...entry, resetAt: Date.now() + 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledOnce();
    expect(cancelled.list()).toEqual([]);
  });

  it('backs off only the failed storage claim, even across wakeups and other sends', async () => {
    const { restore, entry, deps, send, persistence } = setup();
    const host = restore();
    await host.update(entry);
    const other = { ...entry, sessionId: 'session-2', resetAt: entry.resetAt + 2_000 };
    await host.update(other);
    vi.spyOn(persistence, 'set').mockRejectedValueOnce(new Error('write failed'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deps.report).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    host.wake();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(host.list()).toEqual([entry]);
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(27_999);
    expect(deps.prepare).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(host.list()).toEqual([]);
    await host.dispose();
  });

  it('honors cancellation while awaiting the final durable claim', async () => {
    const { restore, entry, send, persistence } = setup();
    const host = restore();
    await host.update(entry);
    let finishWrite!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    vi.spyOn(persistence, 'set').mockReturnValueOnce(pending);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(persistence.set).toHaveBeenCalled();
    const cancellation = host.update({ ...entry, resetAt: null });
    finishWrite();
    await cancellation;
    expect(send).not.toHaveBeenCalled();
    expect(host.list()).toEqual([]);
  });
});
