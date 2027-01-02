import type { ServerEvent } from '../shared/protocol';
import { logger } from './logger';
import type { OpenCodeServer } from './server';
import { createSequenceReader } from './session-sequence-reader';
import type { SessionSequenceReader, StoredSessionSequence } from './session-sequence-reader';
import { getSessionIdsForEvent } from './sidebar-provider-utils';

const POLL_INTERVAL_MS = 1_000;
/** Time for Varro's own server to announce a change that is already in the database. */
const SETTLE_MS = 300;
const FAILURE_RETRY_MS = 30_000;
const MAX_TRACKED_SESSIONS = 2_000;

type ExternalSessionWatcherOptions = {
  isChatVisible(): boolean;
  openSessionIDs(): string[];
  /** Sessions running on Varro's server recover from missed changes through their own events. */
  isBusy(sessionID: string): boolean;
  onChange(session: StoredSessionSequence): void;
};

/**
 * Finds sessions that another OpenCode process changed, such as `opencode run` in a terminal.
 * OpenCode sends events only to clients of the process that did the work, but every process
 * advances the session's sequence in the shared database. A stored sequence that Varro's event
 * stream has not reached is therefore a change made elsewhere.
 */
export class ExternalSessionWatcher {
  /** The newest sequence this window has seen for a session, from events or the database. */
  private readonly known = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reader: SessionSequenceReader | undefined;
  /** Sessions last updated before this moment are not new. Undefined while inactive. */
  private startedAt: number | undefined;
  private generation = 0;
  private failureLogged = false;
  private disposed = false;

  constructor(
    private readonly server: Pick<OpenCodeServer, 'isAttachOnly' | 'apiVersion' | 'status'>,
    private readonly options: ExternalSessionWatcherOptions,
    private readonly createReader: () => SessionSequenceReader = createSequenceReader
  ) {}

  /** Follow the connection. Cheap enough for every status update. */
  update() {
    const active = !this.disposed && this.canWatch();
    if (active === (this.startedAt !== undefined)) return;
    if (!active) {
      this.stop();
      return;
    }
    this.startedAt = Date.now();
    this.schedule(0);
  }

  handleServerEvent(event: ServerEvent) {
    if (event.seq === undefined) return;
    for (const id of getSessionIdsForEvent(event)) this.remember(id, event.seq);
  }

  dispose() {
    this.disposed = true;
    this.stop();
  }

  private canWatch() {
    const { status } = this.server;
    return (
      this.server.apiVersion === 2 &&
      !this.server.isAttachOnly &&
      status.state === 'running' &&
      status.eventStream !== 'degraded'
    );
  }

  private stop() {
    this.generation += 1;
    this.startedAt = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.reader?.dispose();
    this.reader = undefined;
    this.known.clear();
  }

  private schedule(delayMs: number) {
    this.timer = setTimeout(() => void this.poll(), delayMs);
  }

  private async poll() {
    const generation = this.generation;
    let nextDelayMs = POLL_INTERVAL_MS;
    try {
      if (this.options.isChatVisible()) await this.check(generation);
    } catch (error) {
      if (generation !== this.generation) return;
      // A failed read leaves chats as they were before this check existed.
      this.reader?.dispose();
      this.reader = undefined;
      nextDelayMs = FAILURE_RETRY_MS;
      if (!this.failureLogged) logger.warn('Could not check sessions for outside changes', error);
      this.failureLogged = true;
    }
    if (generation === this.generation) this.schedule(nextDelayMs);
  }

  private async check(generation: number) {
    this.reader ??= this.createReader();
    const rows = await this.reader.read(this.options.openSessionIDs());
    if (generation !== this.generation) return;
    const ahead = rows.filter((row) => this.isAhead(row));
    if (ahead.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    if (generation !== this.generation) return;
    for (const row of ahead) {
      if (!this.isAhead(row) || this.options.isBusy(row.id)) continue;
      this.remember(row.id, row.seq);
      this.options.onChange(row);
    }
  }

  private isAhead(row: StoredSessionSequence) {
    const known = this.known.get(row.id);
    if (known !== undefined) return row.seq > known;
    if (row.updated >= (this.startedAt ?? Infinity)) return true;
    // Views load older sessions from the server, so their current state needs no refresh.
    this.remember(row.id, row.seq);
    return false;
  }

  private remember(sessionID: string, seq: number) {
    const known = this.known.get(sessionID) ?? -1;
    // Reinsert so eviction removes the session that changed longest ago.
    this.known.delete(sessionID);
    this.known.set(sessionID, Math.max(known, seq));
    if (this.known.size > MAX_TRACKED_SESSIONS) this.known.delete(this.known.keys().next().value!);
  }
}
