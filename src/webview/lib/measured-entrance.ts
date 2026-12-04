type MeasuredEntranceOptions = {
  animationName: string;
  heightProperty: string;
  onFinish?: () => void;
  skipWithin?: string;
  measureContentHeight?: () => number | undefined;
};

const ACTIVE_CLASS = 'measured-entrance-active';
const PENDING_ATTRIBUTE = 'data-measured-entrance-pending';

/** Marks a mounting element whose entrance will start from zero height before the next paint. */
export function markMeasuredEntrancePending(element: HTMLElement): void {
  element.setAttribute(PENDING_ATTRIBUTE, '');
}

/** Height below `root` that layout still counts but a starting entrance is about to remove. */
export function getPendingMeasuredEntranceHeight(root: HTMLElement): number {
  let height = 0;
  for (const element of root.querySelectorAll(`[${PENDING_ATTRIBUTE}]`)) {
    height += element.getBoundingClientRect().height;
  }
  return height;
}

export function prepareMeasuredEntrance(
  element: HTMLElement,
  options: MeasuredEntranceOptions
): () => void {
  let observer: ResizeObserver | null = null;
  let finish: ((event: AnimationEvent) => void) | null = null;
  let cleanedUp = false;
  let resizeFrame = 0;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    element.removeAttribute(PENDING_ATTRIBUTE);
    observer?.disconnect();
    observer = null;
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    resizeFrame = 0;
    if (finish) {
      element.removeEventListener('animationend', finish);
      element.removeEventListener('animationcancel', finish);
    }
    element.classList.remove(ACTIVE_CLASS);
    element.style.removeProperty(options.heightProperty);
  };

  queueMicrotask(() => {
    if (cleanedUp) return;
    element.removeAttribute(PENDING_ATTRIBUTE);
    if (!element.isConnected || (options.skipWithin && element.closest(options.skipWithin))) {
      cleanedUp = true;
      return;
    }

    let targetHeight = -1;
    const updateTargetHeight = () => {
      const renderedHeight = element.getBoundingClientRect().height;
      const scrollHeight = element.scrollHeight;
      const contentHeight = options.measureContentHeight?.();
      // scrollHeight is integer-rounded. Prefer the exact box when it already contains
      // the content, or the unanimated content box when it explains the full scroll height.
      // A pending block can grow during the entrance; rounding that growth up makes
      // cleanup shrink the row by a painted pixel.
      const nextHeight =
        contentHeight !== undefined && Math.round(contentHeight) === scrollHeight
          ? contentHeight
          : scrollHeight <= Math.ceil(renderedHeight)
            ? renderedHeight
            : scrollHeight;
      if (nextHeight <= targetHeight) return;
      targetHeight = nextHeight;
      element.style.setProperty(options.heightProperty, `${targetHeight}px`);
    };
    updateTargetHeight();

    observer =
      globalThis.ResizeObserver === undefined
        ? null
        : new globalThis.ResizeObserver(() => {
            if (resizeFrame || cleanedUp) return;
            // Changing the animated height during resize delivery resizes this same observed box.
            resizeFrame = requestAnimationFrame(() => {
              resizeFrame = 0;
              if (!cleanedUp && element.isConnected) updateTargetHeight();
            });
          });
    observer?.observe(element);

    finish = (event: AnimationEvent) => {
      if (event.target !== element || event.animationName !== options.animationName) return;
      if (cleanedUp) return;
      cleanup();
      options.onFinish?.();
    };

    element.addEventListener('animationend', finish);
    element.addEventListener('animationcancel', finish);
    element.classList.add(ACTIVE_CLASS);
  });

  return cleanup;
}
