import { createEffect, createSignal, type Accessor } from 'solid-js';
import { state } from '../../lib/state';
import { VIRTUALIZE_THRESHOLD } from './virtualization';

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
  onMeasuredAppend: (messageId: string) => void;
}

export function createItemEntrances(host: ItemEntrancesOptions) {
  const { mountedMessageRows, messageIds } = host;

  const claimedEntranceMessageIds = new Set<string>();
  const revealedFlowItemKeys = new Map<string, Set<string>>();

  // Eager computation: entering ids must be captured per update flush. A lazy memo
  // would collapse "appended while scrolled up" and "scrolled back down" into one
  // recompute and wrongly animate the off-screen message when it mounts.
  const [enteringMessageIds, setEnteringMessageIds] = createSignal<ReadonlySet<string>>(new Set());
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
    () => [state.activeSessionId, messageIds()] as const,
    ([sessionId, currentMessageIds]) => {
      if (sessionId !== entranceSessionId) {
        entranceSessionId = sessionId;
        previousEntranceMessageIds = currentMessageIds;
        awaitingInitialTranscriptPopulation = currentMessageIds.length === 0;
        claimedEntranceMessageIds.clear();
        syncAssistantItemRevealSession(sessionId);
        if (!awaitingInitialTranscriptPopulation) {
          scheduleAssistantItemRevealReady(sessionId);
        }
        setEnteringMessageIds(new Set<string>());
        return;
      }

      if (awaitingInitialTranscriptPopulation && currentMessageIds.length > 0) {
        awaitingInitialTranscriptPopulation = false;
        previousEntranceMessageIds = currentMessageIds;
        assistantItemRevealReady = false;
        scheduleAssistantItemRevealReady(sessionId);
        setEnteringMessageIds(new Set<string>());
        return;
      }

      // Only animate appends in unmeasured lists. A height animation would feed
      // intermediate sizes into virtual metrics while bottom-follow is settling.
      const appendedMessageIds = host.followRequested
        ? getNewlyAppendedMessageIds(previousEntranceMessageIds, currentMessageIds)
        : [];
      if (appendedMessageIds.length > 0 && currentMessageIds.length >= VIRTUALIZE_THRESHOLD) {
        host.onMeasuredAppend(appendedMessageIds[0]!);
      }
      const appendedIds = currentMessageIds.length < VIRTUALIZE_THRESHOLD ? appendedMessageIds : [];
      previousEntranceMessageIds = currentMessageIds;
      setEnteringMessageIds(new Set(appendedIds));
    }
  );

  createEffect(messageIds, (ids) => {
    const currentIds = new Set(ids);
    for (const id of claimedEntranceMessageIds) {
      if (!currentIds.has(id)) claimedEntranceMessageIds.delete(id);
    }
    for (const id of revealedFlowItemKeys.keys()) {
      if (!currentIds.has(id)) revealedFlowItemKeys.delete(id);
    }
  });

  function claimMessageEntrance(messageId: string) {
    if (!enteringMessageIds().has(messageId) || claimedEntranceMessageIds.has(messageId)) {
      return false;
    }
    claimedEntranceMessageIds.add(messageId);
    return !host.awaitingMissedTranscript;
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
