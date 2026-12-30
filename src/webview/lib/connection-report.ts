import { createSignal, onSettled, type Accessor } from 'solid-js';
import type { ConnectionNoticeKind, ConnectionReport } from '../../shared/connection-notices';
import { onSlowApiRequestsChange, postMessage, type SlowApiRequest } from './bridge';

/** Requests this view has waited on for too long, including those sent before it mounted. */
export function createSlowApiRequests(): Accessor<readonly SlowApiRequest[]> {
  // Child cleanups that abort a slow request update this list synchronously.
  const [requests, setRequests] = createSignal<readonly SlowApiRequest[]>([], { ownedWrite: true });
  onSettled(() => {
    const unsubscribe = onSlowApiRequestsChange(setRequests);
    return () => {
      unsubscribe();
    };
  });
  return requests;
}

export function reportConnection(payload: ConnectionReport) {
  postMessage({ type: 'connection-notices/report', payload });
}

export function dismissConnectionNotice(kind: ConnectionNoticeKind) {
  postMessage({ type: 'connection-notices/dismiss', payload: { kind } });
}
