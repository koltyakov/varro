import { flush as flushSolid, Errored, Show, Loading, createSignal, lazy } from 'solid-js';
import { render } from '@solidjs/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { postMessage } from '../../lib/bridge';
import { SettingsPanelBoundary } from './SettingsPanelBoundary';

// oxlint-disable-next-line anti-slop/no-module-mocking -- Capture extension messages without installing a webview host.
vi.mock('../../lib/bridge', () => ({ postMessage: vi.fn(() => true) }));

let cleanup: (() => void) | undefined;

/**
 * `vi.waitFor` with a 1 ms poll instead of idling 50 ms per retry. The default poll advanced fake
 * clocks by 50 ms before each check, so under fake timers the clock still moves 50 ms past the point
 * where the condition held. Under real timers the next animation frame runs, or with `quiet` the
 * full 50 ms poll window passes, for absence, count and identity checks that a defect acting a
 * frame or a few timer ticks later must still fail. The condition is then checked again.
 */
async function waitFor<T>(
  callback: () => T | Promise<T>,
  options: { timeout?: number; quiet?: boolean } = {}
) {
  await vi.waitFor(callback, { timeout: options.timeout, interval: 1 });
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(50);
  else
    await new Promise<void>((resolve) => {
      // jsdom's frame timer can stall after a fake-timer test; never wait more than two frames.
      setTimeout(resolve, options.quiet ? 50 : 34);
      if (!options.quiet && !vi.isMockFunction(requestAnimationFrame))
        requestAnimationFrame(() => resolve());
    });
  flushSolid();
  return callback();
}

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  vi.mocked(postMessage).mockClear();
});

describe('SettingsPanelBoundary', () => {
  it.each([
    'Failed to fetch dynamically imported module: https://example.test/ModelsPanel-old.js',
    'Importing a module script failed.',
    'error loading dynamically imported module: https://example.test/ModelsPanel-old.js',
    'Unable to preload CSS for https://example.test/ModelsPanel-old.css',
  ])('contains a lazy import failure without disposing chat: %s', async (message) => {
    const [open, setOpen] = createSignal(true);
    const outerFallback = vi.fn(() => 'Whole chat failed');
    const LazyPanel = lazy(() => Promise.reject(new TypeError(message)));
    cleanup = render(
      () => (
        <Errored fallback={outerFallback}>
          <input aria-label="Draft" value="Keep this draft" />
          <Show when={open()}>
            <SettingsPanelBoundary
              name="Models"
              panelClass="models-panel"
              onClose={() => setOpen(false)}
            >
              <Loading fallback="Loading models">
                <LazyPanel />
              </Loading>
            </SettingsPanelBoundary>
          </Show>
        </Errored>
      ),
      document.body
    );
    flushSolid();
    const draft = document.body.querySelector('input');
    expect(document.body.textContent).toContain('Loading models');
    await waitFor(
      () => {
        expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
          'Models could not load'
        );
      },
      { quiet: true }
    );
    flushSolid();
    expect(document.body.querySelector('.models-panel')?.textContent).toContain(
      'updated or reinstalled'
    );
    expect(document.body.querySelector('h2')?.textContent).toBe('Models could not load');
    const icon = document.body.querySelector('.settings-panel-error-icon');
    expect(icon?.parentElement?.tagName).toBe('H2');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(document.body.querySelector('details')).toBeNull();
    const actions = document.body.querySelector('.settings-panel-error-actions');
    expect(actions?.firstElementChild?.textContent).toBe('Reload sidebar');
    expect(actions?.lastElementChild?.className).toBe('server-status-secondary-button');
    expect(actions?.querySelectorAll('button > span')).toHaveLength(2);
    expect(outerFallback).not.toHaveBeenCalled();
    expect(document.body.querySelector('input')).toBe(draft);
    expect(draft?.value).toBe('Keep this draft');
    const back = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Back to chat'
    );
    back?.click();
    flushSolid();
    expect(open()).toBe(false);
    flushSolid();
    expect(document.body.querySelector('.models-panel')).toBeNull();
    expect(document.body.querySelector('input')).toBe(draft);

    // Browsers can cache a rejected import. Reopening must remain contained too.
    setOpen(true);
    flushSolid();
    await waitFor(
      () => {
        expect(document.body.textContent).toContain('Models could not load');
      },
      { quiet: true }
    );
    flushSolid();
    expect(outerFallback).not.toHaveBeenCalled();
  });

  it('preserves runtime error details and reloads only when requested', () => {
    const error = new Error('Invalid model catalog');
    function BrokenPanel(): never {
      throw error;
    }
    cleanup = render(
      () => (
        <SettingsPanelBoundary name="Models" panelClass="models-panel" onClose={vi.fn()}>
          <BrokenPanel />
        </SettingsPanelBoundary>
      ),
      document.body
    );
    flushSolid();
    expect(document.body.textContent).toContain('Invalid model catalog');
    expect(document.body.textContent).not.toContain('updated or reinstalled');
    expect(document.body.querySelector('.settings-panel-error-description')?.textContent).toContain(
      'Reload the sidebar to try again'
    );
    const details = document.body.querySelector('details');
    expect(details?.open).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toBe('Error details');
    expect(details?.querySelector('pre')?.textContent).toBe('Invalid model catalog');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'log',
      payload: {
        msg: 'settings-panel:Models',
        error: error.stack,
        level: 'error',
      },
    });
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'webview/reload' });
    const reload = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Reload sidebar'
    );
    reload?.click();
    flushSolid();
    expect(postMessage).toHaveBeenCalledWith({ type: 'webview/reload' });
  });
});
