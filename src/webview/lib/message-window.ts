import { createSignal } from 'solid-js';
import type { MessageEntry } from '../types';
import { HistoryCacheBudget } from './history-cache-budget';

export const MESSAGE_HISTORY_WINDOW = 200;
/** Enough for a model step that just started. Its predecessors are already loaded. */
export const NEWEST_MESSAGES_WINDOW = 10;
/** `newestOnly` asks for the newest messages instead of the whole history window. */
export type MessageSyncOptions = { newestOnly?: boolean };
export const MESSAGE_HISTORY_CACHE_SESSION_LIMIT = 20;
export const MESSAGE_HISTORY_PAGE_CACHE_LIMIT = 20;
const LOADED_MESSAGE_CACHE_SESSION_LIMIT = 3;

type HistoryPage = MessageEntry[] & { nextCursor?: string };

const [truncatedSessionIds, setTruncatedSessionIds] = createSignal<ReadonlySet<string>>(
  new Set<string>()
);
const [historyLoadFailedSessionIds, setHistoryLoadFailedSessionIds] = createSignal<
  ReadonlySet<string>
>(new Set<string>());
const historyCursors = new Map<string, string>();
const historyPromptCursors = new Map<string, string>();
const [historyPromptCursorVersion, setHistoryPromptCursorVersion] = createSignal(0);
const consumedHistoryCursors = new Map<string, Set<string>>();
const consumedHistoryPromptCursors = new Map<string, Set<string>>();
// Latest, page, and prompt reads capture this revision before crossing the API boundary.
const messageWindowRevisions = new Map<string, number>();
const messageSnapshotMutationRevisions = new Map<string, number>();
const pendingMessageWindowResets = new Set<string>();
let nextMessageWindowRevision = 0;
let nextMessageSnapshotMutationRevision = 0;
const messageWindowStateVersions = new Map<string, number>();
const [messageWindowStateVersion, setMessageWindowStateVersion] = createSignal(0);
let defaultMessageWindowStateVersion = 0;
let nextMessageWindowStateVersion = 0;
const prefetchedHistoryPages = new Map<string, Map<string, HistoryPage>>();
const loadedMessagesBySession = new Map<string, MessageEntry[]>();
const historyCacheBudget = new HistoryCacheBudget();
const historySessionRecency = new Map<string, true>();
const historyPageRecency = new Map<string, { sessionId: string; beforeCursor: string }>();
const [prefetchedHistoryVersion, setPrefetchedHistoryVersion] = createSignal(0);
const [historyPromptsBySession, setHistoryPromptsBySession] = createSignal<
  ReadonlyMap<string, MessageEntry[]>
>(new Map());

export function getSessionHistoryPrompts(sessionId: string | null | undefined): MessageEntry[] {
  return getSessionHistoryPromptEntries(sessionId).filter((entry) => entry.info.role === 'user');
}

/** Includes part-free assistant entries to preserve boundaries between prompt groups. */
export function getSessionHistoryPromptEntries(
  sessionId: string | null | undefined
): MessageEntry[] {
  if (sessionId) touchExistingHistorySession(sessionId);
  return sessionId ? (historyPromptsBySession().get(sessionId) ?? []) : [];
}

export function setSessionHistoryPrompts(sessionId: string, prompts: MessageEntry[]) {
  setHistoryPromptsBySession((current) => {
    const next = new Map(current);
    if (prompts.length > 0) next.set(sessionId, prompts);
    else next.delete(sessionId);
    return next;
  });
  if (prompts.length > 0) touchHistorySession(sessionId);
}

export function getSessionHistoryPromptCursor(sessionId: string): string | undefined {
  historyPromptCursorVersion();
  getSessionMessageWindowStateVersion(sessionId);
  touchExistingHistorySession(sessionId);
  return historyPromptCursors.get(sessionId);
}

export function setSessionHistoryPromptCursor(sessionId: string, cursor?: string) {
  consumedHistoryPromptCursors.delete(sessionId);
  updateSessionHistoryPromptCursor(sessionId, cursor);
}

export function advanceSessionHistoryPromptCursor(
  sessionId: string,
  consumedCursor: string,
  nextCursor?: string
): string | undefined {
  const consumed = consumedHistoryPromptCursors.get(sessionId) ?? new Set<string>();
  consumed.add(consumedCursor);
  const cursor = nextCursor && !consumed.has(nextCursor) ? nextCursor : undefined;
  if (cursor) consumedHistoryPromptCursors.set(sessionId, consumed);
  else consumedHistoryPromptCursors.delete(sessionId);
  updateSessionHistoryPromptCursor(sessionId, cursor);
  return cursor;
}

function updateSessionHistoryPromptCursor(sessionId: string, cursor?: string) {
  const previous = historyPromptCursors.get(sessionId);
  if (cursor) {
    historyPromptCursors.set(sessionId, cursor);
    touchHistorySession(sessionId);
  } else historyPromptCursors.delete(sessionId);
  if (previous !== cursor) setHistoryPromptCursorVersion((version) => version + 1);
}

export function cacheSessionHistoryPage(
  sessionId: string,
  beforeCursor: string,
  page: HistoryPage
) {
  const pages = prefetchedHistoryPages.get(sessionId) ?? new Map<string, HistoryPage>();
  pages.set(beforeCursor, page);
  prefetchedHistoryPages.set(sessionId, pages);
  touchHistorySession(sessionId);
  touchHistoryPage(sessionId, beforeCursor);
  pruneHistoryPageCache();
  historyCacheBudget.retain(getHistoryPageKey(sessionId, beforeCursor), page, () => {
    pages.delete(beforeCursor);
    if (pages.size === 0) prefetchedHistoryPages.delete(sessionId);
    historyPageRecency.delete(getHistoryPageKey(sessionId, beforeCursor));
    setPrefetchedHistoryVersion((version) => version + 1);
  });
  setPrefetchedHistoryVersion((version) => version + 1);
}

export function getPrefetchedSessionHistory(sessionId: string | null | undefined): MessageEntry[] {
  prefetchedHistoryVersion();
  if (!sessionId) return [];
  const pages = prefetchedHistoryPages.get(sessionId);
  if (!pages) return [];
  touchHistorySession(sessionId);
  for (const cursor of pages.keys()) touchHistoryPage(sessionId, cursor);

  let history: MessageEntry[] = [];
  for (const page of pages.values()) history = mergeOlderHistory(history, page);
  return history;
}

export function getCachedSessionMessages(sessionId: string): MessageEntry[] {
  const messages = loadedMessagesBySession.get(sessionId) ?? [];
  if (messages.length > 0) {
    loadedMessagesBySession.delete(sessionId);
    loadedMessagesBySession.set(sessionId, messages);
    historyCacheBudget.touch(sessionId);
    touchHistorySession(sessionId);
  }
  return messages;
}

export function setCachedSessionMessages(sessionId: string, messages: MessageEntry[]) {
  if (messages.length > 0) {
    loadedMessagesBySession.delete(sessionId);
    loadedMessagesBySession.set(sessionId, messages);
    while (loadedMessagesBySession.size > LOADED_MESSAGE_CACHE_SESSION_LIMIT) {
      const oldestSessionId = loadedMessagesBySession.keys().next().value;
      if (!oldestSessionId) break;
      loadedMessagesBySession.delete(oldestSessionId);
      historyCacheBudget.delete(oldestSessionId);
    }
    touchHistorySession(sessionId);
    historyCacheBudget.retain(sessionId, messages, () => loadedMessagesBySession.delete(sessionId));
  } else {
    loadedMessagesBySession.delete(sessionId);
    historyCacheBudget.delete(sessionId);
  }
}

export function takeCachedSessionHistoryPage(
  sessionId: string,
  beforeCursor: string
): HistoryPage | undefined {
  const pages = prefetchedHistoryPages.get(sessionId);
  const page = pages?.get(beforeCursor);
  if (!page) return undefined;
  pages!.delete(beforeCursor);
  historyPageRecency.delete(getHistoryPageKey(sessionId, beforeCursor));
  historyCacheBudget.delete(getHistoryPageKey(sessionId, beforeCursor));
  if (pages!.size === 0) prefetchedHistoryPages.delete(sessionId);
  touchHistorySession(sessionId);
  setPrefetchedHistoryVersion((version) => version + 1);
  return page;
}

export function isSessionHistoryTruncated(sessionId: string | null | undefined): boolean {
  if (sessionId) touchExistingHistorySession(sessionId);
  return !!sessionId && truncatedSessionIds().has(sessionId);
}

export function markSessionHistoryTruncated(sessionId: string, truncated: boolean) {
  setTruncatedSessionIds((current) => {
    if (current.has(sessionId) === truncated) return current;
    const next = new Set(current);
    if (truncated) next.add(sessionId);
    else next.delete(sessionId);
    return next;
  });
  if (truncated) touchHistorySession(sessionId);
}

export function isSessionHistoryLoadFailed(sessionId: string | null | undefined): boolean {
  if (sessionId) touchExistingHistorySession(sessionId);
  return !!sessionId && historyLoadFailedSessionIds().has(sessionId);
}

export function markSessionHistoryLoadFailed(sessionId: string, failed: boolean) {
  setHistoryLoadFailedSessionIds((current) => {
    if (current.has(sessionId) === failed) return current;
    const next = new Set(current);
    if (failed) next.add(sessionId);
    else next.delete(sessionId);
    return next;
  });
  if (failed) touchHistorySession(sessionId);
}

export function getSessionHistoryCursor(sessionId: string): string | undefined {
  touchExistingHistorySession(sessionId);
  return historyCursors.get(sessionId);
}

export function setSessionHistoryCursor(sessionId: string, cursor?: string) {
  consumedHistoryCursors.delete(sessionId);
  updateSessionHistoryCursor(sessionId, cursor);
}

export function advanceSessionHistoryCursor(
  sessionId: string,
  consumedCursor: string,
  nextCursor?: string
): string | undefined {
  const consumed = consumedHistoryCursors.get(sessionId) ?? new Set<string>();
  consumed.add(consumedCursor);
  const cursor = nextCursor && !consumed.has(nextCursor) ? nextCursor : undefined;
  if (cursor) consumedHistoryCursors.set(sessionId, consumed);
  else consumedHistoryCursors.delete(sessionId);
  updateSessionHistoryCursor(sessionId, cursor);
  return cursor;
}

function updateSessionHistoryCursor(sessionId: string, cursor?: string) {
  if (cursor) {
    historyCursors.set(sessionId, cursor);
    touchHistorySession(sessionId);
  } else historyCursors.delete(sessionId);
  markSessionHistoryTruncated(sessionId, !!cursor);
}

export function clearSessionMessageWindowState(sessionId: string) {
  (() => clearSessionMessageWindowStateInternal(sessionId))();
}

export function resetSessionMessageWindowForRefetch(sessionId: string) {
  clearSessionMessageWindowStateInternal(sessionId, true);
}

export function isSessionMessageWindowResetPending(sessionId: string): boolean {
  getSessionMessageWindowStateVersion(sessionId);
  return pendingMessageWindowResets.has(sessionId);
}

export function getSessionMessageWindowRevision(sessionId: string): number {
  return messageWindowRevisions.get(sessionId) ?? 0;
}

export function getSessionMessageSnapshotMutationRevision(sessionId: string): number {
  return messageSnapshotMutationRevisions.get(sessionId) ?? 0;
}

export function recordSessionMessageSnapshotMutation(sessionId: string) {
  messageSnapshotMutationRevisions.set(sessionId, ++nextMessageSnapshotMutationRevision);
}

export function getSessionMessageWindowStateVersion(sessionId: string): number {
  messageWindowStateVersion();
  return messageWindowStateVersions.get(sessionId) ?? defaultMessageWindowStateVersion;
}

export function invalidateSessionMessageWindowRequests(sessionId: string) {
  messageWindowRevisions.set(sessionId, ++nextMessageWindowRevision);
}

export function resetMessageWindowState() {
  historyCacheBudget.clear();
  historyCursors.clear();
  historyPromptCursors.clear();
  consumedHistoryCursors.clear();
  consumedHistoryPromptCursors.clear();
  messageWindowRevisions.clear();
  messageSnapshotMutationRevisions.clear();
  pendingMessageWindowResets.clear();
  nextMessageWindowRevision = 0;
  nextMessageSnapshotMutationRevision = 0;
  messageWindowStateVersions.clear();
  defaultMessageWindowStateVersion = ++nextMessageWindowStateVersion;
  setMessageWindowStateVersion((version) => version + 1);
  prefetchedHistoryPages.clear();
  loadedMessagesBySession.clear();
  historySessionRecency.clear();
  historyPageRecency.clear();
  setPrefetchedHistoryVersion(0);
  setTruncatedSessionIds(new Set<string>());
  setHistoryLoadFailedSessionIds(new Set<string>());
  setHistoryPromptsBySession(new Map());
}

function touchExistingHistorySession(sessionId: string) {
  if (
    historyCursors.has(sessionId) ||
    historyPromptCursors.has(sessionId) ||
    prefetchedHistoryPages.has(sessionId) ||
    loadedMessagesBySession.has(sessionId) ||
    historyPromptsBySession().has(sessionId) ||
    truncatedSessionIds().has(sessionId) ||
    historyLoadFailedSessionIds().has(sessionId)
  ) {
    touchHistorySession(sessionId);
  }
}

function touchHistorySession(sessionId: string) {
  historySessionRecency.delete(sessionId);
  historySessionRecency.set(sessionId, true);
  while (historySessionRecency.size > MESSAGE_HISTORY_CACHE_SESSION_LIMIT) {
    const oldest = historySessionRecency.keys().next().value;
    if (!oldest) break;
    clearSessionMessageWindowStateInternal(oldest);
  }
}

function touchHistoryPage(sessionId: string, beforeCursor: string) {
  const key = getHistoryPageKey(sessionId, beforeCursor);
  historyCacheBudget.touch(key);
  historyPageRecency.delete(key);
  historyPageRecency.set(key, { sessionId, beforeCursor });
}

function pruneHistoryPageCache() {
  while (historyPageRecency.size > MESSAGE_HISTORY_PAGE_CACHE_LIMIT) {
    const oldestKey = historyPageRecency.keys().next().value;
    if (!oldestKey) break;
    const oldest = historyPageRecency.get(oldestKey);
    historyPageRecency.delete(oldestKey);
    historyCacheBudget.delete(oldestKey);
    if (!oldest) continue;
    const pages = prefetchedHistoryPages.get(oldest.sessionId);
    pages?.delete(oldest.beforeCursor);
    if (pages?.size === 0) prefetchedHistoryPages.delete(oldest.sessionId);
  }
}

function clearSessionMessageWindowStateInternal(sessionId: string, resetPending = false) {
  invalidateSessionMessageWindowRequests(sessionId);
  messageSnapshotMutationRevisions.delete(sessionId);
  messageWindowStateVersions.set(sessionId, ++nextMessageWindowStateVersion);
  historyCursors.delete(sessionId);
  historyPromptCursors.delete(sessionId);
  consumedHistoryCursors.delete(sessionId);
  consumedHistoryPromptCursors.delete(sessionId);
  if (resetPending) pendingMessageWindowResets.add(sessionId);
  else pendingMessageWindowResets.delete(sessionId);
  historySessionRecency.delete(sessionId);
  const removedPages = prefetchedHistoryPages.delete(sessionId);
  loadedMessagesBySession.delete(sessionId);
  historyCacheBudget.delete(sessionId);
  clearHistoryPageRecency(sessionId);

  setHistoryPromptsBySession((prompts) => {
    if (!prompts.has(sessionId)) return prompts;
    const next = new Map(prompts);
    next.delete(sessionId);
    return next;
  });
  setTruncatedSessionIds((truncated) => {
    if (!truncated.has(sessionId)) return truncated;
    const next = new Set(truncated);
    next.delete(sessionId);
    return next;
  });
  setHistoryLoadFailedSessionIds((failed) => {
    if (!failed.has(sessionId)) return failed;
    const next = new Set(failed);
    next.delete(sessionId);
    return next;
  });
  if (removedPages) setPrefetchedHistoryVersion((version) => version + 1);
  setMessageWindowStateVersion((version) => version + 1);
}

function clearHistoryPageRecency(sessionId: string) {
  for (const [key, page] of historyPageRecency) {
    if (page.sessionId === sessionId) {
      historyPageRecency.delete(key);
      historyCacheBudget.delete(key);
    }
  }
}

function getHistoryPageKey(sessionId: string, beforeCursor: string) {
  return JSON.stringify([sessionId, beforeCursor]);
}

// Windowed refetches only return the most recent messages; older entries that
// are already loaded must survive the resync, so stitch them back in front
// when the fetched window overlaps the current list.
export function mergeWindowedHistory(
  current: MessageEntry[],
  incoming: MessageEntry[]
): MessageEntry[] {
  if (incoming.length === 0 || current.length === 0) return incoming;
  const first = incoming[0]!;
  const index = current.findIndex(
    (entry) => entry.info.id === first.info.id && entry.info.sessionID === first.info.sessionID
  );
  if (index <= 0) return incoming;
  return [...current.slice(0, index), ...incoming];
}

/**
 * A short page can replace the end of the loaded transcript only when nothing lies between them.
 * Its first message must be loaded already, otherwise the whole window is needed.
 */
export function continuesLoadedHistory(current: MessageEntry[], page: MessageEntry[]): boolean {
  const first = page[0]?.info;
  return (
    !!first &&
    current.some((entry) => entry.info.id === first.id && entry.info.sessionID === first.sessionID)
  );
}

export function mergeOlderHistory(current: MessageEntry[], older: MessageEntry[]): MessageEntry[] {
  if (older.length === 0) return current;
  const currentKeys = new Set(
    current.map((entry) => `${entry.info.sessionID}\u0000${entry.info.id}`)
  );
  return [
    ...older.filter((entry) => !currentKeys.has(`${entry.info.sessionID}\u0000${entry.info.id}`)),
    ...current,
  ];
}
