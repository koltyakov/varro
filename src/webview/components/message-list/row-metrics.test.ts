import { storePath } from '@solidjs/signals';
import { createRoot, createSignal, flush } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { setState } from '../../lib/state';
import type { MessageEntry } from '../../types';
import { createCodeRowEstimates } from './row-metrics';
import { VIRTUALIZE_THRESHOLD } from './virtualization';

const LONG_CODE = ['Intro', '```ts', ...Array.from({ length: 70 }, () => 'x();'), '```'].join('\n');

function row(index: number, text: string, completed = true): MessageEntry {
  const id = `msg_${index}`;
  const role = index % 2 ? 'assistant' : 'user';
  // SAFETY: Fixtures supply the role, completion time and text that the estimates read.
  return {
    info: {
      id,
      sessionID: 'ses_a',
      role,
      time: { created: index, ...(completed && { completed: index }) },
    },
    parts: [{ id: `${id}-part`, sessionID: 'ses_a', messageID: id, type: 'text', text }],
  } as MessageEntry;
}

/** Turns of one prompt and one answer. The first `codeTurns` answers hold a long code block. */
function transcript(turns: number, codeTurns: number, completed = true) {
  return Array.from({ length: turns * 2 }, (_, index) =>
    row(index, index % 2 && index < codeTurns * 2 ? LONG_CODE : 'Short text', completed)
  );
}

function open(sessionId: string) {
  setState(storePath('activeSessionId', sessionId));
  flush();
}

let dispose: (() => void) | undefined;
function estimates(initial: MessageEntry[]) {
  open('ses_a');
  return createRoot((stop) => {
    dispose = stop;
    const [rows, setRows] = createSignal(initial, { ownedWrite: true });
    return { heights: createCodeRowEstimates(rows), setRows };
  });
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  setState(storePath('activeSessionId', null));
  flush();
});

describe('createCodeRowEstimates', () => {
  it('estimates the answers with long code in a short chat', () => {
    const { heights } = estimates(transcript(8, 4));
    expect([...heights()!.keys()]).toEqual(['msg_1', 'msg_3', 'msg_5', 'msg_7']);
    expect(heights()!.get('msg_1')).toBe(LONG_CODE.split('\n').length * 18);
  });

  it.each([
    ['has too few rows', transcript(7, 7)],
    ['has few answers with long code', transcript(8, 3)],
    ['has no code', transcript(8, 0)],
    ['is still being answered', transcript(8, 8, false)],
    ['is long enough to be virtualized anyway', transcript(VIRTUALIZE_THRESHOLD / 2, 25)],
  ])('leaves a chat alone that %s', (_, rows) => {
    expect(estimates(rows).heights()).toBeNull();
  });

  it('keeps its choice while the open chat grows', () => {
    const short = estimates(transcript(7, 7));
    expect(short.heights()).toBeNull();
    short.setRows(transcript(9, 9));
    flush();
    expect(short.heights()).toBeNull();
    dispose?.();

    const code = estimates(transcript(8, 8));
    const chosen = code.heights();
    code.setRows(transcript(10, 10));
    flush();
    expect(code.heights()).toBe(chosen);
  });

  it('chooses again for another chat once its rows arrive', () => {
    const { heights, setRows } = estimates(transcript(8, 8));
    expect(heights()).not.toBeNull();
    setRows([]);
    open('ses_b');
    expect(heights()).toBeNull();
    setRows(transcript(8, 5));
    flush();
    expect(heights()!.size).toBe(5);
  });
});
