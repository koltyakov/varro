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
const focusComposer = vi.fn();
const text = (part: 'text' | 'title' | 'detail') =>
  document.querySelector(`.composer-notice-${part}`)?.textContent;
const click = (selector: string) => {
  document.querySelector<HTMLButtonElement>(selector)!.click();
  flushSolid();
};
const show = (message: string) => {
  showComposerNotice(message);
  flushSolid();
};

beforeEach(() => {
  vi.useFakeTimers();
  focusComposer.mockReset();
  setState(storePath('draftScope', 'perSession'));
  setState(storePath('activeSessionId', 'first'));
  flushSolid();
  dispose = render(() => <ComposerNotice focusComposer={focusComposer} />, document.body);
});
afterEach(() => {
  dismissComposerNotice();
  dispose();
  flushSolid();
  vi.useRealTimers();
});

describe('ComposerNotice', () => {
  it.each([
    ['Open a conversation first', 'Open a conversation first', undefined],
    ['Recording stopped. Hex closed. Try later.', 'Recording stopped.', 'Hex closed. Try later.'],
    [
      'The largest item is src/big.ts (1.5 MB). Remove it.',
      'The largest item is src/big.ts (1.5 MB).',
      'Remove it.',
    ],
    ["Hex couldn't start. Command failed\nexit 1", "Hex couldn't start.", 'Command failed\nexit 1'],
  ])('puts what happened in the title: %s', (message, title, detail) => {
    show(message);
    expect(text('title')).toBe(title);
    expect(text('detail')).toBe(detail);
    expect(text('text')).toBe(message);
    expect(document.querySelector('.composer-notice-text')?.getAttribute('role')).toBe('status');
  });

  it('returns focus to the composer when dismissed', () => {
    show('Could not attach the PDF');
    click('.composer-notice-dismiss');
    expect(text('text')).toBeUndefined();
    expect(focusComposer).toHaveBeenCalledOnce();
  });

  it('leaves after five seconds, counted from the latest notice', () => {
    show('Messages are still loading');
    vi.advanceTimersByTime(4_000);
    show('Could not attach the PDF');
    vi.advanceTimersByTime(4_999);
    flushSolid();
    expect(text('text')).toBe('Could not attach the PDF');
    vi.advanceTimersByTime(1);
    flushSolid();
    expect(text('text')).toBeUndefined();
  });

  it('goes away with its draft', () => {
    show('Could not attach the PDF');
    dismissOtherDraftNotice();
    flushSolid();
    expect(text('text')).toBe('Could not attach the PDF');
    setState(storePath('activeSessionId', 'second'));
    flushSolid();
    dismissOtherDraftNotice();
    flushSolid();
    expect(text('text')).toBeUndefined();
  });
});
