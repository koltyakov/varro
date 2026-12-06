import { createSignal } from 'solid-js';

/** Asks the chat shell to show a session tree's subagents, or the child when no list exists. */
type SubagentSessionsRequest = { rootSessionID: string; childSessionID?: string };

// The chat shell clears it from cleanup when it unmounts.
const [subagentSessionsRequest, setSubagentSessionsRequest] =
  createSignal<SubagentSessionsRequest | null>(null, { ownedWrite: true });

export { subagentSessionsRequest };

export function openSubagentSessionsView(rootSessionID: string, childSessionID?: string) {
  setSubagentSessionsRequest({ rootSessionID, childSessionID });
}

export function clearSubagentSessionsRequest() {
  setSubagentSessionsRequest(null);
}
