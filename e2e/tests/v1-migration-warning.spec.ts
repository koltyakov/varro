import { expect, test } from '@playwright/test';

for (const theme of ['dark', 'light']) {
  for (const width of [280, 480]) {
    test(`v2 recommendation fits ${width}px ${theme} composer and stays dismissed`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/e2e/harness/index.html?scenario=blank&v1Migration=1&theme=${theme}`);
      const warning = page.locator('.chat-quota-warning');
      await expect(warning).toContainText('Update to OpenCode v2');
      const guide = warning.getByRole('button', { name: 'Migration guide' });
      const label = warning.locator('.chat-quota-warning-row > span').first();
      const rowBox = await warning.locator('.chat-quota-warning-row').boundingBox();
      const labelBox = await label.boundingBox();
      expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width);
      const copyBox = await warning.locator('.chat-quota-warning-copy').boundingBox();
      const guideBox = await guide.boundingBox();
      expect(copyBox!.x + copyBox!.width).toBeLessThanOrEqual(guideBox!.x);
      expect(
        Math.abs(copyBox!.y + copyBox!.height / 2 - (guideBox!.y + guideBox!.height / 2))
      ).toBeLessThanOrEqual(1);
      expect(await warning.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true
      );
      await page
        .locator('.interactive-input-part')
        .screenshot({ path: testInfo.outputPath('v1-migration-warning.png') });

      await guide.click();
      expect(
        await page.evaluate(() => {
          // SAFETY: The controlled E2E harness records external navigation requests here.
          const harness = window as Window & { __varroE2E?: { externalUrls: string[] } };
          return harness.__varroE2E?.externalUrls;
        })
      ).toEqual(['https://opencode.ai/docs/migrate-v1/']);
      await expect(warning).toContainText('Update to OpenCode v2');
      await warning.getByRole('button', { name: 'Dismiss OpenCode v2 recommendation' }).click();
      await expect(warning).toHaveCount(0);

      await page.reload();
      await expect(page.locator('.rich-composer')).toBeVisible();
      await expect(warning).toHaveCount(0);
    });
  }
}
