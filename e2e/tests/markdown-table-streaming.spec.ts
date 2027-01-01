import { expect, test, type JSHandle, type Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import { getListDistanceFromBottom, waitForAnimationFrames } from './helpers';

const SESSION_ID = 'session-mixed-small-transcript';
const words = (count: number, word: string) => Array.from({ length: count }, () => word).join(' ');

async function openTranscript(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/e2e/harness/index.html?scenario=mixed-small-transcript`);
  await expect(page.locator('.interactive-list')).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
}

interface TableStream {
  delta(value: string): void;
  complete(): void;
  samples: Array<{ height: number; top: number }>;
}

// Starts a streamed assistant message and samples its row height and the list scroll every frame.
function beginStream(page: Page): Promise<JSHandle<TableStream>> {
  return page.evaluateHandle((sessionID) => {
    // SAFETY: The isolated harness owns these history and event APIs.
    const harness = (
      window as Window & {
        __varroE2E?: {
          getSessionMessages(sessionId: string): MessageEntry[];
          replayServerEvent(event: ServerEvent): void;
        };
      }
    ).__varroE2E;
    if (!harness) throw new Error('Missing E2E harness');
    const assistant = harness
      .getSessionMessages(sessionID)
      .findLast((message) => message.info.role === 'assistant')!;
    const info = { ...assistant.info, id: 'message-table-stream', time: { created: Date.now() } };
    const send = (event: ServerEvent) => harness.replayServerEvent(event);
    send({ type: 'session.status', properties: { sessionID, status: { type: 'busy' } } });
    send({ type: 'message.updated', properties: { info } });
    send({
      type: 'message.part.updated',
      properties: {
        part: { id: 'part-table-stream', type: 'text', sessionID, messageID: info.id, text: '' },
      },
    });
    const list = document.querySelector<HTMLElement>('.interactive-list')!;
    const samples: Array<{ height: number; top: number }> = [];
    const tick = () => {
      const row = list.querySelector('[data-msg-id="message-table-stream"]');
      if (row) samples.push({ height: row.getBoundingClientRect().height, top: list.scrollTop });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return {
      samples,
      delta: (delta: string) =>
        send({
          type: 'message.part.delta',
          properties: {
            sessionID,
            messageID: info.id,
            partID: 'part-table-stream',
            field: 'text',
            delta,
          },
        }),
      complete: () => {
        send({
          type: 'message.updated',
          properties: { info: { ...info, time: { ...info.time, completed: Date.now() } } },
        });
        send({ type: 'session.status', properties: { sessionID, status: { type: 'idle' } } });
      },
    };
  }, SESSION_ID);
}

function streamDelta(stream: JSHandle<TableStream>, delta: string) {
  return stream.evaluate((controller, value) => controller.delta(value), delta);
}

function completeStream(stream: JSHandle<TableStream>) {
  return stream.evaluate((controller) => controller.complete());
}

test('a streaming table keeps its horizontal scroll while rows arrive and settle', async ({
  page,
}) => {
  await openTranscript(page, 300);
  const stream = await beginStream(page);
  const header =
    '| Severity | Behavior | Expected | Observed | Recommendation |\n| --- | --- | --- | --- | --- |\n';
  await streamDelta(
    stream,
    `Intro.\n\n${header}| High | Detached scroll | Anchored | Moved | Reserve |\n`
  );
  const message = page.locator('[data-msg-id="message-table-stream"]');
  const wrapper = message.locator('.markdown-table-scroll');
  await expect(wrapper).toHaveCount(1);
  // The header alone can overflow. Painting the first body row replaces that wrapper.
  const bodyRows = wrapper.locator('tbody tr');
  await expect(bodyRows).toHaveCount(1);
  await expect
    .poll(() => wrapper.evaluate((element) => element.scrollWidth > element.clientWidth))
    .toBe(true);
  const table = await wrapper.evaluateHandle((element) => element.querySelector('table')!);
  const initialScrollLeft = await wrapper.evaluate((element) => {
    element.scrollLeft = 60;
    return element.scrollLeft;
  });
  expect(initialScrollLeft).toBe(60);

  for (const [index, row] of [
    '| Low | Header wrapping | One line | Wrapped | Keep words |\n',
    '| Mid | Remount | Stable | Same | None |\n',
  ].entries()) {
    await streamDelta(stream, row);
    await waitForAnimationFrames(page, 3);
    await expect(bodyRows).toHaveCount(index + 2);
    await expect.poll(() => wrapper.evaluate((element) => element.scrollLeft)).toBe(60);
  }
  // The streamed table node is replaced on each row, so the preserved position is not incidental.
  expect(await table.evaluate((element) => element.isConnected)).toBe(false);

  // A following block settles the table into the stable segment, replacing it once more.
  await streamDelta(stream, '\nAfter the table.\n');
  await waitForAnimationFrames(page, 3);
  await expect(message.locator('[data-markdown-segment="stable"] table')).toHaveCount(1);
  await expect.poll(() => wrapper.evaluate((element) => element.scrollLeft)).toBe(60);
  await completeStream(stream);
  await waitForAnimationFrames(page, 6);
  await expect.poll(() => wrapper.evaluate((element) => element.scrollLeft)).toBe(60);
});

for (const detached of [false, true]) {
  test(`bare streaming table rows never shrink (${detached ? 'detached' : 'following'})`, async ({
    page,
  }) => {
    await openTranscript(page, 486);
    const stream = await beginStream(page);
    const message = page.locator('[data-msg-id="message-table-stream"]');
    await streamDelta(stream, 'Forecast.\n\nCity | Wind | Sky\n--- | --- | ---\n');
    await expect(message.locator('table')).toHaveCount(1);
    await expect.poll(() => getListDistanceFromBottom(page)).toBe(0);
    if (detached) {
      await page.locator('.interactive-list').hover();
      await page.mouse.wheel(0, -170);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(150);
    }
    await waitForAnimationFrames(page, 5);
    const start = await stream.evaluate(({ samples }) => samples.length - 1);
    // The first cell used to paint, then disappear when the second cell started.
    await streamDelta(stream, 'San Francisco | ');
    await waitForAnimationFrames(page, 32);
    await streamDelta(stream, '25 | Rain');
    await waitForAnimationFrames(page, 12);
    await streamDelta(stream, '\n');
    await expect(message.locator('tbody td')).toHaveText(['San Francisco', '25', 'Rain']);
    await waitForAnimationFrames(page, 3);
    if (detached) expect(await getListDistanceFromBottom(page)).toBeGreaterThan(180);
    else await expect.poll(() => getListDistanceFromBottom(page)).toBe(0);
    const frames = await stream.evaluate(({ samples }, index) => samples.slice(index), start);
    expect(frames.length).toBeGreaterThan(40);
    expect
      .soft(frames.filter((frame, i) => i && frame.height < frames[i - 1]!.height - 1))
      .toEqual([]);
    expect(frames.filter((frame, i) => i && frame.top < frames[i - 1]!.top - 1.5)).toEqual([]);
    if (detached)
      expect(frames.every((frame) => Math.abs(frame.top - frames[0]!.top) <= 1.5)).toBe(true);
  });
}

for (const width of [300, 486]) {
  test(`streamed rows that rebalance table columns never shrink the streaming row at ${width}px`, async ({
    page,
  }) => {
    await openTranscript(page, width);
    const stream = await beginStream(page);
    // Later rows widen a prose column and turn a short single-line column into a wrapping one.
    const rows = [
      '| Area | Status | Notes |',
      '| --- | --- | --- |',
      `| UI | Yes | ${words(24, 'notes')} |`,
      `| API | No | ${words(20, 'notes')} |`,
      `| ${words(30, 'rebalance')} | Partially supported in some hosts | short |`,
      `| considerably-longer-area-name | Yes | ${words(12, 'tail')} |`,
    ];
    await streamDelta(stream, 'Intro.\n\n');
    for (const row of rows) {
      for (const cell of row.match(/\|[^|]*/g)!) {
        await streamDelta(stream, cell);
        await waitForAnimationFrames(page, 1);
      }
      await streamDelta(stream, '\n');
      await waitForAnimationFrames(page, 2);
    }
    await streamDelta(stream, '\nDone.');
    await completeStream(stream);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await waitForAnimationFrames(page, 10);
    const samples = await stream.evaluate((controller) => controller.samples);
    expect(samples.length).toBeGreaterThan(30);
    const shrinks = samples.filter(
      (sample, index) => index > 0 && sample.height < samples[index - 1]!.height - 0.5
    );
    const backward = samples.filter(
      (sample, index) => index > 0 && sample.top < samples[index - 1]!.top - 1
    );
    expect(shrinks, JSON.stringify(shrinks)).toEqual([]);
    expect(backward, JSON.stringify(backward)).toEqual([]);
  });
}

test('a horizontally scrollable table passes vertical wheels to the transcript', async ({
  page,
}) => {
  await openTranscript(page, 300);
  const stream = await beginStream(page);
  await streamDelta(
    stream,
    `Intro.\n\n| A | B | C | D | E |\n| --- | --- | --- | --- | --- |\n| Implementation | Responsibilities | Characteristics | Internationalization | Configuration |\n\n${words(80, 'filler')}\n\nEnd.`
  );
  await completeStream(stream);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const wrapper = page.locator('[data-msg-id="message-table-stream"] .markdown-table-scroll');
  await expect
    .poll(() => wrapper.evaluate((element) => element.scrollWidth > element.clientWidth))
    .toBe(true);
  // A fractional table height must not make the wrapper a vertical scroller.
  expect(await wrapper.evaluate((element) => getComputedStyle(element).overflowY)).toBe('hidden');
  const box = (await wrapper.boundingBox())!;
  const list = page.locator('.interactive-list');
  const before = await list.evaluate((element) => element.scrollTop);
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 20));
  await page.mouse.wheel(0, -150);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeLessThan(before - 100);
  expect(await wrapper.evaluate((element) => element.scrollLeft)).toBe(0);

  // A horizontal wheel scrolls the table and leaves the transcript where it is.
  await waitForAnimationFrames(page, 10);
  const settledTop = await list.evaluate((element) => element.scrollTop);
  const moved = (await wrapper.boundingBox())!;
  await page.mouse.move(moved.x + moved.width / 2, moved.y + Math.min(moved.height / 2, 20));
  await page.mouse.wheel(120, 0);
  await expect.poll(() => wrapper.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  expect(await list.evaluate((element) => element.scrollTop)).toBe(settledTop);
});
