import { createEffect, onCleanup, untrack, type Accessor } from 'solid-js';
import { state } from '../../lib/state';
import type { BackgroundProcess } from '../../../shared/background-process';
import {
  getBackgroundServices,
  getServiceCard,
  registerServiceCardChangeHandler,
  servicePlacements,
  setServicePlacements,
  type ServicePlacements,
} from '../../lib/background-services';
import type { MessageEntry } from '../../types';
import type { VirtualMetrics } from './virtualization';

/** A new call can wait this long for its preview, so its row must not appear before the card. */
const NEW_SERVICE_CARD_GRACE_MS = 3_000;

interface ServicePlacementOptions {
  container: () => HTMLElement | undefined;
  mountedMessageRows: ReadonlyMap<string, HTMLElement>;
  messages: Accessor<MessageEntry[]>;
  messageIds: Accessor<string[]>;
  messageIndexById: Accessor<ReadonlyMap<string, number>>;
  shouldVirtualize: Accessor<boolean>;
  virtualMetrics: Accessor<VirtualMetrics>;
  measurementVersion: Accessor<number>;
  viewportHeight: Accessor<number>;
}

/**
 * Publishes which background services the transcript already shows within one screen of its end.
 * The distance is measured from the end of the messages, so scrolling never changes the result.
 */
export function createBackgroundServicePlacement(options: ServicePlacementOptions) {
  const { mountedMessageRows, messages, messageIds, messageIndexById, shouldVirtualize } = options;
  /** The space between each card and the end of its message. It outlives a virtualized unmount. */
  const cards = new Map<string, { callID: string; messageID: string; tail: number }>();
  let frame = 0;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  function isCallRunning(messageID: string, callID: string) {
    const parts = messages()[messageIndexById().get(messageID) ?? -1]?.parts;
    return !!parts?.some(
      (part) => part.type === 'tool' && part.callID === callID && part.state.status === 'running'
    );
  }

  function updateCard(processID: string) {
    const card = getServiceCard(processID);
    const row = card && mountedMessageRows.get(card.messageID);
    if (card && row?.contains(card.element) && card.element.getClientRects().length > 0) {
      // A finished launch inside an activity group is history, whether the group is open or not.
      if (
        isCallRunning(card.messageID, card.callID) ||
        !card.element.closest('.assistant-activity-detail')
      ) {
        cards.set(processID, {
          callID: card.callID,
          messageID: card.messageID,
          tail: Math.max(
            0,
            row.getBoundingClientRect().bottom - card.element.getBoundingClientRect().bottom
          ),
        });
        return;
      }
    }
    const known = cards.get(processID);
    // Virtualization and preview rotation unmount running calls without folding them.
    if (known && !isCallRunning(known.messageID, known.callID)) cards.delete(processID);
  }

  function heightBelowMessage(messageID: string) {
    const index = messageIndexById().get(messageID);
    if (index === undefined) return null;
    if (shouldVirtualize()) {
      const metrics = options.virtualMetrics();
      return metrics.totalHeight - (metrics.prefix.at(index + 1) ?? metrics.totalHeight);
    }
    const bottom = mountedMessageRows.get(messageID)?.getBoundingClientRect().bottom;
    if (bottom === undefined) return null;
    const ids = messageIds();
    for (let last = ids.length - 1; last > index; last -= 1) {
      const rect = mountedMessageRows.get(ids[last]!)?.getBoundingClientRect();
      if (rect && rect.width > 0) return Math.max(0, rect.bottom - bottom);
    }
    return 0;
  }

  /** Undefined while a new call may still get its card. */
  function placementOf(service: BackgroundProcess, viewport: number) {
    updateCard(service.id);
    const card = cards.get(service.id);
    const below = card ? heightBelowMessage(card.messageID) : null;
    if (card && below !== null) return card.tail + below < viewport;
    const remaining = service.time.started + NEW_SERVICE_CARD_GRACE_MS - Date.now();
    if (
      !service.callID ||
      servicePlacements()?.has(service.id) ||
      remaining <= 0 ||
      remaining > NEW_SERVICE_CARD_GRACE_MS
    )
      return false;
    clearTimeout(graceTimer);
    graceTimer = setTimeout(schedule, remaining);
    return undefined;
  }

  function measure() {
    frame = 0;
    const services = getBackgroundServices(state.activeSessionId) ?? [];
    const viewport = options.container()?.clientHeight ?? 0;
    if (services.length > 0 && (state.messagesLoading || viewport <= 1)) return;
    const next = new Map<string, boolean>();
    for (const service of services) {
      const placement = placementOf(service, viewport);
      if (placement !== undefined) next.set(service.id, placement);
    }
    for (const id of cards.keys())
      if (!services.some((service) => service.id === id)) cards.delete(id);
    if (!samePlacements(servicePlacements(), next)) setServicePlacements(next);
  }

  /** Measures once in the next frame, after pending mounts and height corrections. */
  function schedule() {
    if (frame || !untrack(() => getBackgroundServices(state.activeSessionId))?.length) return;
    frame = requestAnimationFrame(() => untrack(measure));
  }

  setServicePlacements(new Map());
  createEffect(
    () => {
      if (!getBackgroundServices(state.activeSessionId)?.length) return;
      options.viewportHeight();
      options.measurementVersion();
      messageIds();
      return { loading: state.messagesLoading };
    },
    () => schedule()
  );
  const unregister = registerServiceCardChangeHandler(schedule);
  onCleanup(() => {
    unregister();
    cancelAnimationFrame(frame);
    clearTimeout(graceTimer);
    setServicePlacements(null);
  });

  return { schedule };
}

function samePlacements(a: ServicePlacements | null, b: ServicePlacements) {
  return !!a && a.size === b.size && [...b].every(([id, near]) => a.get(id) === near);
}
