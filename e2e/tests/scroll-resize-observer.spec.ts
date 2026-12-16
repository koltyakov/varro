import { expect, test } from '@playwright/test';
import { createBurstCapture } from '../../scripts/ai-streaming-burst-fixture.mjs';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import {
  getListDistanceFromBottom,
  installPlaybackCapture,
  scrollToBottom,
  waitForAnimationFrames,
} from './helpers';

for (const count of [50, 66]) {
  test(`resizing ${count} messages keeps the tail visible without resize delivery errors`, async ({
    page,
  }) => {
    const { session, initialMessages } = createBurstCapture('tool-handoffs', count / 2 - 1);
    await page.setViewportSize({ width: 630, height: 736 });
    await installPlaybackCapture(page, { session, initialMessages, status: { type: 'busy' } });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const latest = page.getByText('BURST-LEAD-MARKER', { exact: false });
    await expect(latest).toBeInViewport();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    const errors = await page.evaluateHandle(() => {
      const messages: string[] = [];
      window.addEventListener('error', (event) => messages.push(`${innerWidth}: ${event.message}`));
      return messages;
    });
    for (const width of [322, 630]) {
      await page.setViewportSize({ width, height: 736 });
      await waitForAnimationFrames(page, 18);
      await expect(latest).toBeInViewport();
      expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    }
    expect(await errors.jsonValue()).toEqual([]);
  });
}

test('remounted Markdown tables have their final layout at the first row measurement', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 810 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);

  const observation = await page.evaluateHandle(() => {
    const measure = Element.prototype.getBoundingClientRect;
    const rows = new Map<Element, { prepared: boolean; min: number; max: number }>();
    const errors: string[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.message);
    window.addEventListener('error', onError);
    Element.prototype.getBoundingClientRect = function () {
      const rect = measure.call(this);
      const table = this.hasAttribute('data-msg-id') ? this.querySelector('table') : null;
      if (this.isConnected && table) {
        const prepared =
          table.parentElement?.classList.contains('markdown-table-scroll') === true &&
          table.querySelector('td.markdown-table-nowrap') !== null &&
          table.querySelector('wbr') !== null;
        const previous = rows.get(this);
        rows.set(this, {
          prepared: prepared && (previous?.prepared ?? true),
          min: Math.min(previous?.min ?? rect.height, rect.height),
          max: Math.max(previous?.max ?? rect.height, rect.height),
        });
      }
      return rect;
    };
    return {
      rows,
      errors,
      stop: () => {
        Element.prototype.getBoundingClientRect = measure;
        window.removeEventListener('error', onError);
      },
    };
  });
  await page.evaluate(() => {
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
    const sessionID = 'session-large-transcript';
    const text = [
      '## Table measurement regression',
      '',
      '| # | File | Description |',
      '| --- | --- | --- |',
      ...Array.from(
        { length: 4 },
        (_, index) =>
          `| ${index + 1} | \`src/webview/components/Stage${index + 1}.tsx\` | ${'The description needs room to wrap beside the compact stage number. '.repeat(3)} |`
      ),
    ].join('\n');
    for (const index of [228, 229, 230]) {
      const message = harness
        .getSessionMessages(sessionID)
        .find((entry) => entry.info.id === `message-large-assistant-${index}`)!;
      const part = message.parts.find((candidate) => candidate.type === 'text')!;
      harness.replayServerEvent({
        type: 'message.part.updated',
        properties: { part: { ...part, type: 'text', text } },
      });
    }
  });
  await list.hover();
  for (const delta of [-420, -420, -420, -420, -420, 420, 420, 420, 420, 420, -420, -420]) {
    await page.mouse.wheel(0, delta);
    await waitForAnimationFrames(page, 4);
  }
  await waitForAnimationFrames(page, 8);
  const result = await observation.evaluate((state) => {
    state.stop();
    return { rows: [...state.rows.values()], errors: state.errors };
  });
  expect(result.rows.length).toBeGreaterThanOrEqual(3);
  expect(
    result.rows.every((row) => row.prepared),
    JSON.stringify(result.rows)
  ).toBe(true);
  expect(
    result.rows.every((row) => row.max - row.min <= 1),
    JSON.stringify(result.rows)
  ).toBe(true);
  expect(result.errors).toEqual([]);
});

for (const scenario of ['mixed-small-transcript', 'large-transcript']) {
  test(`streaming in ${scenario} does not resize boxes during observer delivery`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 456, height: 850 });
    await page.goto(`/e2e/harness/index.html?scenario=${scenario}`);
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);

    const result = await page.evaluate(async (fixtureName) => {
      // SAFETY: The isolated E2E fixture installs these message and replay APIs before rendering.
      const harness = (
        window as Window & {
          __varroE2E?: {
            getSessionMessages(sessionId: string): MessageEntry[];
            replayServerEvent(event: ServerEvent): void;
          };
        }
      ).__varroE2E;
      if (!harness) throw new Error('Missing E2E harness');
      const sessionID = `session-${fixtureName}`;
      const assistant = harness
        .getSessionMessages(sessionID)
        .findLast((m) => m.info.role === 'assistant');
      const element = document.querySelector<HTMLElement>('.interactive-list');
      if (!assistant || !element) throw new Error('Missing transcript fixture');
      const errors: string[] = [];
      const onError = (event: ErrorEvent) => errors.push(event.message);
      window.addEventListener('error', onError);
      const tops: number[] = [];
      let raf = 0;
      const sample = () => {
        tops.push(element.scrollTop);
        raf = requestAnimationFrame(sample);
      };
      raf = requestAnimationFrame(sample);
      const send = (event: ServerEvent) => harness.replayServerEvent(event);
      const info = { ...assistant.info, time: { created: assistant.info.time.created } };
      const partID = 'resize-observer-regression';
      const startHeight = element.scrollHeight;
      try {
        send({ type: 'session.status', properties: { sessionID, status: { type: 'busy' } } });
        send({ type: 'message.updated', properties: { info } });
        send({
          type: 'message.part.updated',
          properties: {
            part: { id: partID, type: 'text', sessionID, messageID: info.id, text: '' },
          },
        });
        for (let index = 0; index < 120; index++) {
          send({
            type: 'message.part.delta',
            properties: {
              sessionID,
              messageID: info.id,
              partID,
              field: 'text',
              delta: `\n\nResize paragraph ${index}: incremental Markdown must follow the growing answer smoothly.`,
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 32));
        }
        send({
          type: 'message.updated',
          properties: { info: { ...info, time: { ...info.time, completed: Date.now() } } },
        });
        send({ type: 'session.status', properties: { sessionID, status: { type: 'idle' } } });
        const deadline = performance.now() + 10_000;
        while (
          !element.textContent?.includes('Resize paragraph 119:') ||
          element.scrollHeight - element.clientHeight - element.scrollTop > 1
        ) {
          if (performance.now() > deadline)
            throw new Error('Streaming did not settle at the bottom');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
        return {
          errors,
          growth: element.scrollHeight - startHeight,
          backwards: tops.slice(1).filter((top, index) => top < tops[index]! - 1),
          frames: tops.length,
        };
      } finally {
        cancelAnimationFrame(raf);
        window.removeEventListener('error', onError);
      }
    }, scenario);
    expect(result.errors).toEqual([]);
    expect(result.growth).toBeGreaterThan(1000);
    expect(result.frames).toBeGreaterThan(100);
    expect(result.backwards).toEqual([]);
  });
}

test('keeps the latest reply visible when resetting the chat font at the bottom', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 620 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 18);
  const samples = await list.evaluate(async (element) => {
    const reply = '[data-msg-id="message-large-assistant-239"] .rendered-markdown';
    if (!element.querySelector(reply)) throw new Error('Missing last reply');
    const frames = [];
    for (const chatFontSize of [18, 13]) {
      window.postMessage(
        {
          type: 'config/update',
          payload: {
            desktopSessionPaneSide: 'left',
            defaultPermissionMode: 'default',
            chatFontSize,
            chatEditorFontSize: 12,
            chatFontFamily: 'default',
          },
        },
        '*'
      );
      for (let index = 0; index < 24; index++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const bounds = element.getBoundingClientRect();
        const row = element.querySelector(reply)?.getBoundingClientRect();
        frames.push({
          font: getComputedStyle(element).fontSize,
          height: element.clientHeight,
          gap: element.scrollHeight - element.scrollTop - element.clientHeight,
          visible: !!row && row.bottom > bounds.top && row.top < bounds.bottom,
          reserve: element.querySelector('.append-scroll-bottom-reserve')?.clientHeight ?? 0,
        });
      }
    }
    return frames;
  });
  expect(samples[23]?.font).toBe('18px');
  expect(samples.at(-1)?.font).toBe('13px');
  expect(samples.at(-1)!.height).toBeGreaterThan(samples[23]!.height);
  expect(
    samples.find((frame) => !frame.visible || frame.gap > 1 || frame.reserve > 0)
  ).toBeUndefined();
});

test('moves one page when a second overscan mount clamps the transcript after widening', async ({
  page,
}) => {
  await page.setViewportSize({ width: 430, height: 657 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  const tall = list.locator('[data-msg-id="message-large-assistant-225"]');
  await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  // The 28 rows after the tall reply put it just outside the first page-up range.
  // Measuring their shorter wraps brings it into the next range on the same key.
  await page.addStyleTag({
    content: `
      .interactive-list [data-msg-id] { box-sizing: border-box; height: 100px; overflow: hidden; }
      .interactive-list [data-msg-id="message-large-assistant-225"] { height: 9000px; }
      @media (min-width: 550px) {
        .interactive-list [data-msg-id] { height: 84px; }
        .interactive-list [data-msg-id="message-large-assistant-225"] { height: 6000px; }
      }`,
  });
  await scrollToBottom(list);
  await waitForAnimationFrames(page, 12);
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -3800, bubbles: true }));
    element.scrollTop -= 3800;
    element.dispatchEvent(new Event('scroll'));
  });
  await expect(tall).toHaveCSS('height', '9000px');
  await waitForAnimationFrames(page, 12);
  await scrollToBottom(list);
  await expect(tall).toHaveCount(0);
  await page.setViewportSize({ width: 720, height: 657 });
  await waitForAnimationFrames(page, 30);
  await expect(tall).toHaveCount(0);
  expect(await getListDistanceFromBottom(page)).toBe(0);
  const pageHeight = await list.evaluate((element) => element.clientHeight);
  await list.press('Shift+Space');
  await expect(tall).toHaveCSS('height', '6000px');
  await waitForAnimationFrames(page, 8);
  expect(await getListDistanceFromBottom(page)).toBe(pageHeight);
  await list.press('Space');
  await expect.poll(() => getListDistanceFromBottom(page)).toBe(0);
});
