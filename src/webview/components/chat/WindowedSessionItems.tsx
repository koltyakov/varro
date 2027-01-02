import {
  children,
  createEffect,
  createMemo,
  createRenderEffect,
  createSignal,
  mapArray,
  onCleanup,
  onSettled,
  untrack,
  type Accessor,
} from 'solid-js';

import { type JSX } from '@solidjs/web';
import { calculateVirtualRangeFromMetrics } from '../message-list/virtualization';
import { isString } from '../../lib/runtime-values';

const WINDOW_THRESHOLD = 100;
const ESTIMATED_ROW_HEIGHT = 64;

type WindowedSessionItem = {
  key: string;
  sessionId?: string;
};

/**
 * Puts `nodes` into `container` in order without moving the one that holds focus. Chromium scrolls
 * a focused element into view when `moveBefore` moves it, and `<For>` may move a row whose order
 * did not change, so scrolling away from a focused row would jump back to it.
 */
function placeRows(container: HTMLElement, nodes: readonly Node[]) {
  const wanted = new Set(nodes);
  for (let child = container.firstChild; child;) {
    const following = child.nextSibling;
    if (!wanted.has(child)) child.remove();
    child = following;
  }
  const active = document.activeElement;
  const pivot = nodes.findIndex((node) => node.parentNode === container && node.contains(active));
  const place = (group: readonly Node[], start: ChildNode | null) => {
    let next = start;
    for (const node of group) {
      if (node === next) next = next.nextSibling;
      // Keeps running status animations when sessions reorder. The test DOM lacks moveBefore.
      else if (node.isConnected && container.isConnected && 'moveBefore' in container)
        container.moveBefore(node, next);
      else container.insertBefore(node, next);
    }
  };
  if (pivot < 0) {
    place(nodes, container.firstChild);
    return;
  }
  // The first group stops at the focused row because that row is not part of it.
  place(nodes.slice(0, pivot), container.firstChild);
  place(nodes.slice(pivot + 1), nodes[pivot]!.nextSibling);
}

export function WindowedSessionItems(props: {
  items: readonly WindowedSessionItem[];
  focusedIndex: number;
  retainedIds: readonly (string | null)[];
  children: (
    key: string,
    index: Accessor<number>,
    observe: (element: HTMLElement) => void
  ) => JSX.Element;
}) {
  let container!: HTMLDivElement;
  let scroll: HTMLElement | null = null;
  let observer: ResizeObserver | undefined;
  let frame = 0;
  const heights = new Map<string, number>();
  const mounted = new Map<string, HTMLElement>();
  const [revision, setRevision] = createSignal(0);
  const [viewport, setViewport] = createSignal({ top: 0, height: 640 });
  const [nativeFocus, setNativeFocus] = createSignal<string | null>(null);
  const keys = createMemo(() => props.items.map((item) => item.key), {
    equals: (previous, next) =>
      previous.length === next.length && previous.every((key, index) => key === next[index]),
  });
  const keyIndexes = createMemo(() => new Map(keys().map((key, index) => [key, index])));
  const sessionIndexes = createMemo(() => {
    const indexes = new Map<string, number>();
    for (const item of props.items) {
      if (item.sessionId !== undefined) indexes.set(item.key, indexes.size);
    }
    return indexes;
  });
  const sessionRows = createMemo(() =>
    props.items.flatMap((item, index) => (item.sessionId !== undefined ? [index] : []))
  );
  // Learn the ordinary row height once. Changing the estimate as each batch mounts
  // would move the thumb even with the pointer held still. Group headers keep their
  // own measurements and must not determine the estimate for sessions.
  let sessionHeight: number | undefined;
  const rowHeight = (key: string) => {
    const measured = heights.get(key);
    if (measured !== undefined) return measured;
    if (sessionHeight !== undefined && untrack(sessionIndexes).has(key)) return sessionHeight;
    return ESTIMATED_ROW_HEIGHT;
  };
  const metrics = createMemo(() => {
    revision();
    const prefix = [0];
    for (const key of keys()) prefix.push(prefix.at(-1)! + rowHeight(key));
    return { prefix, totalHeight: prefix.at(-1)!, itemCount: keys().length };
  });
  const updateViewport = () => {
    if (scroll) setViewport({ top: scroll.scrollTop, height: scroll.clientHeight || 640 });
  };
  const measure = () => {
    frame = 0;
    if (!scroll) return;
    const previous = metrics();
    const anchor = calculateVirtualRangeFromMetrics({
      metrics: previous,
      scrollTop: scroll.scrollTop,
      viewportHeight: 1,
      overscan: 0,
    }).coreStart;
    // At the end, the browser already clamped scrollTop when mounted rows shrank below their
    // estimates. Compensating again would push the trailing rows below the viewport.
    const atEnd = scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 1;
    let changed = false;
    for (const [key, element] of mounted) {
      if (!element.isConnected) continue;
      const height = element.getBoundingClientRect().height;
      if (height > 0 && heights.get(key) !== height) {
        if (height !== rowHeight(key)) changed = true;
        if (
          sessionHeight === undefined &&
          sessionIndexes().has(key) &&
          !element.classList.contains('starts-unpinned-group')
        ) {
          sessionHeight = height;
        }
        heights.set(key, height);
      }
    }
    if (changed) setRevision((value) => value + 1);
    if (changed && anchor > 0 && !atEnd) {
      // Keep the same visible row when measurements above it replace estimates.
      let nextAnchorTop = 0;
      const orderedKeys = keys();
      for (let index = 0; index < anchor; index += 1)
        nextAnchorTop += rowHeight(orderedKeys[index]!);
      const adjustment = nextAnchorTop - (previous.prefix[anchor] ?? 0);
      if (adjustment) scroll.scrollTop += adjustment;
    }
    updateViewport();
  };
  const scheduleMeasure = () => {
    if (untrack(keys).length < WINDOW_THRESHOLD) return;
    if (!frame) frame = requestAnimationFrame(measure);
  };
  const observe = (key: string) => {
    let element: HTMLElement | undefined;
    onCleanup(() => {
      if (element) observer?.unobserve(element);
      mounted.delete(key);
    });
    return (target: HTMLElement) => {
      element = target;
      mounted.set(key, element);
      observer?.observe(element);
      scheduleMeasure();
    };
  };
  const onFocus = () => {
    const element = document.activeElement;
    const row =
      element instanceof HTMLElement
        ? element.closest<HTMLElement>('[data-session-id], [data-session-list-row]')
        : null;
    setNativeFocus(row?.dataset.sessionId ?? row?.dataset.sessionListRow ?? null);
  };
  onSettled(() => {
    scroll = container.closest<HTMLElement>('.session-list-scroll');
    if (!scroll) return;
    observer =
      globalThis.ResizeObserver === undefined ? undefined : new ResizeObserver(scheduleMeasure);
    observer?.observe(scroll);
    for (const element of mounted.values()) observer?.observe(element);
    scroll.addEventListener('scroll', updateViewport, { passive: true });
    scroll.addEventListener('focusin', onFocus);
    scroll.addEventListener('focusout', onFocus);
    updateViewport();
    scheduleMeasure();
  });
  onCleanup(() => {
    observer?.disconnect();
    cancelAnimationFrame(frame);
    scroll?.removeEventListener('scroll', updateViewport);
    scroll?.removeEventListener('focusin', onFocus);
    scroll?.removeEventListener('focusout', onFocus);
  });
  createEffect(keyIndexes, (positions) => {
    for (const key of heights.keys()) if (!positions.has(key)) heights.delete(key);
    untrack(scheduleMeasure);
  });
  type Gap = { start: number; end: number };
  const items = createMemo<Array<string | Gap>>(() => {
    const orderedKeys = keys();
    if (orderedKeys.length < WINDOW_THRESHOLD) return [...orderedKeys];
    const view = viewport();
    const range = calculateVirtualRangeFromMetrics({
      metrics: metrics(),
      scrollTop: view.top,
      viewportHeight: view.height,
      defaultItemHeight: ESTIMATED_ROW_HEIGHT,
      overscan: 6,
    });
    const retained = new Set<number>();
    for (let index = range.start; index < range.end; index++) retained.add(index);
    const focusedRow =
      props.focusedIndex >= 0 && props.focusedIndex < sessionRows().length
        ? sessionRows()[props.focusedIndex]
        : undefined;
    if (focusedRow !== undefined) retained.add(focusedRow);
    for (const id of [...props.retainedIds, nativeFocus()]) {
      const index = id ? keyIndexes().get(id) : undefined;
      if (index !== undefined) retained.add(index);
    }
    const result: Array<string | Gap> = [];
    let end = 0;
    for (const index of [...retained].toSorted((a, b) => a - b)) {
      if (index > end) result.push({ start: end, end: index });
      result.push(orderedKeys[index]!);
      end = index + 1;
    }
    if (end < orderedKeys.length) result.push({ start: end, end: orderedKeys.length });
    return result;
  });
  const rows = children(
    mapArray(items, (item) =>
      isString(item) ? (
        props.children(item, () => sessionIndexes().get(item) ?? 0, observe(item))
      ) : (
        <div
          aria-hidden="true"
          style={{
            height: `${metrics().prefix[item.end]! - metrics().prefix[item.start]!}px`,
            'overflow-anchor': 'none',
          }}
        />
      )
    )
  );
  // The first placement runs as soon as the effect is created, so the container must exist.
  const view = (
    <div
      ref={(element) => {
        container = element;
      }}
      class="session-list-window"
    />
  );
  createRenderEffect(
    () => rows.toArray().filter((row) => row instanceof Node),
    (nodes) => placeRows(container, nodes)
  );
  return view;
}
