import { expect, test } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';

type RefusalHarness = Window & {
  __varroE2E?: {
    getSessionMessages(sessionId: string): MessageEntry[];
    replayServerEvent(event: ServerEvent): void;
  };
};

const REFUSAL = [
  "API Error: Opus 5.6's safeguards flagged this message (https://www.anthropic.com/legal/aup).",
  'Try rephrasing the request in a new session or change your model.',
  'Details: `[cyber]`',
].join('\n\n');

for (const theme of ['dark', 'light', 'high-contrast', 'high-contrast-light']) {
  test(`recommends a new chat instead of Retry after a refusal (${theme})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 880, height: 700 });
    await page.goto(`/e2e/harness/index.html?scenario=rapid-streaming-jitter&theme=${theme}`);
    await expect(page.locator('[data-msg-id="message-rapid-assistant-streaming"]')).toBeVisible();
    await page.evaluate((message) => {
      // SAFETY: These fixture-only methods are installed by the local E2E harness.
      const harness = (window as RefusalHarness).__varroE2E!;
      const sessionID = 'session-rapid-streaming-jitter';
      const info = harness.getSessionMessages(sessionID).at(-1)!.info;
      if (info.role !== 'assistant') throw new Error('Expected an assistant fixture');
      harness.replayServerEvent({
        type: 'message.updated',
        properties: {
          info: {
            ...info,
            time: { ...info.time, completed: Date.now() },
            finish: 'error',
            error: { name: 'provider.unknown', data: { message } },
          },
        },
      });
      harness.replayServerEvent({
        type: 'session.status',
        properties: { sessionID, status: { type: 'idle' } },
      });
    }, REFUSAL);

    const composer = page.locator('.interactive-input-part');
    const notice = composer.getByRole('status').filter({ hasText: "provider's safeguards" });
    const newChat = notice.getByRole('button', { name: 'New chat', exact: true });
    await expect(notice).toContainText("If the task isn't part of any cyber activity, say so");
    await expect(page.locator('.assistant-message-flow-item-error')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);

    for (const width of [880, 481, 320, 240]) {
      await page.setViewportSize({ width, height: 700 });
      await expect(newChat).toBeInViewport({ ratio: 1 });
      const layout = await notice.evaluate((card) => {
        const box = card.getBoundingClientRect();
        const title = card.querySelector('.chat-usage-limit-title')!.getBoundingClientRect();
        const message = card.querySelector('.chat-usage-limit-message')!.getBoundingClientRect();
        const button = card.querySelector('button')!.getBoundingClientRect();
        const input = card.parentElement!.querySelector('.chat-input-container')!;
        return {
          gap: input.getBoundingClientRect().top - box.bottom,
          fits: box.left >= 0 && box.right <= innerWidth && card.scrollWidth <= card.clientWidth,
          besideTitle:
            button.left >= title.right && button.top < title.bottom && button.bottom > title.top,
          belowText: button.top >= message.bottom,
          aboveText: button.bottom <= message.top,
        };
      });
      expect(layout.gap).toBe(10);
      expect(layout.fits).toBe(true);
      if (width >= 481) {
        expect(layout.besideTitle).toBe(true);
        expect(layout.aboveText).toBe(true);
      } else {
        expect(layout.belowText).toBe(true);
      }
      await page.screenshot({ path: testInfo.outputPath(`refusal-${theme}-${width}.png`) });
    }

    await expect(newChat).toHaveCSS('box-shadow', 'none');
    await newChat.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(newChat).toBeFocused();
    await expect(newChat).not.toHaveCSS('box-shadow', 'none');
    await page.screenshot({ path: testInfo.outputPath(`refusal-${theme}-focus.png`) });
    await newChat.click();
    await expect(notice).toHaveCount(0);
  });
}
