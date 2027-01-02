import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ConnectionNotices } from '../../src/shared/connection-notices';
import { waitForHarnessStartup, waitForNoticeEntrance } from './helpers';

const SLOW_REQUESTS = [
  { method: 'GET', path: '/session/status' },
  { method: 'GET', path: '/command' },
];

async function openHarness(page: Page, query: string, width: number) {
  await page.setViewportSize({ width, height: 640 });
  await page.goto(`/e2e/harness/index.html?${query}`);
  await waitForHarnessStartup(page);
}

async function postSlowRequests(page: Page) {
  await page.evaluate((requests) => {
    const payload: ConnectionNotices = {
      shownInSidebar: true,
      reconnecting: false,
      slowRequests: requests.map((request) => ({ ...request, startedAt: Date.now() - 18_000 })),
      dismissed: [],
    };
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'connection-notices/update', payload } })
    );
  }, SLOW_REQUESTS);
}

for (const theme of ['dark', 'light'] as const) {
  for (const width of [290, 440, 900]) {
    test(`slow notice fits a ${width}px ${theme} view`, async ({ page }, testInfo) => {
      await openHarness(page, `scenario=blank&theme=${theme}`, width);
      await postSlowRequests(page);

      const notice = page.locator('.chat-transport-notice');
      await expect(notice).toHaveCount(1);
      await expect(notice).toContainText('Waiting for OpenCode');
      await expect(notice).toContainText('Statuses and commands pending.');
      await expect(notice.locator('.chat-transport-elapsed')).toHaveText(/^\d+s$/);

      const fit = await notice.evaluate((element) => ({
        overflows: element.scrollWidth > element.clientWidth,
        height: element.getBoundingClientRect().height,
        titleHeight: element.querySelector('.chat-transport-title')!.getBoundingClientRect().height,
        indent:
          element.querySelector('.chat-transport-message')!.getBoundingClientRect().left -
          element.querySelector('.chat-transport-title')!.getBoundingClientRect().left,
      }));
      expect(fit.overflows).toBe(false);
      expect(fit.titleHeight).toBeLessThan(24);
      // One line when there is room, otherwise the message takes the line below the title.
      if (width >= 900) expect(fit.height).toBeLessThan(36);
      else {
        expect(fit.height).toBeLessThan(70);
        // The message starts under the title, not under the icon.
        expect(fit.indent).toBe(0);
      }
      await page.screenshot({ path: testInfo.outputPath('notice.png') });
    });
  }
}

/** The boxes of everything below the header, which a notice must not move. */
function contentLayout(page: Page) {
  return page.evaluate(() =>
    ['.session-list-search', '.session-item-main', '.chat-main-column-shell', '.chat-input-shell']
      .flatMap((selector) => [...document.querySelectorAll(selector)].slice(0, 3))
      .map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return [element.className, x, y, width, height].join(' ');
      })
  );
}

for (const [view, query, width] of [
  ['session list', 'scenario=restored-session', 320],
  ['narrow chat', 'scenario=restored-session', 320],
  ['wide chat', 'scenario=restored-session', 1100],
] as const) {
  test(`a notice floats over the ${view} without moving it`, async ({ page }, testInfo) => {
    await openHarness(page, query, width);
    if (view === 'session list') {
      await page.getByLabel('Back to sessions').click();
      await expect(page.locator('.session-list-search')).toBeVisible();
      await expect(page.locator('.session-item-main').first()).toBeVisible();
    }
    const before = await contentLayout(page);
    expect(before.length).toBeGreaterThan(0);

    await postSlowRequests(page);
    const notice = page.locator('.chat-transport-notice');
    await expect(notice).toBeVisible();
    expect(await contentLayout(page)).toEqual(before);
    // The close button is on top and can be clicked.
    await notice.getByRole('button', { name: 'Dismiss notice' }).click({ trial: true });
    await page.screenshot({ path: testInfo.outputPath('overlay.png') });
  });
}

test('an error joins the notices in one card, and a confirmation covers it without moving it', async ({
  page,
}, testInfo) => {
  await openHarness(page, 'scenario=blank&unbundled=1', 320);
  await postSlowRequests(page);
  await page.evaluate(async () => {
    const path = '/src/webview/lib/state.ts';
    // SAFETY: Vite serves this state module from the isolated E2E harness.
    const { setError } = (await import(path)) as { setError(message: string): void };
    setError('Failed to restore OpenCode session');
  });
  await expect(page.locator('.chat-transport-card')).toHaveCount(1);
  const rows = page.locator('.chat-transport-card .chat-transport-notice');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Failed to restore OpenCode session');
  await waitForNoticeEntrance(page);
  const [error, slow] = [(await rows.first().boundingBox())!, (await rows.last().boundingBox())!];
  expect(slow.x).toBe(error.x);
  expect(slow.width).toBe(error.width);
  // Only the divider separates them.
  expect(slow.y - (error.y + error.height)).toBeCloseTo(1, 0);
  await page.screenshot({ path: testInfo.outputPath('joined.png') });

  await rows.first().getByRole('button', { name: 'Dismiss error' }).click();
  await expect(rows).toHaveCount(1);
  const before = (await rows.first().boundingBox())!;
  await page.evaluate(async () => {
    const path = '/src/webview/components/chat/SessionActionFeedback.tsx';
    // SAFETY: Vite serves this feedback module from the isolated E2E harness.
    const { showSessionActionFeedback } = (await import(path)) as {
      showSessionActionFeedback(message: string): void;
    };
    showSessionActionFeedback('Session ID copied');
  });
  await expect(page.locator('.session-action-feedback')).toBeVisible();
  expect((await rows.first().boundingBox())!).toEqual(before);
});
