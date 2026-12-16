interface InputGeometryOptions {
  readonly containerRef: HTMLDivElement | undefined;
}

export function createInputGeometry(host: InputGeometryOptions) {
  function getWheelDeltaPixels(event: WheelEvent) {
    let deltaY = event.deltaY;
    if (event.deltaMode === 1) {
      const styles = host.containerRef ? getComputedStyle(host.containerRef) : null;
      deltaY *=
        Number.parseFloat(styles?.lineHeight || '') ||
        (Number.parseFloat(styles?.fontSize || '') || 13) * 1.35;
    } else if (event.deltaMode === 2) {
      deltaY *= host.containerRef?.clientHeight || 0;
    }
    return deltaY;
  }

  function getHorizontalWheelDeltaPixels(event: WheelEvent) {
    let deltaX = event.deltaX;
    if (event.deltaMode === 1) {
      const styles = host.containerRef ? getComputedStyle(host.containerRef) : null;
      deltaX *=
        Number.parseFloat(styles?.lineHeight || '') ||
        (Number.parseFloat(styles?.fontSize || '') || 13) * 1.35;
    } else if (event.deltaMode === 2) {
      deltaX *= host.containerRef?.clientWidth || 0;
    }
    return deltaX;
  }

  function nestedScrollerWillConsumeWheel(event: WheelEvent) {
    return nestedScrollerWillConsumeMovement(
      event.target,
      getWheelDeltaPixels(event),
      getHorizontalWheelDeltaPixels(event)
    );
  }

  function nestedScrollerWillConsumeMovement(
    target: EventTarget | null,
    deltaY: number,
    deltaX: number
  ) {
    if (!host.containerRef || !(target instanceof Element)) return false;
    for (let element: Element | null = target; element && element !== host.containerRef;) {
      // Most ancestors cannot scroll at all. Checking overflowing geometry first keeps
      // getComputedStyle - which forces a style recalculation - off the wheel hot path.
      if (element instanceof HTMLElement && element.scrollHeight > element.clientHeight + 1) {
        const styles = getComputedStyle(element);
        const overflowY = styles.overflowY;
        const scrollable = overflowY === 'auto' || overflowY === 'scroll';
        if (
          scrollable &&
          (styles.overscrollBehaviorY === 'contain' ||
            styles.overscrollBehaviorY === 'none' ||
            (deltaY < 0 && element.scrollTop > 0) ||
            (deltaY > 0 && element.scrollTop + element.clientHeight < element.scrollHeight - 1))
        ) {
          return true;
        }
      }
      if (
        element instanceof HTMLElement &&
        Math.abs(deltaX) >= Math.abs(deltaY) &&
        Math.abs(deltaX) > 0.5 &&
        element.scrollWidth > element.clientWidth + 1
      ) {
        const styles = getComputedStyle(element);
        const overflowX = styles.overflowX;
        const scrollable = overflowX === 'auto' || overflowX === 'scroll';
        const canMoveHorizontally =
          (deltaX < 0 && element.scrollLeft > 0) ||
          (deltaX > 0 && element.scrollLeft + element.clientWidth < element.scrollWidth - 1);
        if (scrollable && (Math.abs(deltaY) <= 0.5 || canMoveHorizontally)) return true;
      }
      element = element.parentElement;
    }
    return false;
  }

  function isTranscriptScrollKey(event: KeyboardEvent) {
    if (event.defaultPrevented) return false;
    const target = event.target;
    if (!host.containerRef || !(target instanceof Element) || !host.containerRef.contains(target))
      return false;
    if (
      target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
    ) {
      return false;
    }
    // Space activates interactive controls instead of scrolling the list; arming scroll
    // ownership for it would misattribute later programmatic scrolls to user input.
    if (
      event.key === ' ' &&
      target !== host.containerRef &&
      target.closest('button, a, label, summary, [role="button"], [role="tab"], [role="option"]')
    ) {
      return false;
    }
    if (
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowDown' &&
      event.key !== 'PageUp' &&
      event.key !== 'PageDown' &&
      event.key !== 'Home' &&
      event.key !== 'End' &&
      event.key !== ' '
    ) {
      return false;
    }
    return true;
  }
  return {
    getWheelDeltaPixels,
    nestedScrollerWillConsumeWheel,
    nestedScrollerWillConsumeMovement,
    isTranscriptScrollKey,
  };
}
