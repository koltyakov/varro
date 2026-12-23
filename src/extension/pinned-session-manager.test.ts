import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PinnedSessionManager } from './pinned-session-manager';
import {
  createSharedDirectory,
  createWorkspacePersistence,
  settleWatchers,
} from './shared-marks.test-support';

// oxlint-disable-next-line anti-slop/no-module-mocking -- The manager runs outside VS Code's output channel.
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

const LEGACY_KEY = 'varro.pinnedSessionIds';
let shared: ReturnType<typeof createSharedDirectory>;
const opened: PinnedSessionManager[] = [];

function openWindow(options: { legacy?: unknown[]; changed?: (ids: string[]) => void } = {}) {
  const workspace = createWorkspacePersistence(
    options.legacy === undefined ? {} : { [LEGACY_KEY]: options.legacy }
  );
  const manager = new PinnedSessionManager(
    workspace.persistence,
    options.changed,
    shared.directory
  );
  opened.push(manager);
  return { manager, ...workspace };
}

describe('PinnedSessionManager', () => {
  beforeEach(() => {
    shared = createSharedDirectory();
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((manager) => manager.dispose()));
    shared.remove();
  });

  it('loads unique valid session ids', () => {
    const { manager } = openWindow({ legacy: ['session-1', '', 42, 'session-1', 'session-2'] });

    expect(manager.list()).toEqual(['session-1', 'session-2']);
  });

  it('saves pin and unpin changes with the removal time', async () => {
    const { manager } = openWindow();

    await expect(manager.setPinned('session-1', true)).resolves.toEqual(['session-1']);
    await expect(manager.setPinned('session-2', true)).resolves.toEqual(['session-2', 'session-1']);
    await expect(manager.setPinned('session-1', false)).resolves.toEqual(['session-2']);
    expect(shared.read('pins.json')).toEqual({
      version: 1,
      pinned: ['session-2'],
      removed: { 'session-1': expect.any(Number) },
    });
  });

  it('publishes serialized snapshots that callers cannot modify', async () => {
    const changed = vi.fn();
    const { manager } = openWindow({ changed });
    await manager.setPinned('session-2', true);
    await manager.setPinned('session-1', true);
    changed.mockClear();

    await Promise.all([
      manager.reorder('session-1', 'session-2'),
      manager.setPinned('session-2', false),
    ]);

    expect(changed.mock.calls).toEqual([[['session-2', 'session-1']], [['session-1']]]);
    changed.mock.calls[1]![0].push('foreign-session');
    expect(manager.list()).toEqual(['session-1']);
  });

  it('reorders pinned sessions', async () => {
    const { manager } = openWindow({ legacy: ['session-1', 'session-2', 'session-3'] });

    await expect(manager.reorder('session-1', 'session-3')).resolves.toEqual([
      'session-2',
      'session-3',
      'session-1',
    ]);
    await expect(manager.reorder('session-1', 'session-2')).resolves.toEqual([
      'session-1',
      'session-2',
      'session-3',
    ]);
    expect(shared.read('pins.json')).toMatchObject({
      pinned: ['session-1', 'session-2', 'session-3'],
    });
  });

  it('rejects reordering a session that another window unpinned', async () => {
    const first = openWindow({ legacy: ['session-1', 'session-2'] });
    await first.manager.refresh();
    const second = openWindow();
    await second.manager.setPinned('session-2', false);

    await expect(first.manager.reorder('session-1', 'session-2')).rejects.toThrow(
      'Pinned session not found'
    );
    expect(first.manager.list()).toEqual(['session-1']);
  });

  it('shows pins and their order in every open window', async () => {
    const changed = vi.fn();
    const first = openWindow();
    const second = openWindow({ changed });
    await settleWatchers(second.manager);

    await first.manager.setPinned('session-1', true);
    await first.manager.setPinned('session-2', true);

    await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith(['session-2', 'session-1']));
  });

  it('appends pins from other workspaces once without reviving removed ones', async () => {
    const first = openWindow({ legacy: ['session-1', 'session-2'] });
    await first.manager.refresh();
    await first.manager.setPinned('session-1', false);

    const second = openWindow({ legacy: ['session-1', 'session-3', 'session-2'] });
    await second.manager.refresh();

    expect(second.manager.list()).toEqual(['session-2', 'session-3']);
    expect(second.values.has(LEGACY_KEY)).toBe(false);
    expect(shared.read('pins.json')).toMatchObject({ pinned: ['session-2', 'session-3'] });
  });
});
