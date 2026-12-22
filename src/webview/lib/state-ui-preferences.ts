import {
  isLoading,
  loadingStartedAt,
  setComposerFocusKey,
  setIsLoading,
  setLoadingLastActivityAt,
  setLoadingStartedAt,
  setMessageListScrollRequestKey,
  setMessageListScrollTargetMessageId,
  setOpenAttentionSessionsKey,
  setOpenCompletedSessionsKey,
  setSessionSearchFocusKey,
  setShowThinking,
  showThinking,
  state,
} from './app-state';
import { forgetReadingPosition } from './reading-positions';
import { traceQueue } from './queue-trace';
import { STORAGE_KEYS, writeStored } from './state-storage';

let loadingGeneration = 0;
let activeLoadingGeneration: number | undefined;

const beforeShowThinkingPreferenceChangeListeners = new Set<() => void>();
export type MessageListScrollToBottomOptions = {
  /** Lands on the settled bottom without easing layout corrections, like opening a chat. */
  immediate?: boolean;
};
type MessageListScrollToBottomListener = (
  targetMessageId?: string,
  options?: MessageListScrollToBottomOptions
) => void;
const beforeMessageListScrollToBottomListeners = new Set<MessageListScrollToBottomListener>();

export function onBeforeMessageListScrollToBottom(listener: MessageListScrollToBottomListener) {
  beforeMessageListScrollToBottomListeners.add(listener);
  return () => beforeMessageListScrollToBottomListeners.delete(listener);
}

export function onBeforeShowThinkingPreferenceChange(listener: () => void) {
  beforeShowThinkingPreferenceChangeListeners.add(listener);
  return () => beforeShowThinkingPreferenceChangeListeners.delete(listener);
}

export function toggleThinking() {
  const next = !showThinking();
  setShowThinkingPreference(next);
}

export function setShowThinkingPreference(next: boolean) {
  if (next !== showThinking()) {
    for (const listener of beforeShowThinkingPreferenceChangeListeners) listener();
  }
  setShowThinking(next);
  writeStored(STORAGE_KEYS.showThinking, next);
}

// The spinner can stop during an async control. A newer start supersedes both claims.
export function startLoading(now = Date.now()): (scope?: 'latest-start') => boolean {
  const generation = ++loadingGeneration;
  activeLoadingGeneration = generation;
  if (!isLoading()) {
    traceQueue('loading.start', undefined, { generation });
    setLoadingStartedAt(now);
  } else if (loadingStartedAt() === null) {
    setLoadingStartedAt(now);
  }
  setLoadingLastActivityAt(now);
  setIsLoading(true);
  return (scope) =>
    generation === (scope === 'latest-start' ? loadingGeneration : activeLoadingGeneration);
}

export function stopLoading() {
  traceQueue('loading.stop', undefined, { generation: activeLoadingGeneration });
  activeLoadingGeneration = undefined;
  setIsLoading(false);
  setLoadingStartedAt(null);
  setLoadingLastActivityAt(null);
}

export function markLoadingActivity(now = Date.now()) {
  if (!isLoading()) return;
  if (loadingStartedAt() === null) {
    setLoadingStartedAt(now);
  }
  setLoadingLastActivityAt(now);
}

export function requestComposerFocus() {
  setComposerFocusKey((value) => value + 1);
}

export function requestOpenAttentionSessions() {
  setOpenAttentionSessionsKey((value) => value + 1);
}

export function requestOpenCompletedSessions() {
  setOpenCompletedSessionsKey((value) => value + 1);
}

export function requestSessionSearchFocus() {
  setSessionSearchFocusKey((value) => value + 1);
}

export function requestMessageListScrollToBottom(
  targetMessageId?: string,
  options?: MessageListScrollToBottomOptions
) {
  // A send from the session list can ask before the transcript mounts and could restore it.
  if (state.activeSessionId) forgetReadingPosition(state.activeSessionId);
  for (const listener of beforeMessageListScrollToBottomListeners) {
    listener(targetMessageId, options);
  }
  setMessageListScrollTargetMessageId(targetMessageId ?? null);
  setMessageListScrollRequestKey((value) => value + 1);
}
