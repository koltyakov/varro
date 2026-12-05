import { createEffect, createMemo, createSignal, untrack } from 'solid-js';
import type { MessageEntry } from '../../types';
import { client, serverEvents } from '../../lib/client';
import { MESSAGE_HISTORY_WINDOW } from '../../lib/message-window';
import { getSessionTreeIds, state } from '../../lib/state';
import { HISTORY_REMOVAL_EVENTS } from '../ChangedFilesList';
import { getChatFileEvents, getChatFileSessionLinks } from './chat-files';
import type { ChatFileEvent } from './chat-files';
import { isMessageBehindStagedRevert } from './thread-visibility';

/** More subagents than this are left out and reported, rather than read one by one. */
const MAX_SUBAGENT_SESSIONS = 64;
/** Pages of one subagent's history; beyond this its oldest changes are reported as missing. */
const MAX_PAGES_PER_SESSION = 50;
const READ_CONCURRENCY = 4;
const REFRESH_MS = 2_000;
const REFRESH_EVENTS = [
  'session.next.step.ended',
  'session.next.step.failed',
  'session.idle',
] as const;

/** Subagents to read, nearest first, and whether more were left out. */
type SubagentSessions = { ids: string[]; truncated: boolean };

type SubagentHistory = {
  /** Applied changes by message. Prompts to a subagent are not the user's attachments. */
  events: Map<string, ChatFileEvent[]>;
  /** Subagents that each message launched. */
  links: Map<string, string[]>;
  /** The next older page while the history is incomplete. */
  cursor?: string;
  pages: number;
  complete: boolean;
  /** The newest page can have changed since it was read. */
  stale: boolean;
  /**
   * The staged rewind boundary read with the history, for a subagent missing from the session list.
   * Listed sessions use the list's current record instead.
   */
  revert?: string;
};

/** Undo and redo keep the messages; only the boundary moves. */
const REVERT_BOUNDARY_EVENTS: ReadonlySet<string> = new Set([
  'session.next.revert.staged',
  'session.next.revert.cleared',
]);

/**
 * Reads the histories of a chat's subagents, and theirs, for the files they changed. A subagent is
 * a session the transcript records launching, or a descendant in the session list. Histories are
 * read only while `enabled`, newest page first, and are kept for the chat until it changes.
 */
export function createSubagentChatFiles(source: {
  enabled: () => boolean;
  rootId: () => string | null;
  directory: () => string | undefined;
  /** Sessions that the chat's own visible messages launched. */
  rootLinks: () => ReadonlySet<string>;
  /** Sessions that only the chat's rewound messages launched. */
  rootRevertedLinks: () => ReadonlySet<string>;
}) {
  const [version, setVersion] = createSignal(0);
  const [reading, setReading] = createSignal(0);
  const [failures, setFailures] = createSignal<ReadonlyMap<string, string>>(new Map());
  let histories = new Map<string, SubagentHistory>();
  let owner: string | undefined;
  let pump: (() => void) | undefined;
  const changed = () => setVersion((value) => value + 1);

  /** A subagent's own staged rewind boundary, from the session list when it is listed. */
  const boundaryOf = (id: string) => {
    const listed = state.sessions.find((session) => session.id === id);
    return listed ? listed.revert?.messageID : histories.get(id)?.revert;
  };
  /** Each message's launches, split by whether its own session rewound the message. */
  const launches = (id: string) => {
    const kept = new Set<string>();
    const rewound = new Set<string>();
    const boundary = boundaryOf(id);
    for (const [messageId, ids] of histories.get(id)?.links ?? []) {
      const target = isMessageBehindStagedRevert(messageId, boundary) ? rewound : kept;
      for (const child of ids) target.add(child);
    }
    return { kept, rewound };
  };

  const sessions = createMemo((): SubagentSessions => {
    const rootId = source.rootId();
    if (!source.enabled() || !rootId) return { ids: [], truncated: false };
    version();
    // The session list knows children by parent, including ones no loaded call names.
    const listedChildren = new Map<string, string[]>();
    const tree = new Set(getSessionTreeIds(rootId));
    for (const session of state.sessions) {
      if (!session.parentID || !tree.has(session.id)) continue;
      listedChildren.set(session.parentID, [
        ...(listedChildren.get(session.parentID) ?? []),
        session.id,
      ]);
    }
    const ids: string[] = [];
    const seen = new Set([rootId]);
    const pending: string[] = [];
    // A subagent that only rewound messages launched was rolled back with them, and so were its own.
    const visit = (id: string, kept: ReadonlySet<string>, rewound: ReadonlySet<string>) => {
      for (const child of [...kept, ...(listedChildren.get(id) ?? [])]) {
        if (!rewound.has(child) || kept.has(child)) pending.push(child);
      }
    };
    visit(rootId, source.rootLinks(), source.rootRevertedLinks());
    let truncated = false;
    while (pending.length) {
      const id = pending.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      if (ids.length >= MAX_SUBAGENT_SESSIONS) {
        truncated = true;
        break;
      }
      ids.push(id);
      const { kept, rewound } = launches(id);
      visit(id, kept, rewound);
    }
    return { ids, truncated };
  });

  const read = async (id: string, directory: string | undefined, signal: AbortSignal) => {
    let history = histories.get(id);
    if (!history) {
      history = { events: new Map(), links: new Map(), pages: 0, complete: false, stale: false };
      histories.set(id, history);
    }
    const current = history;
    const listed = untrack(() => {
      const session = state.sessions.find((item) => item.id === id);
      return session ? { directory: session.directory } : null;
    });
    // A subagent can run in another folder than its chat.
    const sessionDirectory = listed?.directory || directory;
    if (!listed) {
      // Without the list's live record, read the boundary with each pass over the history.
      const info = await client.session.get(id, { directory: sessionDirectory });
      if (signal.aborted || histories.get(id) !== current) return;
      if (current.revert !== info.revert?.messageID) {
        current.revert = info.revert?.messageID;
        changed();
      }
    }
    const readPage = async (before?: string) => {
      const page = await client.session.messages(id, {
        limit: MESSAGE_HISTORY_WINDOW,
        before,
        directory: sessionDirectory,
        signal,
      });
      if (signal.aborted || histories.get(id) !== current) return null;
      merge(current, page, id);
      changed();
      return page;
    };
    if (!current.cursor) {
      current.stale = false;
      const page = await readPage();
      if (!page) return;
      if (current.complete) return;
      current.pages = 1;
      current.cursor = page.nextCursor;
      if (!current.cursor) current.complete = true;
    }
    const seen = new Set<string>();
    while (current.cursor && !current.complete) {
      if (current.pages >= MAX_PAGES_PER_SESSION) throw new Error('History is too long to read');
      if (seen.has(current.cursor)) throw new Error('History pagination did not advance');
      seen.add(current.cursor);
      const page = await readPage(current.cursor);
      if (!page) return;
      current.pages += 1;
      current.cursor = page.nextCursor;
      if (!current.cursor) current.complete = true;
    }
  };

  createEffect(
    () => ({ enabled: source.enabled(), rootId: source.rootId(), directory: source.directory() }),
    ({ enabled, rootId, directory }) => {
      const key = rootId ? `${rootId}\n${directory ?? ''}` : undefined;
      if (key !== owner) {
        owner = key;
        histories = new Map();
        changed();
      }
      if (!enabled || !rootId) return undefined;
      // Retry failures, and catch up with subagents that kept working while the list was closed.
      setFailures(new Map<string, string>());
      for (const history of histories.values()) history.stale = true;
      const controller = new AbortController();
      const active = new Set<string>();
      const failed = new Set<string>();
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const start = () => {
        if (controller.signal.aborted) return;
        for (const id of untrack(sessions).ids) {
          if (active.size >= READ_CONCURRENCY) break;
          const history = histories.get(id);
          if (active.has(id) || failed.has(id) || (history?.complete && !history.stale)) continue;
          active.add(id);
          setReading((count) => count + 1);
          void read(id, directory, controller.signal)
            .catch((cause: unknown) => {
              if (controller.signal.aborted) return;
              failed.add(id);
              const message = cause instanceof Error ? cause.message : String(cause);
              setFailures((current) => new Map(current).set(id, message));
            })
            .finally(() => {
              active.delete(id);
              setReading((count) => count - 1);
              start();
            });
        }
      };
      pump = start;
      const inTree = (sessionID: string | undefined) =>
        !!sessionID && untrack(sessions).ids.includes(sessionID);
      const refresh = (sessionID: string | undefined) => {
        if (!sessionID || !inTree(sessionID) || timers.has(sessionID)) return;
        timers.set(
          sessionID,
          setTimeout(() => {
            timers.delete(sessionID);
            const history = histories.get(sessionID);
            if (history) history.stale = true;
            start();
          }, REFRESH_MS)
        );
      };
      const unsubscribe = [
        ...REFRESH_EVENTS.map((type) =>
          serverEvents.on(type, (event) => refresh(event.properties?.sessionID))
        ),
        ...HISTORY_REMOVAL_EVENTS.map((type) =>
          serverEvents.on(type, (event) => {
            const sessionID = event.properties?.sessionID;
            if (!sessionID || !inTree(sessionID)) return;
            const history = histories.get(sessionID);
            if (history && REVERT_BOUNDARY_EVENTS.has(type)) {
              // The messages stay; reread the boundary and newest page without dropping the rows.
              history.stale = true;
            } else {
              // Removed history can hold changes; read the subagent again from its newest page.
              histories.delete(sessionID);
              changed();
            }
            start();
          })
        ),
        serverEvents.on('server.connected', () => {
          for (const history of histories.values()) history.stale = true;
          start();
        }),
      ];
      start();
      return () => {
        if (pump === start) pump = undefined;
        controller.abort();
        for (const timer of timers.values()) clearTimeout(timer);
        for (const stop of unsubscribe) stop();
      };
    }
  );
  // Newly found subagents, from launches or the session list, start reading as they appear.
  createEffect(
    () => sessions().ids,
    () => {
      pump?.();
    }
  );

  const events = createMemo(() => {
    version();
    const result: ChatFileEvent[] = [];
    for (const id of sessions().ids) {
      // Only a subagent's own boundary hides its messages, as the transcript does.
      const boundary = boundaryOf(id);
      for (const [messageId, list] of histories.get(id)?.events ?? []) {
        if (!isMessageBehindStagedRevert(messageId, boundary)) result.push(...list);
      }
    }
    return result;
  });
  const missing = createMemo(() => {
    const { ids, truncated } = sessions();
    const failed = failures();
    const reasons = ids.flatMap((id) => {
      const reason = failed.get(id);
      return reason ? [reason] : [];
    });
    if (truncated) reasons.push(`More than ${MAX_SUBAGENT_SESSIONS} subagents`);
    return reasons;
  });
  return {
    events,
    loading: () => source.enabled() && reading() > 0,
    /** Why some subagents' files are missing, if any are. */
    missing,
  };
}

function merge(history: SubagentHistory, page: readonly MessageEntry[], sessionId: string) {
  for (const { info } of page) {
    if (info.sessionID !== sessionId) continue;
    history.events.set(info.id, []);
    history.links.delete(info.id);
  }
  for (const event of getChatFileEvents(page, sessionId)) {
    if (event.change) history.events.get(event.messageId)?.push(event);
  }
  for (const [messageId, ids] of getChatFileSessionLinks(page, sessionId)) {
    history.links.set(messageId, ids);
  }
}
