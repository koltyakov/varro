import { createEffect } from 'solid-js';
import { state } from './state';

const REVEAL_WIDTH_PX = 60;

/** Call the returned function when the scrollport resizes so pointer moves can reuse its bounds. */
export function createScrollbarHover(
  getScroll: () => HTMLElement | undefined,
  kind: 'chat' | 'sessions'
) {
  let right: number | undefined;
  const invalidate = () => {
    right = undefined;
  };
  createEffect(
    () => state.autoHideScrollbar,
    (enabled) => {
      const scroll = getScroll();
      if (!enabled || !scroll) return;
      // The embedded sessions pane stays narrow even in a wide editor.
      const pointer = '(hover: hover) and (pointer: fine)';
      const media = window.matchMedia?.(
        scroll.closest('.session-list-view-sidebar') ? pointer : `${pointer} and (width < 960px)`
      );
      if (!media) return;
      const area =
        kind === 'chat' ? (scroll.closest<HTMLElement>('.interactive-session') ?? scroll) : scroll;
      const reset = () => {
        invalidate();
        // Session edge shades stay visible when the pointer reveals the thumb.
        if (kind === 'sessions') scroll.toggleAttribute('data-auto-hide-scrollbar', media.matches);
        scroll.toggleAttribute('data-hide-scrollbar', media.matches);
      };
      const move = (event: PointerEvent) => {
        if (!media.matches || event.pointerType === 'touch') return;
        right ??= scroll.getBoundingClientRect().right;
        const distance = right - event.clientX;
        const near =
          distance >= 0 &&
          distance <= REVEAL_WIDTH_PX &&
          (kind === 'sessions' ||
            (event.target instanceof Element &&
              !!event.target.closest('.interactive-list-shell, .chat-header, .todo-block')));
        scroll.toggleAttribute('data-hide-scrollbar', !near);
      };
      reset();
      const listeners = new AbortController();
      const { signal } = listeners;
      area.addEventListener('pointermove', move, { capture: true, signal });
      area.addEventListener('pointerup', move, { capture: true, signal });
      area.addEventListener('pointerleave', reset, { signal });
      window.addEventListener('resize', reset, { signal });
      media.addEventListener('change', reset, { signal });
      return () => {
        listeners.abort();
        if (kind === 'sessions') scroll.removeAttribute('data-auto-hide-scrollbar');
        scroll.removeAttribute('data-hide-scrollbar');
      };
    }
  );
  return invalidate;
}
