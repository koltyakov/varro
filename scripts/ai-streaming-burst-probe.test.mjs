import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeBurstProbe } from './ai-streaming-burst-probe.mjs';

const frame = (at, top, markerTop = 300 - top, signature = 'unchanged') => ({
  at,
  top,
  height: 1500,
  client: 800,
  hidden: false,
  mounted: 10,
  textLength: 100,
  markers: [{ id: 1, top: markerTop, signature, painted: true }],
});
const analyze = (frames) =>
  analyzeBurstProbe({
    startedAt: 0,
    stoppedAt: 200,
    frames,
    events: [],
    commits: [],
    longtasks: [],
    longtasksSupported: true,
    droppedSamples: 0,
  });

test('burst probe identifies the same painted block moving backward', () => {
  const result = analyze([frame(0, 100, 200), frame(16, 80, 220)]);
  assert.equal(result.reversals.length, 1);
  assert.equal(result.reversals[0].delta, -20);
});

test('a preview can displace a painted paragraph independently of the scroll coordinate', () => {
  const result = analyze([frame(0, 100, 200), frame(8, 104, 241), frame(16, 118, 182)]);
  assert.equal(result.reversals[0].marker.dy, 41);
  assert.equal(result.excessiveSpeed[0].marker.dy, -59);
  assert.equal(analyze([frame(0, 100, 200), frame(8, 100, 235)]).reversals.length, 1);
});

test('the paragraph must remain painted in the same message and viewport', () => {
  const first = frame(0, 100, 200);
  const next = frame(8, 101, 235);
  for (const change of [{ client: 650 }, { hidden: true }, { width: 500 }]) {
    assert.equal(analyze([first, { ...next, ...change }]).reversals.length, 0);
  }
  next.markers[0].painted = false;
  assert.equal(analyze([first, next]).reversals.length, 0);
  next.markers[0].painted = true;
  next.markers[0].messageID = 'replacement';
  assert.equal(analyze([first, next]).reversals.length, 0);
});

test('height compensation with a stationary marker is not a visible jump', () => {
  const result = analyze([frame(0, 100, 200), frame(16, 1100, 200)]);
  assert.equal(result.reversals.length, 0);
  assert.equal(result.excessiveSpeed.length, 0);
  assert.equal(result.coordinateOnly.length, 1);
});

test('paragraphs moving up at different speeds accumulate visible spacing drift', () => {
  const frames = Array.from({ length: 10 }, (_, i) => {
    const sample = frame(i * 16, 5 * i);
    sample.markers.push({ ...sample.markers[0], id: 2, top: 400 - 4 * i });
    return sample;
  });
  assert.equal(analyze(frames).reversals.length, 0);
  assert.equal(analyze(frames).maxSpacingDrift, 9);
  frames[4].markers[1].painted = false;
  assert.equal(analyze(frames).maxSpacingDrift, 4);
  for (const sample of frames) sample.markers[1].messageID = 'another';
  assert.equal(analyze(frames).sharedPairs, 0);
});

test('burst probe distinguishes fast visible following from integer rounding', () => {
  assert.equal(analyze([frame(0, 0), frame(16, 50)]).excessiveSpeed.length, 1);
  assert.equal(analyze([frame(0, 0), frame(16, 36)]).excessiveSpeed.length, 0);
});

test('changed text is not reused as a stable painted reference', () => {
  const result = analyze([frame(0, 100, 200), frame(16, 80, 220, 'changed')]);
  assert.equal(result.reversals.length, 0);
});

test('sustained speed windows retain an excessive movement', () => {
  const result = analyze(Array.from({ length: 9 }, (_, i) => frame(i * 16, i * 48)));
  assert.equal(result.maxSustainedSpeedPxPerSecond, 3000);
  assert.ok(result.excessiveSpeed.length > 0);
});

test('burst probe reports abrupt catch-up entry even below the speed ceiling', () => {
  const result = analyze([frame(0, 0), frame(16, 0), frame(32, 32)]);
  assert.equal(result.excessiveSpeed.length, 0);
  assert.equal(result.abruptStarts.length, 1);
  assert.equal(result.abruptStarts[0].toPxPerSecond, 2000);
});

test('a tray collapsing above moving text does not look like a pause and restart', () => {
  const result = analyze([frame(0, 100, 200), frame(16, 87, 168), frame(32, 119, 136)]);
  assert.equal(result.reversals.length, 0);
  assert.equal(result.abruptStarts.length, 0);
});

test('gradual acceleration and stationary-marker compensation are not abrupt entries', () => {
  let top = 0;
  const frames = Array.from({ length: 25 }, (_, index) => {
    if (index > 0) top += Math.min(2.2, index * 0.006 * 16) * 16;
    return frame(index * 16, top);
  });
  assert.equal(analyze(frames).abruptStarts.length, 0);
  assert.equal(analyze([frame(0, 0), frame(16, 1000, 300)]).abruptStarts.length, 0);
});
