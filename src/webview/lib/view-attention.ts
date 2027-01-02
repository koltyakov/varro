import { createSignal } from 'solid-js';

/** VS Code cannot see pointer input inside a webview, so recent input here also counts. */
const RECENT_INPUT_MS = 60_000;
const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const;

// Hosts that do not report attention keep marking replies as they arrive.
let host = { present: true, active: true };
let lastInputAt = Number.NEGATIVE_INFINITY;

// VS Code can hide a view while its document still counts as visible. Hosts that do not report
// it keep the view shown.
const [shownByHost, setShownByHost] = createSignal(true, { ownedWrite: true });
export const isViewShownByHost = shownByHost;

/** Whether someone is likely looking at this view, rather than only having left it open. */
export function isViewAttended() {
  return (
    document.visibilityState !== 'hidden' &&
    host.present &&
    (host.active || Date.now() - lastInputAt < RECENT_INPUT_MS)
  );
}

export function setHostAttention(next: { present: boolean; active: boolean; visible?: boolean }) {
  host = next;
  setShownByHost(next.visible !== false);
}

/** Calls back when the user interacts with a view that was unattended, or reveals it. */
export function trackViewAttention(onReturn: () => void) {
  const handleInput = () => {
    const wasAttended = isViewAttended();
    lastInputAt = Date.now();
    if (!wasAttended && isViewAttended()) onReturn();
  };
  const handleVisibility = () => {
    if (isViewAttended()) onReturn();
  };
  for (const event of INPUT_EVENTS)
    window.addEventListener(event, handleInput, { capture: true, passive: true });
  document.addEventListener('visibilitychange', handleVisibility);
  return () => {
    for (const event of INPUT_EVENTS)
      window.removeEventListener(event, handleInput, { capture: true });
    document.removeEventListener('visibilitychange', handleVisibility);
  };
}
