import { createSignal, flush as flushSolid } from 'solid-js';
/* oxlint-disable anti-slop/no-module-mocking -- Exercise dictation UI without a real extension host or microphone. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type {
  ExtensionMessage,
  DictationProvider,
  DictationRecordingState,
  WebviewMessage,
} from '../../../shared/protocol';
import { microphoneIcon, microphoneSpeakingSolidIcon } from '../../lib/ui-icons';
import { toCssUrl } from '../UiIcon';

interface TestBridgeContext {
  handler?: (message: ExtensionMessage) => void;
}

const mocks = vi.hoisted(() => {
  const context: TestBridgeContext = {};
  return {
    post: vi.fn<(message: WebviewMessage) => boolean>(),
    feedback: vi.fn(),
    context,
    unsubscribe: vi.fn(),
  };
});
vi.mock('../../lib/bridge', () => ({
  postMessage: mocks.post,
  onMessage: (handler: (message: ExtensionMessage) => void) => {
    mocks.context.handler = handler;
    return mocks.unsubscribe;
  },
}));
vi.mock('./ComposerNotice', () => ({
  showComposerNotice: mocks.feedback,
  dismissComposerNotice: vi.fn(),
}));
import { DictationButton } from './DictationButton';
import type { DictationControls } from './DictationButton';

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
const focus = vi.fn();
const activationChange = vi.fn<(controls: DictationControls | undefined) => void>();
const failure = vi.fn<() => void>();
const controls = () => {
  const current = activationChange.mock.calls.at(-1)?.[0];
  if (!current) throw new Error('Missing dictation controls');
  return current;
};
const visibilityChange = vi.fn<(available: boolean) => void>();
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  flushSolid();
  mocks.post.mockReturnValue(true);
  container = document.createElement('div');
  document.body.appendChild(container);
});
afterEach(() => {
  dispose?.();
  flushSolid();
  dispose = undefined;
  container.remove();
  flushSolid();
  vi.useRealTimers();
});

function reply(
  available = true,
  running = true,
  error?: string,
  state?: DictationRecordingState,
  provider?: DictationProvider
) {
  const message = mocks.post.mock.calls.at(-1)?.[0];
  if (message?.type !== 'dictation/request') throw new Error('Missing dictation request');
  const payload: Extract<ExtensionMessage, { type: 'dictation/result' }>['payload'] = {
    requestId: message.payload.requestId,
    available,
    running,
    state:
      state ??
      (error
        ? 'unknown'
        : message.payload.action === 'start'
          ? 'recording'
          : message.payload.action === 'status' &&
              container.querySelector('button')?.getAttribute('aria-pressed') === 'true'
            ? 'recording'
            : 'idle'),
  };
  if (error) payload.error = error;
  if (provider) payload.provider = provider;
  mocks.context.handler?.({ type: 'dictation/result', payload });
  flushSolid();
}
function button() {
  const result = container.querySelector('button');
  if (!result) throw new Error('Missing dictation button');
  return result;
}
function mount(remote = false) {
  dispose = render(
    () => (
      <DictationButton
        focusComposer={focus}
        remote={remote}
        onActivationChange={activationChange}
        onFailure={failure}
        onVisibilityChange={visibilityChange}
      />
    ),
    container
  );
  flushSolid();
}

describe('DictationButton', () => {
  it('starts and finishes Wispr Flow but leaves cancelling to its app', () => {
    mount();
    reply(true, true, undefined, 'idle', 'wispr');
    expect(button().getAttribute('aria-label')).toBe('Start Wispr Flow dictation');
    button().click();
    flushSolid();
    reply(true, true, undefined, 'recording', 'wispr');
    expect(button().getAttribute('aria-pressed')).toBe('true');
    const sent = mocks.post.mock.calls.length;
    button().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(mocks.post).toHaveBeenCalledTimes(sent);
    expect(controls().canCancel()).toBe(false);
    expect(controls().providerName()).toBe('Wispr Flow');
    controls().finish();
    flushSolid();
    expect(controls().busy()).toBe(true);
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({
      payload: { action: 'stop', provider: 'wispr' },
    });
    reply(true, true, undefined, 'processing', 'wispr');
    expect(button().getAttribute('aria-pressed')).toBe('false');
  });
  it('labels Hex, preserves focus, and routes start, finish, and cancel to Hex', () => {
    mount();
    flushSolid();
    reply(true, true, undefined, 'idle', 'hex');
    expect(button().getAttribute('aria-label')).toBe('Start Hex dictation');
    button().click();
    flushSolid();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'dictation/request',
      payload: { action: 'start' },
    });
    reply(true, true, undefined, 'recording', 'hex');
    expect(button().getAttribute('aria-label')).toBe('Stop Hex dictation');
    button().click();
    flushSolid();
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({
      payload: { action: 'stop', provider: 'hex' },
    });
    reply(true, true, undefined, 'processing', 'hex');
    expect(button().disabled).toBe(false);
    button().click();
    flushSolid();
    reply(true, true, undefined, 'recording', 'hex');
    button().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({
      payload: { action: 'cancel', provider: 'hex' },
    });
    reply(true, true, undefined, 'idle', 'hex');
    expect(button().getAttribute('aria-pressed')).toBe('false');
  });

  it('names Hex in the stopped-app tooltip', () => {
    mount();
    flushSolid();
    reply(true, false, undefined, 'idle', 'hex');
    button().dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    vi.advanceTimersByTime(1000);
    flushSolid();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Open Hex to dictate');
    expect(button().disabled).toBe(true);
  });

  it('never lights up a second window or lets it cancel Hex on a global status update', () => {
    mount();
    flushSolid();
    reply(true, true, undefined, 'idle', 'hex');
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    reply(true, true, undefined, 'recording', 'hex');
    expect(button().getAttribute('aria-pressed')).toBe('false');
    expect(activationChange).not.toHaveBeenCalled();
    button().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(mocks.post).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    reply(true, true, undefined, 'idle', 'hex');
    expect(button().disabled).toBe(false);
  });

  it('is hidden without Handy and never probes remote hosts', () => {
    mount(true);
    flushSolid();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(container.querySelector('button')).toBeNull();
    dispose?.();
    flushSolid();
    mount();
    flushSolid();
    reply(false, false);
    expect(container.querySelector('button')).toBeNull();
  });

  it('shows the microphone disabled when Handy is installed but stopped', () => {
    mount();
    flushSolid();
    reply(true, false);
    expect(button().disabled).toBe(true);
    expect(
      button().querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
    ).toBe(toCssUrl(microphoneIcon));
  });

  it('hides by toolbar space but never while recording, and reports every visibility change', () => {
    const [hideInactive, setHideInactive] = createSignal(false);
    const [hideIdle, setHideIdle] = createSignal(false);
    dispose = render(
      () => (
        <DictationButton
          focusComposer={focus}
          remote={false}
          hideInactive={hideInactive()}
          hideIdle={hideIdle()}
          onVisibilityChange={visibilityChange}
        />
      ),
      container
    );
    flushSolid();
    const shown = () => container.querySelector('button') !== null;
    const refresh = () => {
      window.dispatchEvent(new Event('focus'));
      flushSolid();
    };

    reply(true, false);
    expect(visibilityChange).toHaveBeenCalledTimes(1);
    expect(shown()).toBe(true);
    setHideInactive(true);
    flushSolid();
    expect(shown()).toBe(false);

    // A hidden mic keeps polling, so it returns once the dictation app starts.
    refresh();
    reply(true, true);
    expect(visibilityChange).toHaveBeenCalledTimes(2);
    expect(shown()).toBe(true);
    setHideIdle(true);
    flushSolid();
    expect(shown()).toBe(false);

    // Recording can also start from the dictation app's own shortcut.
    refresh();
    reply(true, true, undefined, 'recording');
    expect(visibilityChange).toHaveBeenCalledTimes(3);
    expect(shown()).toBe(true);
    expect(button().getAttribute('aria-pressed')).toBe('true');

    refresh();
    reply(true, true, undefined, 'idle');
    expect(visibilityChange).toHaveBeenCalledTimes(4);
    expect(shown()).toBe(false);

    // Even though the compact mode already hides it, future resizes can now skip mic modes.
    refresh();
    reply(false, false);
    expect(visibilityChange.mock.calls).toEqual([[true], [true], [true], [true], [false]]);
  });

  it('does not refit the toolbar when unmounted mid-recording', () => {
    dispose = render(
      () => (
        <DictationButton
          focusComposer={focus}
          remote={false}
          onActivationChange={activationChange}
          onVisibilityChange={visibilityChange}
        />
      ),
      container
    );
    flushSolid();
    reply(true, true, undefined, 'recording');
    visibilityChange.mockClear();

    dispose();
    dispose = undefined;
    flushSolid();

    expect(activationChange).toHaveBeenLastCalledWith(undefined);
    expect(visibilityChange).not.toHaveBeenCalled();
  });

  it('focuses the composer, prevents repeat clicks, and changes icons only after acknowledgement', () => {
    mount();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({ payload: { action: 'start' } });
    expect(button().disabled).toBe(true);
    expect(button().getAttribute('aria-pressed')).toBe('false');
    expect(activationChange).not.toHaveBeenCalled();
    button().click();
    flushSolid();
    expect(mocks.post).toHaveBeenCalledTimes(2);
    reply();
    expect(button().getAttribute('aria-pressed')).toBe('true');
    expect(activationChange).toHaveBeenLastCalledWith(expect.any(Object));
    expect(
      button().querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
    ).toBe(toCssUrl(microphoneSpeakingSolidIcon));
    button().click();
    flushSolid();
    expect(activationChange).toHaveBeenCalledTimes(1);
    reply();
    expect(button().getAttribute('aria-pressed')).toBe('false');
    expect(activationChange).toHaveBeenLastCalledWith(undefined);
    // Start and stop change the icon, but the visible button has the same width.
    expect(visibilityChange.mock.calls).toEqual([[true]]);
  });

  it('lets the composer cancel the recording', () => {
    mount();
    reply(true, true, undefined, 'idle', 'hex');
    button().click();
    flushSolid();
    reply(true, true, undefined, 'recording', 'hex');
    focus.mockClear();
    expect(controls().canCancel()).toBe(true);
    controls().cancel();
    flushSolid();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({
      payload: { action: 'cancel', provider: 'hex' },
    });
    reply(true, true, undefined, 'idle', 'hex');
    expect(activationChange).toHaveBeenLastCalledWith(undefined);
  });

  it('explains the normal two-click dictation flow in short tooltips', () => {
    mount();
    flushSolid();
    reply();
    button().dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Click to dictate. Click again when done.'
    );
    button().click();
    flushSolid();
    reply();
    button().dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Click to finish dictation'
    );
  });

  it('preserves mouse focus and supports cancellation with right-click', () => {
    mount();
    flushSolid();
    reply();
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    button().dispatchEvent(event);
    flushSolid();
    expect(event.defaultPrevented).toBe(true);
    button().click();
    flushSolid();
    reply();
    button().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({ payload: { action: 'cancel' } });
    reply();
    expect(button().getAttribute('aria-pressed')).toBe('false');
    expect(activationChange.mock.calls.map(([active]) => !!active)).toEqual([true, false]);
  });

  it.each([
    { available: false, running: true, error: undefined },
    { available: true, running: false, error: undefined },
    { available: true, running: true, error: 'Handy is unavailable' },
  ])('clears input feedback when Handy status becomes $available/$running/$error', (status) => {
    mount();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    reply();
    expect(activationChange).toHaveBeenLastCalledWith(expect.any(Object));
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    reply(status.available, status.running, status.error);
    expect(activationChange).toHaveBeenLastCalledWith(undefined);
  });

  it('clears input feedback on a command timeout and on disposal', () => {
    mount();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    vi.advanceTimersByTime(25_000);
    flushSolid();
    expect(activationChange).toHaveBeenLastCalledWith(undefined);
    button().click();
    flushSolid();
    reply();
    expect(activationChange).toHaveBeenLastCalledWith(expect.any(Object));
    dispose?.();
    flushSolid();
    dispose = undefined;
    expect(activationChange).toHaveBeenLastCalledWith(undefined);
  });

  it('ignores unrelated responses and reports failures without replaying commands', () => {
    failure.mockClear();
    mount();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    mocks.context.handler?.({
      type: 'dictation/result',
      payload: { requestId: 'other', available: true, running: true, state: 'idle' },
    });
    expect(button().disabled).toBe(true);
    reply(true, true, 'CLI failed');
    expect(mocks.feedback).toHaveBeenCalledWith('CLI failed');
    expect(failure).toHaveBeenCalledTimes(1);
    expect(button().getAttribute('aria-pressed')).toBe('false');
    button().click();
    flushSolid();
    vi.advanceTimersByTime(25_000);
    flushSolid();
    expect(mocks.feedback).toHaveBeenLastCalledWith(
      "Handy didn't respond. It may still be recording. Check Handy before you try again."
    );
    expect(failure).toHaveBeenCalledTimes(2);
    expect(mocks.post).toHaveBeenCalledTimes(3);
  });

  it.each([
    [
      'Hex start failed: Unsupported Hex microphone sample rate.',
      "Varro can't record from this microphone. Choose another one in Hex.",
    ],
    ['Handy start failed: spawn EACCES', "Handy couldn't start recording. spawn EACCES"],
    [
      'Hex dictation failed: Hex stopped sending microphone audio.',
      'Recording stopped. Hex stopped sending microphone audio. Any text so far is in the prompt.',
    ],
    [
      'Wispr Flow stop failed: open exited with 1',
      "Wispr Flow couldn't finish the recording. open exited with 1",
    ],
  ])('explains "%s"', (error, message) => {
    mount();
    reply();
    button().click();
    flushSolid();
    reply(true, true, error, 'idle');
    expect(mocks.feedback).toHaveBeenLastCalledWith(message);
  });

  it('refreshes availability and stops all work on unmount', () => {
    mount();
    flushSolid();
    reply(false, false);
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    reply();
    expect(button().disabled).toBe(false);
    vi.advanceTimersByTime(30_000);
    flushSolid();
    reply(true, false);
    expect(button().disabled).toBe(true);
    dispose?.();
    flushSolid();
    dispose = undefined;
    const calls = mocks.post.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    flushSolid();
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    expect(mocks.post).toHaveBeenCalledTimes(calls);
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('preserves one mic click during a focus-triggered status probe', () => {
    mount();
    flushSolid();
    reply();
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    button().click();
    flushSolid();
    button().click();
    flushSolid();
    expect(button().getAttribute('aria-busy')).toBe('true');
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(focus).toHaveBeenCalled();
    reply();
    expect(mocks.post).toHaveBeenCalledTimes(3);
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({ payload: { action: 'start' } });
    reply();
    expect(button().getAttribute('aria-pressed')).toBe('true');
    expect(button().getAttribute('aria-busy')).toBe('false');
    expect(mocks.feedback).not.toHaveBeenCalled();
  });

  describe('keyboard shortcut', () => {
    const toggle = () => {
      mocks.context.handler?.({ type: 'command/toggle-dictation' });
      flushSolid();
    };
    const actions = () =>
      mocks.post.mock.calls.map(([message]) =>
        message.type === 'dictation/request' ? message.payload.action : message.type
      );

    it('starts and finishes like the mic, and ignores presses while a request is pending', () => {
      mount();
      reply();
      toggle();
      toggle();
      expect(actions()).toEqual(['status', 'start']);
      expect(focus).toHaveBeenCalledTimes(1);
      reply();
      expect(button().getAttribute('aria-pressed')).toBe('true');
      toggle();
      expect(actions()).toEqual(['status', 'start', 'stop']);
      reply();
      expect(button().getAttribute('aria-pressed')).toBe('false');
      expect(mocks.feedback).not.toHaveBeenCalled();
    });

    it('toggles once while its key is held down', () => {
      mount();
      reply();
      const press = (repeat: boolean) => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', repeat }));
        toggle();
      };
      press(false);
      reply();
      for (let index = 0; index < 5; index += 1) {
        vi.advanceTimersByTime(90);
        press(true);
      }
      expect(actions()).toEqual(['status', 'start']);
      vi.advanceTimersByTime(300);
      press(false);
      expect(actions()).toEqual(['status', 'start', 'stop']);
    });

    it('waits for the first status check before it starts', () => {
      mount();
      toggle();
      expect(actions()).toEqual(['status']);
      reply();
      expect(actions()).toEqual(['status', 'start']);
      expect(mocks.feedback).not.toHaveBeenCalled();
    });

    it('explains why it cannot start', () => {
      mount();
      toggle();
      reply(false, false);
      expect(mocks.feedback.mock.lastCall?.[0]).toBe('No supported dictation app was found.');
      window.dispatchEvent(new Event('focus'));
      flushSolid();
      reply(true, false, undefined, 'idle', 'hex');
      toggle();
      expect(mocks.feedback.mock.lastCall?.[0]).toBe('Open Hex to dictate');
      dispose?.();
      mount(true);
      toggle();
      expect(mocks.feedback.mock.lastCall?.[0]).toBe('Dictation needs a local VS Code window.');
      expect(actions()).toEqual(['status', 'status']);
    });

    it('works while the mic is hidden, and only finishes when the composer is covered', () => {
      const [canStart, setCanStart] = createSignal(false);
      dispose = render(
        () => <DictationButton focusComposer={focus} remote={false} hideIdle canStart={canStart} />,
        container
      );
      flushSolid();
      reply();
      expect(container.querySelector('button')).toBeNull();
      toggle();
      expect(actions()).toEqual(['status']);
      setCanStart(true);
      flushSolid();
      toggle();
      reply();
      expect(button().getAttribute('aria-pressed')).toBe('true');
      setCanStart(false);
      flushSolid();
      toggle();
      expect(actions()).toEqual(['status', 'start', 'stop']);
    });
  });

  it('never disables the next recording because Handy omitted its final idle event', () => {
    mount();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    reply(true, true, undefined, 'processing');
    expect(button().disabled).toBe(false);
    expect(button().getAttribute('aria-pressed')).toBe('false');
    button().dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    vi.advanceTimersByTime(1_000);
    flushSolid();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Click to dictate. Click again when done.'
    );
    button().click();
    flushSolid();
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({ payload: { action: 'start' } });
    reply();
    expect(button().getAttribute('aria-pressed')).toBe('true');
  });

  it('preserves finish intent if the focus probe discovers cancellation outside Varro', () => {
    mount();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    reply();
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    button().click();
    flushSolid();
    reply(true, true, undefined, 'idle');
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({ payload: { action: 'stop' } });
    reply(true, true, undefined, 'idle');
    expect(button().getAttribute('aria-pressed')).toBe('false');
  });

  it('does not lose a queued click when the read-only probe times out', () => {
    mount();
    flushSolid();
    reply();
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    button().click();
    flushSolid();
    vi.advanceTimersByTime(25_000);
    flushSolid();
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({ payload: { action: 'start' } });
    reply();
    expect(button().getAttribute('aria-pressed')).toBe('true');
    expect(mocks.feedback).not.toHaveBeenCalled();
  });

  it('accepts external idle updates and rejects stale status replies without extra polling', () => {
    mount();
    flushSolid();
    reply();
    button().click();
    flushSolid();
    const start = mocks.post.mock.calls.at(-1)?.[0];
    if (start?.type !== 'dictation/request') throw new Error('Missing start command');
    reply();
    window.dispatchEvent(new Event('focus'));
    flushSolid();
    const status = mocks.post.mock.calls.at(-1)?.[0];
    if (status?.type !== 'dictation/request') throw new Error('Missing status request');
    mocks.context.handler?.({
      type: 'dictation/result',
      payload: {
        requestId: start.payload.requestId,
        available: true,
        running: true,
        state: 'idle',
        revision: 3,
      },
    });
    flushSolid();
    expect(button().getAttribute('aria-pressed')).toBe('false');
    mocks.context.handler?.({
      type: 'dictation/result',
      payload: {
        requestId: status.payload.requestId,
        available: true,
        running: true,
        state: 'recording',
        revision: 2,
      },
    });
    flushSolid();
    expect(button().getAttribute('aria-pressed')).toBe('false');
    const count = mocks.post.mock.calls.length;
    vi.advanceTimersByTime(29_000);
    flushSolid();
    expect(mocks.post).toHaveBeenCalledTimes(count);
    button().click();
    flushSolid();
    expect(mocks.post.mock.calls.at(-1)?.[0]).toMatchObject({ payload: { action: 'start' } });
  });
});
