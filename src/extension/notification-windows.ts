import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { asRecord } from '../shared/type-utils';
import { normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { logger } from './logger';
import { isProcessAlive } from './process-inspection';

function folderKey(server: string, folder: string) {
  return createHash('sha256')
    .update(JSON.stringify([server, normalizeWorkspaceIdentity(folder)]))
    .digest('hex');
}

/**
 * A window listing a moved chat can also receive its events. Give the window at the
 * actual destination first choice, including when its focus keeps the alert silent.
 * Markers contain no paths, server addresses or chat data and never authorize access.
 */
export class NotificationWindows {
  private readonly directory: string;
  private readonly suffix = `.${process.pid}.${randomUUID()}`;
  private marker?: string;
  private pending = Promise.resolve();

  constructor(storage: string) {
    this.directory = join(storage, 'notification-windows');
  }

  select(server?: string, folder?: string | null): Promise<void> {
    const next = server && folder ? folderKey(server, folder) + this.suffix : undefined;
    if (next === this.marker) return this.pending;
    const previous = this.marker;
    this.marker = next;
    this.pending = this.pending.then(async () => {
      if (previous) await this.remove(previous);
      if (!next || next !== this.marker) return;
      try {
        await mkdir(join(this.directory, next), { recursive: true, mode: 0o700 });
      } catch (error) {
        if (this.marker === next) this.marker = undefined;
        logger.warn('Could not register the notification window', error);
      }
    });
    return this.pending;
  }

  /** One directory read covers the whole batch, including chats added during the read. */
  async deliveryFilter(
    server: string,
    destination: (sessionID: string) => string | undefined
  ): Promise<(sessionID: string) => boolean> {
    const claimed = new Set<string>();
    try {
      for (const name of await readdir(this.directory)) {
        const match = /^([a-f0-9]{64})\.([1-9]\d{0,9})\.[a-f0-9-]{36}$/.exec(name);
        if (!match || name.endsWith(this.suffix)) continue;
        if (isProcessAlive(Number(match[2]))) claimed.add(match[1]!);
        // A crashed extension host could not withdraw its own unique marker.
        else void this.remove(name);
      }
    } catch (error) {
      if (asRecord(error)?.code !== 'ENOENT')
        logger.warn('Could not check notification windows', error);
    }
    return (sessionID) => {
      const folder = destination(sessionID);
      return !folder || !claimed.has(folderKey(server, folder));
    };
  }

  private async remove(name: string) {
    try {
      await rmdir(join(this.directory, name));
    } catch (error) {
      if (asRecord(error)?.code !== 'ENOENT')
        logger.warn('Could not remove a notification window marker', error);
    }
  }
}
