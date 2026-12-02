import { expect, test } from '@playwright/test';
import type { ExtensionMessage } from '../../src/shared/protocol';

test('hides the whole turn timer before it overlaps the composer footer controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 600 });
  await page.goto('/e2e/harness/index.html?scenario=busy-stop-send');
  await expect(page.locator('.toolbar-meta')).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'config/update',
          payload: {
            showTurnTimer: true,
            desktopSessionPaneSide: 'right',
            defaultPermissionMode: 'default',
            chatFontSize: 13,
            chatEditorFontSize: 13,
            chatFontFamily: '',
          },
        } satisfies ExtensionMessage,
      })
    )
  );
  await expect(page.locator('.toolbar-turn-timer')).toBeVisible();

  const measure = () =>
    page.locator('.toolbar-meta').evaluate((row) => {
      const box = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
      const slot = box('.toolbar-turn-timer-slot');
      const timer = box('.toolbar-turn-timer');
      const icon = box('.toolbar-turn-timer-icon');
      const value = box('.toolbar-turn-timer-value');
      return {
        shown: timer.top < slot.bottom,
        slotWidth: slot.width,
        timerWidth: timer.width,
        gapBefore: icon.left - box('.toolbar-meta-left > :last-child').right,
        gapAfter: box('.toolbar-meta-right').left - value.right,
      };
    });

  const shownStates: boolean[] = [];
  for (let width = 420; width >= 120; width -= 4) {
    await page.setViewportSize({ width, height: 600 });
    const layout = await measure();
    shownStates.push(layout.shown);
    if (layout.shown) {
      expect(layout.slotWidth, `slot at ${width}px`).toBeGreaterThanOrEqual(
        layout.timerWidth - 0.1
      );
      expect(layout.gapBefore, `gap before timer at ${width}px`).toBeGreaterThanOrEqual(7.5);
      expect(layout.gapAfter, `gap after timer at ${width}px`).toBeCloseTo(8, 0);
    }
  }
  expect(shownStates[0]).toBe(true);
  expect(shownStates.at(-1)).toBe(false);

  await page.setViewportSize({ width: 420, height: 600 });
  expect((await measure()).shown).toBe(true);
});
