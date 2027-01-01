// DIF-06 D1 uses the same 1 px arrival tolerance, 64 px progress bound and
// rounded, strictly sub-700 ms deadline as e2e/tests/scroll-burst-follow.spec.ts.
const SETTLE_MS = 700;

/**
 * @param {{frames: Array<{t: number, st: number, g: number, none?: boolean, finalUpdateRendered?: boolean}>,
 *   events: Array<{t: number, k: string, et?: string}>, dropped?: number}} probe
 */
export function scoreBurstFollow({ frames, events, dropped = 0 }) {
  const updates = events.filter((event) => event.k === 'server' && event.et === 'tool');
  const first = updates[0]?.t ?? Infinity;
  const last = updates.at(-1)?.t ?? Infinity;
  const dense = updates.some((event, i) => i >= 9 && event.t - updates[i - 9].t <= 1_000);
  const samples = frames.filter((frame) => frame.t >= first);
  const live = samples.filter((frame) => !frame.none);

  // Event boundaries can fall between the same two paints. A missing sample
  // is not a visit to the bottom. These windows never decide the verdict.
  const peakGaps = updates.map(() => null);
  const sampleCounts = updates.map(() => 0);
  let index = 0;
  for (const frame of live) {
    if (frame.t >= last + 1_500) break;
    while (index + 1 < updates.length && updates[index + 1].t <= frame.t) index++;
    peakGaps[index] = Math.max(peakGaps[index] ?? frame.g, frame.g);
    sampleCounts[index]++;
  }

  const stalls = [];
  const reversals = [];
  const reopened = [];
  let arrival;
  for (const [i, frame] of live.entries()) {
    const previous = live[i - 1];
    if (arrival) {
      if (frame.g > 1 && previous.g <= 1) reopened.push(frame.t);
      continue;
    }
    if (previous) {
      if (frame.g > 64 && frame.st <= previous.st) stalls.push(frame.t);
      if (frame.st < previous.st - 1) reversals.push(frame.t);
    }
    // Delivery can precede the final preview by several paints. Keep the
    // deadline at delivery, but don't mistake the old bottom for arrival.
    if (frame.t > last && frame.finalUpdateRendered !== false && frame.g <= 1) arrival = frame;
  }
  const settleAfterLastUpdateMs = arrival ? Math.round((arrival.t - last) * 10) / 10 : null;
  const incomplete =
    !dense ||
    dropped > 0 ||
    samples.length !== live.length ||
    !live.length ||
    live[0].t > last ||
    live.at(-1).t < last + SETTLE_MS;
  const failed =
    !arrival ||
    Math.round(arrival.t - last) >= SETTLE_MS ||
    stalls.length > 0 ||
    reversals.length > 0 ||
    reopened.length > 0;
  return {
    status: incomplete ? 'blocked' : failed ? 'fail' : 'pass',
    detail: {
      dense,
      dropped,
      sampleCounts,
      peakGaps,
      stalls,
      reversals,
      reopened,
      settleAfterLastUpdateMs,
      finalGap: live.at(-1)?.g ?? null,
    },
  };
}
