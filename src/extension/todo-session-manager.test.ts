import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSharedDirectory,
  createWorkspacePersistence,
  settleWatchers,
} from './shared-marks.test-support';
import { TodoSessionManager } from './todo-session-manager';
import type * as AtomicFile from './atomic-file';
import { writeFileAtomic } from './atomic-file';

/* oxlint-disable anti-slop/no-module-mocking -- Only save timing and failures are injected; storage and locking use real isolated files. */
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('./atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof AtomicFile>();
  return { writeFileAtomic: vi.fn(actual.writeFileAtomic) };
});
/* oxlint-enable anti-slop/no-module-mocking */

const LEGACY_KEY = 'varro.todoSessions';
let shared: ReturnType<typeof createSharedDirectory>;
const opened: TodoSessionManager[] = [];

function openWindow(
  options: {
    legacy?: object;
    changed?: (ids: string[]) => void;
    now?: () => number;
  } = {}
) {
  const workspace = createWorkspacePersistence(
    options.legacy === undefined ? {} : { [LEGACY_KEY]: options.legacy }
  );
  const manager = new TodoSessionManager(
    workspace.persistence,
    options.changed,
    options.now,
    shared.directory
  );
  opened.push(manager);
  return { manager, ...workspace };
}

describe('TodoSessionManager', () => {
  beforeEach(() => {
    shared = createSharedDirectory();
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((manager) => manager.dispose()));
    shared.remove();
  });

  it('loads only valid markers', () => {
    const legacy = { 'session-1': 10, '': 5, 'session-2': 'later', 'session-3': Number.NaN };

    expect(openWindow({ legacy }).manager.list()).toEqual(['session-1']);
    expect(openWindow({ legacy: ['session-1'] }).manager.list()).toEqual([]);
  });

  it('saves markers and removals with their times and publishes each change', async () => {
    const changed = vi.fn();
    let now = 100;
    const { manager } = openWindow({ changed, now: () => now });

    await expect(manager.setTodo('session-1', true)).resolves.toEqual(['session-1']);
    expect(shared.read('todos.json')).toEqual({
      version: 1,
      marked: { 'session-1': 100 },
      removed: {},
    });
    now = 150;
    await expect(manager.setTodo('session-1', false)).resolves.toEqual([]);
    expect(shared.read('todos.json')).toEqual({
      version: 1,
      marked: {},
      removed: { 'session-1': 150 },
    });
    expect(changed.mock.calls).toEqual([[['session-1']], [[]]]);
  });

  it('clears a marker only for prompts created after it was set', async () => {
    const { manager } = openWindow({ now: () => 100 });
    await manager.setTodo('session-1', true);

    await expect(manager.clearForPrompt('session-1', 99)).resolves.toEqual(['session-1']);
    await expect(manager.clearForPrompt('session-2', 200)).resolves.toEqual(['session-1']);
    await expect(manager.clearForPrompt('session-1', 100)).resolves.toEqual([]);
  });

  it('keeps a marker that another window set again after the prompt', async () => {
    const first = openWindow({ now: () => 100 });
    await first.manager.setTodo('session-1', true);
    // This window has not noticed the second mark yet.
    const stale = openWindow();
    const second = openWindow({ now: () => 300 });
    await second.manager.setTodo('session-1', true);

    await expect(stale.manager.clearForPrompt('session-1', 200)).resolves.toEqual(['session-1']);
    expect(shared.read('todos.json')).toMatchObject({ marked: { 'session-1': 300 } });
  });

  it('removes markers of deleted sessions', async () => {
    const { manager } = openWindow();
    await manager.setTodo('session-1', true);
    await manager.setTodo('session-2', true);

    await expect(manager.remove('session-1')).resolves.toEqual(['session-2']);
    await expect(manager.remove('missing')).resolves.toEqual(['session-2']);
  });

  it('merges concurrent changes and shows them in every open window', async () => {
    const firstChanged = vi.fn();
    const secondChanged = vi.fn();
    const first = openWindow({ changed: firstChanged });
    const second = openWindow({ changed: secondChanged });
    await settleWatchers(first.manager, second.manager);

    await Promise.all([
      first.manager.setTodo('session-1', true),
      second.manager.setTodo('session-2', true),
    ]);

    await vi.waitFor(() => {
      expect(first.manager.list().toSorted()).toEqual(['session-1', 'session-2']);
      expect(second.manager.list().toSorted()).toEqual(['session-1', 'session-2']);
    });
    await second.manager.setTodo('session-1', false);
    await vi.waitFor(() => expect(firstChanged).toHaveBeenLastCalledWith(['session-2']));
  });

  it('migrates each workspace once without reviving a marker that was cleared since', async () => {
    const first = openWindow({ legacy: { cleared: 100, kept: 100 } });
    await first.manager.refresh();
    expect(first.values.has(LEGACY_KEY)).toBe(false);
    await first.manager.setTodo('cleared', false);

    const second = openWindow({ legacy: { cleared: 100, other: 50 } });
    expect(second.manager.list().toSorted()).toEqual(['kept', 'other']);
    await second.manager.refresh();

    expect(second.values.has(LEGACY_KEY)).toBe(false);
    expect(shared.read('todos.json')).toMatchObject({ marked: { kept: 100, other: 50 } });
    expect(shared.read('todos.json')).not.toMatchObject({ marked: { cleared: 100 } });
  });

  it('migrates again harmlessly when the old marks could not be removed', async () => {
    const { manager, persistence, values } = openWindow({ legacy: { 'session-1': 100 } });
    persistence.remove.mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    await manager.refresh();
    expect(values.has(LEGACY_KEY)).toBe(true);

    await manager.setTodo('session-1', false);

    expect(values.has(LEGACY_KEY)).toBe(false);
    expect(manager.list()).toEqual([]);
  });

  it('keeps state unchanged when the shared file cannot be written, and recovers', async () => {
    const changed = vi.fn();
    const { manager } = openWindow({ changed });
    const path = join(shared.directory, 'todos.json');
    mkdirSync(path);

    await expect(manager.setTodo('session-1', true)).rejects.toThrow();
    expect(manager.list()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();

    rmSync(path, { recursive: true });
    await expect(manager.setTodo('session-1', true)).resolves.toEqual(['session-1']);
  });

  it.each(['not json', '{"version":2,"marked":{"future":1}}'])(
    'never replaces a file it cannot understand: %s',
    async (contents) => {
      shared.write('todos.json', contents);
      const { manager, values } = openWindow({ legacy: { 'session-1': 100 } });

      expect(manager.list()).toEqual(['session-1']);
      await manager.refresh();
      await expect(manager.setTodo('session-2', true)).rejects.toThrow();

      expect(values.has(LEGACY_KEY)).toBe(true);
      shared.write('todos.json', '{"version":1}');
      await expect(manager.setTodo('session-2', true)).resolves.toEqual(['session-1', 'session-2']);
    }
  );

  it.each(['prompt', 'deletion'] as const)(
    'clears a mark from another window that arrives after the %s',
    async (event) => {
      const late = openWindow({ now: () => 200 });
      const { manager } = openWindow({ now: () => 100 });
      await manager.setTodo('session-1', true);
      await manager.setTodo('session-2', true);

      if (event === 'prompt') await late.manager.clearForPrompt('session-1', 200);
      else await late.manager.remove('session-1');
      await late.manager.refresh();

      await vi.waitFor(() => expect(late.manager.list()).toEqual(['session-2']));
      expect(shared.read('todos.json')).toMatchObject({ removed: { 'session-1': 200 } });
    }
  );

  it('does not revive old marks after their removal record was dropped', async () => {
    const removed = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [`removed-${index}`, 100 + index])
    );
    shared.write('todos.json', JSON.stringify({ version: 1, removed }));
    const { manager } = openWindow({ now: () => 50_000 });
    await manager.setTodo('session-1', true);
    await manager.setTodo('session-1', false);
    expect(shared.read('todos.json')).toMatchObject({ forgottenUntil: 100 });

    const { manager: migrating } = openWindow({ legacy: { 'removed-0': 100, newer: 101 } });
    await migrating.refresh();

    expect(migrating.list()).toEqual(['newer']);
  });

  it('does not revive a mark when a later removal was recorded with an earlier clock', async () => {
    shared.write(
      'todos.json',
      JSON.stringify({ version: 1, removed: { 'session-1': 110 }, forgottenUntil: 300 })
    );
    const { manager } = openWindow({ legacy: { 'session-1': 200, newer: 301 } });
    await manager.refresh();

    expect(manager.list()).toEqual(['newer']);
  });

  it('keeps a mark set elsewhere after a prompt from a server whose clock runs ahead', async () => {
    const first = openWindow({ now: () => 50 });
    await first.manager.setTodo('session-1', true);
    const stale = openWindow({ now: () => 100 });
    const second = openWindow({ now: () => 101 });
    await second.manager.setTodo('session-1', true);

    await expect(stale.manager.clearForPrompt('session-1', 5_000)).resolves.toEqual(['session-1']);
  });

  it('does not rewrite the file when old storage can never be cleared', async () => {
    const { manager, persistence } = openWindow({ legacy: { 'session-1': 100 } });
    persistence.remove.mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    await manager.refresh();
    const { ino } = statSync(join(shared.directory, 'todos.json'));

    await manager.refresh();
    await manager.refresh();

    // The watcher can add a refresh of its own.
    expect(persistence.remove.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(statSync(join(shared.directory, 'todos.json')).ino).toBe(ino);
  });

  it('releases the lock when workspace storage cannot be read', async () => {
    const { manager, persistence } = openWindow();
    const get = vi.spyOn(persistence, 'get').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    await expect(manager.setTodo('session-1', true)).rejects.toThrow('storage unavailable');
    get.mockRestore();

    expect(readdirSync(shared.directory)).toEqual([]);
    await expect(manager.setTodo('session-1', true)).resolves.toEqual(['session-1']);
  });

  it('clears a mark when the prompt arrives while the mark is being saved', async () => {
    let now = 100;
    const { manager } = openWindow({ now: () => now });
    let finishSave: (() => void) | undefined;
    const save = vi.mocked(writeFileAtomic).getMockImplementation()!;
    vi.mocked(writeFileAtomic).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (finishSave = resolve));
      return save(...args);
    });
    const marking = manager.setTodo('session-1', true);
    await vi.waitFor(() => expect(finishSave).toBeDefined());

    now = 200;
    await manager.clearForPrompt('session-1', 200);
    finishSave?.();
    await marking;

    await vi.waitFor(() => expect(manager.list()).toEqual([]));
    expect(shared.read('todos.json')).toMatchObject({ removed: { 'session-1': 200 } });
  });

  it('retries a clear that could not be saved on the next refresh', async () => {
    let now = 100;
    const { manager } = openWindow({ now: () => now });
    await manager.setTodo('session-1', true);
    now = 200;
    vi.mocked(writeFileAtomic).mockRejectedValueOnce(new Error('write failed'));
    await expect(manager.clearForPrompt('session-1', 200)).rejects.toThrow('write failed');
    expect(manager.list()).toEqual(['session-1']);

    await manager.refresh();

    expect(manager.list()).toEqual([]);
  });

  it('keeps a mark set after a prompt from a server whose clock runs ahead', async () => {
    let now = 100;
    const { manager } = openWindow({ now: () => now });
    await manager.clearForPrompt('session-1', 5_000);
    now = 101;

    await manager.setTodo('session-1', true);
    await manager.refresh();

    expect(manager.list()).toEqual(['session-1']);
  });
});
