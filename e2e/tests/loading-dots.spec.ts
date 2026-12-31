import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ExtensionMessage, ServerStatus } from '../../src/shared/protocol';
import { postWebviewMessage, waitForHarnessStartup } from './helpers';

async function dotsCenter(page: Page) {
  const dots = page.getByRole('status').locator('[class$="loading-dot"]');
  await expect(dots).toHaveCount(3);
  // The pulse scales each dot around its center, so compare centers rather than edges.
  return dots.evaluateAll((elements) => {
    const boxes = elements.map((element) => element.getBoundingClientRect());
    const center = (box: DOMRect) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    return {
      left: center(boxes[0]!).x,
      x: center(boxes[1]!).x,
      right: center(boxes[2]!).x,
      y: center(boxes[1]!).y,
    };
  });
}

test('keeps the dots in the middle of the view through every loading stage', async ({ page }) => {
  await page.addInitScript(() => {
    window.addEventListener('message', (event: MessageEvent<ExtensionMessage>) => {
      // Hold the workspace stage until the test releases it.
      if (event.data?.type === 'api/response' && !document.body.dataset.releaseApi) {
        event.stopImmediatePropagation();
      }
    });
  });
  const sizes = [
    { width: 300, height: 620 },
    { width: 478, height: 1306 },
    { width: 1000, height: 700 },
    // Wide enough for the session pane beside the chat.
    { width: 1500, height: 900 },
  ];
  const expectCentered = async (name: string) => {
    for (const { width, height } of sizes) {
      await page.setViewportSize({ width, height });
      const center = await dotsCenter(page);
      const label = `${name} at ${width}x${height}`;
      expect(Math.abs(center.x - width / 2), label).toBeLessThanOrEqual(0.5);
      expect(Math.abs(center.y - height / 2), label).toBeLessThanOrEqual(0.5);
      expect(center.x - center.left, label).toBeCloseTo(16, 1);
      expect(center.right - center.x, label).toBeCloseTo(16, 1);
    }
  };
  const status = (payload: ServerStatus) =>
    postWebviewMessage(page, { type: 'server/status', payload });

  await page.goto('/e2e/harness/index.html?scenario=blank');
  await expect(page.getByRole('status', { name: 'Loading workspace' })).toBeVisible();
  await expectCentered('Loading workspace');
  await status({ state: 'stopped' });
  await expect(page.getByText('Looking for OpenCode')).toBeVisible();
  await expectCentered('Detecting OpenCode server');
  await status({ state: 'starting' });
  await expect(page.getByText('Connecting to OpenCode...')).toBeVisible();
  await expectCentered('Connecting to OpenCode');

  await page.evaluate(() => (document.body.dataset.releaseApi = '1'));
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => (document.body.dataset.releaseApi = '1'));
  });
  await page.goto('/e2e/harness/index.html?scenario=cold-large-history');
  await waitForHarnessStartup(page);
  await expect(page.locator('.interactive-list')).toBeVisible();
  await page.evaluate(async () => {
    const path = '/src/webview/lib/state.ts';
    // SAFETY: The isolated Vite harness serves the store this test holds in its loading state.
    const { setState } = (await import(path)) as {
      setState: (update: (state: { messagesLoading: boolean }) => void) => void;
    };
    setState((state) => {
      state.messagesLoading = true;
    });
  });
  await expect(page.getByRole('status', { name: 'Loading messages' })).toBeVisible();
  await expectCentered('Loading messages');

  // A short view has no room at its middle, so the dots stay in the transcript.
  await page.setViewportSize({ width: 320, height: 190 });
  const short = await dotsCenter(page);
  const transcript = (await page.locator('.interactive-list-shell').boundingBox())!;
  expect(short.y).toBeGreaterThanOrEqual(transcript.y);
  expect(short.y).toBeLessThanOrEqual(transcript.y + Math.max(transcript.height, 8));
});

for (const phase of ['connecting', 'workspace'] as const) {
  test(`keeps ${phase} loading dots square at different font and window sizes`, async ({
    page,
  }) => {
    await page.addInitScript((loadingPhase) => {
      window.addEventListener('message', (event: MessageEvent<ExtensionMessage>) => {
        // Hold only the isolated harness's startup phase for geometry checks.
        if (
          (loadingPhase === 'connecting' &&
            event.data?.type === 'server/status' &&
            event.data.payload.state === 'running') ||
          (loadingPhase === 'workspace' && event.data?.type === 'api/response')
        ) {
          event.stopImmediatePropagation();
        }
      });
    }, phase);
    await page.goto(
      `/e2e/harness/index.html?scenario=${phase === 'connecting' ? 'dispose-during-start' : 'blank'}`
    );
    const surface = page.locator('.server-status-surface');
    const dots = page.locator('.server-status-surface .loading-dot');
    await expect(dots).toHaveCount(3);
    for (const theme of ['vscode-dark', 'vscode-light']) {
      // An unusual color catches fixed surfaces that happen to match the harness theme.
      await page.evaluate((name) => {
        document.body.classList.remove('vscode-dark', 'vscode-light');
        document.body.classList.add(name);
        document.documentElement.style.setProperty('--vscode-sideBar-background', '#123456');
        document.body.style.setProperty('--vscode-sideBar-background', '#123456');
      }, theme);
      await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(18, 52, 86)');
      await expect(surface).toHaveCSS('background-color', 'rgb(18, 52, 86)');
    }
    for (const fontSize of [10, 13, 16]) {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = `${size}px`;
      }, fontSize);
      for (const viewport of [
        { width: 320, height: 120 },
        { width: 1280, height: 900 },
      ]) {
        await page.setViewportSize(viewport);
        for (const dot of await dots.all()) {
          await expect(dot).toHaveCSS('width', '8px');
          await expect(dot).toHaveCSS('height', '8px');
          await expect(dot).toHaveCSS('flex-shrink', '0');
          await expect(dot).toHaveCSS('animation-name', 'pulse-soft');
          const bounds = await dot.boundingBox();
          expect(bounds?.width).toBe(8);
          expect(bounds?.height).toBe(8);
        }
      }
    }
  });
}
