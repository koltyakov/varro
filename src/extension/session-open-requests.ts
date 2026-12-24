import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { asRecord } from '../shared/type-utils';

const LIFETIME_MS = 30_000;

function folderKey(directory: string) {
  return createHash('sha256')
    .update(normalizeWorkspaceIdentity(directory) ?? directory)
    .digest('hex');
}

/** vscode.openFolder can focus an existing window or start a new extension host.
 * Only a window with the matching workspace may claim the click. The receiving
 * host must check the session's current directory again before revealing it. */
export class SessionOpenRequests {
  private readonly directory: string;

  constructor(storage: string) {
    this.directory = join(storage, 'session-opens');
  }

  async publish(directory: string, id: string) {
    if (!/^ses_[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('Invalid sending session ID');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const marker = join(
      this.directory,
      `${folderKey(directory)}.${Date.now()}.${randomUUID()}.${id}`
    );
    await mkdir(marker, { mode: 0o700 });
    const cancel = () =>
      rmdir(marker).catch(() => {
        // The receiving window may already have claimed it.
      });
    setTimeout(() => void cancel(), LIFETIME_MS).unref();
    return cancel;
  }

  async claim(roots: string[]) {
    if (!roots.length) return;
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if (asRecord(error)?.code === 'ENOENT') return;
      throw error;
    }
    const folders = new Map(roots.map((root) => [folderKey(root), root]));
    let target: { directory: string; id: string; created: number } | undefined;
    for (const name of names) {
      const match = /^([a-f0-9]{64})\.(\d+)\.[a-f0-9-]{36}\.(ses_[a-zA-Z0-9_-]{1,100})$/.exec(name);
      if (!match) continue;
      const directory = folders.get(match[1]!);
      const created = Number(match[2]);
      const expired = created > Date.now() || Date.now() - created >= LIFETIME_MS;
      if (!directory && !expired) continue;
      try {
        await rmdir(join(this.directory, name));
      } catch (error) {
        if (asRecord(error)?.code === 'ENOENT') continue;
        throw error;
      }
      if (directory && !expired && (!target || created > target.created))
        target = { directory, id: match[3]!, created };
    }
    return target;
  }
}
