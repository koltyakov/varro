import { createEffect, createMemo, createSignal } from 'solid-js';
import type { PromptCacheActivity } from './ContextPopup';

export type PromptCacheWarningInput = {
  sessionId: string | null;
  activity: PromptCacheActivity | null;
  contextTokens: number;
  /** `varro.chat.cacheWarningTokens`; `0` turns the warning off. */
  thresholdTokens: number;
};

// Dismissals last for the webview's lifetime and cover one cache expiry per session. A newer
// cached response is a new expiry and may warn again.
const [dismissedExpiries, setDismissedExpiries] = createSignal<ReadonlySet<string>>(new Set());

/**
 * Tracks whether a large idle session's prompt cache has likely expired, so the composer can warn
 * that the next message re-sends the whole context at the uncached rate.
 */
export function createPromptCacheWarning(input: () => PromptCacheWarningInput | undefined) {
  const [expired, setExpired] = createSignal(false);
  createEffect(
    () => {
      const activity = input()?.activity;
      return activity && !activity.inUse ? activity.lastUsedAt + activity.likelyMs : null;
    },
    (expiresAt) => {
      setExpired(false);
      if (expiresAt === null) return;
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        setExpired(true);
        return;
      }
      // One timer per expiry instead of a running clock; the warning only needs the boundary.
      const timer = window.setTimeout(() => setExpired(true), remaining);
      return () => window.clearTimeout(timer);
    }
  );
  /** Identifies the expiry being warned about, or `null` while no warning is due. */
  const key = createMemo(() => {
    const value = input();
    const activity = value?.activity;
    if (
      !value?.sessionId ||
      !activity ||
      activity.inUse ||
      !expired() ||
      value.thresholdTokens <= 0 ||
      value.contextTokens < value.thresholdTokens
    )
      return null;
    const expiry = `${value.sessionId}:${activity.lastUsedAt}`;
    return dismissedExpiries().has(expiry) ? null : expiry;
  });

  return {
    key,
    dismiss() {
      const expiry = key();
      if (expiry) setDismissedExpiries((current) => new Set(current).add(expiry));
    },
  };
}
