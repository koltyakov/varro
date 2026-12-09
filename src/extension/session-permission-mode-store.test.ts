/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- Test persistence returns a fixture through the generic storage boundary. */
import { describe, expect, it, vi } from 'vitest';
import type { Persistence } from '../shared/persistence';
import { SessionPermissionModeStore } from './session-permission-mode-store';

const MODES = 'varro.sessionPermissionModes';
const FALLBACKS = 'varro.sessionPermissionModeFallbacks';

/**
 * Persistence whose reads always return `stored` and never echo writes, so a store that read its
 * modes back from persistence instead of keeping them live would see stale values.
 */
function fixedPersistence(stored: { [MODES]?: object; [FALLBACKS]?: object } = {}) {
  const values = new Map<string, unknown>(Object.entries(stored));
  return {
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: vi.fn<Persistence['set']>(async () => {}),
    remove: vi.fn<Persistence['remove']>(async () => {}),
  } satisfies Persistence;
}

/** Persistence backed by a Map, so a new store reads what an earlier one saved. */
function memoryPersistence(stored: { [MODES]?: object; [FALLBACKS]?: object } = {}) {
  const saved = new Map<string, unknown>(Object.entries(stored));
  const persistence = {
    get: <T>(key: string) => saved.get(key) as T | undefined,
    set: vi.fn<Persistence['set']>(async (key, value) => {
      saved.set(key, value);
    }),
    remove: vi.fn<Persistence['remove']>(async () => {}),
  } satisfies Persistence;
  return { persistence, saved };
}

describe('SessionPermissionModeStore', () => {
  it('rejects an older metadata snapshot after a confirmed mode change', async () => {
    const persistence = fixedPersistence();
    const store = new SessionPermissionModeStore(persistence);
    await store.set('session-1', 'default', { time: { updated: 200 } });
    expect(
      store.restoreSessionMetadata({
        id: 'session-1',
        time: { updated: 100 },
        metadata: { varro: { permissionMode: 'full' } },
      })
    ).toBe(false);
    expect(store.list()).toEqual({ 'session-1': 'default' });
    expect(
      store.restoreSessionMetadata({
        id: 'session-1',
        time: { updated: 300 },
        metadata: { varro: { permissionMode: 'auto' } },
      })
    ).toBe(true);
    expect(
      store.restoreSessionMetadata({
        id: 'session-1',
        time: { updated: 250 },
        metadata: { varro: { permissionMode: 'full' } },
      })
    ).toBe(false);
    expect(store.list()).toEqual({ 'session-1': 'auto' });
  });

  it('uses valid metadata over local selections without guessing from rules', async () => {
    const persistence = fixedPersistence();
    const store = new SessionPermissionModeStore(persistence);
    await store.set('session-1', 'full');
    expect(
      store.restoreSessionMetadata({
        id: 'session-1',
        metadata: { varro: { permissionMode: 'auto' } },
      })
    ).toBe(true);
    expect(store.list()).toEqual({ 'session-1': 'auto' });
    for (const metadata of [
      undefined,
      {},
      { varro: { permissionMode: 'edits' } },
      { varro: { permissionMode: 'unknown' } },
    ]) {
      expect(store.restoreSessionMetadata({ id: 'session-1', metadata })).toBe(false);
    }
    store.restoreSessionMetadata({
      id: 'session-2',
      permission: [{ permission: '*', pattern: '*', action: 'allow' }],
    });
    expect(store.list()).toEqual({ 'session-1': 'auto' });
    await store.stageSafeFallback('session-1');
    store.restoreSessionMetadata({
      id: 'session-1',
      metadata: { varro: { permissionMode: 'full' } },
    });
    expect(store.list()).toEqual({ 'session-1': 'default' });
  });

  it('restores valid modes and persists updates', async () => {
    // Every key reads the same stored value, including the fallback list.
    const stored = { valid: 'auto', invalid: 'unknown' };
    const persistence = fixedPersistence({ [MODES]: stored, [FALLBACKS]: stored });
    const store = new SessionPermissionModeStore(persistence);

    expect(store.list()).toEqual({ valid: 'auto' });
    await expect(store.set('session-1', 'full')).resolves.toEqual({
      valid: 'auto',
      'session-1': 'full',
    });
    await expect(store.set('valid', null)).resolves.toEqual({ 'session-1': 'full' });
    expect(persistence.set).toHaveBeenLastCalledWith(MODES, {
      'session-1': 'full',
    });
  });

  it('migrates only modes still absent when the operation runs', async () => {
    const persistence = fixedPersistence();
    const store = new SessionPermissionModeStore(persistence);

    await store.set('session-1', 'full');
    // Session metadata is authoritative even though restoring it writes nothing.
    store.restoreSessionMetadata({
      id: 'session-restored',
      metadata: { varro: { permissionMode: 'default' } },
    });
    await expect(
      store.setIfAbsent({
        'session-1': 'auto',
        'session-legacy': 'default',
        'session-restored': 'full',
      })
    ).resolves.toEqual({
      'session-1': 'full',
      'session-legacy': 'default',
      'session-restored': 'default',
    });
  });

  it('migrates removed edit modes to recoverable defaults', async () => {
    const { persistence, saved: values } = memoryPersistence({
      [MODES]: { 'session-legacy': 'edits' },
    });

    const store = new SessionPermissionModeStore(persistence);
    await store.dispose();

    expect(store.list()).toEqual({ 'session-legacy': 'default' });
    expect(store.pendingSafeFallbackSessionIds()).toEqual(['session-legacy']);
    expect(values.get(MODES)).toEqual({
      'session-legacy': 'default',
    });
    expect(values.get(FALLBACKS)).toEqual(['session-legacy']);
  });

  it('removes the persisted mode for a deleted session', async () => {
    const persistence = fixedPersistence();
    const store = new SessionPermissionModeStore(persistence);
    await store.set('session-1', 'full');

    await store.removeSession('session-1');

    expect(store.list()).toEqual({});
  });

  it('drops unsafe persisted session IDs and rejects new ones', async () => {
    const overlong = 'x'.repeat(513);
    const stored = JSON.parse(
      JSON.stringify({
        valid: 'auto',
        constructor: 'full',
        prototype: 'auto',
        [overlong]: 'auto',
      })
    );
    Object.defineProperty(stored, '__proto__', { value: 'full', enumerable: true });
    const persistence = fixedPersistence({ [MODES]: stored, [FALLBACKS]: stored });
    const store = new SessionPermissionModeStore(persistence);

    expect(store.list()).toEqual({ valid: 'auto' });
    for (const sessionId of ['__proto__', 'constructor', 'prototype', overlong]) {
      await expect(store.set(sessionId, 'full')).rejects.toThrow('Invalid persisted session ID');
    }
  });

  it('retains a server-confirmed mode in memory when persistence fails', async () => {
    const persistence = fixedPersistence();
    persistence.set.mockRejectedValue(new Error('disk full'));
    const store = new SessionPermissionModeStore(persistence);

    await expect(store.set('session-1', 'full')).rejects.toThrow('disk full');

    expect(store.list()).toEqual({ 'session-1': 'full' });
  });

  it('keeps a staged fallback conservative until remote recovery is durable', async () => {
    const { persistence, saved } = memoryPersistence({ [MODES]: { 'session-1': 'full' } });
    persistence.set.mockImplementation(async (key, value) => {
      if (key === MODES) throw new Error('disk full');
      saved.set(key, value);
    });
    const store = new SessionPermissionModeStore(persistence);

    await store.stageSafeFallback('session-1');
    await expect(store.set('session-1', 'default')).rejects.toThrow('disk full');

    expect(store.list()).toEqual({ 'session-1': 'default' });
    expect(store.pendingSafeFallbackSessionIds()).toEqual(['session-1']);

    const restored = new SessionPermissionModeStore(persistence);
    const pending = restored.pendingSafeFallbackSessionIds();
    pending.length = 0;
    expect(restored.list()).toEqual({ 'session-1': 'default' });
    expect(restored.pendingSafeFallbackSessionIds()).toEqual(['session-1']);
  });
});
