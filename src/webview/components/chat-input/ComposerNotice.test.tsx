import { flush as flushSolid } from 'solid-js';
import { render } from '@solidjs/web';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setState } from '../../lib/state';
import {
  ComposerNotice,
  dismissComposerNotice,
  dismissOtherDraftNotice,
  showComposerNotice,
} from './ComposerNotice';

let dispose: () => void;
const pill = () => document.querySelector<HTMLElement>('.composer-notice > [role="status"]');
const text = () => pill()?.querySelector('.session-action-feedback-message')?.textContent;
const hidden = () => pill()?.querySelector('.sr-only')?.textContent;
const show = (message: string) => {
  showComposerNotice(message);
  flushSolid();
};

beforeEach(() => {
  vi.useFakeTimers();
  setState(storePath('draftScope', 'perSession'));
  setState(storePath('activeSessionId', 'first'));
  flushSolid();
  dispose = render(() => <ComposerNotice atTop={false} />, document.body);
});
afterEach(() => {
  dismissComposerNotice();
  dispose();
  flushSolid();
  vi.useRealTimers();
});

describe('ComposerNotice', () => {
  it.each([
    ['Open a conversation first', undefined],
    ['Recording stopped. Hex closed. Try later.', '. Hex closed. Try later.'],
    ['Some images were not pasted: already attached', ': already attached'],
    ["Hex couldn't start. Command failed\nexit 1", '. Command failed\nexit 1'],
  ])('shows only what happened and keeps the rest in the tooltip: %s', (message, rest) => {
    show(message);
    expect(text()).toBe(message);
    expect(hidden()).toBe(rest);
    expect(pill()?.title).toBe(rest ? message : '');
    expect(pill()?.classList.contains('is-warning')).toBe(true);
  });

  it('closes on click without moving the caret', () => {
    show('Could not attach the PDF');
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    pill()!.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    pill()!.click();
    flushSolid();
    expect(text()).toBeUndefined();
  });

  it('fades after five seconds, counted from the latest notice', () => {
    show('Messages are still loading');
    vi.advanceTimersByTime(4_000);
    show('Could not attach the PDF');
    vi.advanceTimersByTime(4_999);
    flushSolid();
    expect(text()).toBe('Could not attach the PDF');
    expect(pill()?.classList.contains('is-leaving')).toBe(false);
    vi.advanceTimersByTime(1);
    flushSolid();
    expect(pill()?.classList.contains('is-leaving')).toBe(true);
    vi.advanceTimersByTime(160);
    flushSolid();
    expect(text()).toBeUndefined();
  });

  it('goes away with its draft', () => {
    show('Could not attach the PDF');
    dismissOtherDraftNotice();
    flushSolid();
    expect(text()).toBe('Could not attach the PDF');
    setState(storePath('activeSessionId', 'second'));
    flushSolid();
    dismissOtherDraftNotice();
    flushSolid();
    expect(text()).toBeUndefined();
  });
});
