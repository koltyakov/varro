import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { getListDistanceFromBottom, waitForAnimationFrames } from './helpers';

/** Cursor of every message page requested so far. Null is the newest page. */
function historyRequests(page: Page) {
  return page.evaluate(() => {
    // SAFETY: The isolated harness records every API request path.
    const harness = window as Window & { __varroE2E?: { requests?: Array<{ path: string }> } };
    return (harness.__varroE2E?.requests ?? [])
      .filter((request) => request.path.includes('/session/session-sparse-prompt-history/message'))
      .map((request) => new URL(request.path, 'https://example.test').searchParams.get('before'));
  });
}

// 1,298 messages. Reaching the prompt 1,295 from the end takes seven requests, or eight from 50.
for (const { firstPage, latest, opened, all } of [
  { firstPage: 50, latest: 'prompt', opened: 1, all: 8 },
  { firstPage: 100, latest: 'prompt', opened: 1, all: 7 },
  { firstPage: 200, latest: 'prompt', opened: 1, all: 7 },
  { firstPage: 100, latest: 'steer', opened: 3, all: 7 },
  { firstPage: 100, latest: 'followup', opened: 3, all: 7 },
  { firstPage: 100, latest: 'none', opened: 3, all: 7 },
]) {
  test(`a sparse chat with a first page of ${firstPage} and latest ${latest} finds its prompt on demand`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto(
      `/e2e/harness/index.html?scenario=sparse-prompt-history&windowed=1&firstMessagePageSize=${firstPage}&latestPrompt=${latest}`
    );
    const list = page.locator('.interactive-list');
    const sticky = page.locator('.latest-user-message-sticky-text');
    await expect(list).toBeVisible();
    await expect(page.locator('.chat-messages-loading')).toHaveCount(0);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    if (latest === 'prompt') await expect(sticky).toContainText('Prompt 23 from the end');
    await waitForAnimationFrames(page, 60);
    expect(await historyRequests(page)).toHaveLength(opened);

    const bounds = (await list.boundingBox())!;
    await page.mouse.move(bounds.x + 30, bounds.y + bounds.height / 2);
    // Scroll until rows from the turn that starts 1,295 messages back are painted.
    const marker = page.locator('[data-msg-id="message-sparse-23"]');
    for (let step = 0; step < 60; step += 1) {
      const passed = await page.evaluate(() => {
        const row = document.querySelector('[data-msg-id="message-sparse-23"]');
        const view = document.querySelector('.interactive-list')!.getBoundingClientRect();
        return !!row && row.getBoundingClientRect().top > view.top + 120;
      });
      if (passed) break;
      await page.mouse.wheel(0, -120);
      await waitForAnimationFrames(page, 2);
    }
    const before = (await marker.boundingBox())!.y;

    await expect(sticky).toContainText('Prompt 1295 from the end');
    const requests = await historyRequests(page);
    expect(requests).toHaveLength(all);
    expect(new Set(requests).size).toBe(all);
    await waitForAnimationFrames(page, 10);
    expect(Math.abs((await marker.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
  });
}
