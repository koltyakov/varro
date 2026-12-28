import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationWindows } from './notification-windows';
import * as processes from './process-inspection';

// oxlint-disable-next-line anti-slop/no-module-mocking -- These file-based checks run without a VS Code output channel.
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

describe('notification windows', () => {
  afterEach(() => vi.restoreAllMocks());

  it('follows the selected folder on the same server and ignores its own registration', async () => {
    const storage = await mkdtemp(join(tmpdir(), 'varro-notification-windows-'));
    try {
      const origin = new NotificationWindows(storage);
      const other = new NotificationWindows(storage);
      const filter = () => origin.deliveryFilter('server', (id) => id);
      await origin.select('server', '/origin');
      await other.select('another-server', '/decide');
      expect((await filter())('/decide')).toBe(true);
      await other.select('server', '/decide/');
      const include = await filter();
      expect(include('/decide')).toBe(false);
      expect(include('/decide/nested')).toBe(true);
      expect(include('/origin')).toBe(true);

      void other.select('server', '/intermediate');
      await other.select('server', '/elsewhere');
      const updated = await filter();
      expect(updated('/decide')).toBe(true);
      expect(updated('/intermediate')).toBe(true);
      expect(updated('/elsewhere')).toBe(false);
      await Promise.all([origin.select(), other.select()]);
      expect(await readdir(join(storage, 'notification-windows'))).toEqual([]);
    } finally {
      await rm(storage, { recursive: true, force: true });
    }
  });

  it('ignores and removes the registration of a crashed extension host', async () => {
    const storage = await mkdtemp(join(tmpdir(), 'varro-notification-windows-'));
    try {
      const origin = new NotificationWindows(storage);
      await new NotificationWindows(storage).select('server', '/decide');
      vi.spyOn(processes, 'isProcessAlive').mockReturnValue(false);
      const include = await origin.deliveryFilter('server', () => '/decide');
      expect(include('moved')).toBe(true);
      await vi.waitFor(async () =>
        expect(await readdir(join(storage, 'notification-windows'))).toEqual([])
      );
    } finally {
      await rm(storage, { recursive: true, force: true });
    }
  });
});
