import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { mkdir, readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Uri } from 'vscode';
import { asRecord } from '../shared/type-utils';
import { logger } from './logger';

function clickKey(query: URLSearchParams): string {
  // Ignore VS Code's own routing parameters. Never use an external path as a filename.
  const target = ['origin', 'session', 'root', 'directory', 'project'].map((key) => query.get(key));
  return createHash('sha256').update(JSON.stringify(target)).digest('hex');
}

/** Only the sender has the original callback. Other windows can signal a click, not supply a URI. */
export class NotificationClickRelay {
  private readonly directory: string;
  private readonly sent = new Map<string, Uri>();
  private watcher?: FSWatcher;
  private disposed = false;

  constructor(
    storage: string,
    private readonly onClick: (uri: Uri) => Promise<void>
  ) {
    this.directory = join(storage, 'notification-clicks');
  }

  async remember(uri: Uri): Promise<string | undefined> {
    if (!this.watcher) {
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        if (this.disposed) return;
        if (!this.watcher) {
          this.watcher = watch(this.directory, { persistent: false }, (_, name) => {
            if (name && this.sent.has(name)) void this.claim(name);
          }).on('error', (error) => {
            this.watcher?.close();
            this.watcher = undefined;
            logger.warn('Could not watch for notification clicks', error);
          });
          // FSEvents can miss a marker created just after watch() returns. Check once
          // during the helper's one-second handoff. The same atomic claim handles races.
          if (process.platform === 'darwin') {
            setTimeout(() => void this.claimPending(), 250).unref();
          }
        }
      } catch (error) {
        logger.warn('Could not enable notification click forwarding', error);
        return;
      }
    }
    const key = clickKey(new URLSearchParams(uri.query));
    this.sent.delete(key);
    this.sent.set(key, uri);
    // The OS does not tell us when individual banners expire.
    if (this.sent.size > 128) this.sent.delete(this.sent.keys().next().value!);
    return key;
  }

  async forward(query: URLSearchParams): Promise<boolean> {
    const marker = join(this.directory, clickKey(query));
    try {
      await mkdir(marker, { mode: 0o700 });
    } catch {
      // No sender has registered in this profile, or storage is unavailable.
      return false;
    }
    // The sender removes the empty directory to claim the click. If we remove it first,
    // a late or duplicate watch event cannot navigate a chat after the fallback appears.
    await delay(1_000);
    try {
      await rmdir(marker);
      return false;
    } catch (error) {
      return asRecord(error)?.code === 'ENOENT';
    }
  }

  private async claimPending(): Promise<void> {
    if (this.disposed) return;
    try {
      for (const name of await readdir(this.directory)) {
        if (this.sent.has(name)) void this.claim(name);
      }
    } catch (error) {
      if (!this.disposed) logger.warn('Could not check for pending notification clicks', error);
    }
  }

  private async claim(key: string): Promise<void> {
    try {
      await rmdir(join(this.directory, key));
    } catch {
      // Another watch event or the forwarding window already removed the marker.
      return;
    }
    const uri = this.sent.get(key);
    if (uri) await this.onClick(uri);
  }

  dispose(): void {
    this.disposed = true;
    this.watcher?.close();
    this.sent.clear();
  }
}
