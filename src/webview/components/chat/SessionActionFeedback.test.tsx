import { flush as flushSolid, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { splitMessage } from '../Notice';
import { SessionActionFeedback, showSessionActionFeedback } from './SessionActionFeedback';
import { TransportNotice, TransportNoticeOverlay } from './TransportNotice';

let cleanup: (() => void) | undefined;

const notice = () => document.body.querySelector<HTMLElement>('.chat-transport-notice');
const text = (selector: string) => document.body.querySelector(selector)?.textContent;
const button = (label: string) =>
  document.body.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(document, 'execCommand');
});

function mount(view: Parameters<typeof render>[0]) {
  cleanup = render(view, document.body);
  flushSolid();
}

function stubClipboard(writeText = vi.fn(() => Promise.resolve())) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  return writeText;
}

describe('splitMessage', () => {
  const long = 'x'.repeat(200);
  it.each([
    ['Session failed', 'Session failed', ''],
    ['Could not load: HTTP 500: no reply', 'Could not load', 'HTTP 500: no reply'],
    ['Server stopped\nat start (a.ts:1)', 'Server stopped', 'at start (a.ts:1)'],
    ['Could not send. Try again.', 'Could not send.', 'Try again.'],
    ['Could not open opencode.json for you', 'Could not open opencode.json for you', ''],
    [long, 'Something went wrong', long],
  ])('splits %j', (message, title, detail) => {
    expect(splitMessage(message)).toEqual({ title, detail });
  });
});

describe('SessionActionFeedback', () => {
  it('opens and copies the full error, then resets for the next one', async () => {
    const original = 'Unexpected server error: HTTP 500\n  at frame 1\n  at frame 2';
    const [error, setError] = createSignal(original);
    const writeText = stubClipboard();
    mount(() => <SessionActionFeedback error={error} />);

    expect(notice()?.classList).toContain('is-error');
    expect(notice()?.querySelector('[role="alert"]')?.textContent).toContain('HTTP 500');
    expect(text('.chat-transport-title')).toMatch(/^Unexpected server error HTTP 500/);
    expect(document.body.querySelector('.chat-transport-detail')).toBeNull();
    expect(button('Show details')?.getAttribute('aria-expanded')).toBe('false');

    button('Copy error')!.click();
    await vi.waitFor(() => {
      flushSolid();
      expect(button('Copied')).not.toBeNull();
    });
    expect(writeText).toHaveBeenCalledWith(original);

    button('Show details')!.click();
    flushSolid();
    expect(notice()?.classList).toContain('is-expanded');
    const detail = document.body.querySelector('.chat-transport-detail')!;
    expect(text('.chat-transport-title')).toBe('Error details');
    // The whole message reads as one text, exactly as it was sent.
    expect(detail.textContent).toBe(original);
    expect(button('Hide details')?.getAttribute('aria-controls')).toBe(detail.id);
    notice()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSolid();
    expect(notice()?.classList).not.toContain('is-expanded');
    expect(document.activeElement).toBe(button('Show details'));

    button('Show details')!.click();
    flushSolid();
    setError('Failed to fork: busy');
    flushSolid();
    expect(text('.chat-transport-title')).toBe('Failed to fork busy');
    expect(notice()?.classList).not.toContain('is-expanded');
    expect(button('Copy error')).not.toBeNull();
  });

  it('says when an error could not be copied', async () => {
    stubClipboard(vi.fn(() => Promise.reject(new Error('denied'))));
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
    mount(() => <SessionActionFeedback error={() => 'Session failed'} />);
    button('Copy error')!.click();
    await vi.waitFor(() => {
      flushSolid();
      expect(button('Copy failed')).not.toBeNull();
    });
  });

  it('offers copying for every error, but details only when it has some', () => {
    mount(() => <SessionActionFeedback error={() => 'Failed to fork session'} />);
    expect(button('Copy error')).not.toBeNull();
    expect(button('Show details')).toBeNull();
  });

  it('retries and dismisses an error', () => {
    const retry = vi.fn();
    const dismiss = vi.fn();
    mount(() => (
      <SessionActionFeedback
        error={() => 'Session failed'}
        errorRetry={() => retry}
        onDismissError={dismiss}
      />
    ));
    button('Retry')!.click();
    button('Dismiss error')!.click();
    expect(retry).toHaveBeenCalledOnce();
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('joins the notices on screen and leaves them when something covers them', () => {
    const [covered, setCovered] = createSignal(false);
    const [open, setOpen] = createSignal(true);
    const [reconnecting, setReconnecting] = createSignal(false);
    mount(() => (
      <>
        {open() && (
          <TransportNoticeOverlay inChatColumn={false} covered={covered()}>
            <TransportNotice icon="" title="Slow" message="Waiting" onDismiss={() => {}} />
          </TransportNoticeOverlay>
        )}
        <SessionActionFeedback
          error={() => 'Session failed'}
          status={() => (reconnecting() ? { message: 'Reconnecting', icon: '' } : null)}
        />
      </>
    ));
    const cards = () =>
      [...document.body.querySelectorAll('.chat-transport-card')].map((card) =>
        [...card.querySelectorAll('.chat-transport-title')].map((title) => title.textContent)
      );
    const update = (change: () => void) => {
      change();
      flushSolid();
      return cards();
    };
    expect(cards()).toEqual([['Session failed', 'Slow']]);
    expect(update(() => setCovered(true))).toEqual([['Slow'], ['Session failed']]);
    expect(update(() => setCovered(false))).toEqual([['Session failed', 'Slow']]);
    expect(update(() => setReconnecting(true))).toEqual([['Slow'], ['Session failed']]);
    expect(update(() => setReconnecting(false))).toEqual([['Session failed', 'Slow']]);
    expect(update(() => setOpen(false))).toEqual([['Session failed']]);
  });

  it('keeps a warning on screen once the user copies it', async () => {
    vi.useFakeTimers();
    stubClipboard();
    mount(() => <SessionActionFeedback />);
    showSessionActionFeedback(
      'Could not check limits: the connection to the provider was refused after 3 attempts',
      'warning'
    );
    flushSolid();
    expect(notice()?.classList).toContain('is-warning');
    expect(notice()?.querySelector('[role="status"]')?.textContent).toContain('refused');
    button('Copy warning')!.click();
    await vi.advanceTimersByTimeAsync(10_000);
    flushSolid();
    expect(notice()).not.toBeNull();
    button('Dismiss warning')!.click();
    flushSolid();
    expect(notice()).toBeNull();

    showSessionActionFeedback('Could not open file', 'warning');
    flushSolid();
    expect(notice()).toBeNull();
    const pill = document.body.querySelector('.session-action-feedback');
    expect(pill?.classList).toContain('is-warning');
    expect(pill?.textContent).toBe('Could not open file');
    await vi.advanceTimersByTimeAsync(5_200);
    flushSolid();
    expect(document.body.querySelector('.session-action-feedback')).toBeNull();
  });

  it('shows a warning for the composer above it', () => {
    mount(() => (
      <>
        <div class="chat-input-container" />
        <SessionActionFeedback />
      </>
    ));
    const composer = document.body.querySelector<HTMLDivElement>('.chat-input-container')!;
    showSessionActionFeedback('Text-only side questions', 'warning', composer);
    flushSolid();
    const feedback = composer.querySelector('.session-action-feedback');
    expect(feedback?.classList).toContain('is-input-anchored');
    expect(feedback?.classList).toContain('is-warning');
    expect(feedback?.textContent).toBe('Text-only side questions');
    expect(notice()).toBeNull();
  });
});
