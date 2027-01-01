import { describe, expect, it } from 'vitest';
import {
  BottomFollowMotion,
  captureExpansionScrollAnchor,
  getDistanceFromBottom,
  getSmoothBottomFollowTop,
  performScrollToBottom,
  recoverScrollAnchorDescendant,
  resolveAutoScrollOnUserScroll,
  restoreExpansionScrollAnchor,
} from './scrolling';

describe('bottom follow motion', () => {
  it.each([50, 64, 83, 96, 125])('bounds acceleration after a slow first frame of %i ms', (dt) => {
    const motion = new BottomFollowMotion();
    const first = motion.next(0, 1300, dt, 64);
    const second = motion.next(first, 1300, dt, 64);
    expect((second - first) / dt - first / dt).toBeLessThanOrEqual(0.006 * dt + 1e-9);
  });

  it.each([64, 83, 100, 125])('settles the trailing glide after slow %i ms frames', (elapsed) => {
    const motion = new BottomFollowMotion();
    let top = motion.next(0, 180, 16);
    for (let time = elapsed; time <= 1_500; time += elapsed) {
      const next = motion.next(top, 180, elapsed);
      expect(next).toBeGreaterThanOrEqual(top);
      expect(next - top).toBeLessThanOrEqual(1.1 * 32 + 1);
      top = Math.round(next);
    }
    expect(top).toBe(180);
  });

  it.each([800, 810, 850])('brakes through the final 64 px of a %i px burst at 20 Hz', (target) => {
    const motion = new BottomFollowMotion();
    let top = Math.round(motion.next(0, 200, 50, undefined, 64));
    for (let time = 0; time < 700; time += 50) {
      const next = Math.round(motion.next(top, target, 50, undefined, 64));
      expect(next - top).toBeLessThanOrEqual(71);
      if (top < target) expect(next).toBeGreaterThan(top);
      top = next;
    }
    expect(top).toBe(target);
  });

  it('keeps a slow edit burst within the follow deadline after the last update', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    let target = 0;
    for (let frame = 0; frame < 12; frame++) {
      target += 75;
      const next = motion.next(top, target, 80, undefined, 64);
      expect(next - top).toBeLessThanOrEqual(2.2 * 32 + 1);
      top = next;
    }
    for (let frame = 0; frame < 8; frame++) {
      const next = motion.next(top, target, 80, undefined, 64);
      expect(next).toBeGreaterThanOrEqual(top);
      expect(next - top).toBeLessThanOrEqual(2.2 * 32 + 1);
      top = next;
    }
    expect(top).toBe(target);
  });

  it('starts gently, bounds speed, and settles without reversing', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    const steps: number[] = [];
    for (let frame = 0; frame < 90; frame += 1) {
      const next = motion.next(top, 600, 16);
      steps.push(next - top);
      top = next;
    }
    expect(steps[0]).toBeLessThan(6);
    expect(steps[1]).toBeGreaterThan(steps[0]!);
    expect(Math.max(...steps)).toBeLessThanOrEqual(1.1 * 16);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    expect(top).toBe(600);
  });

  it('retains velocity when another block extends the destination', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    let previousStep = 0;
    for (let frame = 0; frame < 30; frame += 1) {
      const next = motion.next(top, frame < 10 ? 300 : 900, 16);
      const step = next - top;
      expect(Math.abs(step - previousStep)).toBeLessThan(4);
      previousStep = step;
      top = next;
    }
  });

  it('keeps fractional progress at high refresh rates', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    for (let frame = 0; frame < 180; frame += 1) {
      const next = motion.next(top, 40, 8);
      if (Math.abs(next - top) >= 1) top = Math.round(next);
    }
    expect(top).toBe(40);
  });

  it('keeps the same timing at 60 and 120 Hz', () => {
    const positions = [8, 16].map((elapsed) => {
      const motion = new BottomFollowMotion();
      let top = 0;
      for (let time = 0; time < 240; time += elapsed) {
        top = motion.next(top, 200, elapsed);
      }
      return top;
    });
    expect(positions[0]).toBeCloseTo(positions[1]!, 5);
  });

  it('discards old momentum after direct movement or cancellation', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    for (let frame = 0; frame < 10; frame += 1) top = motion.next(top, 600, 16);
    const userTop = top + 100;
    expect(motion.next(userTop, 600, 16) - userTop).toBeLessThan(6);
    motion.reset();
    expect(motion.next(userTop, 600, 16) - userTop).toBeLessThan(6);
    expect(motion.next(userTop, userTop - 10, 16)).toBe(userTop - 10);
  });

  it('recovers paced text lag gradually without snapping', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    let target = 0;
    // A 240 px chunk revealed over 256 ms in 32 ms text ticks at 120 Hz. The unbounded
    // follower trails by about 168 px here.
    for (let frame = 0; frame < 60; frame += 1) {
      const tick = frame % 4 === 0 && target < 240;
      if (tick) target += 30;
      const next = motion.next(top, target, 8, 64);
      expect(next - top).toBeGreaterThanOrEqual(0);
      expect(next - top).toBeLessThanOrEqual(2.2 * 8 + 1e-9);
      top = next;
    }
    expect(top).toBe(240);
  });

  it.each([1000 / 60, 1000 / 120])(
    'bounds catch-up acceleration and speed at %s ms per frame',
    (elapsed) => {
      const motion = new BottomFollowMotion();
      let top = 0;
      let speed = 0;
      for (let time = 0; time < 600; time += elapsed) {
        const next = motion.next(top, 3000, elapsed, 64);
        const nextSpeed = (next - top) / elapsed;
        expect(nextSpeed).toBeGreaterThanOrEqual(0);
        expect(nextSpeed).toBeLessThanOrEqual(2.2 + 1e-9);
        expect(nextSpeed - speed).toBeLessThanOrEqual(0.006 * elapsed + 1e-9);
        speed = nextSpeed;
        top = next;
      }
      // The gentler entry must still reach the existing catch-up ceiling.
      expect(speed).toBeCloseTo(2.2, 5);
    }
  );

  it.each([8, 16])('bounds acceleration through mixed bursts at %s ms per frame', (elapsed) => {
    const motion = new BottomFollowMotion();
    const additions = new Map([
      [0, 30],
      [32, 30],
      [64, 30],
      [96, 30],
      [128, 400],
      [160, 24],
      [192, 24],
      [640, 700],
      [672, 30],
      [704, 30],
      [2000, 500],
      [2032, 24],
    ]);
    let top = 0;
    let target = 0;
    let speed = 0;
    let peakLag = 0;
    for (let time = 0; time < 4000; time += elapsed) {
      target += additions.get(time) ?? 0;
      const remaining = target - top;
      const next = motion.next(top, target, elapsed, 64);
      const nextSpeed = (next - top) / elapsed;
      expect(next).toBeGreaterThanOrEqual(top);
      expect(next).toBeLessThanOrEqual(target);
      expect(nextSpeed).toBeLessThanOrEqual(2.2 + 1e-9);
      // The existing <=2px final settlement is not an acceleration sample.
      if (remaining > 2) expect(nextSpeed - speed).toBeLessThanOrEqual(0.006 * elapsed + 1e-9);
      speed = remaining <= 2 ? 0 : nextSpeed;
      peakLag = Math.max(peakLag, target - next);
      top = next;
    }
    expect(peakLag).toBeGreaterThan(64);
    expect(top).toBe(target);
  });

  it('retains frame speed when paced follow starts and the lag threshold is crossed repeatedly', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    let speed = 0;
    const intervals = [8, 16, 32, 8];
    for (let frame = 0; frame < 80; frame += 1) {
      const elapsed = intervals[frame % intervals.length]!;
      const target = top + (frame % 2 === 0 ? 63 : 100);
      const next = motion.next(top, target, elapsed, frame < 10 ? undefined : 64);
      const nextSpeed = (next - top) / elapsed;
      if (frame >= 10) {
        expect(nextSpeed - speed).toBeLessThanOrEqual(0.006 * elapsed + 1e-9);
        expect(nextSpeed).toBeLessThanOrEqual(2.2 + 1e-9);
      }
      expect(next).toBeGreaterThanOrEqual(top);
      speed = nextSpeed;
      top = next;
    }
  });

  it('keeps high-refresh rounded catch-up progressing and settles after a large burst', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    let first = 0;
    for (let frame = 0; frame < 400; frame += 1) {
      const next = motion.next(top, 800, 8, 64);
      if (frame === 0) first = next;
      if (Math.abs(next - top) >= 1) top = Math.round(next);
    }
    expect(first).toBeLessThan(1);
    expect(top).toBe(800);
  });

  it('restarts catch-up gently after cancellation, another scroll owner, or suspension', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    for (let frame = 0; frame < 40; frame += 1) top = motion.next(top, 3000, 16, 64);
    const userTop = top + 100;
    expect(motion.next(userTop, 3000, 16, 64) - userTop).toBeLessThanOrEqual(
      0.006 * 16 ** 2 + 1e-9
    );
    motion.reset();
    expect(motion.next(0, 3000, 10_000, 64)).toBeLessThanOrEqual(0.006 * 32 ** 2);
  });

  it('catches up a tall block continuously instead of jumping to the lag bound', () => {
    const motion = new BottomFollowMotion();
    const first = motion.next(0, 400, 16, 64);
    expect(first).toBeLessThanOrEqual(2.2 * 16);
    let top = first;
    let previousStep = first;
    for (let frame = 0; frame < 20; frame += 1) {
      const next = motion.next(top, 400, 16, 64);
      expect(next - top).toBeLessThanOrEqual(2.2 * 16 + 1e-9);
      expect(Math.abs(next - top - previousStep)).toBeLessThan(2.2 * 16);
      previousStep = next - top;
      top = next;
    }
    expect(400 - top).toBeLessThanOrEqual(64);
  });

  it('brakes gradually at the end of a large text burst', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    let previous = 0;
    for (let frame = 0; frame < 60; frame++) {
      const next = motion.next(top, 560, 1000 / 60, 64);
      const step = next - top;
      expect(previous - step).toBeLessThan(6);
      previous = step;
      top = next;
    }
    expect(top).toBe(560);
  });

  it('limits movement after a suspended frame', () => {
    const motion = new BottomFollowMotion();
    expect(motion.next(0, 1_000, 10_000)).toBeLessThan(12);
  });

  // Mac DIF-06 D1: edits of 22-554 px landed every 35-70 ms after paced text had stopped.
  function followEditBurst(burstLagPx?: number) {
    const motion = new BottomFollowMotion();
    const additions = [141, 22, 87, 190, 129, 284, 45, 554, 60, 90, 40, 120];
    let top = 0;
    let target = 0;
    let speed = 0;
    let lastArrival = 0;
    const lagBeforeArrival: number[] = [];
    let landedAt: number | null = null;
    let maxAcceleration = 0;
    for (let time = 0; time < 4_000 && landedAt === null; time += 8) {
      const arrival = Math.floor(time / 70);
      if (time % 70 < 8 && arrival < additions.length) {
        lagBeforeArrival.push(target - top);
        target += additions[arrival]!;
        lastArrival = time;
      }
      const remaining = target - top;
      const next = motion.next(top, target, 8, undefined, burstLagPx);
      const nextSpeed = (next - top) / 8;
      expect(next).toBeGreaterThanOrEqual(top);
      expect(nextSpeed).toBeLessThanOrEqual(2.2 + 1e-9);
      // The existing <=2px final settlement is not an acceleration sample.
      if (remaining > 2) maxAcceleration = Math.max(maxAcceleration, (nextSpeed - speed) / 8);
      speed = remaining <= 2 ? 0 : nextSpeed;
      top = next;
      if (top === target && time > lastArrival && lagBeforeArrival.length === additions.length)
        landedAt = time;
    }
    return { landedAfter: landedAt! - lastArrival, lagBeforeArrival, maxAcceleration };
  }

  it('catches up a burst that outpaces ordinary easing without snapping', () => {
    const eased = followEditBurst();
    const burst = followEditBurst(64);
    // Ordinary easing carries most of the burst into each later arrival.
    expect(eased.lagBeforeArrival.at(-1)).toBeGreaterThan(900);
    expect(burst.lagBeforeArrival.at(-1)).toBeLessThan(eased.lagBeforeArrival.at(-1)! - 300);
    expect(burst.landedAfter).toBeLessThan(eased.landedAfter - 300);
    // Catch-up speeds up no faster than ordinary easing starts from rest.
    expect(burst.maxAcceleration).toBeLessThanOrEqual(eased.maxAcceleration + 1e-9);
  });

  it.each([194, 241, 243])(
    'keeps grouped and split edits moving after pacing expires with %i px prior lag',
    (lag) => {
      // Ubuntu DIF-06: 621 px arrived together or as 572 + 49. Four frames later
      // the text pacing window closed, with no more growth to restart catch-up.
      const arrivals = [0, 2].map((delay) => {
        const motion = new BottomFollowMotion();
        const elapsed = 16;
        let top = motion.next(0, lag + 0.006 * elapsed ** 2, elapsed, 64, 64);
        const target = top + lag + 621;
        let speed = top / elapsed;
        for (let frame = 0; frame < 60; frame++) {
          const next = motion.next(
            top,
            frame < delay ? target - 49 : target,
            elapsed,
            frame < 4 ? 64 : undefined,
            64
          );
          const nextSpeed = (next - top) / elapsed;
          expect(nextSpeed).toBeGreaterThanOrEqual(0);
          expect(nextSpeed).toBeLessThanOrEqual(2.2 + 1e-9);
          if (target - top > 2)
            expect(nextSpeed - speed).toBeLessThanOrEqual(0.006 * elapsed + 1e-9);
          if (next === target) return (frame + 1) * elapsed;
          speed = nextSpeed;
          top = next;
        }
        throw new Error('Edit burst did not settle');
      });
      expect(arrivals[0]).toBeLessThan(700);
      expect(arrivals[1]).toBe(arrivals[0]);
    }
  );

  it.each([
    [60, 900],
    [150, 242],
    [300, 301],
  ])('keeps ordinary easing for a target change from %i to %i', (initial, target) => {
    const positions = [undefined, 64].map((limit) => {
      const motion = new BottomFollowMotion();
      let top = motion.next(0, initial, 16, undefined, limit);
      return Array.from({ length: 30 }, () => {
        top = motion.next(top, target, 16, undefined, limit);
        return top;
      });
    });
    expect(positions[1]).toEqual(positions[0]);
  });

  it('keeps ordinary easing for a single tall block and for growth it keeps pace with', () => {
    const single = [undefined, 64].map((burstLagPx) => {
      const motion = new BottomFollowMotion();
      const positions = [];
      let top = 0;
      for (let frame = 0; frame < 80; frame += 1) {
        top = motion.next(top, 900, 16, undefined, burstLagPx);
        positions.push(top);
      }
      return positions;
    });
    expect(single[1]).toEqual(single[0]);

    const steady = [undefined, 64].map((burstLagPx) => {
      const motion = new BottomFollowMotion();
      const positions = [];
      let top = 0;
      for (let frame = 0; frame < 80; frame += 1) {
        top = motion.next(top, frame * 12, 16, undefined, burstLagPx);
        positions.push(top);
      }
      return positions;
    });
    expect(steady[1]).toEqual(steady[0]);
  });

  it.each([60, 120])('follows another preview during the last pixels of a glide at %i Hz', (hz) => {
    const motion = new BottomFollowMotion();
    const elapsed = 1000 / hz;
    let top = 0;
    // Each preview adds 140 px. The next arrives about 510 ms later, while
    // the first is still easing through its last 8 px.
    for (let frame = 0; frame < Math.round(510 / elapsed); frame++) {
      top = Math.round(motion.next(top, 140, elapsed, undefined, 64));
    }
    expect(140 - top).toBeGreaterThan(2);
    expect(140 - top).toBeLessThan(12);
    const before = top;
    if (motion.beginPreviewCatchUp(top, 280, 64)) top++;
    expect(top).toBe(before + 1);
    expect(motion.beginPreviewCatchUp(top, 280, 64)).toBe(false);
    let time = 0;
    while (top < 280 && time < 700) {
      const next = Math.round(motion.next(top, 280, elapsed, undefined, 64));
      expect(next).toBeGreaterThanOrEqual(top);
      expect(next - top).toBeLessThanOrEqual(Math.ceil(2.2 * elapsed));
      if (280 - next > 64) expect(next).toBeGreaterThan(top);
      top = next;
      time += elapsed;
    }
    expect(top).toBe(280);
    expect(time).toBeLessThan(700);
  });

  it('leaves idle, small, already lagging and interrupted motion to their owners', () => {
    const motion = new BottomFollowMotion();
    expect(motion.beginPreviewCatchUp(0, 140, 64)).toBe(false);
    let top = motion.next(0, 140, 16);
    expect(motion.beginPreviewCatchUp(top, 280, 64)).toBe(false);
    for (let i = 0; i < 28; i++) top = motion.next(top, 140, 16);
    expect(motion.beginPreviewCatchUp(top, 141, 64)).toBe(false);
    expect(motion.beginPreviewCatchUp(top - 10, 280, 64)).toBe(false);
    motion.reset();
    expect(motion.beginPreviewCatchUp(top, 280, 64)).toBe(false);
  });

  it('leaves burst catch-up when another owner moves the viewport', () => {
    const motion = new BottomFollowMotion();
    let top = 0;
    let target = 300;
    for (let frame = 0; frame < 6; frame += 1) top = motion.next(top, target, 16, undefined, 64);
    target += 500;
    for (let frame = 0; frame < 20; frame += 1) top = motion.next(top, target, 16, undefined, 64);
    const userTop = top + 200;
    const fresh = new BottomFollowMotion();
    expect(motion.next(userTop, target + 200, 16, undefined, 64)).toBe(
      fresh.next(userTop, target + 200, 16)
    );
  });
});

describe('smooth bottom follow', () => {
  it('converges on a moving target and preserves a newer downward user position', () => {
    let top = 100;
    for (let frame = 0; frame < 30; frame += 1) {
      if (frame === 4) top = 350;
      const target = frame < 4 ? 400 : 500;
      const next = getSmoothBottomFollowTop(top, target, 16);
      expect(next).toBeGreaterThanOrEqual(top);
      expect(next).toBeLessThanOrEqual(target);
      if (frame === 0) expect(next).toBeLessThan(200);
      top = next;
    }
    expect(top).toBe(500);
  });

  it('bounds the step after a suspended frame instead of jumping to the target', () => {
    expect(getSmoothBottomFollowTop(0, 1_000, 10_000)).toBeLessThan(700);
    expect(getSmoothBottomFollowTop(999.5, 1_000, 16)).toBe(1_000);
  });

  it('lands on the destination before the follow loop considers it settled', () => {
    expect(getSmoothBottomFollowTop(998.5, 1_000, 16)).toBe(1_000);
  });
});

describe('recoverScrollAnchorDescendant', () => {
  it('preserves the captured ordinal when repeated descendants have matching text', () => {
    const renderItem = document.createElement('div');
    const first = document.createElement('p');
    const second = document.createElement('p');
    first.textContent = 'Repeated paragraph';
    second.textContent = 'Repeated paragraph';
    renderItem.append(first, second);

    expect(
      recoverScrollAnchorDescendant({
        renderItem,
        elementTag: 'P',
        elementOrdinal: 1,
        elementText: 'Repeated paragraph',
      })
    ).toBe(second);
  });
});

describe('getDistanceFromBottom', () => {
  it('returns infinity without a container', () => {
    expect(getDistanceFromBottom(null)).toBe(Number.POSITIVE_INFINITY);
  });

  it('measures remaining scroll distance', () => {
    const container = document.createElement('div');
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 500 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 200 });
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 180,
    });

    expect(getDistanceFromBottom(container)).toBe(120);
  });
});

describe('performScrollToBottom', () => {
  it.each(['before', 'after'] as const)(
    'publishes a rounded pixel when the preview mounts %s the short prose tick',
    (arrival) => {
      const container = document.createElement('div');
      const motion = new BottomFollowMotion();
      let top = 0;
      Object.defineProperty(container, 'scrollTop', {
        get: () => top,
        set: (value: number) => {
          top = Math.round(value);
        },
      });
      const advance = (growth: number, elapsedMs: number) => {
        Object.defineProperty(container, 'scrollHeight', { configurable: true, value: growth });
        return performScrollToBottom({
          container,
          motion,
          elapsedMs,
          now: 0,
          programmaticScrollWindowMs: 200,
          maxLagPx: 64,
          burstLagPx: 64,
        })!.nextScrollTop;
      };
      if (arrival === 'after') {
        // The tool can commit after the spring reads the prose height but before
        // the same frame paints. The last text tick must publish its earned pixel.
        advance(13, 16);
        advance(13, 16.7);
        advance(19, 15.8);
        advance(25, 21);
        advance(46, 18.2);
      } else {
        advance(12, 16);
        advance(19, 17.1);
        advance(26, 16.7);
        advance(46, 19.4);
      }
      const before = top;
      const position = arrival === 'after' ? advance(50, 10) : advance(205, 9.1);
      expect(position - before).toBeLessThan(1);
      expect(top).toBe(before + 1);
    }
  );

  it('scrolls the container and returns updated state', () => {
    const container = document.createElement('div');
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 480 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 180 });
    Object.defineProperty(container, 'scrollTop', { configurable: true, writable: true, value: 0 });

    expect(performScrollToBottom({ container, now: 250, programmaticScrollWindowMs: 200 })).toEqual(
      {
        nextScrollTop: 300,
        nextIgnoreScrollUntil: 450,
      }
    );
    expect(container.scrollTop).toBe(300);
  });

  it('does not rewrite scrollTop when the container is already at the bottom', () => {
    const container = document.createElement('div');
    let scrollTop = 300;
    const writes: number[] = [];
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 480 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 180 });
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
        writes.push(value);
      },
    });

    expect(performScrollToBottom({ container, now: 250, programmaticScrollWindowMs: 200 })).toEqual(
      {
        nextScrollTop: 300,
        nextIgnoreScrollUntil: 450,
      }
    );
    expect(writes).toEqual([]);
  });
});

describe('unreachable bottom', () => {
  function zoomedContainer(reachable: number) {
    const container = document.createElement('div');
    const metrics = { scrollHeight: 463, clientHeight: 269, top: 0, reachable };
    Object.defineProperties(container, {
      scrollHeight: { get: () => metrics.scrollHeight },
      clientHeight: { get: () => metrics.clientHeight },
      scrollTop: {
        get: () => metrics.top,
        set: (value: number) => {
          metrics.top = Math.min(value, metrics.reachable);
        },
      },
    });
    return { container, metrics };
  }

  it('counts the last reachable position as the bottom', () => {
    const { container, metrics } = zoomedContainer(192.96);

    performScrollToBottom({ container, now: 0, programmaticScrollWindowMs: 200 });

    expect(getDistanceFromBottom(container)).toBe(0);
    metrics.top = 150;
    expect(getDistanceFromBottom(container)).toBeCloseTo(42.96);
  });

  it('forgets the shortfall when the geometry changes or the bottom is reached', () => {
    const { container, metrics } = zoomedContainer(192.96);
    performScrollToBottom({ container, now: 0, programmaticScrollWindowMs: 200 });

    metrics.scrollHeight = 500;
    expect(getDistanceFromBottom(container)).toBeCloseTo(38.04);

    metrics.scrollHeight = 463;
    metrics.reachable = 194;
    performScrollToBottom({ container, now: 0, programmaticScrollWindowMs: 200 });
    metrics.top = 192.96;
    expect(getDistanceFromBottom(container)).toBeCloseTo(1.04);
  });
});

describe('resolveAutoScrollOnUserScroll', () => {
  const baseInput = {
    autoScroll: true,
    followModeLocked: false,
    expectedScrollTop: -1,
    ignoreScrollUntil: 0,
    now: 500,
    autoScrollThresholdPx: 60,
  };

  it.each([
    {
      label: 'yields to upward move near expected',
      input: {
        top: 495,
        distanceFromBottom: 5,
        nearBottom: true,
        userScrolledUp: true,
        bottomTargetStable: false,
        followModeLocked: true,
        expectedScrollTop: 496,
        lastObservedScrollTop: 496,
        ignoreScrollUntil: 1000,
      },
      expected: {
        nextAutoScroll: false,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 495,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: true,
      },
    },
    {
      label: 'holds follow on matching expected top',
      input: {
        top: 495,
        distanceFromBottom: 1,
        nearBottom: true,
        userScrolledUp: true,
        bottomTargetStable: false,
        expectedScrollTop: 496,
        lastObservedScrollTop: 480,
        ignoreScrollUntil: 1000,
      },
      expected: {
        nextAutoScroll: null,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 1000,
        nextLastObservedScrollTop: 495,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: false,
      },
    },
    {
      label: 'releases on upward scroll near bottom',
      input: {
        top: 460,
        distanceFromBottom: 40,
        nearBottom: true,
        userScrolledUp: true,
        bottomTargetStable: false,
        lastObservedScrollTop: 495,
      },
      expected: {
        nextAutoScroll: false,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 460,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: true,
      },
    },
    {
      label: 'releases on a one-pixel upward wheel',
      input: {
        top: 494,
        distanceFromBottom: 2,
        nearBottom: true,
        userScrolledUp: true,
        bottomTargetStable: false,
        lastObservedScrollTop: 495,
      },
      expected: {
        nextAutoScroll: false,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 494,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: true,
      },
    },
    {
      label: 'releases on pull-away in scroll window',
      input: {
        top: 200,
        distanceFromBottom: 300,
        nearBottom: false,
        userScrolledUp: true,
        bottomTargetStable: true,
        expectedScrollTop: 500,
        lastObservedScrollTop: 480,
        ignoreScrollUntil: 1000,
      },
      expected: {
        nextAutoScroll: false,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 200,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: true,
      },
    },
    {
      label: 'holds follow on large unprompted shift',
      input: {
        top: 24_000,
        distanceFromBottom: 24_000,
        nearBottom: false,
        userScrolledUp: false,
        bottomTargetStable: true,
        expectedScrollTop: 48_000,
        lastObservedScrollTop: 48_000,
        ignoreScrollUntil: 1000,
      },
      expected: {
        nextAutoScroll: null,
        nextExpectedScrollTop: 48_000,
        nextIgnoreScrollUntil: 1000,
        nextLastObservedScrollTop: 24_000,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: false,
      },
    },
    {
      label: 'holds follow on brief settle undershoot',
      input: {
        top: 57446,
        distanceFromBottom: 69,
        nearBottom: false,
        userScrolledUp: false,
        bottomTargetStable: true,
        expectedScrollTop: 57515,
        lastObservedScrollTop: 57446,
        ignoreScrollUntil: 2000,
        now: 1900,
      },
      expected: {
        nextAutoScroll: null,
        nextExpectedScrollTop: 57515,
        nextIgnoreScrollUntil: 2000,
        nextLastObservedScrollTop: 57446,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: false,
      },
    },
    {
      label: 'holds follow on non-user drift',
      input: {
        top: 460,
        distanceFromBottom: 40,
        nearBottom: true,
        userScrolledUp: false,
        bottomTargetStable: false,
        lastObservedScrollTop: 495,
      },
      expected: {
        nextAutoScroll: true,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 460,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: false,
      },
    },
    {
      label: 'holds follow on stable-bottom drift',
      input: {
        top: 460,
        distanceFromBottom: 40,
        nearBottom: true,
        userScrolledUp: false,
        bottomTargetStable: true,
        lastObservedScrollTop: 495,
      },
      expected: {
        nextAutoScroll: true,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 460,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: false,
      },
    },
    {
      label: 'holds follow on upward layout shift',
      input: {
        top: 800,
        distanceFromBottom: 200,
        nearBottom: false,
        userScrolledUp: false,
        bottomTargetStable: true,
        lastObservedScrollTop: 1000,
      },
      expected: {
        nextAutoScroll: null,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 800,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: false,
      },
    },
    {
      label: 'keeps lock on small stable drift',
      input: {
        top: 460,
        distanceFromBottom: 40,
        nearBottom: true,
        userScrolledUp: false,
        bottomTargetStable: true,
        followModeLocked: true,
        lastObservedScrollTop: 495,
      },
      expected: {
        nextAutoScroll: true,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 460,
        nextFollowModeLocked: true,
        shouldCancelPendingScroll: false,
      },
    },
    {
      label: 'keeps lock on large drift in window',
      input: {
        top: 57446,
        distanceFromBottom: 69,
        nearBottom: false,
        userScrolledUp: false,
        bottomTargetStable: true,
        followModeLocked: true,
        expectedScrollTop: 57515,
        lastObservedScrollTop: 57483,
        ignoreScrollUntil: 2000,
        now: 1900,
      },
      expected: {
        nextAutoScroll: null,
        nextExpectedScrollTop: 57515,
        nextIgnoreScrollUntil: 2000,
        nextLastObservedScrollTop: 57446,
        nextFollowModeLocked: true,
        shouldCancelPendingScroll: false,
      },
    },
    {
      label: 'unlocks on intentional pull-away',
      input: {
        top: 380,
        distanceFromBottom: 120,
        nearBottom: false,
        userScrolledUp: true,
        bottomTargetStable: true,
        followModeLocked: true,
        lastObservedScrollTop: 495,
      },
      expected: {
        nextAutoScroll: false,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 380,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: true,
      },
    },
    {
      label: 'holds follow on tiny near-bottom drift',
      input: {
        top: 494,
        distanceFromBottom: 2,
        nearBottom: true,
        userScrolledUp: false,
        bottomTargetStable: false,
        lastObservedScrollTop: 495,
      },
      expected: {
        nextAutoScroll: true,
        nextExpectedScrollTop: -1,
        nextIgnoreScrollUntil: 0,
        nextLastObservedScrollTop: 494,
        nextFollowModeLocked: false,
        shouldCancelPendingScroll: false,
      },
    },
  ])('$label', ({ input, expected }) => {
    expect(resolveAutoScrollOnUserScroll({ ...baseInput, ...input })).toEqual(expected);
  });
});

describe('expansion scroll anchors', () => {
  it('captures and restores anchor-relative scroll position', () => {
    const container = document.createElement('div');
    const anchor = document.createElement('button');
    container.appendChild(anchor);
    document.body.appendChild(container);

    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 200,
    });
    container.getBoundingClientRect = () => new DOMRect(0, 100, 0, 400);
    anchor.getBoundingClientRect = () => new DOMRect(0, 150, 0, 20);

    const captured = captureExpansionScrollAnchor({
      anchor,
      container,
      now: 10,
      windowMs: 250,
    });

    anchor.getBoundingClientRect = () => new DOMRect(0, 170, 0, 20);

    expect(
      restoreExpansionScrollAnchor({
        anchor: captured,
        container,
        now: 20,
        programmaticScrollWindowMs: 200,
      })
    ).toEqual({
      nextScrollTop: 220,
      nextIgnoreScrollUntil: 220,
    });
    expect(container.scrollTop).toBe(220);

    container.remove();
  });

  it('ignores expired and disconnected anchors', () => {
    const container = document.createElement('div');
    const anchor = document.createElement('button');
    document.body.append(container, anchor);
    const captured = { element: anchor, top: 10, expiresAt: 20 };

    expect(
      restoreExpansionScrollAnchor({
        anchor: captured,
        container,
        now: 21,
        programmaticScrollWindowMs: 200,
      })
    ).toBeNull();

    anchor.remove();
    expect(
      restoreExpansionScrollAnchor({
        anchor: { ...captured, expiresAt: 100 },
        container,
        now: 30,
        programmaticScrollWindowMs: 200,
      })
    ).toBeNull();
    container.remove();
  });

  it('clamps a restored anchor to the top scroll boundary', () => {
    const container = document.createElement('div');
    const anchor = document.createElement('button');
    container.append(anchor);
    document.body.append(container);
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 5,
    });
    container.getBoundingClientRect = () => new DOMRect(0, 100, 100, 100);
    anchor.getBoundingClientRect = () => new DOMRect(0, 105, 100, 20);

    expect(
      restoreExpansionScrollAnchor({
        anchor: { element: anchor, top: 30, expiresAt: 100 },
        container,
        now: 20,
        programmaticScrollWindowMs: 200,
      })
    ).toEqual({ nextScrollTop: 0, nextIgnoreScrollUntil: 220 });
    expect(container.scrollTop).toBe(0);
    container.remove();
  });

  it('does not write scrollTop for a subpixel anchor drift', () => {
    const container = document.createElement('div');
    const anchor = document.createElement('button');
    container.append(anchor);
    document.body.append(container);
    let scrollTop = 200;
    const writes: number[] = [];
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
        writes.push(value);
      },
    });
    container.getBoundingClientRect = () => new DOMRect(0, 100, 100, 100);
    anchor.getBoundingClientRect = () => new DOMRect(0, 150.5, 100, 20);

    expect(
      restoreExpansionScrollAnchor({
        anchor: { element: anchor, top: 50, expiresAt: 100 },
        container,
        now: 20,
        programmaticScrollWindowMs: 200,
      })
    ).toEqual({ nextScrollTop: 200.5, nextIgnoreScrollUntil: 220 });
    expect(writes).toEqual([]);
    expect(container.scrollTop).toBe(200);
    container.remove();
  });
});
