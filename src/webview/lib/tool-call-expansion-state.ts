import { createSignal } from 'solid-js';

// Interactive block state is only cleared when the session changes, so a
// long-running session (e.g. a Ralph loop) would otherwise accumulate entries
// for the whole run. The cap sits far above what a user can realistically have
// scrolled through, so evicting the least recently touched entry never discards
// state that is still on screen.
const MAX_TRACKED_ENTRIES = 2_000;

function readEntry<T>(store: Map<string, T>, key: string) {
  const value = store.get(key);
  if (value === undefined) return undefined;
  // Refresh recency so entries the user keeps interacting with outlive stale ones.
  store.delete(key);
  store.set(key, value);
  return value;
}

function writeEntry<T>(store: Map<string, T>, key: string, value: T) {
  store.delete(key);
  store.set(key, value);
  while (store.size > MAX_TRACKED_ENTRIES) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

const toolCallExpansionState = new Map<string, boolean>();
const messageBlockExpansionState = new Map<string, boolean>();
const messageBlockHeights = new Map<string, number>();
const [messageBlockExpansionVersion, setMessageBlockExpansionVersion] = createSignal(0);
const toolDiffPreviewState = new Map<
  string,
  { expanded: boolean; scrollTop: number; scrollLeft: number }
>();
// Execution evidence is not disclosure state and survives navigation as well as row remounts.
const observedTaskWork = new Map<string, boolean>();

export function hasObservedTaskWork(key: string, working: boolean) {
  if (working) writeEntry(observedTaskWork, key, true);
  return readEntry(observedTaskWork, key) ?? false;
}

export function getToolCallExpanded(key: string) {
  return readEntry(toolCallExpansionState, key) ?? false;
}

export function setToolCallExpanded(key: string, expanded: boolean) {
  writeEntry(toolCallExpansionState, key, expanded);
}

export function getMessageBlockExpanded(key: string) {
  return readEntry(messageBlockExpansionState, key);
}

export function getAssistantErrorDetailsExpansionKey(messageId: string) {
  return `assistant-error-details:${messageId}`;
}

export function getFollowupExpansionKey(messageId: string) {
  return `followup:${messageId}`;
}

export function getPromptExpansionKey(messageId: string) {
  return `prompt:${messageId}`;
}

export function isPromptExpanded(messageId: string) {
  trackMessageBlockExpansionState();
  return getMessageBlockExpanded(getPromptExpansionKey(messageId)) ?? false;
}

export function setMessageBlockExpanded(key: string, expanded: boolean) {
  writeEntry(messageBlockExpansionState, key, expanded);
  setMessageBlockExpansionVersion((version) => version + 1);
}

/** The painted height of an open block, so a remount can hold it while deferred content reloads. */
export function getMessageBlockHeight(key: string) {
  return readEntry(messageBlockHeights, key);
}

export function setMessageBlockHeight(key: string, height: number) {
  writeEntry(messageBlockHeights, key, height);
}

export function trackMessageBlockExpansionState() {
  messageBlockExpansionVersion();
}

export function getToolDiffPreviewState(key: string) {
  return readEntry(toolDiffPreviewState, key) ?? null;
}

export function setToolDiffPreviewState(
  key: string,
  state: { expanded: boolean; scrollTop: number; scrollLeft: number }
) {
  writeEntry(toolDiffPreviewState, key, state);
}

export function resetToolCallExpansionState() {
  toolCallExpansionState.clear();
  messageBlockExpansionState.clear();
  messageBlockHeights.clear();
  toolDiffPreviewState.clear();
  setMessageBlockExpansionVersion((version) => version + 1);
}

export function getTrackedToolCallStateSize() {
  return {
    expansions: toolCallExpansionState.size,
    messageBlocks: messageBlockExpansionState.size,
    diffPreviews: toolDiffPreviewState.size,
  };
}
