import { untrack } from 'solid-js';
import { isLoading, state } from './app-state';

declare global {
  interface Window {
    /** Set to [] in the target webview to arm a short, in-memory queue trace. */
    varroQueueTrace?: unknown[];
  }
}

// Keep diagnostics out of Solid's dependency graph and never capture prompt or attachment content.
export function traceQueue(
  event: string,
  sessionId?: string | null,
  details?: Record<string, string | number | boolean | null | undefined>
) {
  const trace = typeof window !== 'undefined' && window.varroQueueTrace;
  if (!Array.isArray(trace) || trace.length >= 4096) return;
  untrack(() => {
    const id = sessionId ?? state.activeSessionId;
    trace.push({
      at: performance.now(),
      event,
      sessionId: id,
      active: state.activeSessionId,
      loading: isLoading(),
      status: id ? state.sessionStatus[id]?.type : undefined,
      dispatching: state.queuedMessageDispatchingId,
      queue: state.queuedMessages.filter((item) => item.sessionId === id).map((item) => item.id),
      ...details,
      // Capture call sites only at transitions, not on every streaming delta.
      callers:
        event.startsWith('loading.') || event === 'status.change' || event === 'status.snapshot'
          ? new Error().stack?.match(/[\w.-]+\.(?:m?js|tsx?):\d+:\d+/g)
          : undefined,
    });
  });
}
