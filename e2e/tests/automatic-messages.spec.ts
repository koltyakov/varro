import { expect, test } from '@playwright/test';
import { scrollToBottom } from './helpers';

for (const history of [false, true]) {
  for (const width of [400, 900]) {
    test(`automatic activity details at ${width}px with history=${history}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `/e2e/harness/index.html?scenario=automatic-messages&history=${history ? 1 : 0}`
      );
      const mixed = page.locator('[data-msg-id="mixed-user"]');
      await expect(mixed.locator('.user-message-card')).toHaveText('Test message');
      await expect(mixed.locator('.assistant-activity-summary-text')).toHaveAttribute(
        'aria-label',
        'Explored: 3 actions'
      );
      const owner = page.locator('[data-msg-id="automatic-0"]');
      const summary = owner.locator('.assistant-activity-summary');
      await expect(summary.locator('.assistant-activity-summary-text')).toHaveAttribute(
        'aria-label',
        'Explored: 2 commands, 7 actions'
      );
      await expect(page.locator('[data-msg-id^="automatic-"] .user-message-card')).toHaveCount(0);
      await expect(page.locator('.interactive-list')).not.toContainText('Private file contents');
      await expect(page.locator('.interactive-list')).not.toContainText(
        'Continue if you have next steps'
      );
      const shell = page.locator('[data-msg-id="automatic-5"]');
      const expectCollapsedNotice = async () => {
        // Virtual history omits empty non-owner rows. Short lists keep an empty shell.
        if (history) await expect(shell).toHaveCount(0);
        else await expect(shell).toHaveClass(/interactive-item-render-empty/);
      };
      await expectCollapsedNotice();
      const compaction = owner.locator(
        '.assistant-activity-details .assistant-activity-compaction'
      );
      await expect(page.locator('.message-compaction-divider')).toHaveCount(0);
      await expect(compaction).toHaveCount(0);
      const markerRow = page.locator('[data-msg-id="automatic-compaction"]');
      await expect(markerRow).toHaveCSS('height', '0px');

      await summary.click();
      await expect(compaction).toHaveText('Context compacted (auto)');
      const headers = page.locator('[data-msg-id^="automatic-"] .tool-invocation-header');
      await expect(headers).toHaveCount(9);
      const compactionBox = await compaction.boundingBox();
      const summaryBox = await summary.boundingBox();
      const firstHeaderBox = await headers.first().boundingBox();
      expect(compactionBox!.y).toBeGreaterThanOrEqual(summaryBox!.y + summaryBox!.height);
      expect(compactionBox!.y + compactionBox!.height).toBeLessThanOrEqual(firstHeaderBox!.y);
      await expect(markerRow).toHaveCSS('height', '0px');
      await page.screenshot({ path: testInfo.outputPath('automatic-activity-expanded.png') });
      const gaps = await headers.evaluateAll((elements) =>
        elements.slice(1).map((element, index) => {
          const previous = elements[index]!.getBoundingClientRect();
          return element.getBoundingClientRect().top - previous.bottom;
        })
      );
      for (const gap of gaps) {
        expect(gap).toBeGreaterThanOrEqual(0);
        expect(gap).toBeLessThanOrEqual(4);
      }
      await expect(shell).not.toHaveClass(/interactive-item-render-empty/);
      await shell.scrollIntoViewIfNeeded();
      await shell.locator('.tool-invocation-header').click();
      await expect(shell.locator('.tool-invocation-header')).toContainText(
        'Background command finished: npm test'
      );
      await expect(shell.locator('.tool-invocation-detail')).toContainText('Long test output');
      await expect(page.locator('.inline-edit-composer-slot')).toHaveCount(0);

      if (history) {
        const list = page.locator('.interactive-list');
        await list.evaluate((element) => {
          element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
          element.scrollTop = 0;
          element.dispatchEvent(new Event('scroll'));
        });
        await expect(owner).toHaveCount(0);
        await scrollToBottom(list);
        await expect(shell.locator('.tool-invocation-detail')).toContainText('Long test output');
      }
      await summary.click();
      await expectCollapsedNotice();
      await expect(compaction).toHaveCount(0);
      await expect(page.locator('.interactive-list')).not.toContainText('Long test output');
      await page.screenshot({ path: testInfo.outputPath('automatic-activity.png') });
    });
  }
}
