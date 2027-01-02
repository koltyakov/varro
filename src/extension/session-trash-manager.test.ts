/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These tests feed opaque persisted recycle-bin values and inspect controlled private state. */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AtomicFile from './atomic-file';
import { writeFileAtomic } from './atomic-file';
import { acquireFileLock } from './file-lock';
import {
  SESSION_TRASH_RETENTION_MS,
  SessionTrashManager,
  type SessionDeleteTarget,
} from './session-trash-manager';
import {
  createSharedDirectory,
  createWorkspacePersistence,
  settleWatchers,
} from './shared-marks.test-support';

/* oxlint-disable anti-slop/no-module-mocking -- Only save failures are injected; storage and locking use real isolated files. */
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('./atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof AtomicFile>();
  return { writeFileAtomic: vi.fn(actual.writeFileAtomic) };
});
/* oxlint-enable anti-slop/no-module-mocking */

function session(id: string, updated: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectID: 'project-1',
    directory: '/repo',
    title: id,
    version: '1',
    time: { created: updated - 1_000, updated },
    ...overrides,
  };
}

const LEGACY_KEY = 'varro.sessionTrash';
const LIVE_EVENT_ATTEMPTS = 30;
const LIVE_EVENT_WAIT_MS = 1_000;
let shared: ReturnType<typeof createSharedDirectory>;
const opened: SessionTrashManager[] = [];

function openWindow(options: { legacy?: unknown; changed?: (ids: string[]) => void } = {}) {
  const workspace = createWorkspacePersistence(
    options.legacy === undefined ? {} : { [LEGACY_KEY]: options.legacy }
  );
  const manager = new SessionTrashManager(
    workspace.persistence,
    async (root) => root,
    options.changed,
    shared.directory
  );
  opened.push(manager);
  return { manager, ...workspace };
}

/** Makes the next save of the shared bin fail while leaving reads intact. */
function failNextSave() {
  vi.mocked(writeFileAtomic).mockRejectedValueOnce(new Error('write failed'));
}

describe('SessionTrashManager', () => {
  beforeEach(() => {
    shared = createSharedDirectory();
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((manager) => manager.dispose()));
    shared.remove();
  });

  it('permanently deletes every session in a trashed tree', async () => {
    const { manager } = openWindow();
    const sessions = [
      session('root', 3_000),
      session('child-1', 2_000, { parentID: 'root' }),
      session('child-2', 1_000, { parentID: 'child-1' }),
    ];
    const deleteSession = vi.fn(async (_target: { id: string; directory?: string }) => undefined);

    await manager.moveToTrash('root', sessions, 5_000);
    await manager.deletePermanently('root', deleteSession);

    expect(deleteSession).toHaveBeenCalledTimes(3);
    expect(deleteSession.mock.calls.map(([target]) => target)).toEqual([
      { id: 'root', directory: '/repo' },
      { id: 'child-1', directory: '/repo' },
      { id: 'child-2', directory: '/repo' },
    ]);
    expect(manager.list()).toEqual([]);
  });

  it('ignores missing sessions while emptying the recycle bin', async () => {
    const { manager } = openWindow();
    const sessions = [session('root', 2_000), session('child', 1_000, { parentID: 'root' })];
    const deleteSession = vi.fn(async (target: { id: string; directory?: string }) => {
      if (target.id === 'child') throw new Error('404 Session not found');
    });

    await manager.moveToTrash('root', sessions, 5_000);
    const removed = await manager.empty(deleteSession);

    expect(deleteSession.mock.calls.map(([target]) => target)).toEqual([
      { id: 'root', directory: '/repo' },
      { id: 'child', directory: '/repo' },
    ]);
    expect(removed).toHaveLength(1);
    expect(manager.list()).toEqual([]);
  });

  it('restores trashed trees and unhides their sessions', async () => {
    const { manager } = openWindow();
    const sessions = [
      session('root', 3_000, { summary: { additions: 1, deletions: 2, files: 3 } }),
      session('child', 2_000, { parentID: 'root' }),
      session('visible', 1_000),
    ];

    const entry = await manager.moveToTrash('root', sessions, 5_000);

    expect(entry?.sessions.map(({ id }) => id)).toEqual(['root', 'child']);
    expect([...manager.hiddenSessionIds()].toSorted()).toEqual(['child', 'root']);
    expect(manager.filterVisibleSessions(sessions).map(({ id }) => id)).toEqual(['visible']);
    expect(
      Object.keys(
        manager.filterVisibleSessionStatuses({
          root: 'busy',
          child: 'idle',
          visible: 'idle',
        })
      )
    ).toEqual(['visible']);
    expect(
      manager
        .filterVisibleSessionRequests([
          { id: 'request-1', sessionID: 'root' },
          { id: 'request-2', sessionID: 'visible' },
        ])
        .map(({ id }) => id)
    ).toEqual(['request-2']);

    const restored = await manager.restore('root');

    expect(restored).toEqual(entry);
    expect(manager.isHidden('root')).toBe(false);
    expect(manager.list()).toEqual([]);
  });

  it('persists completed deletions when emptying fails on a later entry', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('first', [session('first', 1_000)], 6_000);
    await manager.moveToTrash('second', [session('second', 2_000)], 5_000);
    const deleteSession = vi.fn(async ({ id }: SessionDeleteTarget) => {
      if (id === 'second') throw new Error('503 temporary failure');
    });

    await expect(manager.empty(deleteSession)).rejects.toThrow('503 temporary failure');

    expect(deleteSession.mock.calls.map(([target]) => target.id)).toEqual(['first', 'second']);
    expect(manager.list().map(({ rootID }) => rootID)).toEqual(['second']);
    expect(manager.isHidden('first')).toBe(false);
    expect(manager.isHidden('second')).toBe(true);
    await expect(manager.restore('first')).resolves.toBeNull();

    const { manager: reloaded } = openWindow();
    expect(reloaded.list().map(({ rootID }) => rootID)).toEqual(['second']);
    deleteSession.mockClear();
    deleteSession.mockResolvedValue(undefined);
    await reloaded.empty(deleteSession);
    expect(deleteSession.mock.calls.map(([target]) => target.id)).toEqual(['second']);
    expect(reloaded.list()).toEqual([]);
  });

  it('replaces a child-first trash entry with its ancestor and restores the merged tree', async () => {
    const { manager } = openWindow();
    const sessions = [session('root', 3_000), session('child', 2_000, { parentID: 'root' })];

    await manager.moveToTrash('child', sessions, 4_000);
    const ancestor = await manager.moveToTrash('root', sessions, 5_000);

    expect(manager.list()).toHaveLength(1);
    expect(ancestor?.rootID).toBe('root');
    expect(ancestor?.sessions.map(({ id }) => id)).toEqual(['root', 'child']);
    await expect(manager.restore('root')).resolves.toEqual(ancestor);
    expect(manager.isHidden('root')).toBe(false);
    expect(manager.isHidden('child')).toBe(false);
  });

  it('deletes a child-first tree once after replacing it with its ancestor', async () => {
    const { manager } = openWindow();
    const sessions = [session('root', 3_000), session('child', 2_000, { parentID: 'root' })];
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => undefined);

    await manager.moveToTrash('child', sessions, 4_000);
    await manager.moveToTrash('root', sessions, 5_000);
    await manager.deletePermanently('root', deleteSession);

    expect(deleteSession.mock.calls.map(([target]) => target.id)).toEqual(['root', 'child']);
    expect(manager.list()).toEqual([]);
  });

  it('does not hide or unhide sessions when persistence fails', async () => {
    const { manager } = openWindow();
    failNextSave();

    await expect(manager.moveToTrash('root', [session('root', 1_000)], 5_000)).rejects.toThrow(
      'write failed'
    );
    expect(manager.list()).toEqual([]);

    const entry = await manager.moveToTrash('root', [session('root', 1_000)], 5_000);
    failNextSave();
    await expect(manager.restore('root')).rejects.toThrow('write failed');
    expect(manager.list()).toEqual([entry]);
    expect(manager.isHidden('root')).toBe(true);
  });

  it('keeps a recoverable trash entry when persistence fails after remote deletion', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('root', [session('root', 1_000)], 5_000);
    const deleteSession = vi
      .fn(async () => undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('404 Session not found'));
    failNextSave();

    await expect(manager.deletePermanently('root', deleteSession)).rejects.toThrow('write failed');
    expect(manager.list()).toMatchObject([{ rootID: 'root' }]);

    await expect(manager.deletePermanently('root', deleteSession)).resolves.toMatchObject({
      rootID: 'root',
    });
    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(manager.list()).toEqual([]);
  });

  it('cleans up only expired entries and retries failed evictions later', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('expired', [session('expired', 1_000)], 10_000);
    await manager.moveToTrash('fresh', [session('fresh', 2_000)], 50_000);

    const deleteSession = vi
      .fn(async (_target: { id: string; directory?: string }) => undefined)
      .mockRejectedValueOnce(new Error('temporary failure'));
    const now = 10_000 + SESSION_TRASH_RETENTION_MS + 1;

    await expect(manager.cleanupExpired(deleteSession, now)).resolves.toEqual([]);
    expect(manager.list().map(({ rootID }) => rootID)).toEqual(['fresh', 'expired']);

    await expect(manager.cleanupExpired(deleteSession, now)).resolves.toMatchObject([
      { rootID: 'expired' },
    ]);
    expect(deleteSession.mock.calls.map(([target]) => target)).toEqual([
      { id: 'expired', directory: '/repo' },
      { id: 'expired', directory: '/repo' },
    ]);
    expect(manager.list().map(({ rootID }) => rootID)).toEqual(['fresh']);
  });

  it('scopes UI list, restore, delete, and empty operations to one workspace', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('repo-root', [session('repo-root', 1_000)], 5_000);
    await manager.moveToTrash(
      'other-root',
      [session('other-root', 2_000, { directory: '/other' })],
      6_000
    );
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => undefined);

    expect(manager.list('/repo').map(({ rootID }) => rootID)).toEqual(['repo-root']);
    expect(manager.list('/other').map(({ rootID }) => rootID)).toEqual(['other-root']);
    await expect(manager.restore('other-root', '/repo')).resolves.toBeNull();
    await expect(
      manager.deletePermanently('other-root', deleteSession, '/repo')
    ).resolves.toBeNull();
    expect(deleteSession).not.toHaveBeenCalled();

    await expect(manager.empty(deleteSession, '/repo')).resolves.toMatchObject([
      { rootID: 'repo-root' },
    ]);
    expect(deleteSession).toHaveBeenCalledWith({ id: 'repo-root', directory: '/repo' });
    expect(manager.list().map(({ rootID }) => rootID)).toEqual(['other-root']);
    expect(manager.isHidden('repo-root')).toBe(false);
    expect(manager.isHidden('other-root')).toBe(true);
  });

  it('empties only selected entries when projects share a directory', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('current', [session('current', 1_000)], 5_000);
    await manager.moveToTrash(
      'older-project',
      [session('older-project', 2_000, { projectID: 'project-2' })],
      6_000
    );
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => true);

    await expect(manager.empty(deleteSession, '/repo', ['current'])).resolves.toMatchObject([
      { rootID: 'current' },
    ]);

    expect(deleteSession).toHaveBeenCalledExactlyOnceWith({ id: 'current', directory: '/repo' });
    expect(manager.list().map(({ rootID }) => rootID)).toEqual(['older-project']);
    expect(openWindow().manager.isHidden('older-project')).toBe(true);
  });

  it('keeps expiration cleanup global across workspace roots', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('repo-root', [session('repo-root', 1_000)], 5_000);
    await manager.moveToTrash(
      'other-root',
      [session('other-root', 2_000, { directory: '/other' })],
      6_000
    );
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => undefined);

    const removed = await manager.cleanupExpired(
      deleteSession,
      6_000 + SESSION_TRASH_RETENTION_MS + 1
    );

    expect(removed.map(({ rootID }) => rootID).toSorted()).toEqual(['other-root', 'repo-root']);
    expect(deleteSession.mock.calls.map(([target]) => target.directory).toSorted()).toEqual([
      '/other',
      '/repo',
    ]);
    expect(manager.list()).toEqual([]);
  });

  it.each([
    ['Windows drive', 'C:\\Projects\\Varro', 'c:/projects/VARRO/'],
    ['UNC share', '\\\\BuildServer\\Projects\\Varro', '//buildserver/PROJECTS/varro/'],
  ])('scopes trash operations using normalized %s identity', async (_label, stored, selected) => {
    const { manager } = openWindow();
    await manager.moveToTrash('root', [session('root', 1_000, { directory: stored })], 5_000);

    expect(manager.list(selected).map(({ rootID }) => rootID)).toEqual(['root']);
    await expect(manager.restore('root', selected)).resolves.toMatchObject({ rootID: 'root' });
    expect(manager.list()).toEqual([]);
  });

  it('drops corrupted persisted entries while loading valid recycle-bin state', () => {
    const legacy = [
      {
        rootID: 'broken-root',
        deletedAt: 1,
        expiresAt: 2,
        root: null,
        sessions: [],
      } as never,
      {
        rootID: 'root',
        deletedAt: 10,
        expiresAt: 20,
        root: session('root', 3_000),
        sessions: [session('root', 3_000)],
      } as never,
      {
        rootID: 'corrupt-tree',
        deletedAt: 10,
        expiresAt: 20,
        root: session('corrupt-tree', 3_000),
        sessions: [session('corrupt-tree', 3_000), { id: 'bad-session' }],
      } as never,
      {
        rootID: 'missing-fields',
        deletedAt: 'nope',
      } as never,
    ];

    const { manager } = openWindow({ legacy });

    expect(manager.list()).toMatchObject([
      {
        rootID: 'root',
        sessions: [{ id: 'root' }],
      },
    ]);
  });

  it('drops all persisted entries that overlap', () => {
    const child = session('child', 2_000, { parentID: 'root' });
    const legacy = [
      {
        rootID: 'root',
        deletedAt: 10,
        expiresAt: 20,
        root: session('root', 3_000),
        sessions: [session('root', 3_000), child],
      },
      {
        rootID: 'child',
        deletedAt: 11,
        expiresAt: 21,
        root: child,
        sessions: [child],
      },
    ];

    expect(openWindow({ legacy }).manager.list()).toEqual([]);
  });

  it('rejects a persisted tree containing an unrelated session before deletion', async () => {
    const legacy = [
      {
        rootID: 'root',
        deletedAt: 10,
        expiresAt: 20,
        root: session('root', 3_000),
        sessions: [session('root', 3_000), session('unrelated', 2_000)],
      },
    ];
    const { manager } = openWindow({ legacy });
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => undefined);

    await manager.empty(deleteSession);

    expect(manager.list()).toEqual([]);
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('ignores a malformed persisted recycle-bin container', () => {
    expect(openWindow({ legacy: { rootID: 'not-an-array' } }).manager.list()).toEqual([]);
  });

  it('shows moves and restores from other windows once it rereads the shared bin', async () => {
    const changed = vi.fn();
    const { manager } = openWindow();
    const { manager: other } = openWindow({ changed });
    const sessions = [session('root', 2_000), session('child', 1_000, { parentID: 'root' })];

    await manager.moveToTrash('root', sessions);
    expect(other.isHidden('child')).toBe(false);
    await other.refresh();
    expect(changed).toHaveBeenCalledExactlyOnceWith(['root', 'child']);
    expect(other.isHidden('child')).toBe(true);

    await expect(other.restore('root')).resolves.toMatchObject({ rootID: 'root' });
    expect(changed).toHaveBeenCalledOnce();
    expect(manager.isHidden('root')).toBe(true);
    await manager.refresh();
    expect(manager.isHidden('root')).toBe(false);
  });

  it(
    'notices moves from another window without being told to reread',
    async () => {
      const changed = vi.fn();
      const { manager } = openWindow();
      const { manager: other } = openWindow({ changed });
      await settleWatchers(other);

      // macOS can drop or delay file events while the disk is busy. Each attempt makes a new change
      // on the same watcher, and nothing here rereads the file, so any event that arrives counts.
      for (let attempt = 1; attempt <= LIVE_EVENT_ATTEMPTS; attempt += 1) {
        if (changed.mock.calls.length) break;
        await manager.moveToTrash(`root-${attempt}`, [session(`root-${attempt}`, 1_000)]);
        await vi
          .waitFor(() => expect(changed).toHaveBeenCalled(), LIVE_EVENT_WAIT_MS)
          .catch(() => undefined);
      }

      expect(changed).toHaveBeenCalled();
      expect(changed.mock.calls[0]?.[0]).toContain('root-1');
      expect(other.isHidden('root-1')).toBe(true);
    },
    LIVE_EVENT_ATTEMPTS * LIVE_EVENT_WAIT_MS + 10_000
  );

  it.each(['cleanup', 'delete', 'empty'] as const)(
    'does not permanently delete a chat restored in another window (%s)',
    async (action) => {
      const { manager } = openWindow();
      await manager.moveToTrash('root', [session('root', 1_000)], 5_000);
      // Never refreshed, so it still lists the chat after the restore.
      const { manager: stale } = openWindow();
      await manager.restore('root');
      expect(stale.isHidden('root')).toBe(true);
      const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => true);

      if (action === 'cleanup') await stale.cleanupExpired(deleteSession);
      else if (action === 'delete') await stale.deletePermanently('root', deleteSession);
      else await stale.empty(deleteSession);

      expect(deleteSession).not.toHaveBeenCalled();
      expect(stale.isHidden('root')).toBe(false);
    }
  );

  it('does not delete an expired chat that was restored and moved to the bin again', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('root', [session('root', 1_000)], 5_000);
    const { manager: stale } = openWindow();
    await manager.restore('root');
    await manager.moveToTrash('root', [session('root', 1_000)]);
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => true);

    await expect(stale.cleanupExpired(deleteSession)).resolves.toEqual([]);

    expect(deleteSession).not.toHaveBeenCalled();
    expect(stale.isHidden('root')).toBe(true);
  });

  it('makes a restore wait for a deletion in progress and report that the chat is gone', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('root', [session('root', 1_000)]);
    const { manager: other } = openWindow();
    let finishDelete: (() => void) | undefined;
    const deletion = manager.deletePermanently(
      'root',
      () => new Promise<void>((resolve) => (finishDelete = resolve))
    );
    await vi.waitFor(() => expect(finishDelete).toBeDefined());

    const settled = vi.fn();
    const restore = other.restore('root').finally(settled);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(settled).not.toHaveBeenCalled();
    finishDelete?.();

    await expect(deletion).resolves.toMatchObject({ rootID: 'root' });
    await expect(restore).resolves.toBeNull();
  });

  it('skips cleanup while another window holds the bin instead of delaying requests', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('first', [session('first', 1_000)], 5_000);
    await manager.moveToTrash('second', [session('second', 1_000)], 5_000);
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => true);
    const release = await acquireFileLock(join(shared.directory, 'trash.json.lock'));
    try {
      await expect(manager.cleanupExpired(deleteSession)).resolves.toEqual([]);
      expect(deleteSession).not.toHaveBeenCalled();
    } finally {
      await release();
    }
    await expect(manager.cleanupExpired(deleteSession)).resolves.toHaveLength(2);
  });

  it('keeps an expired chat for a while when this OpenCode server does not know it', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('root', [session('root', 1_000)], 5_000);
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => {
      throw new Error('404 Session not found');
    });
    const expired = 5_000 + SESSION_TRASH_RETENTION_MS + 1;

    await expect(manager.cleanupExpired(deleteSession, expired)).resolves.toEqual([]);
    expect(manager.isHidden('root')).toBe(true);
    await expect(
      manager.cleanupExpired(deleteSession, expired + 7 * SESSION_TRASH_RETENTION_MS)
    ).resolves.toMatchObject([{ rootID: 'root' }]);
  });

  it('gives migrated chats a full retention period and never hides restored ones again', async () => {
    const entry = (id: string, deletedAt: number) => ({
      rootID: id,
      deletedAt,
      expiresAt: deletedAt + SESSION_TRASH_RETENTION_MS,
      root: session(id, 1_000),
      sessions: [session(id, 1_000)],
    });
    const legacy = [entry('expired', 5_000), entry('restored', 5_000)];
    const migratedAt = Date.now();
    const first = openWindow({ legacy });
    await first.manager.refresh();
    expect(first.values.has(LEGACY_KEY)).toBe(false);
    await first.manager.restore('restored');

    const second = openWindow({ legacy });
    const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => true);
    await second.manager.refresh();
    await expect(second.manager.cleanupExpired(deleteSession)).resolves.toEqual([]);

    expect(deleteSession).not.toHaveBeenCalled();
    expect(second.manager.list().map(({ rootID }) => rootID)).toEqual(['expired']);
    expect(second.manager.list()[0]?.expiresAt).toBeGreaterThanOrEqual(
      migratedAt + 24 * 60 * 60 * 1000
    );
  });

  it.each(['delete', 'empty'] as const)(
    'does not delete a chat that was restored, continued and moved to the bin again (%s)',
    async (action) => {
      const { manager } = openWindow();
      await manager.moveToTrash('root', [session('root', 1_000)], 5_000);
      const { manager: stale } = openWindow();
      await manager.restore('root');
      await manager.moveToTrash(
        'root',
        [session('root', 3_000), session('new-child', 2_000, { parentID: 'root' })],
        6_000
      );
      const deleteSession = vi.fn(async (_target: SessionDeleteTarget) => true);

      if (action === 'delete')
        await expect(stale.deletePermanently('root', deleteSession)).resolves.toBeNull();
      else await expect(stale.empty(deleteSession)).resolves.toEqual([]);

      expect(deleteSession).not.toHaveBeenCalled();
      // The window now lists the current entry, so asking again deletes it.
      expect(stale.isHidden('new-child')).toBe(true);
      await expect(stale.deletePermanently('root', deleteSession)).resolves.not.toBeNull();
      expect(deleteSession).toHaveBeenCalledTimes(2);
    }
  );

  it('stops cleanup after the current chat when the window closes', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('first', [session('first', 1_000)], 5_000);
    await manager.moveToTrash('second', [session('second', 1_000)], 5_000);
    let finishDelete: (() => void) | undefined;
    const deleteSession = vi.fn(() => new Promise<void>((resolve) => (finishDelete = resolve)));
    const cleanup = manager.cleanupExpired(deleteSession);
    await vi.waitFor(() => expect(finishDelete).toBeDefined());

    const disposed = manager.dispose();
    finishDelete?.();
    await disposed;

    await expect(cleanup).resolves.toHaveLength(1);
    expect(deleteSession).toHaveBeenCalledOnce();
  });

  it('reports a chat that came back to the bin as a new entry', async () => {
    const changed = vi.fn();
    const { manager } = openWindow();
    await manager.moveToTrash('root', [session('root', 1_000)], 5_000);
    const { manager: other } = openWindow({ changed });
    await manager.restore('root');
    await manager.moveToTrash('root', [session('root', 3_000)], 6_000);

    await other.refresh();

    expect(changed).toHaveBeenCalledExactlyOnceWith([]);
    expect(other.list()).toMatchObject([{ rootID: 'root', deletedAt: 6_000 }]);
  });

  it('continues cleanup after an entry that used up the previous pass', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('old', [session('old', 1_000)], 5_000);
    await manager.moveToTrash('stuck', [session('stuck', 1_000)], 6_000);
    let clock = 0;
    const performanceNow = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const deleteSession = vi.fn(async ({ id }: SessionDeleteTarget) => {
      clock += 1_100;
      if (id === 'stuck') throw new Error('busy');
    });
    try {
      await expect(manager.cleanupExpired(deleteSession)).resolves.toEqual([]);
      await expect(manager.cleanupExpired(deleteSession)).resolves.toMatchObject([
        { rootID: 'old' },
      ]);
    } finally {
      performanceNow.mockRestore();
    }
    expect(deleteSession.mock.calls.map(([{ id }]) => id)).toEqual(['stuck', 'old']);
  });

  it('does not start cleanup that waited too long for other work on the bin', async () => {
    const { manager } = openWindow();
    await manager.moveToTrash('first', [session('first', 1_000)], 5_000);
    await manager.moveToTrash('second', [session('second', 1_000)], 6_000);
    let clock = 0;
    const performanceNow = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const cleanupDelete = vi.fn(async (_target: SessionDeleteTarget) => undefined);
    try {
      const manual = manager.deletePermanently('first', async () => {
        clock += 1_100;
      });
      const cleanup = manager.cleanupExpired(cleanupDelete);
      await manual;
      await expect(cleanup).resolves.toEqual([]);
    } finally {
      performanceNow.mockRestore();
    }
    expect(cleanupDelete).not.toHaveBeenCalled();
    expect(manager.list()).toHaveLength(1);
  });
});
