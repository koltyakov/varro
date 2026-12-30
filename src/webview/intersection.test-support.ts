import { fixture } from './test-fixtures';

/** jsdom has no layout. Reports every observed element as on or off screen, as the test decides. */
export function mockIntersections(initiallyOnScreen = true) {
  const original = globalThis.IntersectionObserver;
  const observers = new Map<object, { report: () => void }>();
  let onScreen = initiallyOnScreen;
  class TestIntersectionObserver {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      const report = () =>
        this.callback(
          [fixture<IntersectionObserverEntry>({ target, isIntersecting: onScreen })],
          fixture<IntersectionObserver>(this)
        );
      observers.set(this, { report });
      queueMicrotask(() => observers.has(this) && report());
    }
    unobserve() {
      observers.delete(this);
    }
    disconnect() {
      observers.delete(this);
    }
  }
  globalThis.IntersectionObserver = fixture<typeof IntersectionObserver>(TestIntersectionObserver);
  return {
    observed: () => observers.size,
    setOnScreen(next: boolean) {
      onScreen = next;
      for (const observer of observers.values()) observer.report();
    },
    restore() {
      if (original) {
        globalThis.IntersectionObserver = original;
        return;
      }
      // SAFETY: jsdom has no IntersectionObserver, so the global is optional here.
      delete (globalThis as Partial<typeof globalThis>).IntersectionObserver;
    },
  };
}
