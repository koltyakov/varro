import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Persistence } from '../shared/persistence';
import { SessionReadStateStore } from './session-read-state-store';

// oxlint-disable-next-line anti-slop/no-module-mocking -- The store runs outside VS Code's output channel.
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

function storage() {
  const values = new Map<string, unknown>();
  const persistence: Persistence = {
    // SAFETY: This in-memory fixture stores the values supplied by Persistence callers.
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: vi.fn(<T>(key: string, value: T) => {
      values.set(key, value);
    }),
    remove: (key: string) => {
      values.delete(key);
    },
  };
  return { persistence, values };
}

describe('SessionReadStateStore', () => {
  it('shares concurrent reads between running hosts with independent mementos and across restarts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'varro-read-state-'));
    const changes = vi.fn();
    const folder = new SessionReadStateStore(storage().persistence, directory);
    const workspace = new SessionReadStateStore(storage().persistence, directory, changes);
    const reopened = new SessionReadStateStore(storage().persistence, directory);
    try {
      await Promise.all([folder.refresh(), workspace.refresh()]);
      await Promise.all([folder.set('chat', 100), workspace.set('other', 150)]);
      await folder.set('chat', 200);
      await vi.waitFor(() => expect(changes).toHaveBeenCalledWith({ chat: 200 }));
      await workspace.set('chat', 120);
      await reopened.refresh();
      expect(reopened.list()).toEqual({ chat: 200, other: 150 });
      expect(workspace.list()).toEqual(reopened.list());
    } finally {
      await Promise.all([folder.dispose(), workspace.dispose(), reopened.dispose()]);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('shares read timestamps across folder and workspace instances without regressing imported markers', async () => {
    const { persistence } = storage();
    const folder = new SessionReadStateStore(persistence);
    const workspace = new SessionReadStateStore(persistence);
    await folder.set('project-chat', 200);
    expect(workspace.list()).toEqual({ 'project-chat': 200 });
    await workspace.set('project-chat', 100);
    await workspace.set('second-folder-chat', 300);
    await folder.set('project-chat', 400);
    expect(new SessionReadStateStore(persistence).list()).toEqual({
      'project-chat': 400,
      'second-folder-chat': 300,
    });
  });

  it('validates saved timestamps and continues after a failed write', async () => {
    const { persistence, values } = storage();
    values.set('varro.sessionReadState', {
      valid: 0,
      negative: -1,
      invalid: '100',
      infinite: Infinity,
    });
    const store = new SessionReadStateStore(persistence);
    expect(store.list()).toEqual({ valid: 0 });
    vi.mocked(persistence.set).mockImplementationOnce(() => {
      throw new Error('write failed');
    });
    await expect(store.set('chat', 100)).rejects.toThrow('write failed');
    await store.set('chat', 200);
    await store.dispose();
    expect(store.list()).toEqual({ valid: 0, chat: 200 });
  });
});
