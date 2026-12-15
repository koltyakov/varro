import { $PROXY, snapshot } from 'solid-js';
import { isObject, isString } from './runtime-values';
import type { UnknownRecord } from '../../shared/type-utils';
import type { MessageEntry } from '../types';

const MAX_HISTORY_CACHE_BYTES = 24 * 1024 * 1024;

type RetainedRows = {
  views: Map<MessageEntry, MessageEntry>;
  seen: WeakSet<object>;
  bytes: number;
};

function measure(pending: unknown[], seen: WeakSet<object>, bytes = 0) {
  while (pending.length && bytes <= MAX_HISTORY_CACHE_BYTES) {
    const item = pending.pop();
    if (isString(item)) bytes += item.length * 2;
    else if (isObject(item) && !seen.has(item)) {
      seen.add(item);
      // Cached rows are store records. Read each one through its current plain snapshot, including
      // pending writes of the enclosing transaction, instead of walking every field through proxies.
      // `snapshot` returns plain values unchanged.
      const record: object = snapshot(item);
      if (record !== item) {
        if (seen.has(record)) {
          bytes += 8;
          continue;
        }
        seen.add(record);
      }
      bytes += 64;
      // SAFETY: Object.keys lists only own string keys of this plain object or array.
      const fields = record as UnknownRecord;
      // Avoid Object.entries' per-field pair arrays.
      for (const key of Object.keys(fields)) {
        bytes += key.length * 2 + 16;
        pending.push(fields[key]);
      }
    } else bytes += 8;
  }
  return bytes;
}

// A loaded window is a plain, dense array of reconciled store rows. Pages, mixed inputs and
// arrays carrying cursor metadata still need the general walk. Plain data has no mutation signal.
function estimateBytes(value: readonly MessageEntry[], previous?: RetainedRows) {
  const full = () => ({ bytes: measure([value], new WeakSet()), rows: undefined });
  if ($PROXY in value) return full();
  const keys = Object.keys(value);
  if (keys.length !== value.length) return full();

  // Snapshot in the current transaction. Solid preserves source identity only for unchanged
  // subtrees. A write to a nested part (even before flush) invalidates the enclosing row.
  const views = new Map<MessageEntry, MessageEntry>();
  const pending: MessageEntry[] = [];
  let arrayBytes = 64;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const row = value[i]!;
    if (key !== String(i) || !($PROXY in row)) return full();
    arrayBytes += key.length * 2 + 16;
    const view = views.get(row) ?? snapshot(row);
    views.set(row, view);
    pending.push(view);
  }
  // Repeated rows share a snapshot but cannot be indexed one-to-one for the next prepend.
  if (views.size !== value.length)
    return { bytes: measure(pending, new WeakSet(), arrayBytes), rows: undefined };
  const added = value.length - (previous?.views.size ?? 0);
  let reuse = added >= 0 ? previous : undefined;
  if (reuse) {
    let index = added;
    for (const [row, view] of reuse.views) {
      if (value[index] !== row || pending[index] !== view) {
        reuse = undefined;
        break;
      }
      index++;
    }
  }

  // The stack walks newest to oldest. Extending its seen set in that order charges a shared
  // nested object only once, including when it also occurs in the new prefix.
  const seen = reuse?.seen ?? new WeakSet<object>();
  if (reuse) pending.length = added;
  const bytes = measure(pending, seen, reuse?.bytes);
  return { bytes: bytes + arrayBytes, rows: { views, seen, bytes } };
}

export class HistoryCacheBudget {
  private entries = new Map<string, { bytes: number; rows?: RetainedRows; evict: () => void }>();
  private bytes = 0;

  retain(key: string, value: readonly MessageEntry[], evict: () => void) {
    const previous = this.entries.get(key)?.rows;
    this.delete(key);
    const { bytes, rows } = estimateBytes(value, previous);
    if (bytes > MAX_HISTORY_CACHE_BYTES) {
      evict();
      return;
    }
    this.entries.set(key, { bytes, rows, evict });
    this.bytes += bytes;
    while (this.bytes > MAX_HISTORY_CACHE_BYTES) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.delete(oldest[0]);
      oldest[1].evict();
    }
  }

  touch(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  delete(key: string) {
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
}
