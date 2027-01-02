import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceSessionStatusCoordinator } from './workspace-session-status-coordinator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('WorkspaceSessionStatusCoordinator', () => {
  it('shares concurrent status reads without coupling consumer cancellation', async () => {
    const coordinator = new WorkspaceSessionStatusCoordinator();
    const pending = deferred<unknown>();
    const load = vi.fn(() => pending.promise);
    const firstController = new AbortController();

    const first = coordinator.requestStatus('/repo', load, firstController.signal);
    const second = coordinator.requestStatus('/repo', load);
    firstController.abort(new Error('first view reloaded'));
    pending.resolve({ session: { type: 'busy' } });

    await expect(first).rejects.toThrow('first view reloaded');
    await expect(second).resolves.toEqual({ session: { type: 'busy' } });
    expect(load).toHaveBeenCalledOnce();
  });

  it('skips a removed directory until it exists again or the retry time passes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const root = await mkdtemp(join(tmpdir(), 'varro-missing-directory-'));
    try {
      const coordinator = new WorkspaceSessionStatusCoordinator();
      const directory = join(root, 'worktree');
      await expect(coordinator.isDirectoryMissing(directory, true)).resolves.toBe(false);

      coordinator.markDirectoryMissing(directory);
      await expect(coordinator.isDirectoryMissing(directory, true)).resolves.toBe(true);
      await writeFile(directory, 'a file, not the worktree');
      await expect(coordinator.isDirectoryMissing(directory, true)).resolves.toBe(true);
      await rm(directory);
      await mkdir(directory);
      // A server on another disk can miss a folder that exists here.
      await expect(coordinator.isDirectoryMissing(directory, false)).resolves.toBe(true);
      await expect(coordinator.isDirectoryMissing(directory, true)).resolves.toBe(false);

      coordinator.markDirectoryMissing(directory);
      vi.setSystemTime(Date.now() + 60_000);
      await expect(coordinator.isDirectoryMissing(directory, false)).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('sends another status read when the shared one is slow', async () => {
    vi.useFakeTimers();
    try {
      const coordinator = new WorkspaceSessionStatusCoordinator();
      const stuck = deferred<object>();
      const load = vi
        .fn<() => Promise<object>>()
        .mockReturnValueOnce(stuck.promise)
        .mockResolvedValue({ session: { type: 'idle' } });
      const first = coordinator.requestStatus('/repo', load);
      const joined = coordinator.requestStatus('/repo', load);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(coordinator.requestStatus('/repo', load)).resolves.toEqual({
        session: { type: 'idle' },
      });
      expect(load).toHaveBeenCalledTimes(2);
      stuck.resolve({ session: { type: 'busy' } });
      await expect(Promise.all([first, joined])).resolves.toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares a raw catalog and deduplicates forced refreshes', async () => {
    const coordinator = new WorkspaceSessionStatusCoordinator();
    const initialLoad = vi.fn(async () => [{ id: 'session-1', directory: '/repo' }]);

    const first = await coordinator.requestCatalog('/repo', initialLoad);
    const cached = await coordinator.requestCatalog('/repo', initialLoad);

    expect(cached).toBe(first);
    expect(initialLoad).toHaveBeenCalledOnce();

    const pending = deferred<unknown>();
    const refresh = vi.fn(() => pending.promise);
    const refreshes = [
      coordinator.requestCatalog('/repo', refresh, { force: true }),
      coordinator.requestCatalog('/repo', refresh, { force: true }),
      coordinator.requestCatalog('/repo', initialLoad),
    ];
    pending.resolve([
      { id: 'session-1', directory: '/repo' },
      { id: 'session-2', directory: '/repo' },
    ]);

    const [left, right, poll] = await Promise.all(refreshes);
    expect(left).toBe(right);
    expect(poll).toBe(left);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('replaces a session list read that is stuck, and keeps its late answer out of the cache', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const coordinator = new WorkspaceSessionStatusCoordinator();
      const stuck = deferred<object[]>();
      const load = vi
        .fn<() => Promise<object[]>>()
        .mockReturnValueOnce(stuck.promise)
        .mockResolvedValue([{ id: 'new' }]);
      const first = coordinator.requestCatalog('/repo', load);
      now.mockReturnValue(5_999);
      const joined = coordinator.requestCatalog('/repo', load, { force: true });
      now.mockReturnValue(6_000);
      const fresh = await coordinator.requestCatalog('/repo', load);
      expect(load).toHaveBeenCalledTimes(2);
      stuck.resolve([{ id: 'old' }]);
      const [left, right] = await Promise.all([first, joined]);
      expect(right).toBe(left);
      expect(fresh.readOrder).toBeGreaterThan(left.readOrder);
      expect(await coordinator.requestCatalog('/repo', load)).toBe(fresh);
    } finally {
      now.mockRestore();
    }
  });

  it('keeps a catalog longer only while the server reports no change to its sessions', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const coordinator = new WorkspaceSessionStatusCoordinator();
      const load = vi.fn(async () => []);
      const read = (revision?: number) => coordinator.requestCatalog('/repo', load, { revision });
      await read(1);
      now.mockReturnValue(60_999);
      await read(1);
      expect(load).toHaveBeenCalledTimes(1);
      // A changed or unknown revision falls back to the short lifetime.
      await read(2);
      expect(load).toHaveBeenCalledTimes(2);
      now.mockReturnValue(66_000);
      await read(undefined);
      expect(load).toHaveBeenCalledTimes(3);
      await read(2);
      now.mockReturnValue(71_000);
      await read(2);
      expect(load).toHaveBeenCalledTimes(4);
      now.mockReturnValue(131_000);
      await read(2);
      expect(load).toHaveBeenCalledTimes(5);
    } finally {
      now.mockRestore();
    }
  });

  it('expires catalogs without extending their lifetime on cache hits', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const coordinator = new WorkspaceSessionStatusCoordinator();
      const load = vi.fn(async () => []);
      const initial = await coordinator.requestCatalog('/repo', load);
      now.mockReturnValue(5_999);
      expect(await coordinator.requestCatalog('/repo', load)).toBe(initial);
      now.mockReturnValue(6_000);
      expect(await coordinator.requestCatalog('/repo', load)).not.toBe(initial);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it.each(['all', 'outside'])(
    'does not reuse or cache an invalidated %s in-flight catalog',
    async (kind) => {
      const coordinator = new WorkspaceSessionStatusCoordinator();
      const pending = deferred<unknown>();
      const oldRequest = coordinator.requestCatalog('/repo', () => pending.promise);
      if (kind === 'all') coordinator.clearCatalogs();
      else coordinator.clearCatalogsOutside(new Set(['/other']));

      const load = vi.fn(async () => [{ id: 'new-session' }]);
      const current = await coordinator.requestCatalog('/repo', load);
      pending.resolve([{ id: 'old-session' }]);
      await oldRequest;

      expect(await coordinator.requestCatalog('/repo', load)).toBe(current);
      expect(current.sessions).toEqual([{ id: 'new-session' }]);
      expect(load).toHaveBeenCalledOnce();
    }
  );

  it('retries failed refreshes instead of falling back to an expired catalog', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const coordinator = new WorkspaceSessionStatusCoordinator();
      await coordinator.requestCatalog('/repo', async () => []);
      now.mockReturnValue(6_000);
      const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
      await expect(coordinator.requestCatalog('/repo', load)).rejects.toThrow('offline');
      await expect(coordinator.requestCatalog('/repo', load)).resolves.toMatchObject({
        sessions: [],
      });
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });
});
