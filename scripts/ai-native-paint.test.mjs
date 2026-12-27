import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import {
  brightPixels,
  firstAppliedPage,
  glyphContinuity,
  markerPaintEligibility,
  topTargeting,
  verdict,
  summarizeTrace,
  wheelStepTiles,
} from './ai-native-paint-oracles.mjs';
import { nativePaintFixture, nativeWheelFixture } from './ai-native-paint-fixture.mjs';
import { createStreamingServer } from './ai-streaming-server.mjs';
import { createBootstrapProxy } from './ai-streaming.mjs';
import {
  analyzeNativePaint,
  analyzeWheelPaint,
  analyzeReaderPaint,
  frameCoverage,
  paginationAnchor,
} from './ai-native-paint-analysis.mjs';
import { startPaintTrace, PAINT_TRACE_CATEGORIES } from './ai-native-paint-trace.mjs';

function image() {
  const data = new Uint8Array(40 * 40 * 3).fill(20);
  for (let y = 10; y < 20; y++)
    for (let x = 10; x < 20; x++) {
      if ((x + y) % 3 === 0) data.fill(200, (y * 40 + x) * 3, (y * 40 + x) * 3 + 3);
    }
  return { data, width: 40, height: 40 };
}
test('native pixel oracle rejects blank bodies and absent retained glyphs', () => {
  const good = image(),
    rect = { x: 10, y: 10, width: 10, height: 10 };
  const reference = brightPixels(good, rect);
  assert.ok(reference.length > 30);
  assert.equal(glyphContinuity(good, rect, reference), 1);
  const blank = { ...good, data: new Uint8Array(good.data.length).fill(20) };
  assert.equal(brightPixels(blank, rect).length, 0);
  assert.equal(glyphContinuity(blank, rect, reference), 0);
  assert.throws(() => brightPixels(good, { ...rect, x: -1 }), /outside/);
});
test('later success or incomplete evidence cannot clear a prior paint failure', () => {
  const failures = [{ frame: 'first-blank.png' }];
  assert.equal(verdict(failures, false), 'FAIL');
  assert.equal(verdict(failures, true), 'FAIL');
  assert.equal(verdict([], false), 'BLOCKED');
  assert.equal(verdict([], true), 'PASS');
  assert.equal(failures.length, 1);
});
/** A dark frame with painted paragraphs at y=120 and y=300, and its blank twin. */
function paragraphFrames() {
  const width = 200,
    height = 350;
  const good = { width, height, data: new Uint8Array(width * height * 3).fill(20) };
  for (const top of [120, 300]) {
    for (let y = top; y < top + 10; y++)
      for (let x = 20; x < 120; x++) {
        if ((x + y) % 3 === 0) good.data.fill(200, (y * width + x) * 3, (y * width + x) * 3 + 3);
      }
  }
  const blank = { ...good, data: new Uint8Array(good.data.length).fill(20) };
  return { width, height, good, blank };
}
test('frame analysis retains early blanks and missing glyphs after later correct paints', async () => {
  const { width, height, good, blank } = paragraphFrames();
  const samples = Array.from({ length: 12 }, (_, i) => ({
    epoch: i * 100,
    label: 'first-top',
    top: i < 5 ? 10000 : 9000,
    viewport: { x: 0, y: 0, width, height },
    stickyOccluders: [],
    markers: [
      {
        node: i < 3 ? 1 : 2,
        row: 'retained',
        text: 'painted marker',
        rect: { x: 20, y: 120, width: 100, height: 10 },
        styles: [{ opacity: '1', visibility: 'visible', display: 'block' }],
      },
    ],
  }));
  const frames = samples.slice(0, -1).map((_, i) => ({
    file: String(i),
    metadata: { timestamp: (i * 100 + 50) / 1000, deviceWidth: width, deviceHeight: height },
  }));
  const result = await analyzeNativePaint(
    frames,
    samples,
    { x: 0, y: 0 },
    async (file) =>
      file === '0' || file === '4'
        ? { ...good, data: new Uint8Array(good.data.length).fill(240) }
        : file === '3'
          ? blank
          : good,
    250,
    { decode: async (value) => value, firstMoveEpoch: 250 }
  );
  assert.equal(result.cold.verdict, 'FAIL');
  assert.equal(result.retained.verdict, 'FAIL');
  assert.deepEqual(
    result.cold.failures.map((f) => f.file),
    ['3', '4']
  );
  assert.deepEqual(
    result.retained.failures.map((f) => f.file),
    ['3', '4']
  );
  assert.equal(result.retained.references[0][1].file, '1');
  assert.ok(result.inspected.at(-1).markers[0].score > 0.9);
  assert.equal(result.retained.nodeChanges.length, 1);
  assert.equal(result.retained.nodeChanges[0].from, 1);
  assert.equal(result.retained.nodeChanges[0].to, 2);
});
test('retained text verdict needs post-prepend comparisons; earlier mismatches stay diagnostic', async () => {
  const { width, height, good, blank } = paragraphFrames();
  const samples = Array.from({ length: 12 }, (_, i) => ({
    epoch: i * 100,
    label: 'first-top',
    top: 1000,
    viewport: { x: 0, y: 0, width, height },
    stickyOccluders: [],
    markers: [
      {
        node: 1,
        row: 'retained',
        text: 'painted marker',
        rect: { x: 20, y: 120, width: 100, height: 10 },
        styles: [{ opacity: '1', visibility: 'visible', display: 'block' }],
      },
    ],
  }));
  const frames = samples.slice(0, -1).map((_, i) => ({
    file: String(i),
    metadata: { timestamp: (i * 100 + 50) / 1000, deviceWidth: width, deviceHeight: height },
  }));
  const analyze = (prependEpoch, blanks) =>
    analyzeNativePaint(
      frames,
      samples,
      { x: 0, y: 0 },
      async (file) => (blanks.includes(file) ? blank : good),
      prependEpoch,
      { decode: async (value) => value, firstMoveEpoch: 250, referenceDeadline: 250 }
    );

  // No verified prepend coverage: pre-prepend mismatches cannot decide the verdict.
  const uncovered = await analyze(Infinity, ['3', '4']);
  assert.equal(uncovered.cold.verdict, 'FAIL');
  assert.deepEqual(
    uncovered.cold.failures.map((f) => f.file),
    ['3', '4']
  );
  assert.equal(uncovered.retained.prependChecks, 0);
  assert.equal(uncovered.retained.verdict, 'BLOCKED');
  assert.deepEqual(uncovered.retained.failures, []);
  assert.deepEqual(
    uncovered.retained.prePrependMismatches.map((f) => f.file),
    ['3', '4']
  );
  assert.ok(uncovered.retained.prePrependMismatches.every((f) => !f.afterPrepend));

  // Verified post-prepend retention passes; the earlier diagnostics are kept.
  const retained = await analyze(650, ['3', '4']);
  assert.equal(retained.cold.verdict, 'FAIL');
  assert.ok(retained.retained.prependChecks > 2);
  assert.equal(retained.retained.verdict, 'PASS');
  assert.deepEqual(
    retained.retained.prePrependMismatches.map((f) => f.file),
    ['3', '4']
  );

  // A post-prepend miss still fails, flagged when its reference already mismatched.
  const lost = await analyze(650, ['3', '4', '8']);
  assert.equal(lost.retained.verdict, 'FAIL');
  assert.deepEqual(
    lost.retained.failures.map((f) => [f.file, f.afterPrepend, f.referenceMismatchedBeforePrepend]),
    [['8', true, true]]
  );
});
test('a narrow fragment cannot seed a text mask but still fails after prepend', async () => {
  const { width, height, good } = paragraphFrames();
  const fragment = structuredClone(good);
  for (let y = 120; y < 130; y++) {
    fragment.data.fill(20, (y * width + 20) * 3, (y * width + 100) * 3);
  }
  const rect = { x: 20, y: 120, width: 100, height: 10 };
  assert.ok(brightPixels(fragment, rect).length > 35);
  const samples = [0, 100, 200, 300, 400, 500].map((epoch) => ({
    epoch,
    label: 'first-top',
    top: 190,
    viewport: { x: 0, y: 0, width, height },
    stickyOccluders: [],
    markers: [{ node: 1, row: 'row', text: 'visible paragraph', rect, styles: [] }],
  }));
  const frames = samples.slice(1).map(({ epoch }) => ({
    file: String(epoch),
    metadata: { timestamp: (epoch - 50) / 1000, deviceWidth: width, deviceHeight: height },
  }));
  const { retained } = await analyzeNativePaint(
    frames,
    samples,
    { x: 0, y: 0 },
    async (file) => (file === '100' || file === '400' ? fragment : good),
    200,
    { decode: async (value) => value, firstMoveEpoch: 200 }
  );
  assert.equal(retained.references[0][1].file, '200');
  assert.equal(retained.prependChecks, 3);
  assert.deepEqual(
    retained.failures.map((failure) => failure.file),
    ['400']
  );
});

test('several retained markers in one compositor frame do not establish continuity', async () => {
  const width = 600;
  const height = 700;
  const good = { width, height, data: new Uint8Array(width * height * 3).fill(20) };
  const markers = [120, 160, 200].map((top, index) => {
    for (let y = top; y < top + 10; y++) {
      for (let x = 20; x < 120; x++) {
        if ((x + y) % 3 === 0) good.data.fill(200, (y * width + x) * 3, (y * width + x) * 3 + 3);
      }
    }
    return {
      node: index + 1,
      row: `row-${index}`,
      text: `Marker ${index}`,
      rect: { x: 20, y: top, width: 100, height: 10 },
      styles: [{ opacity: '1', visibility: 'visible', display: 'block' }],
    };
  });
  const samples = [0, 100, 200, 300].map((epoch) => ({
    epoch,
    label: 'first-top',
    top: 1000,
    viewport: { x: 0, y: 0, width, height },
    stickyOccluders: [],
    markers,
  }));
  const frames = [50, 250].map((epoch) => ({
    file: String(epoch),
    metadata: { timestamp: epoch / 1000, deviceWidth: width, deviceHeight: height },
  }));
  const result = await analyzeNativePaint(frames, samples, { x: 0, y: 0 }, async () => good, 200, {
    decode: async (value) => value,
    referenceDeadline: 100,
  });
  assert.equal(result.retained.references.length, 3);
  assert.equal(result.retained.prependMarkers, 3);
  assert.equal(result.retained.prependChecks, 1);
  assert.equal(result.retained.checkedFrames, 1);
  assert.equal(result.retained.verdict, 'BLOCKED');
});

test('a late held compositor frame is registered to the old layout without masking glyph loss', async () => {
  const width = 240;
  const height = 350;
  const viewport = { x: 0, y: 0, width, height };
  const markers = [160, 190].map((y, index) => ({
    node: index + 1,
    row: `retained-${index}`,
    text: `Painted paragraph ${index}`,
    rect: { x: 20, y, width: 90, height: 10 },
    styles: [{ opacity: '1', visibility: 'visible', display: 'block' }],
  }));
  const moved = markers.map((marker) => ({
    ...marker,
    rect: { ...marker.rect, y: marker.rect.y + 70 },
  }));
  const paint = (paragraphs) => {
    const data = new Uint8Array(width * height * 3).fill(20);
    for (const { rect } of paragraphs)
      for (let dy = 0; dy < rect.height; dy++)
        for (let dx = 0; dx < rect.width; dx++)
          if ((dx + dy) % 3 === 0) {
            const offset = ((rect.y + dy) * width + rect.x + dx) * 3;
            data.fill(200, offset, offset + 3);
          }
    return { data, width, height };
  };
  const samples = [0, 6, 12, 20, 28, 36, 44, 52, 60].map((epoch) => ({
    epoch,
    label: 'first-top',
    top: 0,
    held: true,
    firstLoadedMessageId: epoch < 20 ? 'current' : 'older',
    viewport,
    stickyOccluders: [],
    markers: epoch < 20 ? markers : moved,
  }));
  const oldImage = paint(markers);
  const newImage = paint(moved);
  const missingGlyph = paint(moved.slice(1));
  const analyze = (images) =>
    analyzeNativePaint(
      Object.keys(images).map((file) => ({
        file,
        metadata: { timestamp: Number(file) / 1000, deviceWidth: width, deviceHeight: height },
      })),
      samples,
      { x: 0, y: 0 },
      async (file) => images[file],
      20,
      { decode: async (value) => value, firstMoveEpoch: 15, referenceDeadline: 12 }
    );
  const images = { 4: oldImage, 24: oldImage, 32: newImage, 40: newImage, 48: newImage };
  const matched = await analyze(images);
  assert.equal(matched.retained.verdict, 'PASS');
  assert.equal(matched.retained.prependChecks, 3);
  assert.equal(matched.retained.prependMarkers, 6);
  assert.equal(matched.inspected.find(({ file }) => file === '24').layout, 'pre-prepend');
  assert.deepEqual(
    matched.retained.oldLayoutFrames.map(({ file }) => file),
    ['24']
  );

  // An exact old frame cannot advance coverage, and absence at both layouts cannot pass.
  assert.equal(
    (await analyze({ 4: oldImage, 24: oldImage, 32: newImage, 40: newImage })).retained.verdict,
    'BLOCKED'
  );
  const lost = await analyze({ ...images, 24: paint([]), 40: missingGlyph });
  assert.equal(lost.retained.verdict, 'FAIL');
  assert.deepEqual(
    lost.retained.failures.map(({ file }) => file),
    ['24', '24', '40']
  );
  const reverted = await analyze({ ...images, 48: oldImage });
  assert.equal(reverted.retained.verdict, 'FAIL');
  assert.deepEqual(
    reverted.retained.oldLayoutFrames.map(({ file }) => file),
    ['24']
  );
  assert.deepEqual(
    reverted.retained.failures.map(({ file }) => file),
    ['48', '48']
  );
});

test('text eligibility uses the actual opaque sticky footprint, not hit testing or a fixed inset', () => {
  const marker = {
    rect: { x: 20, y: 120, width: 100, height: 16 },
    styles: [{ opacity: '1', visibility: 'visible', display: 'block' }],
    hits: [{ containsParagraph: true }],
  };
  const sample = {
    viewport: { x: 0, y: 0, width: 600, height: 700 },
    stickyOccluders: [
      { x: 14, y: 51, width: 458, height: 76 },
      { x: 14, y: 127, width: 458, height: 8 },
    ],
  };
  assert.equal(markerPaintEligibility(marker, sample), 'sticky-occluded');
  assert.equal(
    markerPaintEligibility({ ...marker, rect: { ...marker.rect, y: 138 } }, sample),
    null
  );
  assert.equal(markerPaintEligibility(marker, { ...sample, stickyOccluders: [] }), null);
  assert.equal(
    markerPaintEligibility(marker, { viewport: sample.viewport }),
    'unknown-sticky-coverage'
  );
  assert.equal(
    markerPaintEligibility({ ...marker, rect: { ...marker.rect, y: 1 } }, sample),
    'clipped'
  );
  assert.equal(
    markerPaintEligibility(
      { ...marker, styles: [{ opacity: '0', visibility: 'visible', display: 'block' }] },
      { ...sample, stickyOccluders: [] }
    ),
    'hidden'
  );
});
test('either sticky-covered bracket excludes a marker from references and failures', async () => {
  const width = 200;
  const height = 350;
  const rect = { x: 20, y: 120, width: 100, height: 10 };
  const good = { width, height, data: new Uint8Array(width * height * 3).fill(20) };
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      if ((x + y) % 3 === 0) good.data.fill(200, (y * width + x) * 3, (y * width + x) * 3 + 3);
    }
  }
  const blank = { ...good, data: new Uint8Array(good.data.length).fill(20) };
  const marker = {
    node: 1,
    row: 'covered',
    text: 'retained marker',
    rect,
    styles: [{ opacity: '1', visibility: 'visible', display: 'block' }],
    // pointer-events:none chrome does not show up in elementFromPoint.
    hits: [{ containsParagraph: true }],
  };
  for (const coveredBracket of [0, 1]) {
    const samples = Array.from({ length: 6 }, (_, index) => ({
      epoch: index * 100,
      label: 'first-top',
      top: 1000,
      viewport: { x: 0, y: 0, width, height },
      stickyOccluders: index % 2 === coveredBracket ? [rect] : [],
      markers: [marker],
    }));
    const frames = [0, 2, 4].map((index) => ({
      file: String(index),
      metadata: { timestamp: (index * 100 + 50) / 1000, deviceWidth: width, deviceHeight: height },
    }));
    const analyze = (evidence) =>
      analyzeNativePaint(frames, evidence, { x: 0, y: 0 }, async () => good, 250, {
        decode: async (value) => value,
      });
    const covered = await analyze(samples);
    assert.deepEqual(covered.retained.references, []);
    assert.equal(covered.retained.checkedFrames, 0);
    assert.deepEqual(covered.retained.failures, []);
    assert.equal(covered.retained.excludedMarkers.length, frames.length);
    assert.ok(covered.retained.excludedMarkers.every(({ reason }) => reason === 'sticky-occluded'));

    // Seed a real reference, then cover either side of a blank frame. Neither
    // the missing glyphs nor the later recovery can be counted while covered.
    samples[0].stickyOccluders = [];
    samples[1].stickyOccluders = [];
    const retained = await analyzeNativePaint(
      frames,
      samples,
      { x: 0, y: 0 },
      async (file) => (file === '0' ? good : blank),
      250,
      { decode: async (value) => value }
    );
    assert.equal(retained.retained.references.length, 1);
    assert.equal(retained.retained.checkedFrames, 0);
    assert.deepEqual(retained.retained.failures, []);
    assert.equal(retained.retained.excludedMarkers.length, frames.length - 1);
  }
});
test('the first placed row from a completed older page marks prepend with the banner still present', () => {
  const pages = [
    { before: 'page1', cursor: 'page2', finished: 5, status: 200, messageIds: ['older'] },
    { before: 'page2', cursor: null, finished: 40, status: 200, messageIds: ['oldest'] },
  ];
  const sample = (epoch, firstLoadedMessageId, visible = firstLoadedMessageId) => ({
    epoch,
    banner: true,
    firstLoadedMessageId,
    rows: [{ id: visible, width: 100, height: 24 }],
  });
  const initial = sample(10, 'current');
  const samples = [
    sample(15, 'current', 'older'),
    sample(22, 'current', 'unrelated'),
    sample(30, 'older', 'current'),
    sample(60, 'oldest'),
  ];
  assert.equal(firstAppliedPage(samples.slice(0, 2), pages, initial), null);
  assert.deepEqual(firstAppliedPage(samples, pages, initial), {
    epoch: 30,
    referenceDeadline: 22,
    finished: 5,
    before: 'page1',
    row: 'older',
    prefetched: true,
  });
  // If the first page was already applied when recording began, remounting it is not prepend.
  assert.deepEqual(firstAppliedPage(samples, pages, sample(30, 'older')), {
    epoch: 60,
    referenceDeadline: 30,
    finished: 40,
    before: 'page2',
    row: 'oldest',
    prefetched: false,
  });
});
test('loaded-window top and compensated prepend do not mean complete-history top', () => {
  const action = { name: 'first-top', held: true, before: { top: 10000 }, finished: 300 };
  const samples = [
    { label: 'first-top', top: 0, viewport: { y: 37 }, rows: [] },
    { label: 'first-top', top: 4704, viewport: { y: 37 }, rows: [{ id: 'first', y: -4667 }] },
  ];
  const pages = [{ before: 'opaque', finished: 200, status: 200, cursor: null }];
  const first = topTargeting(action, samples, pages, 'first');
  assert.equal(first.reachedLoadedTop, true);
  assert.equal(first.compensation, true);
  assert.equal(first.completeTop, false);
  const regrab = { ...action, name: 'pagination-regrab', before: { top: 4704 } };
  const second = topTargeting(
    regrab,
    [
      ...samples,
      {
        label: regrab.name,
        top: 0,
        viewport: { y: 37 },
        rows: [{ id: 'first', y: 37 }],
      },
    ],
    pages,
    'first'
  );
  assert.equal(second.completeTop, true);
  assert.equal(first.completeTop, false);
  assert.equal(
    topTargeting({ ...action, held: false }, samples, pages, 'first').verdict,
    'BLOCKED'
  );
  assert.equal(topTargeting(action, samples.slice(0, 1), [], 'first').completeTop, false);
});
test('trace summary keeps process attribution and raster/paint/scroll events', () => {
  const result = summarizeTrace([
    { name: 'process_name', pid: 2, args: { name: 'Renderer' } },
    { name: 'RasterTask', pid: 2 },
    { name: 'Paint', pid: 2 },
    { name: 'unrelated' },
  ]);
  assert.equal(result.processes[2], 'Renderer');
  assert.equal(result.counts.RasterTask, 1);
  assert.equal(result.relevant.length, 2);
});
test('browser-level compositor trace drains and closes the protocol stream', async () => {
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}` })
    );
  });
  const sockets = new WebSocketServer({ server });
  const calls = [];
  sockets.on('connection', (socket) =>
    socket.on('message', (bytes) => {
      const call = JSON.parse(bytes);
      calls.push(call);
      socket.send(
        JSON.stringify({
          id: call.id,
          result:
            call.method === 'IO.read'
              ? {
                  data: Buffer.from('{"traceEvents":[]}').toString('base64'),
                  base64Encoded: true,
                  eof: true,
                }
              : {},
        })
      );
      if (call.method === 'Tracing.end')
        socket.send(
          JSON.stringify({
            method: 'Tracing.tracingComplete',
            params: { stream: 'owned-stream', dataLossOccurred: false },
          })
        );
    })
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const trace = await startPaintTrace(server.address().port);
    const captured = await trace.stop();
    assert.equal(captured.data.toString(), '{"traceEvents":[]}');
    assert.equal(captured.dataLoss, false);
    assert.equal(calls[0].params.transferMode, 'ReturnAsStream');
    assert.deepEqual(calls[0].params.traceConfig.includedCategories, PAINT_TRACE_CATEGORIES);
    assert.equal(calls[0].params.traceConfig.traceBufferSizeInKb, 512 * 1024);
    assert.equal(calls.at(-1).method, 'IO.close');
  } finally {
    for (const client of sockets.clients) client.terminate();
    await new Promise((resolve) => sockets.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
});
function wheelImage(painted) {
  const data = new Uint8Array(100 * 260 * 3).fill(20);
  if (painted)
    for (let y = 140; y < 200; y++)
      for (let x = 14; x < 72; x++)
        if ((x + y) % 3 === 0) data.fill(200, (y * 100 + x) * 3, (y * 100 + x) * 3 + 3);
  return { data, width: 100, height: 260 };
}

function wheelRun(steps, blank = new Set()) {
  const viewport = { x: 0, y: 0, width: 100, height: 260 };
  const samples = [];
  const frames = [];
  let epoch = 1_000;
  for (const [index, { label, diffLines = 0 }] of steps.entries()) {
    samples.push({ epoch, label, top: index * 50, viewport, diffLines });
    for (let frame = 0; frame < 3; frame++) {
      const file = `${label}-${frame}`;
      frames.push({
        file,
        metadata: { timestamp: (epoch + 2 + frame) / 1000, deviceWidth: 100, deviceHeight: 260 },
      });
    }
    samples.push({ epoch: epoch + 10, label, top: index * 50 + 25, viewport, diffLines });
    // A frame between steps belongs to no wheel window and is never judged.
    frames.push({
      file: 'between',
      metadata: { timestamp: (epoch + 15) / 1000, deviceWidth: 100, deviceHeight: 260 },
    });
    samples.push({ epoch: epoch + 20, label: '', top: index * 50 + 25, viewport });
    epoch += 100;
  }
  return analyzeWheelPaint(frames, samples, { x: 0, y: 0 }, async (file) => file, {
    decode: async (file) => wheelImage(file !== 'between' && !blank.has(file)),
  });
}

test('wheel paint oracle requires painted frames in every step for both diff settings', async () => {
  const steps = [
    { label: 'on:0:-400', diffLines: 4 },
    { label: 'on:1:-800', diffLines: 2 },
    { label: 'on:2:800' },
    { label: 'off:0:-400' },
    { label: 'off:1:-800' },
    { label: 'off:2:800' },
  ];
  const passing = await wheelRun(steps);
  assert.equal(passing.on.verdict, 'PASS');
  assert.equal(passing.off.verdict, 'PASS');
  assert.equal(passing.on.checkedFrames, 9);
  assert.equal(passing.on.framesByStep['on:2:800'], 3);

  const failing = await wheelRun(steps, new Set(['on:1:-800-1']));
  assert.equal(failing.on.verdict, 'FAIL');
  assert.deepEqual(
    failing.on.failures.map(({ label, bright }) => [label, bright]),
    [['on:1:-800', 0]]
  );
  assert.equal(failing.off.verdict, 'PASS');
});

test('wheel trace counts only the marked step in the webview renderer', () => {
  const label = 'off:9:800';
  const event = (ts, name, args, pid = 4) => ({ ts, name, args, pid });
  const marker = (ts, phase) =>
    event(ts, 'TimeStamp', { data: { message: `wheel:${phase}:${label}` } });
  const missing = (ts, pid) =>
    event(ts, 'TileBasedLayerImpl::AppendQuads checkerboard', { missing_tile_count: 2 }, pid);
  const events = [
    missing(9, 4),
    marker(10, 'start'),
    event(11, 'InputHandler::ScrollUpdate', { dy: 800 }),
    missing(12, 8),
    missing(13, 4),
    marker(20, 'end'),
    missing(21, 4),
  ];
  assert.deepEqual(wheelStepTiles(events, label), {
    scrollDeltaY: 800,
    checkerboardEvents: 1,
    missingTiles: 2,
  });
  assert.equal(wheelStepTiles(events, 'off:10:800'), null);
});

test('wheel paint oracle blocks missing diffs or deltas beyond the supported envelope', async () => {
  const noDiffs = await wheelRun([
    { label: 'on:0:-400' },
    { label: 'on:1:-800' },
    { label: 'on:2:800' },
  ]);
  assert.equal(noDiffs.on.verdict, 'BLOCKED');
  const oversized = await wheelRun([
    { label: 'off:0:-400' },
    { label: 'off:1:-2200' },
    { label: 'off:2:800' },
  ]);
  assert.equal(oversized.off.verdict, 'BLOCKED');
  assert.deepEqual(oversized.off.oversizedSteps, ['off:1:-2200']);
});

test('generated wheel fixture pauses with a busy trailing turn of inline patches', async () => {
  const { capture, checkpoint } = nativeWheelFixture();
  assert.equal(capture.initialMessages.length, 140);
  assert.equal(capture.finalMessages.length, 147);
  const delivered = capture.events.slice(0, checkpoint).map(({ event }) => event);
  assert.equal(delivered.filter((event) => event.type === 'session.status').length, 1);
  assert.equal(
    delivered.find((event) => event.type === 'session.status').properties.status.type,
    'busy'
  );
  assert.equal(
    delivered.filter((event) => event.properties.part?.tool === 'apply_patch').length,
    6
  );
  assert.equal(capture.events.at(-1).event.properties.status.type, 'idle');
  const server = await createStreamingServer({
    capture,
    timeline: [],
    directory: '/generated-wheel',
  });
  try {
    const response = await fetch(
      `${server.url}/session/${server.getResult().sessionID}/message?limit=200`
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).length, 140);
  } finally {
    await server.close();
  }
});

test('generated paginated multi-file fixture is accepted by the read-only server', async () => {
  const capture = nativePaintFixture();
  assert.equal(capture.initialMessages.length, 270);
  const server = await createStreamingServer({
    capture,
    timeline: [],
    directory: '/generated-native-test',
  });
  try {
    const response = await fetch(
      `${server.url}/session/${server.getResult().sessionID}/message?limit=200`
    );
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('x-next-cursor'));
    assert.equal((await response.json()).length, 200);
  } finally {
    await server.close();
  }
});

test('retained text fixture keeps the full cold start and prepends one complete turn', () => {
  const full = nativePaintFixture();
  const retained = nativePaintFixture({ shortPrepend: true });
  assert.deepEqual(retained.initialMessages.slice(2), full.initialMessages.slice(-200));
  const [user, assistant] = retained.initialMessages;
  assert.equal(user.info.role, 'user');
  assert.equal(assistant.info.parentID, user.info.id);
  assert.deepEqual(retained.finalMessages.slice(0, -1), retained.initialMessages.slice(0, -1));
  const deltas = retained.events.filter(({ event }) => event.type === 'message.part.delta');
  assert.equal(deltas.length, 12);
  assert.equal(
    retained.finalMessages.at(-1).parts[0].text,
    retained.initialMessages.at(-1).parts[0].text +
      deltas.map(({ event }) => event.properties.delta).join('')
  );
});

test('coverage requires distinct frames across the interval including both edges', () => {
  assert.equal(frameCoverage([40, 40, 60], 0, 100).complete, false);
  assert.equal(frameCoverage([310, 340, 380], 0, 400).complete, false);
  assert.equal(frameCoverage([30, 50, 100], 0, 400).complete, false);
  assert.equal(frameCoverage([10, 60, 250, 320], 0, 400).complete, false);
  assert.equal(frameCoverage([300, 100, 200], 0, 400).complete, true);
});

test('a held prepend accounts for the page shift once and catches transient replacement or drift', () => {
  const original = {
    node: 1,
    textNode: 2,
    text: 'answer',
    row: 'kept',
    rect: { x: 20, y: 100, width: 120, height: 12 },
    hits: [{ containsParagraph: true }],
    styles: [],
  };
  const samples = [0, 50, 100, 150, 200].map((epoch) => ({
    epoch,
    label: 'first-top',
    firstLoadedMessageId: epoch ? 'old' : 'current',
    held: epoch < 150,
    top: 0,
    stickyOccluders: [],
    viewport: { x: 0, y: 0, width: 400, height: 500 },
    bannerHeight: epoch ? 0 : 20,
    rows: epoch
      ? [
          { id: 'old', height: 40 },
          { id: 'response', height: 60 },
          { id: 'current', y: 90 },
        ]
      : [{ id: 'current', y: 10 }],
    markers: [{ ...original, rect: { ...original.rect, y: epoch ? 180 : 100 } }],
  }));
  const check = (draws = [55]) =>
    paginationAnchor(
      samples,
      { epoch: 50, referenceDeadline: 0 },
      {
        retained: { references: [[1, original]] },
        inspected: [60, 120, 180].map((epoch) => ({
          epoch,
          markers: [{ ...original, afterPrepend: true }],
        })),
      },
      draws
    );
  assert.equal(check().verdict, 'PASS');
  assert.equal(check([160]).verdict, 'BLOCKED');
  samples[1].rows[0].height += 10;
  assert.equal(check().verdict, 'FAIL');
  samples[1].rows[0].height -= 10;
  samples[2].markers[0].rect.y += 3;
  assert.equal(check().verdict, 'FAIL');
  samples[2].markers[0].textNode++;
  assert.equal(check().failures[0].reason, 'replaced');
  samples[2].markers = [];
  assert.equal(check().failures[0].reason, 'missing');
});

test('reader requires an actual change, painted reference, in-flight stream and surviving text node', async () => {
  const { good, blank, width, height } = paragraphFrames();
  const samples = Array.from({ length: 12 }, (_, i) => ({
    epoch: i * 50,
    streamLength: i * 10,
    width,
    viewport: { x: 0, y: 0, width, height },
    stickyOccluders: [],
    markers: [
      {
        node: 1,
        textNode: 3,
        row: 'answer',
        text: 'visible',
        hits: [{ containsParagraph: true }],
        styles: [],
        rect: { x: 20, y: 120, width: 100, height: 10 },
      },
    ],
  }));
  const frames = samples.slice(1).map((s) => ({
    file: s.epoch,
    metadata: {
      timestamp: (s.epoch - 25) / 1000,
      deviceWidth: width,
      deviceHeight: height,
    },
  }));
  const host = { x: 0, y: 0, width };
  const action = { start: 100, finish: 350, host, endHost: host, name: 'stream', changed: true };
  const analyze = (missing = []) =>
    analyzeReaderPaint(
      frames,
      samples,
      action,
      (file) => (missing.includes(file) ? blank : good),
      (decoded) => decoded
    );
  assert.equal((await analyze()).verdict, 'PASS');
  assert.equal((await analyze([50, 100])).verdict, 'BLOCKED');
  assert.equal((await analyze([200])).verdict, 'FAIL');
  action.changed = false;
  assert.equal((await analyze()).verdict, 'BLOCKED');
  action.changed = true;
  frames.splice(2, 5);
  assert.equal((await analyze()).verdict, 'BLOCKED');
  samples[4].markers[0].textNode++;
  assert.equal((await analyze()).verdict, 'FAIL');
});

test('observes ordered page IDs before the bootstrap proxy streams the body', async () => {
  const capture = nativePaintFixture();
  const pages = [];
  const server = await createStreamingServer({
    capture,
    timeline: [],
    directory: '/generated-native-test',
    onMessagePage: (page) => pages.push(page),
  });
  const proxy = await createBootstrapProxy(server);
  try {
    const route = `${proxy.url}/session/${server.getResult().sessionID}/message?limit=100`;
    const first = await fetch(route);
    const firstCursor = first.headers.get('x-next-cursor');
    assert.ok(firstCursor);
    await first.arrayBuffer();
    assert.deepEqual(pages, []);
    const older = await fetch(`${route}&before=${firstCursor}`);
    const secondCursor = older.headers.get('x-next-cursor');
    assert.ok(secondCursor);
    assert.equal((await older.json()).length, 100);
    const oldest = await fetch(`${route}&before=${secondCursor}`);
    assert.equal(oldest.headers.get('x-next-cursor'), null);
    await oldest.arrayBuffer();

    assert.deepEqual(
      pages.map((page) => page.before),
      [firstCursor, secondCursor]
    );
    assert.deepEqual(
      pages.map((page) => page.cursor),
      [secondCursor, null]
    );
    assert.ok(pages.every((page) => page.status === 200 && page.finished >= page.started));
    assert.deepEqual(
      pages.map((page) => page.messageIds),
      [
        capture.initialMessages.slice(70, 170).map(({ info }) => info.id),
        capture.initialMessages.slice(0, 70).map(({ info }) => info.id),
      ]
    );
  } finally {
    await proxy.close();
    await server.close();
  }
});
