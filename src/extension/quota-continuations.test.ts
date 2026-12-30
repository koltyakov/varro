import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaContinuation } from '../shared/protocol';
import { QuotaContinuations } from './quota-continuations';

function setup() {
  let entries: QuotaContinuation[] = [];
  const hosts = new Set<QuotaContinuations>();
  const save = async (next: QuotaContinuation[]) => {
    await storage.write();
    // The real pool parses new objects from the shared file.
    entries = structuredClone(next);
    for (const host of hosts) host.poolChanged();
  };
  const storage = { write: vi.fn(async () => {}) };
  const pool = {
    scheduled: () => entries.slice(),
    schedule: async (entry: QuotaContinuation) => {
      await save([...entries, entry]);
      return true;
    },
    take: async (sessionId: string, messageId: string) => {
      const find = () =>
        entries.find((item) => item.sessionId === sessionId && item.messageId === messageId);
      if (!find()) return false;
      await storage.write();
      const entry = find();
      if (!entry) return false;
      entries = entries.filter((item) => item !== entry);
      for (const host of hosts) host.poolChanged();
      return true;
    },
  };
  const send = vi.fn(async () => {});
  const deps = {
    connected: vi.fn(() => true),
    owns: vi.fn(() => true),
    prepare: vi.fn(async (_entry: QuotaContinuation, signal: AbortSignal) => async () => {
      signal.throwIfAborted();
      await send();
    }),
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
  const restore = (own: Partial<typeof deps> = {}) => {
    const host = new QuotaContinuations(pool, { ...deps, ...own });
    hosts.add(host);
    return host;
  };
  return { restore, entry, deps, send, storage };
}

describe('scheduled quota continuation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('restores after reload, waits for reconnection and consumes once even if admission fails', async () => {
    const { restore, entry, deps, send } = setup();
    const original = restore();
    await original.update(entry);
    original.dispose();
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
    reopened.dispose();
    expect(restore().list()).toEqual([]);
  });

  it('can cancel after reload, then re-arm the same stopped turn', async () => {
    const { restore, entry, send } = setup();
    const original = restore();
    await original.update(entry);
    original.dispose();
    const reopened = restore();
    await reopened.update({ ...entry, resetAt: null });
    reopened.dispose();
    const cancelled = restore();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
    await cancelled.update({ ...entry, resetAt: Date.now() + 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledOnce();
    expect(cancelled.list()).toEqual([]);
  });

  it('backs off only the failed storage claim, even across wakeups and other sends', async () => {
    const { restore, entry, deps, send, storage } = setup();
    const host = restore();
    await host.update(entry);
    const other = { ...entry, sessionId: 'session-2', resetAt: entry.resetAt + 2_000 };
    await host.update(other);
    storage.write.mockRejectedValueOnce(new Error('write failed'));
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
    host.dispose();
  });

  it('honors cancellation while awaiting the final durable claim', async () => {
    const { restore, entry, send, storage } = setup();
    const host = restore();
    await host.update(entry);
    let finishWrite!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    storage.write.mockReturnValueOnce(pending);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(storage.write).toHaveBeenCalled();
    const cancellation = host.update({ ...entry, resetAt: null });
    finishWrite();
    await cancellation;
    expect(send).not.toHaveBeenCalled();
    expect(host.list()).toEqual([]);
  });

  it('a Stop ends a Continue that is prepared but not sent', async () => {
    const { restore, entry, deps, send } = setup();
    let settle!: () => void;
    deps.prepare.mockImplementationOnce(async (_entry, signal) => async () => {
      await new Promise<void>((resolve) => {
        settle = resolve;
      });
      signal.throwIfAborted();
      await send();
    });
    const host = restore();
    await host.update(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.list()).toEqual([]);
    host.stopSession(entry.sessionId);
    settle();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('keeps a Continue whose preparation failed, then gives up', async () => {
    const { restore, entry, deps, send } = setup();
    deps.prepare.mockRejectedValue(new Error('no history'));
    const host = restore();
    await host.update(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.list()).toEqual([entry]);
    expect(deps.report).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(deps.prepare).toHaveBeenCalledTimes(3);
    expect(deps.report).toHaveBeenCalledOnce();
    expect(host.list()).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends once when several hosts prepare the same Continue', async () => {
    const { restore, entry, deps, send } = setup();
    deps.prepare.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return send;
    });
    const hosts = [restore(), restore(), restore()];
    await hosts[0]!.update(entry);
    await vi.advanceTimersByTimeAsync(60_020);
    expect(deps.prepare).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledOnce();
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('leaves a Continue of another workspace to the host that has it open', async () => {
    const { restore, entry, send } = setup();
    const other = restore({ owns: vi.fn(() => false) });
    await other.update(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
    expect(other.list()).toEqual([entry]);
    restore();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not send when another host stops the chat during preparation', async () => {
    const { restore, entry, deps, send } = setup();
    let finish!: () => void;
    deps.prepare.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return send;
    });
    const host = restore();
    await host.update(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    await restore().update({ ...entry, resetAt: null });
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).not.toHaveBeenCalled();
  });
});
