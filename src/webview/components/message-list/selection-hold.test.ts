import { createRoot, flush } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SelectionHold, type HeldRows } from './selection-hold';
import { VIRTUALIZE_THRESHOLD } from './virtualization';

let container: HTMLElement;
let cleanup: Array<() => void>;

beforeEach(() => {
  cleanup = [];
  document.body.innerHTML =
    '<header>Header</header><main><div class="track"></div></main><footer>Footer</footer>';
  container = document.querySelector('main')!;
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  for (const dispose of cleanup) dispose();
  document.body.innerHTML = '';
});

/** A transcript of `count` rows, of which only `mounted` exist in the document. */
function transcript(count: number, mounted: readonly number[], virtualized = true) {
  const ids = Array.from({ length: count }, (_, index) => `row-${index}`);
  const track = container.querySelector<HTMLElement>('.track')!;
  const rows = new Map<string, HTMLElement>();
  for (const index of mounted) {
    const row = document.createElement('div');
    row.textContent = `Text ${index}`;
    track.append(row);
    rows.set(ids[index]!, row);
  }
  const mountHeldRows = vi.fn(() => flush());
  const hold = createRoot((dispose) => {
    cleanup.push(dispose);
    return new SelectionHold({
      container: () => container,
      track: () => track,
      mountedMessageRows: rows,
      messageIds: () => ids,
      shouldVirtualize: () => virtualized,
      mountHeldRows,
    });
  });
  cleanup.push(hold.bind());
  return {
    ids,
    mountHeldRows,
    row: (index: number) => rows.get(`row-${index}`)!,
    held: (): HeldRows | null => {
      flush();
      return hold.rows();
    },
  };
}

function select(start: Node, end: Node) {
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, end.childNodes.length);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
}

const startSelection = (target: Element) =>
  target.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true }));

describe('SelectionHold', () => {
  it('mounts every row before Select All selects', () => {
    const { held, mountHeldRows } = transcript(20, [18, 19]);
    startSelection(document.body);
    expect(mountHeldRows).toHaveBeenCalledOnce();
    expect(held()).toEqual({ first: 'row-0', last: null });
  });

  it('waits for the selection itself when a drag starts on text', () => {
    const { held, row, mountHeldRows } = transcript(20, [17, 18, 19]);
    startSelection(row(18));
    expect(mountHeldRows).not.toHaveBeenCalled();
    select(row(17), row(18));
    expect(held()).toEqual({ first: 'row-17', last: 'row-18' });
  });

  it('covers the unmounted rows on a side where the selection leaves the transcript', () => {
    const { held, row } = transcript(20, [8, 9, 10]);
    select(document.querySelector('header')!, row(9));
    expect(held()).toEqual({ first: 'row-0', last: 'row-9' });
    select(row(9), document.querySelector('footer')!);
    expect(held()).toEqual({ first: 'row-9', last: null });
  });

  it('releases the rows when the selection collapses or leaves the transcript', () => {
    const { held, row } = transcript(20, [8, 9]);
    select(row(8), row(9));
    document.getSelection()!.collapseToStart();
    document.dispatchEvent(new Event('selectionchange'));
    expect(held()).toBeNull();
    select(row(8), row(9));
    const footer = document.querySelector('footer')!;
    select(footer, footer);
    expect(held()).toBeNull();
  });

  it('keeps an existing hold when the chat reaches the row threshold', () => {
    const { ids, held, row } = transcript(VIRTUALIZE_THRESHOLD - 1, [8, 9]);
    select(row(8), row(9));
    ids.push('row-new');
    select(row(8), row(8));
    expect(held()).toEqual({ first: 'row-8', last: 'row-9' });
    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    expect(held()).toBeNull();
    select(row(8), row(9));
    expect(held()).toBeNull();
  });

  it.each([
    ['is not virtualized', 20, false],
    ['starts at the row threshold', VIRTUALIZE_THRESHOLD, true],
  ])('holds nothing in a chat that %s', (_name, count, virtualized) => {
    const { held, row, mountHeldRows } = transcript(count, [8, 9], virtualized);
    startSelection(document.body);
    select(row(8), row(9));
    expect(mountHeldRows).not.toHaveBeenCalled();
    expect(held()).toBeNull();
  });
});
