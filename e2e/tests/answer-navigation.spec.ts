import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { createBurstCapture } from '../../scripts/ai-streaming-burst-fixture.mjs';
import { installPlaybackCapture, postWebviewMessage, waitForAnimationFrames } from './helpers';

const jumpLabel = 'Jump to start of answer';
const longAnswer = Array.from(
  { length: 160 },
  (_, index) => `Section ${index + 1} of the answer.`
).join('\n\n');

async function openAnswer(page: Page, kind: 'latest' | 'history' | 'streaming') {
  const { session, initialMessages, initialStatus } = createBurstCapture('text-bursts', 42);
  if (kind !== 'streaming') initialMessages.splice(-2);
  const answer = initialMessages.at(kind === 'history' ? -3 : -1)!;
  const part = answer.parts[0]!;
  if (part.type !== 'text') throw new Error('Expected a text answer');
  part.text = longAnswer;
  answer.parts.unshift({
    ...part,
    id: 'progress',
    text: 'I will review the results first.\n\n'.repeat(12),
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
  const last = row.getByText('Section 160 of the answer.', { exact: true });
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
    await expect(jump).toBeVisible({ timeout: 3000 });
    await jump.hover();
    await expect(page.getByText(jumpLabel, { exact: true })).toBeVisible();
    await jump.click();
    await expectStart(first);
    await expect(jump).toHaveCount(0);
    await expect(page.locator('[data-msg-id]')).not.toHaveCount(84);
  });
}

test('modified wheel stays in the hovered historical answer, including momentum', async ({
  page,
}) => {
  const { first, last } = await openAnswer(page, 'history');
  await last.hover();
  await page.keyboard.down('ControlOrMeta');
  await page.mouse.wheel(0, -100);
  await page.mouse.wheel(0, -75);
  await page.mouse.wheel(0, -42);
  await page.keyboard.up('ControlOrMeta');
  await expectStart(first);
  await first.hover();
  await page.keyboard.down('ControlOrMeta');
  await page.mouse.wheel(0, 100);
  await page.keyboard.up('ControlOrMeta');
  await expect(last).toBeInViewport({ ratio: 1 });
  await waitForAnimationFrames(page, 6);
  await expect(page.locator('.trailing-assistant-summary-row')).not.toBeInViewport();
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
