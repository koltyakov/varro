/** Where a detached reader was, in terms that survive the transcript being unmounted. */
export type ReadingAnchor = {
  messageId: string;
  top: number;
  topPad: number;
  messageTop?: number;
  activityGroupKey?: string;
  renderKey?: string;
  elementTag?: string;
  elementOrdinal?: number;
  elementText?: string;
};

/** The newest message when the reader left. Anything after it arrived while they were away. */
export type ReadingTail = {
  messageId: string;
  /** False while a reply was still being written, so its later text counts as new. */
  complete: boolean;
};

export type ReadingPosition = { anchor: ReadingAnchor; tail: ReadingTail };

export const READING_POSITION_TTL_MS = 8 * 60 * 60 * 1000;
export const READING_POSITION_LIMIT = 20;

// Kept in webview memory only: a reload or a new window opens at the latest message.
const positions = new Map<string, ReadingPosition & { savedAt: number }>();

export function saveReadingPosition(sessionId: string, position: ReadingPosition) {
  // Reinsert so the map stays ordered from the oldest to the newest visit.
  positions.delete(sessionId);
  positions.set(sessionId, { ...position, savedAt: Date.now() });
  for (const oldest of positions.keys()) {
    if (positions.size <= READING_POSITION_LIMIT) break;
    positions.delete(oldest);
  }
}

export function getReadingPosition(sessionId: string): ReadingPosition | null {
  const position = positions.get(sessionId);
  if (!position) return null;
  if (Date.now() - position.savedAt >= READING_POSITION_TTL_MS) {
    positions.delete(sessionId);
    return null;
  }
  return position;
}

export function forgetReadingPosition(sessionId: string) {
  positions.delete(sessionId);
}

export function resetReadingPositions() {
  positions.clear();
}
