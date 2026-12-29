import { flush as flushSolid, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionActionFeedback, showSessionActionFeedback } from './SessionActionFeedback';

let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
});

function stubMessageClipping(clipped: () => boolean): () => void {
  const scrollWidth = vi
    .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
    .mockImplementation(() => (clipped() ? 400 : 0));
  const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
  return () => {
    scrollWidth.mockRestore();
    clientWidth.mockRestore();
  };
}

describe('SessionActionFeedback compact copy', () => {
  it.each([
    ['Permission automation ownership changed', 'Approval handler moved'],
    ['Failed to respond to permission', 'Permission reply failed'],
    ['Session renamed', 'Session renamed'],
    ['Side questions support text only', 'Text-only side questions'],
    ['Unexpected server error: keep this detail', 'Unexpected server error: keep this detail'],
  ])('renders %s with the full detail preserved', (original, compact) => {
    cleanup = render(() => <SessionActionFeedback error={() => original} />, document.body);
    flushSolid();

    const text = document.body.querySelector('.session-action-feedback-message');
    expect(text?.textContent).toBe(compact);
    expect(text?.getAttribute('title')).toBe(original);
    expect(text?.getAttribute('aria-label')).toBe(original);
    expect(document.body.querySelector('.session-action-feedback')?.getAttribute('role')).toBe(
      'alert'
    );
  });

  it('discloses a clipped error, copies it, and resets for the next error', async () => {
    const original = 'Wait for the permission mode update to finish before forking';
    const [error, setError] = createSignal(original);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const restoreClipping = stubMessageClipping(() => true);
    try {
      cleanup = render(() => <SessionActionFeedback error={error} />, document.body);
      flushSolid();

      const feedback = document.body.querySelector<HTMLElement>('.session-action-feedback')!;
      const text = feedback.querySelector<HTMLElement>('.session-action-feedback-message')!;
      const toggle = () =>
        feedback.querySelector<HTMLButtonElement>('.session-action-feedback-toggle');
      const details = () => feedback.querySelector<HTMLElement>('.session-action-feedback-details');
      expect(text.textContent).toBe('Wait for mode update');
      expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
      expect(details()).toBeNull();

      toggle()!.click();
      flushSolid();
      expect(feedback.classList).toContain('is-expanded');
      expect(text.textContent).toBe('Wait for mode update');
      expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
      expect(toggle()?.getAttribute('aria-controls')).toBe(details()?.id);
      expect(details()?.getAttribute('aria-live')).toBe('off');
      expect(details()?.querySelector('.session-action-feedback-detail')?.textContent).toBe(
        original
      );

      const copy = feedback.querySelector<HTMLButtonElement>('.session-action-feedback-copy')!;
      expect(copy.textContent).toBe('Copy error');
      copy.click();
      await vi.waitFor(() => {
        flushSolid();
        expect(copy.textContent).toBe('Copied');
      });
      expect(writeText).toHaveBeenCalledWith(original);

      toggle()!.focus();
      feedback.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      flushSolid();
      expect(feedback.classList).not.toContain('is-expanded');
      expect(details()).toBeNull();
      expect(document.activeElement).toBe(toggle());

      toggle()!.click();
      flushSolid();
      setError('Failed to update permissions');
      flushSolid();
      expect(text.textContent).toBe('Permission update failed');
      expect(feedback.classList).not.toContain('is-expanded');
      expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      restoreClipping();
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('offers details only when the summary is clipped', () => {
    const original =
      'Unexpected server error: keep this detail and show the full message instead of cutting it to one line.';
    let clipped = false;
    const restoreClipping = stubMessageClipping(() => clipped);
    const [error, setError] = createSignal('Failed to update permissions');
    try {
      cleanup = render(() => <SessionActionFeedback error={error} />, document.body);
      flushSolid();
      const feedback = document.body.querySelector<HTMLElement>('.session-action-feedback')!;
      expect(feedback.querySelector('.session-action-feedback-toggle')).toBeNull();

      setError(original);
      flushSolid();
      expect(feedback.querySelector('.session-action-feedback-toggle')).toBeNull();

      clipped = true;
      setError(`${original} Again.`);
      flushSolid();
      const toggle = feedback.querySelector<HTMLButtonElement>('.session-action-feedback-toggle')!;
      expect(toggle).not.toBeNull();
      toggle.click();
      flushSolid();
      expect(feedback.querySelector('.session-action-feedback-detail')?.textContent).toBe(
        `${original} Again.`
      );
      const heading = feedback.querySelector('.session-action-feedback-message');
      expect(heading?.textContent).toBe('Error details');

      // Reopening after collapse re-measures the summary, so the toggle stays available.
      toggle.click();
      flushSolid();
      expect(heading?.textContent).toBe(`${original} Again.`);
      expect(feedback.querySelector('.session-action-feedback-toggle')).not.toBeNull();
      expect(
        feedback.querySelector('.session-action-feedback-message')?.getAttribute('title')
      ).toBe(`${original} Again.`);
    } finally {
      restoreClipping();
    }
  });

  it('updates compact copy without losing retry or dismissal', () => {
    const [error, setError] = createSignal('Permission automation ownership changed');
    const retry = vi.fn();
    const dismiss = vi.fn();
    cleanup = render(
      () => (
        <SessionActionFeedback error={error} errorRetry={() => retry} onDismissError={dismiss} />
      ),
      document.body
    );
    flushSolid();

    const feedback = document.body.querySelector('.session-action-feedback')!;
    Array.from(feedback.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === 'Retry')!
      .click();
    flushSolid();
    feedback.querySelector<HTMLButtonElement>('.session-action-feedback-dismiss')!.click();
    flushSolid();
    expect(retry).toHaveBeenCalledOnce();
    expect(dismiss).toHaveBeenCalledOnce();

    setError('Failed to update permissions');
    flushSolid();
    const text = feedback.querySelector('.session-action-feedback-message');
    expect(text?.textContent).toBe('Permission update failed');
    expect(text?.getAttribute('title')).toBe('Failed to update permissions');
  });

  it('compacts warning feedback too', () => {
    cleanup = render(() => <SessionActionFeedback />, document.body);
    flushSolid();
    showSessionActionFeedback('Side questions support text only', 'warning');
    flushSolid();

    const feedback = document.body.querySelector('.session-action-feedback');
    expect(feedback?.classList).toContain('is-warning');
    expect(feedback?.getAttribute('role')).toBe('status');
    expect(feedback?.querySelector('.session-action-feedback-message')?.textContent).toBe(
      'Text-only side questions'
    );
  });

  it('shows a warning anchored to the composer with the full detail preserved', () => {
    cleanup = render(
      () => (
        <>
          <div class="chat-input-container" />
          <SessionActionFeedback />
        </>
      ),
      document.body
    );
    flushSolid();
    const composer = document.body.querySelector<HTMLDivElement>('.chat-input-container')!;
    const detail = 'Side questions support text only';
    showSessionActionFeedback(detail, 'warning', composer);
    flushSolid();

    const feedback = composer.querySelector('.session-action-feedback');
    expect(feedback?.classList).toContain('is-input-anchored');
    expect(feedback?.classList).toContain('is-warning');
    const text = feedback?.querySelector('.session-action-feedback-message');
    expect(text?.textContent).toBe('Text-only side questions');
    expect(text?.getAttribute('title')).toBe(detail);
    expect(text?.getAttribute('aria-label')).toBe(detail);
  });
});
