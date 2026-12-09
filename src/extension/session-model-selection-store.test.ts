/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- Test persistence returns fixtures through the generic storage boundary. */
import { describe, expect, it, vi } from 'vitest';
import type { Persistence } from '../shared/persistence';
import { SessionModelSelectionStore } from './session-model-selection-store';

const MODELS = 'varro.sessionSelectedModels';
const MIGRATION = 'varro.sessionSelectedModels.hostMigration.v1';

/** Stored selections, including malformed ones the store must drop. */
type StoredSelections = Record<
  string,
  { providerID: string; modelID: string | number; variant?: string }
>;

/**
 * Persistence whose reads always return `stored` and never echo writes, so a store that read
 * selections back from persistence instead of keeping them live would see stale values.
 */
function fixedPersistence(stored: { [MODELS]?: StoredSelections; [MIGRATION]?: object } = {}) {
  const values = new Map<string, unknown>(Object.entries(stored));
  return {
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: vi.fn<Persistence['set']>(async () => {}),
    remove: vi.fn<Persistence['remove']>(async () => {}),
  } satisfies Persistence;
}

/** Persistence backed by a Map, so a new store reads what an earlier one saved. */
function memoryPersistence() {
  const saved = new Map<string, unknown>();
  return {
    get: <T>(key: string) => saved.get(key) as T | undefined,
    set: vi.fn<Persistence['set']>(async (key, value) => {
      saved.set(key, value);
    }),
    remove: vi.fn<Persistence['remove']>(async () => {}),
  } satisfies Persistence;
}

describe('SessionModelSelectionStore', () => {
  it('restores valid model variants and persists updates', async () => {
    const stored = {
      valid: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
      invalid: { providerID: 'openai', modelID: 1 },
    };
    // Every key reads this dictionary, as before; the migration marker is therefore not `true`.
    const persistence = fixedPersistence({ [MODELS]: stored, [MIGRATION]: stored });
    const store = new SessionModelSelectionStore(persistence);

    expect(store.list()).toEqual({
      valid: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
    });
    await expect(
      store.set('session-1', {
        providerID: 'anthropic',
        modelID: 'claude-sonnet',
        variant: 'high',
      })
    ).resolves.toMatchObject({
      'session-1': { providerID: 'anthropic', modelID: 'claude-sonnet', variant: 'high' },
    });
    await store.set('valid', null);
    expect(persistence.set).toHaveBeenLastCalledWith(MODELS, {
      'session-1': { providerID: 'anthropic', modelID: 'claude-sonnet', variant: 'high' },
    });
  });

  it('updates its in-memory snapshot before persistence completes', () => {
    const persistence = fixedPersistence();
    persistence.set.mockReturnValue(new Promise<void>(() => undefined));
    const store = new SessionModelSelectionStore(persistence);

    void store.set('session-1', {
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'xhigh',
    });

    expect(store.list()).toEqual({
      'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
    });
  });

  it('removes the persisted selection for a deleted session', async () => {
    const persistence = fixedPersistence();
    const store = new SessionModelSelectionStore(persistence);
    await store.set('session-1', { providerID: 'openai', modelID: 'gpt-5.6-sol' });
    // A selection restored from session history is live but was never persisted.
    store.restore('session-2', { providerID: 'anthropic', modelID: 'claude-sonnet' });

    await store.removeSession('session-2');
    await store.removeSession('session-1');

    expect(store.list()).toEqual({});
  });

  it('does not replace a persisted selection when opening an editor', async () => {
    const persisted = { providerID: 'anthropic', modelID: 'claude-sonnet', variant: 'high' };
    const persistence = fixedPersistence({ [MODELS]: { 'session-1': persisted } });
    const store = new SessionModelSelectionStore(persistence);

    await store.setIfAbsent('session-1', {
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'xhigh',
    });

    expect(store.list()['session-1']).toEqual(persisted);
    expect(persistence.set).not.toHaveBeenCalled();
  });

  it('retries an initial model selection after persistence fails', async () => {
    const persistence = memoryPersistence();
    const store = new SessionModelSelectionStore(persistence);
    const model = { providerID: 'openai', modelID: 'fixture-model', variant: 'high' };
    persistence.set.mockRejectedValueOnce(new Error('Storage unavailable'));

    await expect(store.setIfAbsent('session-1', model)).rejects.toThrow('Storage unavailable');
    await store.setIfAbsent('session-1', model);

    expect(new SessionModelSelectionStore(persistence).list()).toEqual({ 'session-1': model });
  });

  it.each(['session-1', 'session-2'])(
    'preserves a newer selection for %s when initialization fails',
    async (sessionId) => {
      let fail!: (error: Error) => void;
      let begin!: () => void;
      const pending = new Promise<void>((_resolve, reject) => {
        fail = reject;
      });
      const started = new Promise<void>((resolve) => {
        begin = resolve;
      });
      const persistence = memoryPersistence();
      persistence.set.mockImplementationOnce(() => {
        begin();
        return pending;
      });
      const store = new SessionModelSelectionStore(persistence);
      const model = { providerID: 'openai', modelID: 'fixture-model' };
      const initialization = store.setIfAbsent('session-1', model);
      await started;
      // Reuse the same input object to distinguish a newer write from initialization.
      const selection = store.set(sessionId, model);
      fail(new Error('Storage unavailable'));
      await expect(initialization).rejects.toThrow('Storage unavailable');
      await selection;

      expect(store.list()).toEqual({ [sessionId]: model });
      expect(new SessionModelSelectionStore(persistence).list()).toEqual({ [sessionId]: model });
    }
  );

  it('does not lose updates queued while legacy models migrate', async () => {
    const persistence = fixedPersistence();
    const store = new SessionModelSelectionStore(persistence);

    const migration = store.migrateLegacy({
      legacy: { providerID: 'anthropic', modelID: 'claude-sonnet' },
    });
    const update = store.set('current', { providerID: 'openai', modelID: 'gpt-5.6-sol' });
    await Promise.all([migration, update]);

    expect(store.list()).toEqual({
      legacy: { providerID: 'anthropic', modelID: 'claude-sonnet' },
      current: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    });
    expect(persistence.set).toHaveBeenLastCalledWith(MODELS, store.list());
  });

  it('does not overwrite an overlapping update while migration persistence is delayed', async () => {
    let releaseMigration!: () => void;
    const migrationWrite = new Promise<void>((resolve) => {
      releaseMigration = resolve;
    });
    const persistence = fixedPersistence();
    persistence.set.mockReturnValueOnce(migrationWrite);
    const store = new SessionModelSelectionStore(persistence);

    const migration = store.migrateLegacy({
      overlapping: { providerID: 'anthropic', modelID: 'legacy-model' },
    });
    await vi.waitFor(() => expect(persistence.set).toHaveBeenCalledOnce());
    const update = store.set('overlapping', {
      providerID: 'openai',
      modelID: 'current-model',
    });

    releaseMigration();
    await Promise.all([migration, update]);

    expect(store.list().overlapping).toEqual({
      providerID: 'openai',
      modelID: 'current-model',
    });
    expect(persistence.set).toHaveBeenLastCalledWith(MODELS, store.list());
  });

  it('drops unsafe persisted session IDs and rejects new ones', async () => {
    const overlong = 'x'.repeat(513);
    const stored = JSON.parse(
      JSON.stringify({
        valid: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
        __proto__: { providerID: 'openai', modelID: 'unsafe' },
        constructor: { providerID: 'openai', modelID: 'unsafe' },
        prototype: { providerID: 'openai', modelID: 'unsafe' },
        [overlong]: { providerID: 'openai', modelID: 'unsafe' },
      })
    );
    Object.defineProperty(stored, '__proto__', {
      value: { providerID: 'openai', modelID: 'unsafe' },
      enumerable: true,
    });
    const persistence = fixedPersistence({ [MODELS]: stored });
    const store = new SessionModelSelectionStore(persistence);

    expect(store.list()).toEqual({
      valid: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
    });
    for (const sessionId of ['__proto__', 'constructor', 'prototype', overlong]) {
      await expect(
        store.set(sessionId, { providerID: 'openai', modelID: 'gpt-5.6-sol' })
      ).rejects.toThrow('Invalid persisted session ID');
    }
  });
});
