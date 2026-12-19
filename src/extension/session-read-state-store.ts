import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Persistence } from '../shared/persistence';
import { isSafePersistedSessionId } from '../shared/protocol';
import { asRecord, isNumber } from '../shared/type-utils';
import { acquireFileLock } from './file-lock';
import { logger } from './logger';

const SESSION_READ_STATE_KEY = 'varro.sessionReadState';
const FILE_NAME = 'session-reads.json';
type Reads = Record<string, number>;

function parseReads<T>(value: T): Reads {
  const entries: [string, number][] = [];
  for (const [id, timestamp] of Object.entries(asRecord(value) ?? {})) {
    if (
      isSafePersistedSessionId(id) &&
      isNumber(timestamp) &&
      Number.isFinite(timestamp) &&
      timestamp >= 0
    )
      entries.push([id, timestamp]);
  }
  return Object.fromEntries(entries);
}

async function readSharedFile(path: string): Promise<Reads> {
  try {
    const data = asRecord(JSON.parse(await readFile(path, 'utf8')));
    if (!data) throw new Error('Invalid Varro session read state');
    return parseReads(data);
  } catch (error) {
    if (asRecord(error)?.code === 'ENOENT') return {};
    throw error;
  }
}

export class SessionReadStateStore {
  private mutationQueue: Promise<void> = Promise.resolve();
  private readonly known: Reads;
  private watcher?: FSWatcher;
  private disposed = false;
  private pending?: { reads: Map<string, number>; result: Promise<void> };

  constructor(
    private readonly persistence: Persistence,
    private readonly directory?: string,
    private readonly onChange?: (changes: Reads) => void
  ) {
    this.known = this.legacyReads();
  }

  private legacyReads() {
    return parseReads(this.persistence.get<unknown>(SESSION_READ_STATE_KEY));
  }

  list() {
    return this.directory ? { ...this.known } : this.legacyReads();
  }

  seenAt(id: string) {
    return this.known[id];
  }

  private merge(reads: Reads) {
    const changes: Reads = {};
    for (const [id, seenAt] of Object.entries(reads)) {
      if ((this.known[id] ?? -1) >= seenAt) continue;
      this.known[id] = seenAt;
      changes[id] = seenAt;
    }
    if (!this.disposed && Object.keys(changes).length) this.onChange?.(changes);
  }

  async refresh(): Promise<void> {
    if (this.disposed) return;
    this.merge(this.legacyReads());
    if (!this.directory) return;
    try {
      if (!this.watcher) {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        if (this.disposed) return;
        // Watch the directory because each atomic replacement changes the file's inode.
        this.watcher ??= watch(this.directory, { persistent: false }, (_, name) => {
          if (!name || name === FILE_NAME) void this.refresh();
        }).on('error', (error) => {
          this.watcher?.close();
          this.watcher = undefined;
          logger.warn('Could not watch shared session reads', error);
        });
      }
    } catch (error) {
      logger.warn('Could not start watching shared session reads', error);
    }
    try {
      this.merge(await readSharedFile(join(this.directory, FILE_NAME)));
    } catch (error) {
      logger.warn('Could not refresh shared session reads', error);
    }
  }

  set(sessionId: string, seenAt: number): Promise<void> {
    // Coalesce imports and "Mark all as read" while another write owns the lock.
    if (!this.pending) {
      const reads = new Map<string, number>();
      const result = this.mutationQueue.then(() => {
        this.pending = undefined;
        return this.persist(reads);
      });
      this.mutationQueue = result.catch(() => undefined);
      this.pending = { reads, result };
    }
    const { reads, result } = this.pending;
    reads.set(sessionId, Math.max(reads.get(sessionId) ?? -1, seenAt));
    return result;
  }

  private async persist(batch: Map<string, number>) {
    let reads: Reads | undefined;
    if (this.directory) {
      try {
        reads = await this.writeSharedFile(join(this.directory, FILE_NAME), batch);
      } catch (error) {
        logger.warn(
          'Could not share session reads through profile storage; using global state',
          error
        );
      }
    }
    if (!reads) {
      reads = this.legacyReads();
      if (this.applyBatch(reads, batch)) await this.persistence.set(SESSION_READ_STATE_KEY, reads);
    }
    this.merge(reads);
  }

  private applyBatch(reads: Reads, batch: Map<string, number>): boolean {
    let changed = false;
    for (const [id, seenAt] of batch) {
      if ((reads[id] ?? -1) >= seenAt) continue;
      reads[id] = seenAt;
      changed = true;
    }
    return changed;
  }

  private async writeSharedFile(path: string, batch: Map<string, number>) {
    // VS Code mementos are window-local snapshots. Merge under a cross-process
    // lock so simultaneous reads of different chats cannot overwrite one another.
    const release = await acquireFileLock(`${path}.lock`);
    try {
      const reads = await readSharedFile(path);
      if (this.applyBatch(reads, batch)) {
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify(reads), { mode: 0o600 });
          await rename(temporary, path);
        } finally {
          await rm(temporary, { force: true });
        }
      }
      return reads;
    } finally {
      await release();
    }
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.watcher?.close();
    return this.mutationQueue;
  }
}
