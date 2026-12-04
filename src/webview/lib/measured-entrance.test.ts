import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getPendingMeasuredEntranceHeight,
  markMeasuredEntrancePending,
  prepareMeasuredEntrance,
} from './measured-entrance';

describe('prepareMeasuredEntrance', () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it('measures the target height and releases temporary layout constraints afterward', async () => {
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {
          disconnect();
        }
      }
    );
    const element = document.createElement('div');
    Object.defineProperty(element, 'scrollHeight', { configurable: true, value: 84 });
    document.body.appendChild(element);
    const onFinish = vi.fn();

    const dispose = prepareMeasuredEntrance(element, {
      animationName: 'test-entrance',
      heightProperty: '--test-entrance-height',
      onFinish,
    });
    await Promise.resolve();

    expect(element.classList).toContain('measured-entrance-active');
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('84px');

    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    const event = new Event('animationend') as AnimationEvent;
    Object.defineProperty(event, 'animationName', { value: 'test-entrance' });
    element.dispatchEvent(event);

    expect(element.classList).not.toContain('measured-entrance-active');
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('');
    expect(disconnect).toHaveBeenCalledOnce();
    expect(onFinish).toHaveBeenCalledOnce();

    dispose();
    element.dispatchEvent(event);

    expect(disconnect).toHaveBeenCalledOnce();
    expect(onFinish).toHaveBeenCalledOnce();
  });

  it('counts a marked element as pending only until its entrance starts or is abandoned', async () => {
    const options = { animationName: 'test-entrance', heightProperty: '--test-entrance-height' };
    const mount = (height: number) => {
      const element = document.createElement('div');
      element.getBoundingClientRect = () => new DOMRect(0, 0, 100, height);
      document.body.appendChild(element);
      markMeasuredEntrancePending(element);
      return element;
    };
    const started = mount(33);
    const skipped = mount(20);
    skipped.classList.add('entering');
    const disposed = mount(7);
    expect(getPendingMeasuredEntranceHeight(document.body)).toBe(60);

    prepareMeasuredEntrance(disposed, options)();
    expect(getPendingMeasuredEntranceHeight(document.body)).toBe(53);

    const dispose = prepareMeasuredEntrance(started, options);
    prepareMeasuredEntrance(skipped, { ...options, skipWithin: '.entering' });
    expect(getPendingMeasuredEntranceHeight(document.body)).toBe(53);
    await Promise.resolve();

    expect(getPendingMeasuredEntranceHeight(document.body)).toBe(0);
    expect(started.classList).toContain('measured-entrance-active');
    expect(skipped.classList).not.toContain('measured-entrance-active');
    dispose();
  });

  it('can be disposed idempotently before deferred setup', async () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {
          observe();
        }
        disconnect() {
          disconnect();
        }
      }
    );
    const element = document.createElement('div');
    document.body.appendChild(element);
    const onFinish = vi.fn();

    const dispose = prepareMeasuredEntrance(element, {
      animationName: 'test-entrance',
      heightProperty: '--test-entrance-height',
      onFinish,
    });
    dispose();
    dispose();
    await Promise.resolve();

    expect(observe).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(element.classList).not.toContain('measured-entrance-active');
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('');
    expect(onFinish).not.toHaveBeenCalled();
  });

  it('does not round a fractional natural box up for its entrance target', async () => {
    const element = document.createElement('div');
    Object.defineProperty(element, 'scrollHeight', { value: 23 });
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 0, 22.265625));
    document.body.appendChild(element);
    const dispose = prepareMeasuredEntrance(element, {
      animationName: 'test-entrance',
      heightProperty: '--test-entrance-height',
    });
    await Promise.resolve();
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('22.265625px');
    dispose();
  });

  it('uses the exact content height when Markdown grows during its entrance', async () => {
    let notify: (() => void) | undefined;
    let resize: FrameRequestCallback | undefined;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      resize = callback;
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const element = document.createElement('div');
    let naturalHeight = 22.265625;
    Object.defineProperty(element, 'scrollHeight', { get: () => Math.round(naturalHeight) });
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 0, 20));
    document.body.appendChild(element);
    const dispose = prepareMeasuredEntrance(element, {
      animationName: 'test-entrance',
      heightProperty: '--test-entrance-height',
      measureContentHeight: () => naturalHeight,
    });
    await Promise.resolve();
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('22.265625px');

    naturalHeight = 56.53125;
    notify!();
    resize!(16);
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('56.53125px');
    dispose();
  });

  it('coalesces resize growth outside observer delivery and cancels it on cleanup', async () => {
    let notify: (() => void) | undefined;
    let nextFrame = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const element = document.createElement('div');
    let height = 84;
    Object.defineProperty(element, 'scrollHeight', { get: () => height });
    document.body.appendChild(element);
    const dispose = prepareMeasuredEntrance(element, {
      animationName: 'test-entrance',
      heightProperty: '--test-entrance-height',
    });
    await Promise.resolve();

    height = 120;
    notify!();
    height = 160;
    notify!();
    await Promise.resolve();
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('84px');
    expect(frames.size).toBe(1);
    const frame = frames.get(nextFrame)!;
    frames.clear();
    frame(16);
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('160px');

    height = 200;
    notify!();
    const cancelledFrame = frames.get(nextFrame)!;
    dispose();
    expect(frames.size).toBe(0);
    cancelledFrame(32);
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('');
  });

  it('cleans up setup exactly once when manually disposed', async () => {
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {
          disconnect();
        }
      }
    );
    const element = document.createElement('div');
    document.body.appendChild(element);
    const removeEventListener = vi.spyOn(element, 'removeEventListener');
    const onFinish = vi.fn();
    const dispose = prepareMeasuredEntrance(element, {
      animationName: 'test-entrance',
      heightProperty: '--test-entrance-height',
      onFinish,
    });
    await Promise.resolve();

    dispose();
    dispose();
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    const event = new Event('animationcancel') as AnimationEvent;
    Object.defineProperty(event, 'animationName', { value: 'test-entrance' });
    element.dispatchEvent(event);

    expect(disconnect).toHaveBeenCalledOnce();
    expect(removeEventListener).toHaveBeenCalledTimes(2);
    expect(element.classList).not.toContain('measured-entrance-active');
    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('');
    expect(onFinish).not.toHaveBeenCalled();
  });

  it('does not start a nested entrance when its row is already entering', async () => {
    const row = document.createElement('div');
    row.className = 'interactive-item-entering';
    const element = document.createElement('div');
    row.appendChild(element);
    document.body.appendChild(row);

    prepareMeasuredEntrance(element, {
      animationName: 'test-entrance',
      heightProperty: '--test-entrance-height',
      skipWithin: '.interactive-item-entering',
    });
    await Promise.resolve();

    expect(element.classList).not.toContain('measured-entrance-active');
  });

  it('starts at zero height so an initially empty row can grow during the animation', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const element = document.createElement('div');
    document.body.appendChild(element);

    prepareMeasuredEntrance(element, {
      animationName: 'test-entrance',
      heightProperty: '--test-entrance-height',
    });
    await Promise.resolve();

    expect(element.style.getPropertyValue('--test-entrance-height')).toBe('0px');
    expect(element.classList).toContain('measured-entrance-active');
  });
});
