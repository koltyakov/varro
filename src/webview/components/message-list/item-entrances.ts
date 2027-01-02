import { createEffect, untrack, type Accessor } from 'solid-js';
import { state } from '../../lib/state';

export function getNewlyAppendedMessageIds(
  previousIds: readonly string[],
  currentIds: readonly string[]
) {
  if (currentIds.length <= previousIds.length) return [];
  if (!previousIds.every((id, index) => currentIds[index] === id)) return [];
  return currentIds.slice(previousIds.length);
}
interface ItemEntrancesOptions {
  readonly followRequested: boolean;
  readonly nativeScrollbarActive: boolean;
  /** Output that arrived while nobody was looking appears in place instead of entering. */
  readonly awaitingMissedTranscript: boolean;
  mountedMessageRows: Map<string, HTMLDivElement>;
  messageIds: Accessor<string[]>;
  shouldMeasureRows: Accessor<boolean>;
  onMeasuredAppend: (messageId: string) => void;
}

export function createItemEntrances(host: ItemEntrancesOptions) {
  const { mountedMessageRows, messageIds } = host;

  const revealedFlowItemKeys = new Map<string, Set<string>>();

  // The transcript as of the last applied update. Rows mount before the effect below applies,
  // so a mounting row compares against it to learn whether this update appended its message.
  // A row that mounts in any later update finds its message here and appears in place.
  let entranceSessionId: string | null = null;
  let previousEntranceMessageIds: readonly string[] = [];
  let awaitingInitialTranscriptPopulation = false;
  let revealSessionId: string | null = null;
  let assistantItemRevealReady = false;
  let assistantItemRevealReadyVersion = 0;

  function syncAssistantItemRevealSession(sessionId: string | null) {
    if (revealSessionId === sessionId) return;
    revealSessionId = sessionId;
    revealedFlowItemKeys.clear();
    assistantItemRevealReady = false;
    assistantItemRevealReadyVersion += 1;
  }

  function scheduleAssistantItemRevealReady(sessionId: string | null) {
    const version = ++assistantItemRevealReadyVersion;
    queueMicrotask(() => {
      if (version !== assistantItemRevealReadyVersion || state.activeSessionId !== sessionId)
        return;
      assistantItemRevealReady = true;
    });
  }

  createEffect(
    () => [state.activeSessionId, messageIds(), host.shouldMeasureRows()] as const,
    ([sessionId, currentMessageIds, measured]) => {
      if (sessionId !== entranceSessionId) {
        entranceSessionId = sessionId;
        previousEntranceMessageIds = currentMessageIds;
        awaitingInitialTranscriptPopulation = currentMessageIds.length === 0;
        syncAssistantItemRevealSession(sessionId);
        if (!awaitingInitialTranscriptPopulation) {
          scheduleAssistantItemRevealReady(sessionId);
        }
        return;
      }

      if (awaitingInitialTranscriptPopulation && currentMessageIds.length > 0) {
        awaitingInitialTranscriptPopulation = false;
        previousEntranceMessageIds = currentMessageIds;
        assistantItemRevealReady = false;
        scheduleAssistantItemRevealReady(sessionId);
        return;
      }

      const appendedMessageIds =
        measured && host.followRequested
          ? getNewlyAppendedMessageIds(previousEntranceMessageIds, currentMessageIds)
          : [];
      if (appendedMessageIds.length > 0) host.onMeasuredAppend(appendedMessageIds[0]!);
      previousEntranceMessageIds = currentMessageIds;
    }
  );

  createEffect(messageIds, (ids) => {
    const currentIds = new Set(ids);
    for (const id of revealedFlowItemKeys.keys()) {
      if (!currentIds.has(id)) revealedFlowItemKeys.delete(id);
    }
  });

  /** Whether a mounting row should enter, because the current update appended its message. */
  function claimMessageEntrance(messageId: string) {
    return untrack(() => {
      // Only animate appends in unmeasured lists. A height animation would feed
      // intermediate sizes into virtual metrics while bottom-follow is settling.
      if (host.shouldMeasureRows() || !host.followRequested || host.awaitingMissedTranscript) {
        return false;
      }
      if (state.activeSessionId !== entranceSessionId || awaitingInitialTranscriptPopulation) {
        return false;
      }
      return getNewlyAppendedMessageIds(previousEntranceMessageIds, messageIds()).includes(
        messageId
      );
    });
  }

  function claimAssistantItemReveal(messageId: string, renderKey: string) {
    // A row can claim its initial parts before the session effect applies.
    syncAssistantItemRevealSession(state.activeSessionId);
    let keys = revealedFlowItemKeys.get(messageId);
    if (!keys) {
      keys = new Set();
      revealedFlowItemKeys.set(messageId, keys);
    }
    if (keys.has(renderKey)) return false;
    keys.add(renderKey);
    // Claim history mounted by the thumb without playing a streamed entrance.
    return (
      assistantItemRevealReady &&
      !host.awaitingMissedTranscript &&
      (!host.nativeScrollbarActive || mountedMessageRows.has(messageId))
    );
  }
  return { claimMessageEntrance, claimAssistantItemReveal };
}
