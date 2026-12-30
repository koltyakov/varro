import { createSignal } from 'solid-js';
import type { DecisionProviderStatus } from '../../shared/protocol';
import { client } from './client';

// Kept outside the Models view so reopening it renders the last known decision sections at once
// instead of inserting them above the provider list after a request.
const [decisionProviderStatus, setDecisionProviderStatus] =
  createSignal<DecisionProviderStatus | null>(null);
let latestRequest = 0;
let appliedRequest = 0;

export { decisionProviderStatus };

/** Applies a confirmed status and discards the results of requests that are still in flight. */
export function applyDecisionProviderStatus(status: DecisionProviderStatus | null) {
  appliedRequest = ++latestRequest;
  setDecisionProviderStatus(status);
}

export async function refreshDecisionProviderStatus() {
  const request = ++latestRequest;
  try {
    const status = await client.varro.decisionProviders.status();
    if (request <= appliedRequest) return;
    appliedRequest = request;
    setDecisionProviderStatus(status);
  } catch {
    // Decision providers are optional; keep the last known status, if any.
  }
}
