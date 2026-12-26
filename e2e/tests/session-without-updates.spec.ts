import { expect, test, type Page } from '@playwright/test';
import type { WebviewMessage } from '../../src/shared/protocol';

type HarnessWindow = {
  __sendToExtension?: (message: WebviewMessage) => void | Promise<void>;
  harnessAnswers?: boolean;
};

/** Opens a running chat whose server stops answering, and waits until the chat says so. */
async function openQuietChat(page: Page) {
  await page.clock.install();
  await page.goto('/e2e/harness/index.html?scenario=busy-stop-send');
  await expect(page.locator('.loading-verb')).toBeVisible();
  await page.evaluate(() => {
    // SAFETY: The isolated harness installs this bridge function on its own window.
    const harness = window as HarnessWindow;
    const send = harness.__sendToExtension!;
    harness.__sendToExtension = (message) => {
      if (message.type === 'api/request' && !harness.harnessAnswers) return;
      return send(message);
    };
  });
  await page.clock.fastForward(95_000);
  await expect(page.locator('.loading-stale-label')).toHaveText('No updates for 1 min');
}

async function setAnswers(page: Page, answers: boolean) {
  await page.evaluate((value) => {
    // SAFETY: The isolated harness owns this flag.
    (window as HarnessWindow).harnessAnswers = value;
  }, answers);
}

const rowBox = (page: Page) =>
  page.locator('.interactive-loading-row').evaluate((row) => {
    const list = row.closest('.interactive-list')!;
    const button = row.querySelector('button')?.getBoundingClientRect();
    const label = row.querySelector('.loading-stale-label')!.getBoundingClientRect();
    return {
      button: button && { width: button.width, height: button.height, right: button.right },
      labelHeight: label.height,
      overflow: row.scrollWidth - row.clientWidth,
      hidden: row.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom,
    };
  });

test('a chat without updates reports a failed check and recovers by itself', async ({ page }) => {
  await openQuietChat(page);
  const row = page.locator('.interactive-loading-row');
  const label = await row.getByRole('status').boundingBox();
  await row.getByRole('button', { name: 'Check again' }).click();
  await expect(row.getByRole('status')).toHaveText('Checking status…');
  await expect(row.getByRole('button')).toHaveCount(0);
  // The text stays in place when the button goes.
  expect((await row.getByRole('status').boundingBox())!.y).toBeCloseTo(label!.y, 1);

  await page.clock.fastForward(10_000);
  await expect(row.getByRole('status')).toHaveText('Couldn’t check status');
  await expect(row.getByRole('button', { name: 'Try again' })).toBeVisible();

  // The unanswered request times out, and the automatic checks go on.
  await setAnswers(page, true);
  await page.clock.fastForward(36_000);
  await page.clock.fastForward(16_000);
  await expect(row.locator('.loading-verb')).toBeVisible();
});

test('another try confirms that the chat still works while an older request is stuck', async ({
  page,
}) => {
  await openQuietChat(page);
  const row = page.locator('.interactive-loading-row');
  await row.getByRole('button', { name: 'Check again' }).click();
  await page.clock.fastForward(10_000);
  await expect(row.getByRole('status')).toHaveText('Couldn’t check status');

  // The automatic check still waits for its answer, which takes 35 seconds to expire.
  await setAnswers(page, true);
  await row.getByRole('button', { name: 'Try again' }).click();
  await expect(row.getByRole('status')).toHaveText('Still working');
  await page.clock.fastForward(2_000);
  await expect(row.locator('.loading-verb')).toBeVisible();
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 568 } });

  test('the check has a full-size target on one line', async ({ page }) => {
    await openQuietChat(page);
    for (const width of [320, 393]) {
      await page.setViewportSize({ width, height: 568 });
      const box = await rowBox(page);
      expect(box.button!.width).toBeGreaterThanOrEqual(96);
      expect(box.button!.height).toBeGreaterThanOrEqual(44);
      expect(box.button!.right).toBeLessThanOrEqual(width);
      expect(box.labelHeight).toBeLessThanOrEqual(20);
      expect(box.overflow).toBeLessThanOrEqual(0);
      await expect.poll(async () => (await rowBox(page)).hidden).toBeLessThanOrEqual(0);
    }
  });
});
