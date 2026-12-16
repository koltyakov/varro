import { flush, untrack, type Accessor, type Setter } from 'solid-js';
import { getDistanceFromBottom } from './scrolling';

interface ScrollFloorOptions {
  readonly containerRef: HTMLDivElement | undefined;
  readonly trackRef: HTMLDivElement | undefined;
  readonly nativeScrollbarActive: boolean;
  appendBottomReserve: Accessor<number>;
  setAppendBottomReserve: Setter<number>;
  activityExitBottomReserve: Accessor<number>;
  setActivityExitBottomReserve: Setter<number>;
  appendBottomReserveTarget: number;
}

export function createScrollFloor(host: ScrollFloorOptions) {
  const {
    appendBottomReserve,
    setAppendBottomReserve,
    activityExitBottomReserve,
    setActivityExitBottomReserve,
  } = host;

  let heldScrollFloor = 0;
  let pendingScrollFloor: MutationObserver | null = null;

  // Chromium maps a held thumb's pixel position through the scroll range, so every range change
  // while it is held remaps the thumb, sometimes backward. A reserve published after a removal
  // reaches the page a frame after a replacement row arrives, so hold the track at its grabbed
  // height instead: shrinking and regrowing content then lands in one layout with no range change.
  function holdScrollFloor() {
    if (!host.trackRef) return;
    heldScrollFloor = host.trackRef.getBoundingClientRect().height;
    // At an interior position Chromium can discard the first native thumb move
    // if pointerdown forces layout, even when the range stays exactly the same.
    // Leave existing spacers in place until the floor takes over their height.
    if (
      host.nativeScrollbarActive &&
      host.containerRef &&
      host.containerRef.scrollTop > 0 &&
      getDistanceFromBottom(host.containerRef) > 0
    ) {
      pendingScrollFloor = new MutationObserver(applyPendingScrollFloor);
      pendingScrollFloor.observe(host.trackRef, {
        childList: true,
        subtree: true,
        characterData: true,
        attributeFilter: ['class', 'style'],
      });
      return;
    }
    applyScrollFloor();
  }

  function applyScrollFloor() {
    pendingScrollFloor?.disconnect();
    pendingScrollFloor = null;
    setHeldTrackHeight(heldScrollFloor);
    // The floor covers any reserve the hold started with.
    host.appendBottomReserveTarget = 0;
    if (untrack(appendBottomReserve) > 0.5) setAppendBottomReserve(0);
    if (untrack(activityExitBottomReserve) > 0.5) setActivityExitBottomReserve(0);
  }

  function applyPendingScrollFloor() {
    if (pendingScrollFloor) applyScrollFloor();
  }

  function heldTrackContentHeight(stopBelow = Number.POSITIVE_INFINITY) {
    if (!host.trackRef) return 0;
    const trackBox = host.trackRef.getBoundingClientRect();
    const trackStyle = getComputedStyle(host.trackRef);
    let bottom = trackBox.top + (Number.parseFloat(trackStyle.paddingTop) || 0);
    // Out-of-flow children, such as the screen-reader status, do not extend the content. A sticky
    // header leads the rows, but it paints where it sticks, which can be below the real content.
    // Touch moves only need to know whether the entire flow is above the viewport.
    // Start at the tail so one in-flow box usually proves it isn't. Release and native
    // thumb mapping still measure the exact maximum.
    for (let child = host.trackRef.lastElementChild; child; child = child.previousElementSibling) {
      const style = getComputedStyle(child);
      if (style.position !== 'static' && style.position !== 'relative') continue;
      const childBottom =
        child.getBoundingClientRect().bottom + (Number.parseFloat(style.marginBottom) || 0);
      if (childBottom > bottom) bottom = childBottom;
      if (bottom > stopBelow) break;
    }
    return bottom + (Number.parseFloat(trackStyle.paddingBottom) || 0) - trackBox.top;
  }

  function setHeldTrackHeight(height: number) {
    if (!host.trackRef) return;
    host.trackRef.style.minHeight = `${height}px`;
    // A thumb maps through a fixed range. A pan follows content, so a prepend must
    // be able to grow the track and restore the row under the finger before release.
    if (!host.nativeScrollbarActive) return;
    host.trackRef.style.maxHeight = `${height}px`;
    host.trackRef.style.overflowY = 'clip';
  }

  function releaseScrollFloor() {
    if (pendingScrollFloor) {
      // A stationary click never transferred the reserve or constrained the track.
      pendingScrollFloor.disconnect();
      pendingScrollFloor = null;
      heldScrollFloor = 0;
      return;
    }
    if (!host.trackRef || heldScrollFloor <= 0) return;
    // Keep the released position reachable: hand the floor's blank space to the bottom reserve,
    // which release cleanup trims to the part that still intersects the viewport.
    const blank = heldScrollFloor - heldTrackContentHeight();
    heldScrollFloor = 0;
    if (blank > 0.5 && host.containerRef) {
      host.appendBottomReserveTarget = host.containerRef.scrollTop;
      setAppendBottomReserve((current) => current + blank);
      flush();
    }
    host.trackRef.style.removeProperty('min-height');
    host.trackRef.style.removeProperty('max-height');
    host.trackRef.style.removeProperty('overflow-y');
  }

  // A held thumb owns scrolling, and a downward drag leaves bottom-follow pinned. Keep only the
  // range a collapse removes: an exit target or summary anchor armed here would capture the grab
  // position and restore it against the drag, then again after release.
  function reserveHeldScrollbarRange(reserve: number) {
    applyPendingScrollFloor();
    // The held floor already keeps the range; a reserve on top would overshoot it on regrowth.
    if (heldScrollFloor > 0) return;
    // At the top, removed flow content cannot clamp the thumb backward.
    if (!host.containerRef || reserve <= 0.5 || host.containerRef.scrollTop <= 0) return;
    host.appendBottomReserveTarget = Math.max(
      host.appendBottomReserveTarget,
      host.containerRef.scrollTop
    );
    setAppendBottomReserve((current) => current + reserve);
  }
  return {
    holdScrollFloor,
    applyPendingScrollFloor,
    heldTrackContentHeight,
    releaseScrollFloor,
    reserveHeldScrollbarRange,
    get height() {
      return heldScrollFloor;
    },
    resize(height: number) {
      heldScrollFloor = height;
      setHeldTrackHeight(height);
    },
    disconnect() {
      pendingScrollFloor?.disconnect();
      pendingScrollFloor = null;
    },
  };
}
