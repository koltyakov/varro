import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetReadingPosition,
  getReadingPosition,
  READING_POSITION_LIMIT,
  READING_POSITION_TTL_MS,
  resetReadingPositions,
  saveReadingPosition,
  type ReadingPosition,
} from './reading-positions';

const ids = Array.from({ length: READING_POSITION_LIMIT + 1 }, (_, index) => `session-${index}`);

function position(messageId: string): ReadingPosition {
  return {
    anchor: { messageId, top: 24, topPad: 0 },
    tail: { messageId: 'tail', complete: true },
  };
}

describe('reading positions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    resetReadingPositions();
    vi.useRealTimers();
  });

  it('keeps one position per session and replaces it on the next visit', () => {
    saveReadingPosition(ids[0]!, position('first'));
    saveReadingPosition(ids[1]!, position('other'));
    saveReadingPosition(ids[0]!, position('second'));

    expect(getReadingPosition(ids[0]!)?.anchor.messageId).toBe('second');
    expect(getReadingPosition(ids[1]!)?.anchor.messageId).toBe('other');
    forgetReadingPosition(ids[0]!);
    expect(getReadingPosition(ids[0]!)).toBeNull();
  });

  it('expires a position eight hours after it was saved', () => {
    saveReadingPosition(ids[0]!, position('message'));
    vi.advanceTimersByTime(READING_POSITION_TTL_MS - 1);
    // Reading does not extend the lifetime.
    expect(getReadingPosition(ids[0]!)).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(getReadingPosition(ids[0]!)).toBeNull();
  });

  it('drops the least recently saved session past the limit', () => {
    for (const id of ids.slice(0, READING_POSITION_LIMIT)) saveReadingPosition(id, position(id));
    saveReadingPosition(ids[0]!, position('again'));
    saveReadingPosition(ids[READING_POSITION_LIMIT]!, position('newest'));

    expect(getReadingPosition(ids[1]!)).toBeNull();
    expect(getReadingPosition(ids[0]!)?.anchor.messageId).toBe('again');
    expect(getReadingPosition(ids[READING_POSITION_LIMIT]!)).not.toBeNull();
  });
});
