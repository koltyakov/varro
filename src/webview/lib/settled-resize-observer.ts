const RESIZE_SETTLE_MS = 100;

const callbacks = new WeakMap<Element, { update: () => void; timing: 'settled' | 'frame' }>();
const observedElements = new Set<Element>();
const pending = new Map<Element, () => void>();
let observer: ResizeObserver | null = null;

function scheduleSettledCallback(element: Element) {
  const callback = callbacks.get(element);
  if (!callback) return;
  const run = () => {
    pending.delete(element);
    callback.update();
  };
  if (callback.timing === 'frame') {
    if (pending.has(element)) return;
    const frame = requestAnimationFrame(run);
    pending.set(element, () => cancelAnimationFrame(frame));
  } else {
    pending.get(element)?.();
    const timer = setTimeout(run, RESIZE_SETTLE_MS);
    pending.set(element, () => clearTimeout(timer));
  }
}

function getObserver() {
  if (observer || globalThis.ResizeObserver === undefined) return observer;
  observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      scheduleSettledCallback(entry.target);
    }
  });
  return observer;
}

export function observeSettledResize(
  element: Element,
  update: () => void,
  timing: 'settled' | 'frame' = 'settled'
) {
  callbacks.set(element, { update, timing });
  observedElements.add(element);
  getObserver()?.observe(element);

  return () => {
    callbacks.delete(element);
    pending.get(element)?.();
    pending.delete(element);
    observedElements.delete(element);
    observer?.unobserve?.(element);
    if (observedElements.size > 0) return;

    observer?.disconnect();
    observer = null;
  };
}
