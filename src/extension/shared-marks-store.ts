import { readFileSync, watch, type FSWatcher } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Persistence } from '../shared/persistence';
import { isSafePersistedSessionId } from '../shared/protocol';
import { asRecord, isNumber } from '../shared/type-utils';
import type { UnknownRecord } from '../shared/type-utils';
import { writeFileAtomic } from './atomic-file';
import { acquireFileLock } from './file-lock';
import { logger } from './logger';
import { getVarroStateDirectory } from './varro-state-paths';

const VERSION = 1;
const MAX_REMOVALS = 10_000;

/** Session IDs with the time each was marked or removed. */
export type SessionTimes = Map<string, number>;

export function parseSessionTimes<T>(value: T): SessionTimes {
  const times: SessionTimes = new Map();
  for (const [id, at] of Object.entries(asRecord(value) ?? {})) {
    if (isSafePersistedSessionId(id) && isNumber(at) && Number.isFinite(at) && at >= 0)
      times.set(id, at);
  }
  return times;
}

/**
 * When marks were removed, so that a workspace which has not migrated yet cannot bring them back.
 * Only the newest are kept by ID. Anything up to `forgottenUntil` counts as removed, because the
 * record that would tell is gone. Losing an old mark that was never migrated is the safe side:
 * reviving a bin entry would hide a restored chat and later delete it.
 */
export type Removals = { times: SessionTimes; forgottenUntil: number };

export function parseRemovals(body: UnknownRecord): Removals {
  const until = body.forgottenUntil;
  return {
    times: parseSessionTimes(body.removed),
    forgottenUntil: isNumber(until) && Number.isFinite(until) ? until : -1,
  };
}

export function serializeRemovals({ times, forgottenUntil }: Removals) {
  const removed = Object.fromEntries(times);
  return forgottenUntil < 0 ? { removed } : { removed, forgottenUntil };
}

export function wasRemovedSince(removals: Removals, id: string, markedAt: number) {
  // A clock set back can record a removal that is older than the cutoff.
  return Math.max(removals.times.get(id) ?? -1, removals.forgottenUntil) >= markedAt;
}

export function recordRemovals(removals: Removals, ids: Iterable<string>, at: number) {
  const { times } = removals;
  for (const id of ids) {
    const latest = Math.max(at, times.get(id) ?? 0);
    times.delete(id);
    times.set(id, latest);
  }
  for (const [id, removedAt] of times) {
    if (times.size <= MAX_REMOVALS) break;
    times.delete(id);
    removals.forgottenUntil = Math.max(removals.forgottenUntil, removedAt);
  }
}

export interface MarksFormat<State> {
  parse(body: UnknownRecord): State;
  serialize(state: State): object;
  /** Adds marks from this workspace's old storage unless they were removed since. */
  importLegacy<T>(state: State, legacy: T): void;
}

export interface MarksStoreOptions<State> {
  fileName: string;
  /** Workspace storage key used before the file was shared. Removed once it is migrated. */
  legacyKey: string;
  persistence: Persistence;
  format: MarksFormat<State>;
  /** `external` is true for changes this host did not make itself. */
  onChange(previous: State, current: State, external: boolean): void;
  directory?: string;
}

/**
 * One kind of session mark, shared by every editor window and host of this OS user.
 *
 * The file is authoritative: `state` is a snapshot for synchronous reads, and every change
 * rereads the file under its cross-process lock first.
 */
export class SharedMarksStore<State extends object> {
  private snapshot: State;
  private queue: Promise<void> = Promise.resolve();
  private readonly directory: string;
  private readonly path: string;
  private watcher?: FSWatcher;
  private refreshQueued = false;
  private disposed = false;

  constructor(private readonly options: MarksStoreOptions<State>) {
    this.directory = options.directory ?? getVarroStateDirectory('session-marks');
    this.path = join(this.directory, options.fileName);
    // The first rendered view needs the marks, so this small read is synchronous.
    try {
      this.snapshot = this.load();
    } catch (error) {
      logger.warn(`Could not read ${this.path}`, error);
      this.snapshot = this.withLegacy(options.format.parse({}));
    }
  }

  get state(): State {
    return this.snapshot;
  }

  /**
   * Reads other hosts' changes at once, for a decision that cannot wait for the watcher. False when
   * the file could not be read, so `state` may be outdated.
   */
  sync(): boolean {
    if (this.disposed) return false;
    try {
      this.adopt(this.load(), true);
      return true;
    } catch (error) {
      logger.warn(`Could not read ${this.path}`, error);
      return false;
    }
  }

  /** Picks up other windows' changes, starts watching for more, and migrates old storage. */
  refresh(): Promise<void> {
    if (this.refreshQueued || this.disposed) return this.queue;
    this.refreshQueued = true;
    return this.enqueue(async () => {
      this.refreshQueued = false;
      if (this.disposed) return;
      await this.startWatching();
      try {
        if (this.hasLegacy()) await this.commit(() => undefined);
        else this.adopt(this.load(), true);
      } catch (error) {
        logger.warn(`Could not refresh ${this.path}`, error);
      }
    });
  }

  /**
   * Runs `change` on a fresh copy of the file while holding its lock, and saves the result if
   * it differs. Nothing is saved when `change` throws.
   */
  update<Result>(
    change: (draft: State) => Result | Promise<Result>,
    lockTimeoutMs?: number
  ): Promise<Result> {
    // Work already queued finishes, but nothing may follow a completed disposal.
    if (this.disposed) return Promise.reject(new Error('Varro is closing'));
    return this.enqueue(() => this.commit(change, lockTimeoutMs));
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.watcher?.close();
    this.watcher = undefined;
    return this.queue;
  }

  private enqueue<Result>(run: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(run);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async commit<Result>(
    change: (draft: State) => Result | Promise<Result>,
    lockTimeoutMs?: number
  ): Promise<Result> {
    const release = await acquireFileLock(
      `${this.path}.lock`,
      lockTimeoutMs === undefined ? undefined : AbortSignal.timeout(lockTimeoutMs)
    );
    let migrating = false;
    let result: Result;
    try {
      migrating = this.hasLegacy();
      const saved = this.options.format.parse(this.readBody());
      const savedContents = this.serialize(saved);
      const current = this.withLegacy(saved);
      this.adopt(current, true);
      const draft = structuredClone(current);
      result = await change(draft);
      const contents = this.serialize(draft);
      // Compare with the file, not the merged state. If old storage cannot be cleared, writing
      // the same marks on every refresh would wake the watcher again and never stop.
      if (contents !== savedContents) await writeFileAtomic(this.path, contents);
      this.adopt(draft, false);
    } finally {
      await release();
    }
    if (migrating) {
      try {
        await this.options.persistence.remove(this.options.legacyKey);
      } catch (error) {
        // Importing the same marks again is harmless, so the next refresh retries this.
        logger.warn(`Could not remove migrated ${this.options.legacyKey}`, error);
      }
    }
    return result;
  }

  private adopt(next: State, external: boolean) {
    const previous = this.snapshot;
    this.snapshot = next;
    if (this.disposed || this.serialize(previous) === this.serialize(next)) return;
    this.options.onChange(previous, next, external);
  }

  private hasLegacy() {
    return this.options.persistence.get<unknown>(this.options.legacyKey) !== undefined;
  }

  private withLegacy(state: State) {
    const legacy = this.options.persistence.get<unknown>(this.options.legacyKey);
    if (legacy !== undefined) this.options.format.importLegacy(state, legacy);
    return state;
  }

  private load(): State {
    return this.withLegacy(this.options.format.parse(this.readBody()));
  }

  private readBody(): UnknownRecord {
    let contents: string;
    try {
      contents = readFileSync(this.path, 'utf8');
    } catch (error) {
      if (asRecord(error)?.code === 'ENOENT') return {};
      throw error;
    }
    const body = asRecord(JSON.parse(contents));
    // Never replace a file this version cannot understand.
    if (body?.version !== VERSION) throw new Error(`Unsupported Varro state file: ${this.path}`);
    return body;
  }

  private serialize(state: State) {
    return JSON.stringify({ version: VERSION, ...this.options.format.serialize(state) });
  }

  private async startWatching() {
    if (this.watcher) return;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (this.disposed) return;
      // Watch the directory because each atomic replacement changes the file's inode.
      const watcher = watch(this.directory, { persistent: false }, (_, name) => {
        if (!name || name === this.options.fileName) void this.refresh();
      });
      this.watcher = watcher;
      watcher.on('error', (error) => {
        watcher.close();
        if (this.watcher === watcher) this.watcher = undefined;
        logger.warn(`Could not watch ${this.directory}`, error);
      });
      // macOS drops changes made while its event stream starts, so look once more.
      void delay(250, undefined, { ref: false }).then(() => this.refresh());
    } catch (error) {
      logger.warn(`Could not start watching ${this.directory}`, error);
    }
  }
}
