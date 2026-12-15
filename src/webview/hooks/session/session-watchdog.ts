import { createEffect, untrack } from 'solid-js';
import { hasUnsettledToolPart } from '../../lib/message-metrics';
import { isRunningSessionStatus } from '../../lib/session-event-reducer';
import type { AssistantMessage, MessageEntry, SessionStatus } from '../../types';

// A settled turn can recover a missed idle event on the next poll.
export const STUCK_SESSION_WATCHDOG_INTERVAL_MS = 1_000;
// An unfinished turn needs both continuous server idle and no local progress.
// Even a brief false idle lets the composer send a follow-up outside the queue.
export const STUCK_SESSION_GRACE_MS = 2_000;

export type StuckSessionTimers = Map<string, { since: number; revision: number }>;

export type StuckSessionReconcileDeps = {
  /** Server-authoritative statuses (REST `/session/status`), independent of the SSE stream. */
  loadSessionStatuses(): Promise<Record<string, SessionStatus>>;
  /**
   * True when the loaded statuses were requested before the session's latest local status change.
   * A shared or recently cached request can predate the busy event that made the session a
   * candidate, so its idle report is not confirmation.
   */
  isStaleServerStatus?(sessionId: string, statuses: Record<string, SessionStatus>): boolean;
  /** The webview's current view of per-session status. */
  getLocalSessionStatuses(): Record<string, SessionStatus>;
  /** The currently focused session, whose spinner may be driven by `isLoading`. */
  getActiveSessionId(): string | null | undefined;
  /**
   * The webview's global loading flag. The active session's "Thinking..."
   * indicator is driven by this (see `isActiveSessionWorking`), and it can be
   * left on when a completion event is missed even though no session status is
   * busy. The watchdog folds the active session in as a candidate in that case
   * so orphaned loading states are recovered, not just busy statuses.
   */
  isLoading(): boolean;
  /** Sessions paused on a permission/question prompt legitimately show as working. */
  isAwaitingInput(sessionId: string): boolean;
  /** The abort flow owns its own busy->idle transition; don't fight it. */
  hasPendingAbort(sessionId: string): boolean;
  forceReconcileIdleSession(sessionId: string, isCurrent: () => boolean): Promise<void>;
  logError(context: string, cause: unknown): void;
  getMessages(): MessageEntry[];
  /** Advances on transcript events, including buffered reasoning and text deltas. */
  getProgressRevision(sessionId: string): number;
};

export async function reconcileStuckSessionsWithDependencies(
  deps: StuckSessionReconcileDeps,
  timers: StuckSessionTimers,
  now: number = Date.now(),
  graceMs: number = STUCK_SESSION_GRACE_MS
): Promise<void> {
  const local = deps.getLocalSessionStatuses();
  const candidates = new Set<string>(
    Object.keys(local).filter((sessionId) => isRunningSessionStatus(local[sessionId]))
  );
  // The active session's spinner is also driven by the global loading flag,
  // which can be left on when a completion event is missed even though no
  // session status is busy. Treat it as a candidate so the watchdog recovers
  // orphaned loading states too - not just stale busy statuses.
  if (deps.isLoading()) {
    const activeSessionId = deps.getActiveSessionId();
    if (activeSessionId) candidates.add(activeSessionId);
  }
  if (candidates.size === 0) {
    timers.clear();
    return;
  }

  let serverStatuses: Record<string, SessionStatus>;
  try {
    serverStatuses = await deps.loadSessionStatuses();
  } catch (err) {
    deps.logError('stuckSessionWatchdog', err);
    return;
  }

  const stillTracked = new Set<string>();
  for (const sessionId of candidates) {
    if (isRunningSessionStatus(serverStatuses[sessionId])) continue;
    const revision = deps.getProgressRevision(sessionId);
    const isCurrent = () =>
      !deps.hasPendingAbort(sessionId) &&
      !deps.isAwaitingInput(sessionId) &&
      !deps.isStaleServerStatus?.(sessionId, serverStatuses) &&
      deps.getProgressRevision(sessionId) === revision;
    if (!isCurrent()) continue;

    // Even a fresh idle poll can follow a delta by only a few milliseconds.
    // A timer from before that delta cannot establish a quiet turn.
    const timer = timers.get(sessionId);
    const since = timer?.revision === revision ? timer.since : now;
    if (now - since < graceMs && !hasLocalEvidenceTurnDone(deps.getMessages(), sessionId)) {
      timers.set(sessionId, { since, revision });
      stillTracked.add(sessionId);
      continue;
    }
    timers.delete(sessionId);
    try {
      await deps.forceReconcileIdleSession(sessionId, isCurrent);
    } catch (err) {
      deps.logError('forceReconcileIdleSession', err);
    }
  }

  for (const sessionId of timers.keys()) {
    if (!stillTracked.has(sessionId)) timers.delete(sessionId);
  }
}

export type ForceReconcileIdleSessionDeps = {
  setSessionStatusEntry(sessionId: string, status: SessionStatus): void;
  clearPendingAbort(sessionId: string): void;
  updateUsageLimitState(sessionId: string, status: SessionStatus | null | undefined): void;
  /** Pulls the authoritative final message/tool state from the server. */
  syncSessionMessages(sessionId: string): Promise<void>;
  /** Stamps `time.completed` on the latest assistant message if it never settled. */
  settleLatestAssistantMessage(sessionId: string): void;
  isActiveSession(sessionId: string): boolean;
  isTreeWorking(sessionId: string): boolean;
  stopLoading(): void;
  logError(context: string, cause: unknown): void;
};

export async function forceReconcileIdleSessionWithDependencies(
  deps: ForceReconcileIdleSessionDeps,
  sessionId: string,
  isCurrent: () => boolean
): Promise<void> {
  try {
    await deps.syncSessionMessages(sessionId);
  } catch (err) {
    deps.logError('forceReconcileIdleSync', err);
  }
  // Keep queue ownership throughout the read. Progress or Stop during sync
  // invalidates both the idle write and the fallback completion stamp.
  if (!isCurrent()) return;
  deps.clearPendingAbort(sessionId);
  deps.setSessionStatusEntry(sessionId, { type: 'idle' });
  deps.updateUsageLimitState(sessionId, { type: 'idle' });
  deps.settleLatestAssistantMessage(sessionId);
  if (deps.isActiveSession(sessionId) && !deps.isTreeWorking(sessionId)) {
    deps.stopLoading();
  }
}

/**
 * Returns the latest assistant message for the session that has neither
 * completed nor errored (i.e. it is stuck mid-stream), or null when the latest
 * assistant message is already settled or the latest message isn't an assistant.
 */
export function selectUnsettledLatestAssistant(
  messages: MessageEntry[],
  sessionId: string
): AssistantMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (!entry || entry.info.sessionID !== sessionId) continue;
    if (entry.info.role !== 'assistant') return null;
    // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
    const info = entry.info as AssistantMessage;
    if (info.error || info.time.completed) return null;
    return info;
  }
  return null;
}

/** Answer text warrants a status recheck after a quiet period, not immediate settlement. */
export function hasStreamedFinalResponse(
  messages: MessageEntry[],
  sessionId: string,
  streaming?: { partId: string | null; text: string } | null
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (!entry || entry.info.sessionID !== sessionId) continue;
    if (entry.info.role !== 'assistant') return false;
    // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
    const info = entry.info as AssistantMessage;
    if (info.error || info.time.completed) return false;
    const hasCommittedText = entry.parts.some(
      (part) => part.type === 'text' && part.text.trim().length > 0
    );
    // Reasoning shares the buffer but is not answer text.
    const hasBufferedText =
      !!streaming &&
      !!streaming.partId &&
      streaming.text.trim().length > 0 &&
      entry.parts.some((part) => part.type === 'text' && part.id === streaming.partId);
    if (!hasCommittedText && !hasBufferedText) return false;
    return !hasUnsettledToolPart(entry.parts);
  }
  return false;
}

/** Only a settled assistant can recover a missed idle on the first poll. */
export function hasLocalEvidenceTurnDone(messages: MessageEntry[], sessionId: string): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (!entry || entry.info.sessionID !== sessionId) continue;
    if (entry.info.role !== 'assistant') return false;
    // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
    const info = entry.info as AssistantMessage;
    return !!info.error || !!info.time.completed;
  }
  return false;
}

export function registerStuckSessionWatchdogEffect(deps: {
  getServerState(): string;
  isDocumentVisible(): boolean;
  hasBusySession(): boolean;
  runReconcile(): Promise<void>;
}) {
  createEffect(
    () => deps.getServerState() === 'running' && deps.isDocumentVisible() && deps.hasBusySession(),
    (active) => {
      const cleanups: Array<() => void> = [];

      if (!active)
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };
      let cancelled = false;
      let inFlight = false;
      const tick = async () => {
        if (cancelled || inFlight) return;
        inFlight = true;
        try {
          await deps.runReconcile();
        } finally {
          inFlight = false;
        }
      };
      // The first check reads current statuses like later timer ticks; it must not subscribe.
      void untrack(tick);
      const timer = window.setInterval(() => void tick(), STUCK_SESSION_WATCHDOG_INTERVAL_MS);
      cleanups.push(() => {
        cancelled = true;
        window.clearInterval(timer);
      });

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );
}

export function shouldRunStuckSessionWatchdog(
  isLoading: boolean,
  activeSessionId: string | null | undefined,
  isSessionTreeWorking: (sessionId: string) => boolean
) {
  return isLoading || (!!activeSessionId && isSessionTreeWorking(activeSessionId));
}
