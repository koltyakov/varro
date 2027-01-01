import { expect, test, type Page } from '@playwright/test';
import { postWebviewMessage, waitForAnimationFrames } from './helpers';
import {
  markFrames,
  openToolBurstFixture,
  readFrames,
  replayToolBurst,
  type BurstFrame,
} from './tool-burst-replay';

const toolRow = (page: Page) => page.locator('.assistant-active-activity-item');

/** Largest distance that a painted element moved away from its first sampled position. */
function drift(frames: readonly BurstFrame[], key: 'text' | 'summary' | 'tool') {
  const tops = frames.flatMap((frame) => frame[key] ?? []);
  return Math.max(...tops.map((top) => Math.abs(top - tops[0]!)));
}

/** Previews last 600 ms, which the intervals of a retrying assertion can skip. */
async function waitForSecondPreview(page: Page) {
  await page.waitForFunction(() => {
    const label = window.toolBurstFrames.at(-1)?.toolLabel;
    return !!label && !label.includes('git status');
  });
}

async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((value) => {
    if (value) Object.defineProperty(document, 'hidden', { configurable: true, value });
    else Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('a finished tool preview appears below the Explored line and stays there', async ({
  page,
}) => {
  await openToolBurstFixture(page);
  const start = await markFrames(page);
  await replayToolBurst(page, 0);
  await waitForSecondPreview(page);
  await expect(toolRow(page)).toHaveCount(0);

  const frames = await readFrames(page, start);
  const previews = frames.filter((frame) => frame.tool !== null);
  expect(new Set(previews.map((frame) => frame.toolLabel)).size).toBeGreaterThan(1);
  for (const [index, frame] of previews.entries()) {
    // The summary never changes sides, so grouping a preview cannot push the next one down.
    expect(frame.tool! - frame.summary!, JSON.stringify(frame)).toBeGreaterThan(0);
    const previous = previews[index - 1];
    if (!previous) continue;
    const pair = JSON.stringify([previous, frame]);
    expect(frame.tool! - previous.tool!, pair).toBeLessThanOrEqual(1);
    expect(frame.text! - previous.text!, pair).toBeLessThanOrEqual(1);
  }
  const resting = previews.filter((frame) => frame.gap <= 1);
  expect(drift(resting, 'tool')).toBeLessThanOrEqual(1);
  expect(drift(resting, 'text')).toBeLessThanOrEqual(1);
});

const interruptions = {
  'the view changes height by one pixel': async (page: Page) => {
    await page.setViewportSize({ width: 1125, height: 1075 });
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 1125, height: 1076 });
  },
  'the view shrinks past the held space and returns': async (page: Page) => {
    await page.setViewportSize({ width: 1125, height: 1000 });
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 1125, height: 1076 });
    // The bottom edge moved over the text, so only the restored position can be compared.
    await waitForAnimationFrames(page, 4);
  },
  'the view is hidden and returns': async (page: Page) => {
    await setHidden(page, true);
    await page.waitForTimeout(300);
    await setHidden(page, false);
  },
  'the host shows the view again without a visibility event': (page: Page) =>
    postWebviewMessage(page, { type: 'view/shown' }),
};

for (const [name, interrupt] of Object.entries(interruptions)) {
  test(`the transcript stays in place between tools when ${name}`, async ({ page }) => {
    await openToolBurstFixture(page);
    await replayToolBurst(page, 0);
    await expect(toolRow(page)).toHaveCount(1);
    await expect(toolRow(page)).toHaveCount(0);
    await waitForAnimationFrames(page, 10);
    const before = (await readFrames(page)).at(-1)!;
    expect(before.gap).toBeLessThanOrEqual(1);
    expect(before.reserve).toBeGreaterThan(10);

    const start = await markFrames(page);
    await interrupt(page);
    await page.waitForTimeout(500);
    const after = name.includes('shrinks') ? [] : await readFrames(page, start);
    const settled = (await readFrames(page)).at(-1)!;
    expect(drift([before, ...after, settled], 'text')).toBeLessThanOrEqual(1);

    // The next tools use up the held space instead of scrolling the transcript.
    const next = await markFrames(page);
    await replayToolBurst(page, 1);
    await expect(toolRow(page)).toHaveCount(1);
    await expect.poll(async () => (await readFrames(page)).at(-1)!.reserve).toBeLessThan(5);
    const following = await readFrames(page, next);
    expect(drift([before, ...following], 'text')).toBeLessThanOrEqual(1);
    expect(following.at(-1)!.gap).toBeLessThanOrEqual(1);
  });
}

for (const visibilityEvent of [true, false]) {
  test(`grouping a finished preview does not move the transcript when the view returns, visibility=${visibilityEvent}`, async ({
    page,
  }) => {
    await openToolBurstFixture(page);
    await replayToolBurst(page, 0);
    await waitForSecondPreview(page);
    const before = (await readFrames(page)).at(-1)!;
    expect(before.gap).toBeLessThanOrEqual(1);

    const start = await markFrames(page);
    if (visibilityEvent) {
      await setHidden(page, true);
      await page.waitForTimeout(300);
      await setHidden(page, false);
    } else await postWebviewMessage(page, { type: 'view/shown' });
    await expect(toolRow(page)).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(drift([before, ...(await readFrames(page, start))], 'text')).toBeLessThanOrEqual(1);
  });
}
