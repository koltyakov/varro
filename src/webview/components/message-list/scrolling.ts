export function waitForAnimationFrame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

export type ExpansionScrollAnchor = {
  element: HTMLElement;
  top: number;
  expiresAt: number;
};

export type AutoScrollDecision = {
  nextAutoScroll: boolean | null;
  nextExpectedScrollTop: number;
  nextIgnoreScrollUntil: number;
  nextLastObservedScrollTop: number;
  nextFollowModeLocked: boolean;
  shouldCancelPendingScroll: boolean;
};

export function recoverScrollAnchorDescendant(args: {
  renderItem: HTMLElement;
  elementTag: string;
  elementOrdinal?: number;
  elementText?: string;
}) {
  const matches = Array.from(
    args.renderItem.querySelectorAll<HTMLElement>(args.elementTag.toLowerCase())
  );
  const ordinalMatch = args.elementOrdinal === undefined ? undefined : matches[args.elementOrdinal];
  if (ordinalMatch) return ordinalMatch;
  return matches.find(
    (element) =>
      (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) === args.elementText
  );
}

/**
 * Chromium rounds `scrollHeight` and `clientHeight` separately. At fractional zoom the bottom they
 * describe can be more than a pixel past the last position it scrolls to. Keep the shortfall seen
 * by the last bottom write, for as long as the geometry it was measured against.
 */
const unreachableBottoms = new WeakMap<
  HTMLElement,
  { scrollHeight: number; clientHeight: number; shortfall: number }
>();

function getUnreachableBottom(container: HTMLElement) {
  const measured = unreachableBottoms.get(container);
  return measured?.scrollHeight === container.scrollHeight &&
    measured.clientHeight === container.clientHeight
    ? measured.shortfall
    : 0;
}

/** Distance to the last position the browser can scroll to. */
export function getDistanceFromBottom(container: HTMLElement | null | undefined) {
  if (!container) return Number.POSITIVE_INFINITY;

  const distance = container.scrollHeight - container.clientHeight - container.scrollTop;
  return Math.max(0, distance - getUnreachableBottom(container));
}

export function performScrollToBottom(args: {
  container: HTMLElement | null | undefined;
  now: number;
  programmaticScrollWindowMs: number;
  elapsedMs?: number;
  motion?: BottomFollowMotion;
  maxLagPx?: number;
  burstLagPx?: number;
}) {
  const { container } = args;
  if (!container) return null;

  const { scrollHeight, clientHeight } = container;
  const target = Math.max(0, scrollHeight - clientHeight);
  if (args.elapsedMs === undefined) args.motion?.reset();
  const nextScrollTop =
    args.motion && args.elapsedMs !== undefined
      ? args.motion.next(
          container.scrollTop,
          target,
          args.elapsedMs,
          args.maxLagPx,
          args.burstLagPx
        )
      : target;
  // A preview can commit between a paced text tick and paint. Publish the
  // nearest pixel even if that tick still saw only the shorter text target.
  const writeThreshold =
    args.elapsedMs !== undefined &&
    (args.maxLagPx !== undefined || target - nextScrollTop > (args.burstLagPx ?? Infinity))
      ? 0.5
      : 1;
  if (Math.abs(container.scrollTop - nextScrollTop) >= writeThreshold) {
    container.scrollTop = nextScrollTop;
    if (nextScrollTop === target) {
      const shortfall = target - container.scrollTop;
      if (shortfall > 0) {
        unreachableBottoms.set(container, { scrollHeight, clientHeight, shortfall });
      } else {
        unreachableBottoms.delete(container);
      }
    }
  }
  return {
    nextScrollTop,
    nextIgnoreScrollUntil: args.now + args.programmaticScrollWindowMs,
  };
}

export class BottomFollowMotion {
  private position: number | null = null;
  private velocity = 0;
  private frameSpeed = 0;
  private target: number | null = null;
  private burst = false;

  get active(): boolean {
    return this.position !== null;
  }

  reset(): void {
    this.position = null;
    this.velocity = 0;
    this.frameSpeed = 0;
    this.target = null;
    this.burst = false;
  }

  /** Move the spring with its painted anchor without treating reflow as direct input. */
  translate(offset: number): void {
    if (this.position !== null) this.position += offset;
    if (this.target !== null) this.target += offset;
  }

  /**
   * `maxLagPx` is the preferred lag for paced text. Catch-up bounds speed and upward
   * acceleration, allowing temporary extra lag rather than snapping after a burst.
   * `burstLagPx` applies the same catch-up for the rest of the motion once new content
   * pushes an already lagging spring beyond its speed-limited range.
   */
  next(
    top: number,
    target: number,
    elapsedMs: number,
    maxLagPx?: number,
    burstLagPx?: number
  ): number {
    // Keep fractional progress when Chromium rounds scrollTop, but discard momentum
    // when another scroll owner moves the viewport.
    if (this.position === null || Math.abs(top - this.position) > 1.5) {
      this.reset();
      this.position = top;
    }
    const distance = target - this.position;
    if (distance <= 2) {
      this.reset();
      return target;
    }

    // Critically damped motion starts gently and retains velocity across new targets.
    // Limit the spring's distance so a tall new block cannot cause a high-speed surge.
    const smoothTimeMs = 220;
    const maxSpeedPxPerMs = 1.1;
    const maxCatchupSpeedPxPerMs = 2.2;
    // Count the incoming growth too: several edits can share one layout, with no later
    // increase to trigger catch-up when text pacing expires. Requiring existing lag
    // keeps a single tall block (or one following nearly settled text) on the spring.
    if (
      burstLagPx !== undefined &&
      this.target !== null &&
      target > this.target + 1 &&
      this.target - this.position > burstLagPx &&
      distance > maxSpeedPxPerMs * smoothTimeMs
    ) {
      this.burst = true;
    }
    this.target = target;
    const lagPx = maxLagPx ?? (this.burst ? burstLagPx : undefined);
    const elapsed = Math.min(32, Math.max(1, elapsedMs));
    const omega = 2 / smoothTimeMs;
    const offset = -Math.min(distance, maxSpeedPxPerMs * smoothTimeMs);
    const destination = this.position - offset;
    const decay = Math.exp(-omega * elapsed);
    const change = (this.velocity + omega * offset) * elapsed;
    const start = this.position;
    this.velocity = (this.velocity - omega * change) * decay;
    this.position = Math.max(top, Math.min(target, destination + (offset + change) * decay));
    if (lagPx !== undefined && target - this.position > lagPx) {
      const caughtUp = Math.min(target - lagPx, start + maxCatchupSpeedPxPerMs * elapsed);
      if (caughtUp > this.position) {
        // Carry the catch-up speed into the spring so leaving the bound does not stall.
        this.velocity = (caughtUp - start) / elapsed;
        this.position = caughtUp;
      }
    }
    if (lagPx !== undefined) {
      // Limit the actual frame speed, not the spring's end velocity. Apply this across
      // both branches so crossing the lag threshold cannot restart at catch-up speed.
      const maxAccelerationPxPerMs2 = 0.006;
      // Brake before a burst ends. v² = 2ad gives the stopping speed at
      // this distance; use the average speed over the frame.
      const braking = 0.014;
      const stoppingSpeed = Math.sqrt(2 * braking * distance) - (braking * elapsed) / 2;
      const speedLimit = Math.min(
        maxCatchupSpeedPxPerMs,
        stoppingSpeed,
        this.frameSpeed + maxAccelerationPxPerMs2 * elapsed
      );
      const limited = start + speedLimit * elapsed;
      if (this.position > limited) {
        this.position = Math.max(top, limited);
        this.velocity = (this.position - start) / elapsed;
      }
    }
    this.frameSpeed = Math.max(0, (this.position - start) / elapsed);
    if (target - this.position <= 1) {
      this.reset();
      return target;
    }
    return this.position;
  }
}

export function getSmoothBottomFollowTop(top: number, target: number, elapsedMs: number): number {
  const distance = target - top;
  // The follow loop settles within one pixel; finish before a minimum one-pixel step
  // would leave a fractional remainder that the loop no longer corrects.
  if (distance <= 2) return target;
  const fraction = 1 - Math.exp(-Math.min(64, Math.max(1, elapsedMs)) / 55);
  return Math.min(target, top + Math.max(1, distance * fraction));
}

export function captureExpansionScrollAnchor(args: {
  anchor: HTMLElement;
  container: HTMLElement;
  now: number;
  windowMs: number;
}): ExpansionScrollAnchor {
  const containerRect = args.container.getBoundingClientRect();
  return {
    element: args.anchor,
    top: args.anchor.getBoundingClientRect().top - containerRect.top,
    expiresAt: args.now + args.windowMs,
  };
}

export function restoreExpansionScrollAnchor(args: {
  anchor: ExpansionScrollAnchor | null;
  container: HTMLElement | null | undefined;
  now: number;
  programmaticScrollWindowMs: number;
}) {
  const { anchor, container } = args;
  if (!anchor || !container) return null;
  if (args.now > anchor.expiresAt || !anchor.element.isConnected) return null;

  const containerRect = container.getBoundingClientRect();
  const nextTop = anchor.element.getBoundingClientRect().top - containerRect.top;
  const delta = nextTop - anchor.top;
  const nextScrollTop = Math.max(0, container.scrollTop + delta);

  if (Math.abs(delta) >= 1) {
    container.scrollTop = nextScrollTop;
  }

  return {
    nextScrollTop,
    nextIgnoreScrollUntil: args.now + args.programmaticScrollWindowMs,
  };
}

export function resolveAutoScrollOnUserScroll(args: {
  top: number;
  distanceFromBottom: number;
  nearBottom: boolean;
  autoScroll: boolean;
  userScrolledUp: boolean;
  bottomTargetStable: boolean;
  followModeLocked: boolean;
  expectedScrollTop: number;
  lastObservedScrollTop: number;
  ignoreScrollUntil: number;
  now: number;
  autoScrollThresholdPx: number;
}): AutoScrollDecision {
  const delta = args.top - args.lastObservedScrollTop;
  const intentionalUserBreak = delta < -0.5 && args.userScrolledUp;
  const nextFollowModeLocked = args.followModeLocked && !intentionalUserBreak;
  const userMovedAwayNearBottom =
    args.autoScroll && delta < -0.5 && args.distanceFromBottom > 1 && args.userScrolledUp;
  const userMovedAwayFromExpectedTarget =
    args.expectedScrollTop !== -1 &&
    args.userScrolledUp &&
    args.top < args.expectedScrollTop - args.autoScrollThresholdPx * 2 &&
    !nextFollowModeLocked;
  const matchesExpected =
    !intentionalUserBreak &&
    args.expectedScrollTop !== -1 &&
    (Math.abs(args.top - args.expectedScrollTop) < 2 ||
      (args.nearBottom &&
        args.top >= args.expectedScrollTop - args.autoScrollThresholdPx &&
        !userMovedAwayNearBottom));

  if (matchesExpected) {
    return {
      nextAutoScroll: null,
      nextExpectedScrollTop: -1,
      nextIgnoreScrollUntil: args.ignoreScrollUntil,
      nextLastObservedScrollTop: args.top,
      nextFollowModeLocked,
      shouldCancelPendingScroll: false,
    };
  }

  if (args.now <= args.ignoreScrollUntil) {
    const userMovedAwayFromTarget =
      intentionalUserBreak ||
      userMovedAwayNearBottom ||
      userMovedAwayFromExpectedTarget ||
      (args.expectedScrollTop !== -1 &&
        args.top < args.expectedScrollTop - args.autoScrollThresholdPx &&
        args.userScrolledUp &&
        !nextFollowModeLocked);

    if (!userMovedAwayFromTarget) {
      return {
        nextAutoScroll: null,
        nextExpectedScrollTop: args.expectedScrollTop,
        nextIgnoreScrollUntil: args.ignoreScrollUntil,
        nextLastObservedScrollTop: args.top,
        nextFollowModeLocked,
        shouldCancelPendingScroll: false,
      };
    }

    return {
      nextAutoScroll: false,
      nextExpectedScrollTop: -1,
      nextIgnoreScrollUntil: 0,
      nextLastObservedScrollTop: args.top,
      nextFollowModeLocked: false,
      shouldCancelPendingScroll: true,
    };
  }

  if (args.nearBottom) {
    if (intentionalUserBreak || userMovedAwayNearBottom) {
      return {
        nextAutoScroll: false,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: args.ignoreScrollUntil,
        nextLastObservedScrollTop: args.top,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: true,
      };
    }

    return {
      nextAutoScroll: true,
      nextExpectedScrollTop: -1,
      nextIgnoreScrollUntil: args.ignoreScrollUntil,
      nextLastObservedScrollTop: args.top,
      nextFollowModeLocked,
      shouldCancelPendingScroll: false,
    };
  }

  if (args.autoScroll && !intentionalUserBreak) {
    return {
      nextAutoScroll: null,
      nextExpectedScrollTop: -1,
      nextIgnoreScrollUntil: args.ignoreScrollUntil,
      nextLastObservedScrollTop: args.top,
      nextFollowModeLocked,
      shouldCancelPendingScroll: false,
    };
  }

  return {
    nextAutoScroll: false,
    nextExpectedScrollTop: -1,
    nextIgnoreScrollUntil: args.ignoreScrollUntil,
    nextLastObservedScrollTop: args.top,
    nextFollowModeLocked: false,
    shouldCancelPendingScroll: true,
  };
}
