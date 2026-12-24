import { createSignal, untrack, type Accessor } from 'solid-js';
import { VIRTUALIZE_THRESHOLD } from './virtualization';

/** Rows a selection covers. Without a last row it continues through the newest one. */
export type HeldRows = { first: string; last: string | null };

interface SelectionHoldOptions {
  container: () => HTMLElement | undefined;
  track: () => HTMLElement | undefined;
  mountedMessageRows: ReadonlyMap<string, HTMLElement>;
  messageIds: Accessor<string[]>;
  shouldVirtualize: Accessor<boolean>;
  /** Commit newly held rows and their measurements before returning. */
  mountHeldRows: () => void;
}

/**
 * Copying reads the DOM, and removing a selected row moves or collapses the selection.
 * Short code-heavy chats virtualize for speed, but are small enough to keep every selected
 * row mounted. Chats at the row threshold keep their bounded range.
 */
export class SelectionHold {
  readonly rows: Accessor<HeldRows | null>;
  private readonly setRows: (rows: HeldRows | null) => void;

  constructor(private readonly host: SelectionHoldOptions) {
    const [rows, setRows] = createSignal<HeldRows | null>(null);
    this.rows = rows;
    this.setRows = setRows;
  }

  private hold(next: HeldRows | null) {
    const current = untrack(this.rows);
    if (current === next || (current?.first === next?.first && current?.last === next?.last))
      return;
    this.setRows(next);
    if (next) this.host.mountHeldRows();
  }

  private canStart() {
    return untrack(
      () => this.host.shouldVirtualize() && this.host.messageIds().length < VIRTUALIZE_THRESHOLD
    );
  }

  /** Select All announces itself before it selects, which is the last chance to mount its rows. */
  private readonly handleSelectStart = (event: Event) => {
    const container = this.host.container();
    const { target } = event;
    // A drag starts on the text under the pointer. Only Select All targets the whole page.
    if (!container || !(target instanceof Node) || target === container) return;
    if (!target.contains(container) || !this.canStart()) return;
    const first = untrack(this.host.messageIds)[0];
    if (!first) return;
    this.hold({ first, last: null });
    // Repeating Select All changes nothing, so no selectionchange follows to confirm the hold.
    setTimeout(this.update);
  };

  private readonly update = () => {
    const selection = document.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) {
      this.hold(null);
      return;
    }
    // A selection keeps its rows when the chat grows past the threshold underneath it.
    if (this.canStart()) this.hold(this.selectedRows(selection.getRangeAt(0)));
  };

  private selectedRows(range: Range): HeldRows | null {
    const track = this.host.track();
    if (!track || !range.intersectsNode(track)) return null;
    const ids = untrack(this.host.messageIds);
    const selected = ids.filter((id) => {
      const row = this.host.mountedMessageRows.get(id);
      return !!row && range.intersectsNode(row);
    });
    // An end outside the transcript also covers the unmounted rows on that side.
    const first = range.isPointInRange(track, 0) ? ids[0] : selected[0];
    if (!first || !selected.length) return null;
    const last = range.isPointInRange(track, track.childNodes.length) ? null : selected.at(-1)!;
    return { first, last };
  }

  bind() {
    document.addEventListener('selectstart', this.handleSelectStart);
    document.addEventListener('selectionchange', this.update);
    return () => {
      document.removeEventListener('selectstart', this.handleSelectStart);
      document.removeEventListener('selectionchange', this.update);
    };
  }
}
