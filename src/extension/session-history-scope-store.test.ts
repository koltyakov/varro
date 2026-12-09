/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- Test persistence returns a fixture through the generic storage boundary. */
import { describe, expect, it, vi } from 'vitest';
import type { Persistence } from '../shared/persistence';
import { SessionHistoryScopeStore } from './session-history-scope-store';

const SCOPES = 'varro.sessionHistoryScopes';
const PROJECTS = 'varro.sessionHistoryScopeProjects';

/**
 * Persistence whose reads always return `stored` and never echo writes, so a store that looked
 * scopes or roots up in persistence instead of its live, normalized state would see stale values.
 */
function fixedPersistence(stored: { [SCOPES]?: object; [PROJECTS]?: object } = {}) {
  const values = new Map<string, unknown>(Object.entries(stored));
  return {
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: vi.fn<Persistence['set']>(async () => {}),
    remove: vi.fn<Persistence['remove']>(),
  } satisfies Persistence;
}

/** Persistence backed by a Map, so a new store reads what an earlier one saved. */
function memoryPersistence() {
  const saved = new Map<string, unknown>();
  const persistence = {
    get: <T>(key: string) => saved.get(key) as T | undefined,
    set: vi.fn<Persistence['set']>(async (key, value) => {
      saved.set(key, value);
    }),
    remove: vi.fn<Persistence['remove']>(),
  } satisfies Persistence;
  return persistence;
}

describe('SessionHistoryScopeStore', () => {
  it('restores valid scopes and persists updates', async () => {
    const persistence = fixedPersistence({
      [SCOPES]: { 'project:one': 'project', 'directory:/tmp': 'descendants', invalid: 'workspace' },
      [PROJECTS]: { '/repo': 'project:one' },
    });
    const store = new SessionHistoryScopeStore(persistence);

    expect(store.get('project:one')).toBe('project');
    expect(store.getForRoot('/repo')).toBe('project');
    expect(store.get('invalid')).toBe('directory');
    await store.set('project:two', 'descendants');

    expect(persistence.set).toHaveBeenCalledWith(SCOPES, {
      'project:one': 'project',
      'directory:/tmp': 'descendants',
      'project:two': 'descendants',
    });
  });

  it('persists root-to-project associations', async () => {
    const persistence = fixedPersistence();
    const store = new SessionHistoryScopeStore(persistence);

    await store.associate('/repo/', 'project:one');
    await store.set('project:one', 'project');

    expect(store.getForRoot('/repo')).toBe('project');
    expect(persistence.set).toHaveBeenCalledWith(PROJECTS, {
      '/repo': 'project:one',
    });
  });

  it('normalizes persisted roots and resolves collisions deterministically', () => {
    const persistence = fixedPersistence({
      [PROJECTS]: {
        '/repo/': 'project:alias',
        '/repo': 'project:canonical',
        'C:\\Work\\Repo\\': 'project:windows-alias',
        'c:/work/repo': 'project:windows-canonical',
        '': 'project:invalid',
      },
      [SCOPES]: {
        'project:alias': 'descendants',
        'project:canonical': 'project',
        'project:windows-alias': 'descendants',
        'project:windows-canonical': 'project',
      },
    });
    const store = new SessionHistoryScopeStore(persistence);

    expect(store.getForRoot('/repo//')).toBe('project');
    expect(store.getForRoot('C:\\WORK\\REPO')).toBe('project');
  });

  it('serializes concurrent updates', async () => {
    const persistence = fixedPersistence();
    const store = new SessionHistoryScopeStore(persistence);

    await Promise.all([
      store.set('project:one', 'project'),
      store.set('project:two', 'descendants'),
    ]);

    expect(persistence.set.mock.lastCall).toEqual([
      SCOPES,
      {
        'project:one': 'project',
        'project:two': 'descendants',
      },
    ]);
  });

  it('keeps the latest association when queued changes return to the current project', async () => {
    const persistence = fixedPersistence();
    const store = new SessionHistoryScopeStore(persistence);
    await store.set('project:one', 'project');
    await store.set('project:two', 'descendants');
    await store.associate('/repo', 'project:one');

    await Promise.all([
      store.associate('/repo', 'project:two'),
      store.associate('/repo', 'project:one'),
    ]);

    expect(store.getForRoot('/repo')).toBe('project');
    expect(persistence.set).toHaveBeenLastCalledWith(PROJECTS, {
      '/repo': 'project:one',
    });
  });

  it('retries an association after persistence fails', async () => {
    const persistence = memoryPersistence();
    const store = new SessionHistoryScopeStore(persistence);
    await store.set('project:one', 'project');
    persistence.set.mockRejectedValueOnce(new Error('Storage unavailable'));

    await expect(store.associate('/repo', 'project:one')).rejects.toThrow('Storage unavailable');
    await store.associate('/repo', 'project:one');

    expect(new SessionHistoryScopeStore(persistence).getForRoot('/repo')).toBe('project');
  });

  it('keeps the previous scope when persistence fails and retries the change', async () => {
    const persistence = memoryPersistence();
    const store = new SessionHistoryScopeStore(persistence);
    await store.associate('/repo', 'project:one');
    await store.set('project:one', 'directory');
    persistence.set.mockRejectedValueOnce(new Error('Storage unavailable'));

    await expect(store.set('project:one', 'descendants')).rejects.toThrow('Storage unavailable');
    expect(store.getForRoot('/repo')).toBe('directory');
    await store.set('project:one', 'descendants');
    expect(store.getForRoot('/repo')).toBe('descendants');
  });
});
