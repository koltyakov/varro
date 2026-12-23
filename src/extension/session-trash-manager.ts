/* oxlint-disable anti-slop/no-unknown-returns -- OpenCode deletion responses are intentionally opaque and only completion is observed. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Recycle-bin entries are normalized before restoration. */
import type { Persistence } from '../shared/persistence';
import {
  normalizeRecycleBinEntries,
  normalizeRecycleBinEntry,
  normalizeRecycleBinSession,
} from '../shared/recycle-bin';
import type { RecycleBinEntry, RecycleBinSession } from '../shared/protocol';
import { isSameWorkspacePath } from '../shared/workspace-path';
import {
  parseRemovals,
  recordRemovals,
  serializeRemovals,
  SharedMarksStore,
  wasRemovedSince,
  type MarksFormat,
  type Removals,
} from './shared-marks-store';

export type SessionDeleteTarget = {
  id: string;
  directory?: string;
};

const SESSION_TRASH_KEY = 'varro.sessionTrash';
export const SESSION_TRASH_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Automatic cleanup repeats every minute, so it gives way to other work on the bin. */
const CLEANUP_LOCK_TIMEOUT_MS = 250;
const CLEANUP_PASS_MS = 1_000;
/** How long to keep an expired chat that this window's OpenCode server does not know. */
const UNKNOWN_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type TrashState = { entries: Map<string, RecycleBinEntry>; removed: Removals };

const trashFormat: MarksFormat<TrashState> = {
  parse(body) {
    const entries: TrashState['entries'] = new Map();
    // The per-workspace collection limits would drop every entry, so they do not apply here.
    for (const value of Array.isArray(body.entries) ? body.entries : []) {
      const entry = normalizeRecycleBinEntry(value);
      if (entry) addEntry(entries, entry);
    }
    return { entries, removed: parseRemovals(body) };
  },
  serialize: ({ entries, removed }) => ({
    entries: listEntries(entries),
    ...serializeRemovals(removed),
  }),
  importLegacy({ entries, removed }, legacy) {
    for (const entry of normalizeRecycleBinEntries(legacy)) {
      const restored = entry.sessions.some((session) =>
        wasRemovedSince(removed, session.id, entry.deletedAt)
      );
      if (restored) continue;
      // Until now other hosts still showed this chat and may have continued it. Give every
      // window a full retention period to restore it before the first shared cleanup.
      addEntry(entries, {
        ...entry,
        expiresAt: Math.max(entry.expiresAt, Date.now() + SESSION_TRASH_RETENTION_MS),
      });
    }
  },
};

export class SessionTrashManager {
  private readonly store: SharedMarksStore<TrashState>;
  private hiddenIds: Set<string>;
  /** The last expired entry that cleanup could not remove. The next pass starts after it. */
  private lastKeptRootID?: string;

  constructor(
    persistence: Persistence,
    private readonly readRoot: (root: RecycleBinSession) => Promise<unknown>,
    /** Runs when another window or host changes the bin, with the chats it newly hides. */
    onExternalChange?: (newlyHiddenIds: string[]) => void,
    directory?: string
  ) {
    this.store = new SharedMarksStore({
      fileName: 'trash.json',
      legacyKey: SESSION_TRASH_KEY,
      persistence,
      format: trashFormat,
      onChange: (previous, current, external) => {
        const previousIds = this.hiddenIds;
        this.hiddenIds = collectHiddenSessionIds(current.entries);
        // The same chats can come back as a new entry, which open views must show as well.
        if (!external || hasSameEntries(previous.entries, current.entries)) return;
        onExternalChange?.([...this.hiddenIds].filter((id) => !previousIds.has(id)));
      },
      directory,
    });
    this.hiddenIds = collectHiddenSessionIds(this.store.state.entries);
  }

  refresh() {
    return this.store.refresh();
  }

  dispose() {
    return this.store.dispose();
  }

  list(workspaceDirectory?: string) {
    return listEntries(this.store.state.entries).filter((entry) =>
      isEntryInWorkspace(entry, workspaceDirectory)
    );
  }

  isHidden(sessionID: string | null | undefined) {
    return !!sessionID && this.hiddenIds.has(sessionID);
  }

  hiddenSessionIds() {
    return new Set(this.hiddenIds);
  }

  filterVisibleSessions<T extends { id: string }>(sessions: T[]) {
    const hidden = this.hiddenSessionIds();
    return sessions.filter((session) => !hidden.has(session.id));
  }

  filterVisibleSessionStatuses<T>(statuses: Record<string, T>) {
    const hidden = this.hiddenSessionIds();
    return Object.fromEntries(
      Object.entries(statuses).filter(([sessionID]) => !hidden.has(sessionID))
    ) as Record<string, T>;
  }

  filterVisibleSessionRequests<T extends { sessionID: string }>(items: T[]) {
    const hidden = this.hiddenSessionIds();
    return items.filter((item) => !hidden.has(item.sessionID));
  }

  async moveToTrash(sessionID: string, sessions: unknown[], now = Date.now()) {
    return this.store.update(({ entries }) => {
      const containingEntry = findEntryContaining(entries, sessionID);
      if (containingEntry) return containingEntry;
      const normalized = sessions
        .map(normalizeRecycleBinSession)
        .filter((session): session is RecycleBinSession => !!session);
      const root = normalized.find((session) => session.id === sessionID);
      if (!root) return null;
      const tree = collectSessionTree(sessionID, normalized);
      if (tree.length === 0) return null;
      if (
        tree.some(
          (session) =>
            session.projectID !== root.projectID ||
            !isSameWorkspacePath(session.directory, root.directory)
        )
      ) {
        return null;
      }

      const entry: RecycleBinEntry = {
        rootID: sessionID,
        deletedAt: now,
        expiresAt: now + SESSION_TRASH_RETENTION_MS,
        root: cloneSession(root),
        sessions: tree.map(cloneSession),
      };
      addEntry(entries, entry);
      return entry;
    });
  }

  async restore(rootID: string, workspaceDirectory?: string) {
    return this.store.update((draft) => {
      const entry = draft.entries.get(rootID);
      if (!entry || !isEntryInWorkspace(entry, workspaceDirectory)) return null;
      removeEntry(draft, entry);
      return entry;
    });
  }

  async deletePermanently(
    rootID: string,
    deleteSession: (target: SessionDeleteTarget) => Promise<unknown>,
    workspaceDirectory?: string
  ) {
    const entry = this.store.state.entries.get(rootID);
    if (!entry || !isEntryInWorkspace(entry, workspaceDirectory)) return null;
    return this.deleteListedEntry(entry, deleteSession);
  }

  /**
   * Deletes the chat while holding the bin's lock. Another window's restore therefore either
   * happens first, and keeps the chat, or finds that the entry is gone. A chat that was restored
   * and moved to the bin again is a different entry, which the user did not ask to delete.
   */
  private deleteListedEntry(
    { rootID, deletedAt }: RecycleBinEntry,
    deleteSession: (target: SessionDeleteTarget) => Promise<unknown>
  ) {
    return this.store.update(async (draft) => {
      const entry = draft.entries.get(rootID);
      if (entry?.deletedAt !== deletedAt) return null;
      await this.deleteEntrySessions(entry, deleteSession);
      removeEntry(draft, entry);
      return entry;
    });
  }

  async cleanupExpired(
    deleteSession: (target: SessionDeleteTarget) => Promise<unknown>,
    now = Date.now()
  ) {
    const removed: RecycleBinEntry[] = [];
    const deadline = performance.now() + CLEANUP_PASS_MS;
    const expired = this.list().filter((entry) => entry.expiresAt <= now);
    const next = expired.findIndex((entry) => entry.rootID === this.lastKeptRootID) + 1;
    for (const { rootID } of [...expired.slice(next), ...expired.slice(0, next)]) {
      if (performance.now() >= deadline) break;
      let locked = false;
      let attempted = false;
      try {
        const entry = await this.store.update(async (draft) => {
          locked = true;
          // This change may have waited for other work on the bin.
          if (performance.now() >= deadline) return null;
          attempted = true;
          // Another window may have restored this chat, or moved it to the bin again.
          const current = draft.entries.get(rootID);
          if (!current || current.expiresAt > now) return null;
          const { rootMissing } = await this.deleteEntrySessions(current, deleteSession);
          // The chat can belong to another window's OpenCode server. Dropping the entry
          // here would make it reappear there.
          if (rootMissing && current.expiresAt + UNKNOWN_SESSION_RETENTION_MS > now) return null;
          removeEntry(draft, current);
          return current;
        }, CLEANUP_LOCK_TIMEOUT_MS);
        if (entry) removed.push(entry);
        else if (attempted) this.lastKeptRootID = rootID;
      } catch {
        if (attempted) this.lastKeptRootID = rootID;
        // Keep failed cleanup entries so the next maintenance pass can retry.
        // If the bin is busy, leave the rest for that pass too.
        if (!locked) break;
      }
    }
    return removed;
  }

  async empty(
    deleteSession: (target: SessionDeleteTarget) => Promise<unknown>,
    workspaceDirectory?: string,
    rootIDs?: readonly string[]
  ) {
    const removed: RecycleBinEntry[] = [];
    const allowedRoots = rootIDs ? new Set(rootIDs) : null;
    for (const listed of this.list(workspaceDirectory)) {
      if (allowedRoots && !allowedRoots.has(listed.rootID)) continue;
      // One change per entry keeps completed deletions durable if a later one fails, and
      // lets other windows restore a chat in between.
      const entry = await this.deleteListedEntry(listed, deleteSession);
      if (entry) removed.push(entry);
    }
    return removed;
  }

  private async deleteEntrySessions(
    entry: RecycleBinEntry,
    deleteSession: (target: SessionDeleteTarget) => Promise<unknown>
  ) {
    // A folder can have several OpenCode databases. Verify the root under the bin lock
    // before touching any children, even when the server treats a missing DELETE as success.
    const { root } = entry;
    const session = normalizeRecycleBinSession(await this.readRoot(root));
    if (
      session?.id !== root.id ||
      session.projectID !== root.projectID ||
      !isSameWorkspacePath(session.directory, root.directory) ||
      session.time.created !== root.time.created
    ) {
      throw new Error(
        'Cannot verify this chat on the connected OpenCode server. Delete it from the server that owns it.'
      );
    }
    let rootMissing = false;
    for (const target of entry.sessions) {
      const found = await deleteIgnoringMissing(target, deleteSession);
      if (target.id === entry.rootID) rootMissing = !found;
    }
    return { rootMissing };
  }
}

function listEntries(entries: ReadonlyMap<string, RecycleBinEntry>) {
  return [...entries.values()].toSorted((left, right) => right.deletedAt - left.deletedAt);
}

function hasSameEntries(
  left: ReadonlyMap<string, RecycleBinEntry>,
  right: ReadonlyMap<string, RecycleBinEntry>
) {
  return (
    left.size === right.size &&
    [...left.values()].every((entry) => right.get(entry.rootID)?.deletedAt === entry.deletedAt)
  );
}

function isEntryInWorkspace(entry: RecycleBinEntry, workspaceDirectory: string | undefined) {
  return (
    workspaceDirectory === undefined ||
    isSameWorkspacePath(entry.root.directory, workspaceDirectory)
  );
}

function findEntryContaining(entries: ReadonlyMap<string, RecycleBinEntry>, sessionID: string) {
  return [...entries.values()].find((entry) =>
    entry.sessions.some((session) => session.id === sessionID)
  );
}

/** Adds an entry in place of any subtrees it contains, unless an existing entry contains it. */
function addEntry(entries: Map<string, RecycleBinEntry>, entry: RecycleBinEntry) {
  if (findEntryContaining(entries, entry.rootID)) return;
  const treeIDs = new Set(entry.sessions.map((session) => session.id));
  for (const existing of entries.values()) {
    if (existing.sessions.some((session) => treeIDs.has(session.id)))
      entries.delete(existing.rootID);
  }
  entries.set(entry.rootID, entry);
}

function removeEntry({ entries, removed }: TrashState, entry: RecycleBinEntry) {
  entries.delete(entry.rootID);
  recordRemovals(
    removed,
    entry.sessions.map((session) => session.id),
    Math.max(Date.now(), entry.deletedAt)
  );
}

function collectSessionTree(rootID: string, sessions: RecycleBinSession[]) {
  const tree: RecycleBinSession[] = [];
  const visited = new Set<string>();
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  const childrenByParent = new Map<string, string[]>();
  for (const session of sessions) {
    if (!session.parentID) continue;
    const children = childrenByParent.get(session.parentID) ?? [];
    children.push(session.id);
    childrenByParent.set(session.parentID, children);
  }
  const pending = [rootID];
  while (pending.length > 0) {
    const currentID = pending.pop();
    if (!currentID || visited.has(currentID)) continue;
    visited.add(currentID);
    const session = sessionsById.get(currentID);
    if (!session) continue;
    tree.push(session);
    pending.push(...(childrenByParent.get(currentID) ?? []));
  }
  return tree.toSorted((left, right) => right.time.updated - left.time.updated);
}

function collectHiddenSessionIds(entries: ReadonlyMap<string, RecycleBinEntry>) {
  const ids = new Set<string>();
  for (const entry of entries.values()) {
    for (const session of entry.sessions) ids.add(session.id);
  }
  return ids;
}

function cloneSession(session: RecycleBinSession): RecycleBinSession {
  const cloned: RecycleBinSession = {
    ...session,
    time: { ...session.time },
  };
  if (session.summary) cloned.summary = { ...session.summary };
  return cloned;
}

async function deleteIgnoringMissing(
  session: RecycleBinSession,
  deleteSession: (target: SessionDeleteTarget) => Promise<unknown>
) {
  try {
    await deleteSession({ id: session.id, directory: session.directory });
    return true;
  } catch (error) {
    if (!(error instanceof Error) || !/\b404\b/.test(error.message)) throw error;
    return false;
  }
}
