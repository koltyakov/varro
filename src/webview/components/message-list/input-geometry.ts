import { createSignal, onCleanup } from 'solid-js';

const ANSWER_WHEEL_IDLE_MS = 180;

interface InputGeometryOptions {
  readonly containerRef: HTMLDivElement | undefined;
  isMac: boolean;
}

export function createInputGeometry(host: InputGeometryOptions) {
  // A pinch also sets wheel.ctrlKey. Only intercept the gesture if a key or pointer
  // event independently confirmed the modifier, including entry from another editor.
  const [answerModifierHeld, setAnswerModifierHeld] = createSignal(false);
  let lastJumpWheelAt = Number.NEGATIVE_INFINITY;
  const modifier = (event: KeyboardEvent | MouseEvent) =>
    host.isMac ? event.metaKey : event.ctrlKey;
  const releaseModifier = () => {
    lastJumpWheelAt = Number.NEGATIVE_INFINITY;
    setAnswerModifierHeld(false);
  };
  const syncModifier = (event: KeyboardEvent | MouseEvent) => {
    if (modifier(event) === answerModifierHeld()) return;
    if (modifier(event)) setAnswerModifierHeld(true);
    else releaseModifier();
  };
  window.addEventListener('keydown', syncModifier, true);
  window.addEventListener('keyup', syncModifier, true);
  window.addEventListener('mousemove', syncModifier);
  window.addEventListener('blur', releaseModifier);
  onCleanup(() => {
    window.removeEventListener('keydown', syncModifier, true);
    window.removeEventListener('keyup', syncModifier, true);
    window.removeEventListener('mousemove', syncModifier);
    window.removeEventListener('blur', releaseModifier);
  });

  function handleAnswerWheel(
    event: WheelEvent,
    jump: (answer: HTMLElement, edge: 'start' | 'end') => boolean
  ) {
    if (
      !modifier(event) ||
      !answerModifierHeld() ||
      event.altKey ||
      event.shiftKey ||
      (event.ctrlKey && event.metaKey) ||
      event.defaultPrevented ||
      !event.cancelable ||
      Math.abs(event.deltaY) <= Math.abs(event.deltaX)
    )
      return false;

    // The same trackpad fling can put a different message under the pointer.
    // A jump can block event delivery longer than the idle window. Measure
    // the gap between inputs, excluding the time spent laying out the jump.
    const now = event.timeStamp;
    if (now - lastJumpWheelAt > ANSWER_WHEEL_IDLE_MS) {
      if (!(event.target instanceof Element) || nestedScrollerWillConsumeWheel(event)) return false;
      const answer = event.target.closest<HTMLElement>('.assistant-message-flow-item');
      // A streaming answer has no final marker yet. Only text parts render Markdown directly.
      if (!answer?.querySelector(':scope > .rendered-markdown')) return false;
      if (!jump(answer, event.deltaY < 0 ? 'start' : 'end')) return false;
    }
    lastJumpWheelAt = now;
    event.preventDefault();
    return true;
  }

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
    answerModifierHeld,
    handleAnswerWheel,
    getWheelDeltaPixels,
    nestedScrollerWillConsumeWheel,
    nestedScrollerWillConsumeMovement,
    isTranscriptScrollKey,
  };
}
