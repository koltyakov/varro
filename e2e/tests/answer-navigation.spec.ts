import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { createBurstCapture } from '../../scripts/ai-streaming-burst-fixture.mjs';
import { installPlaybackCapture, postWebviewMessage, waitForAnimationFrames } from './helpers';

const jumpLabel = 'Jump to start of answer';
const longAnswer = Array.from(
  { length: 160 },
  (_, index) => `Section ${index + 1} of the answer.`
).join('\n\n');

async function openAnswer(page: Page, kind: 'latest' | 'history' | 'streaming' | 'short') {
  const { session, initialMessages, initialStatus } = createBurstCapture('text-bursts', 42);
  if (kind !== 'streaming') initialMessages.splice(-2);
  const answer = initialMessages.at(kind === 'history' ? -3 : -1)!;
  const part = answer.parts[0]!;
  if (part.type !== 'text') throw new Error('Expected a text answer');
  part.text = kind === 'short' ? 'Short answer.' : longAnswer;
  answer.parts.unshift({
    ...part,
    id: 'progress',
    text: 'I will review the results first.\n\n'.repeat(kind === 'short' ? 40 : 12),
  });
  await page.setViewportSize({ width: 414, height: 800 });
  await installPlaybackCapture(page, {
    session,
    initialMessages,
    status: kind === 'streaming' ? initialStatus : { type: 'idle' },
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  const row = page.locator(`[data-msg-id="${answer.info.id}"]`);
  const first = row.getByText('Section 1 of the answer.', { exact: true });
  const last = row.getByText(kind === 'short' ? 'Short answer.' : 'Section 160 of the answer.', {
    exact: true,
  });
  await expect(last).toBeInViewport();
  await waitForAnimationFrames(page, 5);
  return { first, last, row, part };
}

async function expectStart(first: Locator) {
  await expect(first).toBeInViewport({ ratio: 1 });
  const offsets = await first.evaluate(async (paragraph) => {
    const list = paragraph.closest('.interactive-list')!;
    const samples: number[] = [];
    for (let frame = 0; frame < 8; frame++) {
      await new Promise(requestAnimationFrame);
      const top =
        list.querySelector('.latest-user-message-sticky-bottom-solid')?.getBoundingClientRect()
          .bottom ?? list.getBoundingClientRect().top;
      samples.push(paragraph.getBoundingClientRect().top - top);
    }
    return samples;
  });
  expect(Math.min(...offsets)).toBeGreaterThanOrEqual(-1);
  expect(Math.max(...offsets)).toBeLessThanOrEqual(24);
}

for (const kind of ['latest', 'history'] as const) {
  test(`the ${kind} footer jumps past progress to the answer below the pinned prompt`, async ({
    page,
  }) => {
    const { first, last, row } = await openAnswer(page, kind);
    const footer = kind === 'latest' ? page.locator('.trailing-assistant-summary-row') : row;
    const jump = footer.getByRole('button', { name: jumpLabel });
    await last.hover();
    await expect(jump).toHaveCSS('opacity', '1');
    expect(
      await footer
        .locator('.assistant-dialog-summary-turn-action')
        .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')))
    ).toEqual([jumpLabel, 'Copy final response', 'Fork chat from here']);
    await jump.hover();
    await expect(page.getByText(jumpLabel, { exact: true })).toBeVisible();
    await jump.click();
    await expectStart(first);
    await expect(jump).toHaveCount(0);
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  });
}

test('modified wheel stays in the hovered historical answer, including momentum', async ({
  page,
}) => {
  const { first, last, row } = await openAnswer(page, 'history');
  await last.hover();
  await page.keyboard.down('ControlOrMeta');
  // Queue the fling together. Waiting for a browser round trip between deltas
  // can turn momentum into three separate gestures on a slow renderer.
  await Promise.all([-100, -75, -42].map((delta) => page.mouse.wheel(0, delta)));
  await page.keyboard.up('ControlOrMeta');
  await expectStart(first);
  await first.hover();
  await page.keyboard.down('ControlOrMeta');
  await page.mouse.wheel(0, 100);
  await page.keyboard.up('ControlOrMeta');
  await expect(last).toBeInViewport({ ratio: 1 });
  await waitForAnimationFrames(page, 6);
  await expect(row.getByRole('button', { name: jumpLabel })).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.trailing-assistant-summary-row')).not.toBeInViewport();
});

test.describe('Ctrl scrolling on Windows', () => {
  test.use({ userAgent: 'Windows NT 10.0; Win64; x64' });

  async function ctrlWheel(target: Locator, distance: number) {
    return target.evaluate((element, deltaY) => {
      const event = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }, distance);
  }

  test('a delayed momentum event still belongs to the original wheel gesture', async ({ page }) => {
    const { first, last } = await openAnswer(page, 'history');
    await last.hover();
    await page.keyboard.down('Control');
    const consumed = await last.evaluate(async (paragraph) => {
      const list = paragraph.closest('.interactive-list')!;
      const wheel = (deltaY: number) =>
        new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY });
      // Both events were generated together, but layout delayed delivery of the
      // second until after the idle window and moved the answer out from under it.
      const start = wheel(-100);
      const momentum = wheel(-75);
      paragraph.dispatchEvent(start);
      await new Promise((resolve) => setTimeout(resolve, 250));
      list.dispatchEvent(momentum);
      const newGesture = wheel(-75);
      list.dispatchEvent(newGesture);
      return [start.defaultPrevented, momentum.defaultPrevented, newGesture.defaultPrevented];
    });
    await page.keyboard.up('Control');
    expect(consumed).toEqual([true, true, false]);
    await expectStart(first);
  });

  test('leaves visible answers and preceding progress alone', async ({ page }) => {
    const { last, row } = await openAnswer(page, 'short');
    await last.hover();
    await expect(page.getByRole('button', { name: 'Copy final response' }).last()).toHaveCSS(
      'opacity',
      '1'
    );
    await expect(page.getByRole('button', { name: jumpLabel })).toHaveCount(0);
    await page.keyboard.down('Control');
    expect(await ctrlWheel(last, -90)).toBe(false);
    expect(await ctrlWheel(row.getByText('I will review the results first.').last(), -90)).toBe(
      false
    );
    await expect(last).toBeInViewport();
  });

  test('respects nested scrolling, visible edges and the gesture preference', async ({ page }) => {
    const { first, last } = await openAnswer(page, 'latest');
    await last.hover();
    await page.keyboard.down('Control');
    expect(await ctrlWheel(last, 60)).toBe(false);
    const nested = page.getByText('Nested content.', { exact: false });
    await last.evaluate((paragraph) => {
      const scroller = document.createElement('span');
      scroller.style.cssText = 'display:block;height:18px;overflow:auto';
      scroller.textContent = 'Nested content. '.repeat(80);
      paragraph.append(scroller);
      scroller.scrollTop = 100;
    });
    expect(await ctrlWheel(nested, -60)).toBe(false);
    await nested.evaluate((element) => element.remove());
    const config = {
      desktopSessionPaneSide: 'left',
      defaultPermissionMode: 'default',
      chatFontSize: 13,
      chatEditorFontSize: 12,
      chatFontFamily: 'default',
    };
    await postWebviewMessage(page, {
      type: 'config/update',
      payload: { ...config, answerScrollGestures: false },
    });
    await waitForAnimationFrames(page, 2);
    expect(await ctrlWheel(last, -60)).toBe(false);
    await expect(page.getByRole('button', { name: jumpLabel })).toBeInViewport();
    await postWebviewMessage(page, {
      type: 'config/update',
      payload: { ...config, answerScrollGestures: true },
    });
    await waitForAnimationFrames(page, 2);
    expect(await ctrlWheel(last, -60)).toBe(true);
    await page.keyboard.up('Control');
    await expectStart(first);
    await first.hover();
    await page.mouse.wheel(0, 100);
    await expect(first).not.toBeInViewport();
    await expect(last).not.toBeInViewport();
  });
});

test('jumping up detaches from a streaming answer and ignores pinch zoom', async ({ page }) => {
  const { first, last, part } = await openAnswer(page, 'streaming');
  await last.hover();
  // Chromium synthesizes Ctrl+wheel for a pinch without a physical Control press.
  await last.dispatchEvent('wheel', { ctrlKey: true, deltaY: -60, cancelable: true });
  await waitForAnimationFrames(page, 3);
  await expect(last).toBeInViewport();
  await page.keyboard.down('ControlOrMeta');
  await page.mouse.wheel(0, -80);
  await page.keyboard.up('ControlOrMeta');
  await expectStart(first);
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'message.part.updated',
      properties: { part: { ...part, text: `${longAnswer}\n\nNew output.` } },
    },
  });
  await expect(page.getByText('New output.', { exact: true })).toBeAttached();
  await expectStart(first);
});

test('the first answer gains a working footer as soon as streaming finishes', async ({ page }) => {
  const { session, initialMessages, initialStatus } = createBurstCapture('text-bursts', 0);
  const { info, parts } = initialMessages.at(-1)!;
  if (info.role !== 'assistant' || parts[0]?.type !== 'text')
    throw new Error('Expected first reply');
  parts[0].text = longAnswer;
  await installPlaybackCapture(page, { session, initialMessages, status: initialStatus });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  const first = page.getByText('Section 1 of the answer.', { exact: true });
  const last = page.getByText('Section 160 of the answer.', { exact: true });
  await expect(last).toBeInViewport();
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'message.updated',
      properties: {
        info: {
          ...info,
          finish: 'stop',
          time: { ...info.time, completed: info.time.created + 5000 },
        },
      },
    },
  });
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'session.status',
      properties: { sessionID: session.id, status: { type: 'idle' } },
    },
  });
  await expect(page.locator('.trailing-assistant-summary-row')).toBeInViewport();
  await last.hover();
  await page.getByRole('button', { name: jumpLabel }).click();
  await waitForAnimationFrames(page, 8);
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(last).not.toBeInViewport();
});
