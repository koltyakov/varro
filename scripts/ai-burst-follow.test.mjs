import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreBurstFollow } from './ai-burst-follow.mjs';

// Reduced Ubuntu D1 samples: times relative to the final tool update,
// scrollTop and bottom gap. Keep the same frames when regrouping updates.
const times = [
  -831.9, -759.2, -687.5, -621.4, -549.2, -476.7, -377.1, -335.2, -268.1, -202.2, -162.7, -130.1,
  -88.5, -50.1, 0,
];
const events = times.map((t) => ({ t, k: 'server', et: 'tool' }));
const frames = [
  [-829.1, 22307, 13],
  [-710.7, 22324, 215],
  [-560.8, 22455, 417],
  [-293.8, 22959, 377],
  [-174.7, 23215, 166],
  [-155.5, 23257, 696],
  [-122.4, 23327, 626],
  [-105.7, 23364, 638],
  [-86.1, 23407, 546],
  [-69.5, 23444, 509],
  [-53.2, 23480, 473],
  [-36.5, 23516, 437],
  [-22.3, 23548, 454],
  [46.9, 23689, 264],
  [112.6, 23834, 119],
  [194.3, 23953, 0],
  [2121.7, 23953, 0],
].map(([t, st, g]) => ({ t, st, g }));

test('D1 regrouping changes peak diagnostics but not progress or arrival', () => {
  const joined = structuredClone(events);
  for (const i of [10, 12]) joined[i].t = joined[i + 1].t;
  const split = scoreBurstFollow({ frames, events });
  const grouped = scoreBurstFollow({ frames, events: joined });
  assert.deepEqual(split.detail.peakGaps.slice(-5), [696, 638, 546, 454, 264]);
  assert.deepEqual(grouped.detail.peakGaps.slice(-5), [null, 638, null, 454, 264]);
  assert.deepEqual(grouped.detail.sampleCounts.slice(-5), [0, 5, 0, 2, 3]);
  for (const result of [split, grouped]) {
    assert.equal(result.status, 'pass');
    assert.equal(result.detail.settleAfterLastUpdateMs, 194.3);
  }
});

for (const [near, arrival] of [
  [703.7, 901.4],
  [704.7, 920.5],
]) {
  test(`D1 rejects the ${arrival} ms Ubuntu finish despite eventual zero gap`, () => {
    const result = scoreBurstFollow({
      events,
      frames: [
        { t: -730, st: 22203, g: 203 },
        { t: -138, st: 23134, g: 756 },
        { t: near, st: 23832, g: 9 },
        { t: arrival, st: 23841, g: 0 },
        { t: 2100, st: 23841, g: 0 },
      ],
    });
    assert.equal(result.status, 'fail');
    assert.equal(result.detail.settleAfterLastUpdateMs, arrival);
    assert.equal(result.detail.finalGap, 0);
    assert.deepEqual(result.detail.stalls, []);
  });
}

test('D1 rejects a stall, a reversal near bottom, and loss of settlement', () => {
  for (const [key, frame] of [
    ['stalls', { t: 120, st: 23834, g: 119 }],
    ['reversals', { t: 120, st: 23830, g: 60 }],
    ['reopened', { t: 240, st: 23953, g: 12 }],
  ]) {
    const result = scoreBurstFollow({
      events,
      frames: [...frames, frame].toSorted((a, b) => a.t - b.t),
    });
    assert.equal(result.status, 'fail');
    assert.deepEqual(result.detail[key], [frame.t]);
  }
});

test('D1 waits for the final rendered preview but charges its delay to the deadline', () => {
  for (const t of [450, 700]) {
    const result = scoreBurstFollow({
      events,
      frames: [
        { t: -100, st: 400, g: 0 },
        { t: 10, st: 400, g: 0, finalUpdateRendered: false },
        { t: 40, st: 401, g: 139, finalUpdateRendered: true },
        { t, st: 540, g: 0, finalUpdateRendered: true },
        { t: 900, st: 540, g: 0, finalUpdateRendered: true },
      ],
    });
    assert.equal(result.status, t === 450 ? 'pass' : 'fail');
    assert.equal(result.detail.settleAfterLastUpdateMs, t);
  }
});

test('D1 requires arrival strictly before 700 ms and enough evidence to judge it', () => {
  const pending = frames.slice(0, -2);
  for (const [t, status] of [
    [699, 'pass'],
    [700, 'fail'],
  ]) {
    const tail = [{ t, st: 23952, g: 1 }, frames.at(-1)];
    assert.equal(scoreBurstFollow({ events, frames: [...pending, ...tail] }).status, status);
  }
  assert.equal(
    scoreBurstFollow({ events, frames: [...pending, { t: 800, st: 23951, g: 2 }] }).status,
    'fail'
  );
  assert.equal(scoreBurstFollow({ events, frames: frames.slice(0, -1) }).status, 'blocked');
  assert.equal(scoreBurstFollow({ events, frames, dropped: 1 }).status, 'blocked');
  assert.equal(scoreBurstFollow({ events: events.slice(-9), frames }).status, 'blocked');
});
