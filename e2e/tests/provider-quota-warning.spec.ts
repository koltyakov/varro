import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ExtensionMessage, ProviderLimitWindow } from '../../src/shared/protocol';

async function updateQuota(page: Page, windows: ProviderLimitWindow[]) {
  const checkedAt = await page.evaluate(() => Date.now());
  const message: ExtensionMessage = {
    type: 'provider-limit/updated',
    payload: {
      directory: '/workspace/varro',
      status: {
        providerID: 'copilot',
        modelID: 'gpt-5-mini',
        status: 'available',
        source: 'provider',
        checkedAt,
        usageLimitResets: {
          availableCount: 3,
          credits: [{ title: 'Fable reset', expiresAt: checkedAt + 90 * 86_400_000 }],
        },
        windows,
      },
    },
  };
  await page.evaluate(
    (data) => window.dispatchEvent(new MessageEvent('message', { data })),
    message
  );
}

for (const theme of ['dark', 'light']) {
  for (const width of [240, 320, 480]) {
    test(`quota warning fits ${width}px ${theme} composer and persists dismissal`, async ({
      page,
    }, testInfo) => {
      await page.clock.install();
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/e2e/harness/index.html?scenario=blank&theme=${theme}`);
      await expect(page.locator('.rich-composer')).toBeVisible();
      const weekly: ProviderLimitWindow = {
        id: 'seven_day',
        label: 'Weekly limit',
        unit: 'unknown',
        remaining: 8,
        limit: 100,
        resetAt: Date.now() + 76 * 60 * 60_000,
      };
      const fiveHour: ProviderLimitWindow = {
        id: 'five_hour',
        label: '5-hour limit',
        unit: 'unknown',
        remaining: 90,
        limit: 100,
        resetAt: Date.now() + 32 * 60_000,
      };
      await updateQuota(page, [fiveHour, weekly]);
      const warning = page.locator('.chat-quota-warning');
      await expect(warning).toContainText('Weekly limit: 8% left');
      await expect(warning).not.toContainText('5-hour limit');
      if (width === 480) {
        const copyBox = await warning.locator('.chat-quota-warning-copy').boundingBox();
        const actionsBox = await warning.locator('.chat-quota-warning-actions').boundingBox();
        expect(
          Math.abs(copyBox!.y + copyBox!.height / 2 - (actionsBox!.y + actionsBox!.height / 2))
        ).toBeLessThanOrEqual(1);
      }

      const initialWarningHeight = (await warning.boundingBox())!.height;
      fiveHour.remaining = 15;
      await updateQuota(page, [fiveHour, weekly]);
      const row = warning.locator('.chat-quota-warning-row');
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('Weekly limit: 8% left');
      await page.clock.fastForward(15_000);
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('5-hour limit: 15% left');
      await expect(warning).not.toContainText('Weekly limit');
      const warningBox = await warning.boundingBox();
      const composerBox = await page.locator('.chat-input-container').boundingBox();
      expect(warningBox).not.toBeNull();
      expect(warningBox!.height).toBe(initialWarningHeight);
      expect(composerBox).not.toBeNull();
      expect(warningBox!.x).toBeGreaterThanOrEqual(0);
      expect(warningBox!.x + warningBox!.width).toBeLessThanOrEqual(width);
      expect(warningBox!.y + warningBox!.height).toBeGreaterThanOrEqual(composerBox!.y);
      for (const content of ['.chat-quota-warning-copy', '.chat-quota-warning-actions']) {
        const contentBox = await warning.locator(content).boundingBox();
        expect(contentBox!.y + contentBox!.height).toBeLessThanOrEqual(composerBox!.y);
      }
      expect(await warning.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true
      );
      await page
        .locator('.interactive-input-part')
        .screenshot({ path: testInfo.outputPath('quota-warning.png') });

      const resets = warning.getByRole('button', { name: '3 resets available' });
      await resets.click();
      const popup = warning.locator('.provider-limit-popup');
      await expect(popup).toBeVisible();
      await expect(popup.locator('.provider-limit-reset-row')).toContainText(
        'Fable reset: Expires'
      );
      await expect(popup).toContainText('Expiration details unavailable for 2 resets.');
      expect(await popup.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true
      );
      const usage = popup.locator('.provider-limit-reset-link');
      await expect(usage).toHaveAttribute('href', 'https://github.com/settings/billing');
      await expect
        .poll(() =>
          usage.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
            );
          })
        )
        .toBe(true);
      await page.screenshot({
        path: testInfo.outputPath('reset-popup.png'),
        animations: 'disabled',
      });
      await page.evaluate(() => {
        // Mirror VS Code's window-level link opener, which ignores defaultPrevented.
        window.addEventListener('click', (event) => {
          if (!event.isTrusted) return;
          const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
          if (!link?.href) return;
          // SAFETY: The controlled E2E harness records external navigation requests here.
          const harness = window as Window & { __varroE2E?: { externalUrls: string[] } };
          harness.__varroE2E?.externalUrls.push(link.href);
        });
      });
      await usage.click();
      await expect(popup).toBeVisible();
      expect(
        await page.evaluate(() => {
          // SAFETY: The controlled E2E harness records external navigation requests on this global.
          const harness = window as Window & { __varroE2E?: { externalUrls: string[] } };
          return harness.__varroE2E?.externalUrls;
        })
      ).toEqual(['https://github.com/settings/billing']);
      await usage.focus();
      await page.keyboard.press('Enter');
      expect(
        await page.evaluate(() => {
          // SAFETY: The controlled E2E harness records external navigation requests here.
          const harness = window as Window & { __varroE2E?: { externalUrls: string[] } };
          return harness.__varroE2E?.externalUrls;
        })
      ).toEqual(['https://github.com/settings/billing', 'https://github.com/settings/billing']);
      await page.keyboard.press('Escape');
      await expect(popup).toHaveCount(0);
      await expect(resets).toBeFocused();
      await warning.getByRole('button', { name: /Dismiss .* quota warning/ }).click();
      await expect(warning).toHaveCount(0);

      await page.reload();
      await expect(page.locator('.rich-composer')).toBeVisible();
      await updateQuota(page, [fiveHour, weekly]);
      await expect(warning).toHaveCount(0);
      fiveHour.resetAt = Date.now() + 5 * 60 * 60_000;
      await updateQuota(page, [fiveHour, weekly]);
      await expect(warning).toContainText('5-hour limit: 15% left');
      await expect(warning).not.toContainText('Weekly limit');
    });
  }
}

for (const width of [240, 260, 320, 480]) {
  test(`Codex sign-in shares one ${width}px row with the v2 notice`, async ({ page }) => {
    await page.clock.install();
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=blank&v1Migration=1&unbundled=1');
    const warning = page.locator('.chat-quota-warning');
    await expect(warning).toContainText('Update to OpenCode v2');
    const v2Box = (await warning.boundingBox())!;
    await page.evaluate(async () => {
      const path = '/src/webview/lib/state-model-selection.ts';
      // SAFETY: Vite serves this module from the isolated E2E harness.
      const { setSelectedModel } = (await import(path)) as {
        setSelectedModel(model: { providerID: string; modelID: string }): void;
      };
      setSelectedModel({ providerID: 'openai', modelID: 'gpt-4.1' });
    });
    await page.clock.runFor(1_000);
    const message: ExtensionMessage = {
      type: 'provider-limit/updated',
      payload: {
        directory: '/workspace/varro',
        status: {
          providerID: 'openai',
          modelID: 'gpt-4.1',
          status: 'unsupported',
          source: 'provider',
          checkedAt: await page.evaluate(() => Date.now()),
          note: 'Token sharing cannot read quotas',
          codexLoginRequired: { connectionID: 'connection-a' },
        },
      },
    };
    await page.evaluate(
      (data) => window.dispatchEvent(new MessageEvent('message', { data })),
      message
    );
    await expect(warning).toHaveCount(1);
    await expect(warning).toContainText('Sign in via Codex to see usage limits');
    expect(await warning.boundingBox()).toEqual(v2Box);
    // The whole text fits at every supported width.
    const link = warning.locator('.chat-quota-warning-usage');
    expect(await link.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    await page.clock.runFor(15_000);
    await expect(warning).toHaveCount(1);
    await expect(warning).toContainText('Update to OpenCode v2');
    expect(await warning.boundingBox()).toEqual(v2Box);
    await page.clock.runFor(15_000);
    await warning.getByRole('button', { name: 'Dismiss Codex sign-in notice' }).click();
    await expect(warning).toContainText('Update to OpenCode v2');
  });
}
