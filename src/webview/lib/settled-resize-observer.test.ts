import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeSettledResize } from './settled-resize-observer';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function resizeObserverEntry(target: Element): ResizeObserverEntry {
  return {
    target,
    borderBoxSize: [],
    contentBoxSize: [],
    contentRect: target.getBoundingClientRect(),
    devicePixelContentBoxSize: [],
  };
}

/**
 * Installs a fake `ResizeObserver` with fake timers, observes two elements, and returns a way to
 * deliver resize entries for the given elements.
 */
function observeTwoElements(timing: 'frame' | 'settled' = 'settled') {
  vi.useFakeTimers();
  let notifyResize: ResizeObserverCallback | undefined;
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = callback;
      }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    }
  );
  const first = document.createElement('div');
  const second = document.createElement('div');
  const firstCallback = vi.fn();
  const secondCallback = vi.fn();
  const disposeFirst = observeSettledResize(first, firstCallback, timing);
  const disposeSecond = observeSettledResize(second, secondCallback);
  const notify = (...targets: Element[]) =>
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    notifyResize?.(targets.map(resizeObserverEntry), {} as ResizeObserver);
  return {
    first,
    second,
    firstCallback,
    secondCallback,
    disposeFirst,
    disposeSecond,
    notify,
    unobserve,
    disconnect,
  };
}

describe('observeSettledResize', () => {
  it('coalesces disclosure measurements before resize settles and cancels on unmount', async () => {
    const observed = observeTwoElements('frame');
    observed.notify(observed.first, observed.second);
    observed.notify(observed.first);
    await vi.advanceTimersByTimeAsync(20);
    expect(observed.firstCallback).toHaveBeenCalledOnce();
    expect(observed.secondCallback).not.toHaveBeenCalled();
    observed.notify(observed.first);
    observed.disposeFirst();
    await vi.advanceTimersByTimeAsync(100);
    expect(observed.firstCallback).toHaveBeenCalledOnce();
    expect(observed.secondCallback).toHaveBeenCalledOnce();
    observed.disposeSecond();
  });

  it('coalesces resize deliveries for each observed element', async () => {
    const observed = observeTwoElements();

    for (let index = 0; index < 20; index += 1) observed.notify(observed.first, observed.second);

    expect(observed.firstCallback).not.toHaveBeenCalled();
    expect(observed.secondCallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(observed.firstCallback).toHaveBeenCalledOnce();
    expect(observed.secondCallback).toHaveBeenCalledOnce();

    observed.disposeFirst();
    observed.disposeSecond();
    expect(observed.unobserve).toHaveBeenCalledWith(observed.first);
    expect(observed.unobserve).toHaveBeenCalledWith(observed.second);
    expect(observed.disconnect).toHaveBeenCalledOnce();
  });

  it('does not let one resizing element postpone another element', async () => {
    const observed = observeTwoElements();

    observed.notify(observed.first, observed.second);
    await vi.advanceTimersByTimeAsync(50);
    observed.notify(observed.first);
    await vi.advanceTimersByTimeAsync(50);

    expect(observed.firstCallback).not.toHaveBeenCalled();
    expect(observed.secondCallback).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(50);
    expect(observed.firstCallback).toHaveBeenCalledOnce();

    observed.disposeFirst();
    observed.disposeSecond();
  });

  it('cancels only the disposed element callback', async () => {
    const observed = observeTwoElements();

    observed.notify(observed.first, observed.second);
    observed.disposeFirst();
    await vi.advanceTimersByTimeAsync(100);

    expect(observed.firstCallback).not.toHaveBeenCalled();
    expect(observed.secondCallback).toHaveBeenCalledOnce();
    expect(observed.disconnect).not.toHaveBeenCalled();

    observed.notify(observed.second);
    observed.disposeSecond();
    await vi.advanceTimersByTimeAsync(100);

    expect(observed.secondCallback).toHaveBeenCalledOnce();
    expect(observed.disconnect).toHaveBeenCalledOnce();
  });
});
