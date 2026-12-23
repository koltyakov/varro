import type { Persistence } from '../shared/persistence';
import {
  parseRemovals,
  parseSessionTimes,
  recordRemovals,
  serializeRemovals,
  SharedMarksStore,
  wasRemovedSince,
  type MarksFormat,
  type Removals,
  type SessionTimes,
} from './shared-marks-store';

const TODO_SESSIONS_KEY = 'varro.todoSessions';
const MAX_RECENT_CLEARS = 500;

type TodoState = { marked: SessionTimes; removed: Removals };

const todoFormat: MarksFormat<TodoState> = {
  parse: (body) => ({
    marked: parseSessionTimes(body.marked),
    removed: parseRemovals(body),
  }),
  serialize: ({ marked, removed }) => ({
    marked: Object.fromEntries(marked),
    ...serializeRemovals(removed),
  }),
  importLegacy({ marked, removed }, legacy) {
    for (const [id, at] of parseSessionTimes(legacy)) {
      if (wasRemovedSince(removed, id, at)) continue;
      marked.set(id, Math.max(at, marked.get(id) ?? 0));
    }
  },
};

/**
 * Sessions the user marked to come back to. Each marker remembers when it was
 * set so that only prompts sent afterwards clear it.
 */
export class TodoSessionManager {
  private readonly store: SharedMarksStore<TodoState>;
  /** When this window saw recent prompts and deletions, for marks that are saved or arrive later. */
  private readonly recentClears: SessionTimes = new Map();

  constructor(
    persistence: Persistence,
    onChanged?: (sessionIds: string[]) => void,
    private readonly now: () => number = Date.now,
    directory?: string
  ) {
    this.store = new SharedMarksStore({
      fileName: 'todos.json',
      legacyKey: TODO_SESSIONS_KEY,
      persistence,
      format: todoFormat,
      onChange: () => {
        onChanged?.(this.list());
        // The next prompt or refresh retries a failed save.
        void this.applyRecentClears().catch(() => undefined);
      },
      directory,
    });
  }

  list() {
    return [...this.store.state.marked.keys()];
  }

  async refresh() {
    await this.store.refresh();
    await this.applyRecentClears().catch(() => undefined);
  }

  async setTodo(sessionID: string, todo: boolean) {
    await this.store.update((draft) => {
      if (todo) {
        draft.marked.set(sessionID, this.now());
        draft.removed.times.delete(sessionID);
      } else this.unmark(draft, sessionID);
    });
    return this.list();
  }

  /** Clears the marker when a prompt created after it was set reaches the session. */
  async clearForPrompt(sessionID: string, promptedAt: number) {
    // A server clock that runs ahead must not clear marks the user sets after this prompt.
    const createdAt = Math.min(promptedAt, this.now());
    this.rememberClear(sessionID, createdAt);
    const isStale = ({ marked }: TodoState) => {
      const markedAt = marked.get(sessionID);
      return markedAt !== undefined && createdAt >= markedAt;
    };
    if (!isStale(this.store.state)) return this.list();
    // Another window may have set the marker again since this snapshot.
    await this.store.update((draft) => {
      if (isStale(draft)) this.unmark(draft, sessionID);
    });
    return this.list();
  }

  async remove(sessionID: string) {
    this.rememberClear(sessionID, this.now());
    if (!this.store.state.marked.has(sessionID)) return this.list();
    await this.store.update((draft) => this.unmark(draft, sessionID));
    return this.list();
  }

  dispose() {
    return this.store.dispose();
  }

  private async applyRecentClears() {
    const cleared = ({ marked }: TodoState) =>
      [...marked].flatMap(([id, markedAt]) =>
        (this.recentClears.get(id) ?? -1) >= markedAt ? [id] : []
      );
    if (cleared(this.store.state).length === 0) return;
    await this.store.update((draft) => {
      for (const id of cleared(draft)) this.unmark(draft, id);
    });
  }

  private rememberClear(sessionID: string, at: number) {
    const latest = Math.max(at, this.recentClears.get(sessionID) ?? 0);
    this.recentClears.delete(sessionID);
    this.recentClears.set(sessionID, latest);
    if (this.recentClears.size <= MAX_RECENT_CLEARS) return;
    for (const oldest of this.recentClears.keys()) {
      this.recentClears.delete(oldest);
      break;
    }
  }

  private unmark({ marked, removed }: TodoState, sessionID: string) {
    const markedAt = marked.get(sessionID);
    if (markedAt === undefined) return;
    marked.delete(sessionID);
    recordRemovals(removed, [sessionID], Math.max(this.now(), markedAt));
  }
}
