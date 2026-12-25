import { createEffect, createSignal } from 'solid-js';
import { observeSettledResize } from './settled-resize-observer';

/**
 * Tracks whether a value shown on one ellipsized line is cut off, so its open button appears only
 * when there is more to read. Return undefined from `content` while the line offers no button.
 *
 * The button takes its room from the line, so a value can fit without it and not beside it.
 * Overflow is always judged against the width the line has without the button; otherwise such a
 * value would show and hide it forever. How much room it takes depends on the layout around it, so
 * that is measured when the button appears instead of assumed.
 */
export function createLineOverflow(content: () => string | undefined) {
  const [overflows, setOverflows] = createSignal(false);
  // One line cannot show line breaks faithfully, however short the value is.
  const multiline = () => content()?.trim().includes('\n') ?? false;
  let line: HTMLElement | undefined;
  let widthWithoutButton = 0;
  // What the button takes from the line now: 0 while it is not shown.
  let buttonWidth = 0;

  const measure = () => {
    // A hidden view has no width to judge by. The line resizes when it is shown again.
    if (!line?.clientWidth) return;
    widthWithoutButton = line.clientWidth + buttonWidth;
    setOverflows(line.scrollWidth > widthWithoutButton);
  };

  createEffect(overflows, (shown) => {
    buttonWidth = shown && line ? widthWithoutButton - line.clientWidth : 0;
  });

  createEffect(
    () => (multiline() ? undefined : content()),
    (value) => {
      if (value === undefined || !line) return;
      measure();
      return observeSettledResize(line, measure, 'frame');
    }
  );

  return {
    ref: (element: HTMLElement) => {
      line = element;
    },
    clipped: () => multiline() || overflows(),
  };
}
