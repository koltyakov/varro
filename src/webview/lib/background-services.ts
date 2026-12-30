import { createEffect, createSignal, onCleanup } from 'solid-js';
import type { BackgroundProcess } from '../../shared/background-process';
import { client } from './client';

type ServiceList = {
  sessionID: string;
  /** Running services, or `null` when the list could not load. */
  services: readonly BackgroundProcess[] | null;
};
type ServiceCard = { callID: string; messageID: string; element: HTMLElement };
/** Whether the transcript shows a service near its end, by process ID. */
export type ServicePlacements = ReadonlyMap<string, boolean>;

// The composer and the transcript replace these from cleanup when they unmount.
const [serviceList, setServiceList] = createSignal<ServiceList | null>(null, { ownedWrite: true });
const [servicePlacements, setServicePlacements] = createSignal<ServicePlacements | null>(null, {
  ownedWrite: true,
});
const serviceCards = new Map<string, ServiceCard>();
let cardChangeHandler: (() => void) | null = null;

export { servicePlacements, setServicePlacements };

/** Loads the running services of the composer's session and shares them with the transcript. */
export function createBackgroundServiceList(
  source: () => { sessionID: string | null; directory?: string; count: number }
) {
  const [visible, setVisible] = createSignal(!document.hidden);
  const onVisibilityChange = () => setVisible(!document.hidden);
  document.addEventListener('visibilitychange', onVisibilityChange);
  let ownedSessionID: string | null = null;
  const release = () => {
    const owned = ownedSessionID;
    ownedSessionID = null;
    if (owned) setServiceList((list) => (list?.sessionID === owned ? null : list));
  };
  onCleanup(() => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    release();
  });

  createEffect(
    () => ({ ...source(), pageVisible: visible() }),
    ({ sessionID, directory, count, pageVisible }) => {
      if (ownedSessionID !== sessionID || count <= 0) release();
      if (!sessionID || count <= 0 || !pageVisible) return;
      ownedSessionID = sessionID;
      const controller = new AbortController();
      // Commands are immutable. Refresh on service-count changes, not on a timer, and never fetch logs.
      void client.session
        .backgroundProcesses(sessionID, { directory, signal: controller.signal })
        .then(
          (processes) =>
            processes.filter((process) => process.service && process.status === 'running'),
          // Keep a disclosure row when the list cannot load. The details dialog exposes errors and Retry.
          () => null
        )
        .then((services) => {
          if (!controller.signal.aborted) setServiceList({ sessionID, services });
        });
      return () => controller.abort();
    }
  );
}

export function getBackgroundServices(sessionID: string | null | undefined) {
  const list = serviceList();
  return list && list.sessionID === sessionID ? list.services : undefined;
}

export function getBackgroundServiceForCall(sessionID: string, callID: string) {
  return getBackgroundServices(sessionID)?.find((service) => service.callID === callID);
}

/**
 * Services that need a row above the composer: `null` when only their count is known, undefined
 * until the list settles. A service already shown near the end of the transcript has no row.
 * Without a transcript every service keeps one.
 */
export function getBackgroundServiceRows(sessionID: string | null | undefined) {
  const services = getBackgroundServices(sessionID);
  const placements = servicePlacements();
  if (services?.length === 0) return null;
  if (!services || !placements) return services;
  return services.filter((service) => placements.get(service.id) === false);
}

export function getServiceCard(processID: string) {
  return serviceCards.get(processID);
}

/** Tracks the tool card that shows a service. Its last position outlives a virtualized unmount. */
export function observeServiceCard(processID: string, card: ServiceCard) {
  serviceCards.set(processID, card);
  cardChangeHandler?.();
  return () => {
    if (serviceCards.get(processID) === card) serviceCards.delete(processID);
    cardChangeHandler?.();
  };
}

export function registerServiceCardChangeHandler(handler: () => void) {
  cardChangeHandler = handler;
  return () => {
    if (cardChangeHandler === handler) cardChangeHandler = null;
  };
}
