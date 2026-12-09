/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- Test persistence returns fixtures through the generic storage boundary. */
import { describe, expect, it, vi } from 'vitest';
import type { Persistence } from '../shared/persistence';
import { SessionPlanStateStore } from './session-plan-state-store';

const PLANS = 'varro.sessionPlanState';
const AGENTS = 'varro.sessionPlanAgentState';

/**
 * Persistence whose reads always return `stored` and never echo writes, so a store that read its
 * state back from persistence instead of keeping it live would see stale values.
 */
function fixedPersistence(stored: { [PLANS]?: object; [AGENTS]?: object } = {}) {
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
  return { persistence, saved };
}

describe('SessionPlanStateStore', () => {
  it('persists skipped markers and clear tombstones for later webviews', async () => {
    const persistence = fixedPersistence();
    const { set } = persistence;
    const store = new SessionPlanStateStore(persistence);

    await store.set('session-1', 200);
    await store.set('session-1', null);

    expect(store.list()).toEqual({ 'session-1': null });
    expect(set).toHaveBeenLastCalledWith(PLANS, { 'session-1': null });
  });

  it('persists selected agents for later webviews', async () => {
    const persistence = fixedPersistence();
    const { set } = persistence;
    const store = new SessionPlanStateStore(persistence);

    await store.setAgent('session-1', 'build');

    expect(store.listAgents()).toEqual({ 'session-1': 'build' });
    expect(set).toHaveBeenLastCalledWith(AGENTS, {
      'session-1': 'build',
    });
  });

  it('applies combined plan updates in one queued mutation', async () => {
    const persistence = fixedPersistence();
    const store = new SessionPlanStateStore(persistence);

    await store.update('session-1', { skippedAt: null, agent: 'build' });

    expect(store.list()).toEqual({ 'session-1': null });
    expect(store.listAgents()).toEqual({ 'session-1': 'build' });
  });

  it.each([PLANS, AGENTS])(
    'keeps the last saved value when an update to %s fails',
    async (failedKey) => {
      const { persistence, saved } = memoryPersistence();
      persistence.set.mockImplementation(async (key, value) => {
        if (key === failedKey && value !== undefined && saved.has(key)) {
          throw new Error('Storage unavailable');
        }
        saved.set(key, value);
      });
      const store = new SessionPlanStateStore(persistence);
      await store.update('session-1', { skippedAt: 100, agent: 'plan' });

      await expect(store.update('session-1', { skippedAt: 200, agent: 'build' })).rejects.toThrow(
        'Storage unavailable'
      );
      expect(store.list()).toEqual({
        'session-1': failedKey === PLANS ? 100 : 200,
      });
      expect(store.listAgents()).toEqual({ 'session-1': 'plan' });
    }
  );

  it('removes all persisted state for a deleted session', async () => {
    const persistence = fixedPersistence();
    const store = new SessionPlanStateStore(persistence);
    await store.update('session-1', { skippedAt: 100, agent: 'build' });
    // An agent restored from session history is live but was never persisted.
    store.restoreAgent('session-2', 'plan');

    await store.removeSession('session-2');
    await store.removeSession('session-1');

    expect(store.list()).toEqual({});
    expect(store.listAgents()).toEqual({});
    expect(persistence.set).toHaveBeenCalledWith(PLANS, {});
    expect(persistence.set).toHaveBeenCalledWith(AGENTS, {});
  });

  it('keeps agent restoration for another session while deletion is saving', async () => {
    const persistence = fixedPersistence();
    const store = new SessionPlanStateStore(persistence);
    await store.setAgent('session-1', 'build');
    let resume!: () => void;
    let begin!: () => void;
    const pending = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    persistence.set.mockImplementationOnce(() => {
      begin();
      return pending;
    });

    const removal = store.removeSession('session-1');
    await started;
    store.restoreAgent('session-2', 'plan');
    resume();
    await removal;

    expect(store.listAgents()).toEqual({ 'session-2': 'plan' });
  });

  it('drops invalid persisted entries', () => {
    // Both keys read the same stored value.
    const stored = { 'session-1': 200, 'session-2': 'invalid', '': 300 };
    const persistence = fixedPersistence({ [PLANS]: stored, [AGENTS]: stored });

    expect(new SessionPlanStateStore(persistence).list()).toEqual({ 'session-1': 200 });
  });

  it.each([PLANS, AGENTS])('retries deletion after saving %s fails', async (failedKey) => {
    const { persistence, saved } = memoryPersistence();
    const store = new SessionPlanStateStore(persistence);
    await store.update('session-1', { skippedAt: 100, agent: 'build' });
    let failed = false;
    persistence.set.mockImplementation(async (key, value) => {
      if (key === failedKey && !failed) {
        failed = true;
        throw new Error('Storage unavailable');
      }
      saved.set(key, value);
    });

    await expect(store.removeSession('session-1')).rejects.toThrow('Storage unavailable');
    await store.removeSession('session-1');

    const restored = new SessionPlanStateStore(persistence);
    expect(restored.list()).toEqual({});
    expect(restored.listAgents()).toEqual({});
  });
});
