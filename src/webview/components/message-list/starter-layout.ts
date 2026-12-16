// Parked buttons stay measurable at their actual width but leave the flow and tab order.
export function bindStarterLayout(
  root: HTMLElement,
  setLocked: (locked: boolean) => void,
  focusComposer: () => void
) {
  const canvas = root.parentElement!;
  const plane = root.querySelector<HTMLElement>('.chat-starter-plane')!;
  const heading = root.querySelector<HTMLElement>('.chat-starter-heading')!;
  const list = root.querySelector<HTMLElement>('.chat-starter-prompts')!;
  const rows = [...list.querySelectorAll('button')];
  const hide = root.querySelector<HTMLButtonElement>('.chat-starter-hide')!;
  const height = (el: HTMLElement) => el.getBoundingClientRect().height;
  let locked = false;
  let hovered = false;
  let focused = false;
  let pointer: number | undefined;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let pressed: HTMLButtonElement | null = null;
  let count = rows.length;
  let top = 0;
  let headerHeight = 0;
  let showPlane = true;
  let showHeading = true;

  function park(element: HTMLElement, hidden: boolean) {
    if (hidden === element.inert) return;
    if (hidden && pressed === element) pressed = null;
    if (hidden && document.activeElement === element) focusComposer();
    element.inert = hidden;
    element.toggleAttribute('data-parked', hidden);
  }

  function fit() {
    if (!height(hide)) return; // No layout yet. ResizeObserver retries when mounted.
    const available = height(canvas);
    const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
    const footer = height(hide) + (parseFloat(getComputedStyle(hide).marginTop) || 0);
    // The plane rotates in flight. Fit its untransformed layout box.
    const illustration = plane.offsetHeight;
    const title = height(heading);
    // Four pixels at both ends leave room for the keyboard focus ring.
    const sizes = [footer + 8];
    for (const [i, row] of rows.entries()) sizes.push(sizes[i]! + height(row) + (i ? gap : 0));
    const limit = locked ? count : rows.length;
    const minimum = sizes[Math.min(3, limit)]!;
    const full = minimum + illustration + title <= available;
    const withPlane = full && (!locked || showPlane);
    const withHeading = (withPlane || minimum + title <= available) && (!locked || showHeading);
    const header = (withPlane ? illustration : 0) + (withHeading ? title : 0);
    let next = withPlane ? limit : Math.min(3, limit);
    while (next && sizes[next]! + header > available) next--;
    const spare = Math.max(0, available - sizes[next]! - header);
    // Preserve the first row's position as long as it fits.
    top = locked ? Math.min(spare, Math.max(0, top + headerHeight - header)) : spare / 2;
    headerHeight = header;
    count = next;
    showPlane = withPlane;
    showHeading = withHeading;
    root.style.top = `${top}px`;
    park(plane, !next || !withPlane);
    park(heading, !next || !withHeading);
    rows.forEach((row, i) => park(row, i >= next));
    park(hide, !next);
    root.toggleAttribute('data-ready', next > 0);
  }

  function updateLock() {
    const next = hovered || focused || pointer !== undefined;
    if (next === locked) return;
    locked = next;
    setLocked(locked);
    if (!locked) fit();
  }

  const events = new AbortController();
  const options = { signal: events.signal };
  root.addEventListener(
    'pointerenter',
    (event) => {
      hovered = event.pointerType !== 'touch';
      updateLock();
    },
    options
  );
  root.addEventListener(
    'pointerleave',
    () => {
      hovered = false;
      updateLock();
    },
    options
  );
  root.addEventListener(
    'focusin',
    () => {
      focused = true;
      updateLock();
    },
    options
  );
  root.addEventListener(
    'focusout',
    (event) => {
      if (event.relatedTarget instanceof Node && root.contains(event.relatedTarget)) return;
      focused = false;
      updateLock();
    },
    options
  );
  root.addEventListener(
    'pointerdown',
    (event) => {
      if (!event.isPrimary) return;
      clearTimeout(releaseTimer);
      pointer = event.pointerId;
      pressed = event.target instanceof Element ? event.target.closest('button') : null;
      updateLock();
    },
    options
  );
  function endPress() {
    clearTimeout(releaseTimer);
    pressed = null;
    pointer = undefined;
    updateLock();
  }
  function release(event: PointerEvent) {
    if (event.pointerId !== pointer) return;
    if (
      event.type === 'pointercancel' ||
      !(event.target instanceof Node) ||
      !pressed?.contains(event.target)
    ) {
      endPress();
      return;
    }
    // A tap may have neither hover nor focus between pointerup and click.
    // If the platform suppresses the click, release the lock anyway.
    releaseTimer = setTimeout(endPress, event.pointerType === 'touch' ? 400 : 0);
  }
  window.addEventListener('pointerup', release, { ...options, capture: true });
  window.addEventListener('pointercancel', release, { ...options, capture: true });
  window.addEventListener(
    'blur',
    () => {
      hovered = false;
      focused = false;
      endPress();
    },
    options
  );
  window.addEventListener(
    'focus',
    () => {
      focused = root.contains(document.activeElement);
      updateLock();
    },
    options
  );
  root.addEventListener(
    'click',
    (event) => {
      const button = event.target instanceof Element ? event.target.closest('button') : null;
      if (button?.inert || (event.detail > 0 && button !== pressed)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      if (event.detail > 0) {
        clearTimeout(releaseTimer);
        releaseTimer = setTimeout(endPress, 0);
      }
    },
    { ...options, capture: true }
  );

  fit();
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit);
  for (const element of [canvas, plane, heading, ...rows, hide]) observer?.observe(element);
  return () => {
    clearTimeout(releaseTimer);
    observer?.disconnect();
    events.abort();
  };
}
