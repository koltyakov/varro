import { expect, test } from '@playwright/test';

for (const platform of ['Macintosh', 'Windows NT 10.0', 'X11; Linux x86_64']) {
  test.describe(platform, () => {
    test.use({ userAgent: `Mozilla/5.0 (${platform})`, viewport: { width: 280, height: 650 } });

    test('session actions use compact text rows and platform menu colors', async ({ page }) => {
      await page.goto('/e2e/harness/index.html?scenario=session-search');
      await page.evaluate(() => {
        document.body.style.setProperty('--vscode-menu-background', '#202122');
        document.body.style.setProperty('--vscode-menu-selectionBackground', '#0078d4');
      });
      await page.locator('.session-item').first().click({ button: 'right' });
      const menu = page.getByRole('menu', { name: 'Session actions' });
      const rename = menu.getByRole('menuitem', { name: 'Rename', exact: true });
      await expect(menu).toBeInViewport({ ratio: 1 });
      await expect(rename).toHaveCSS('padding-inline-start', '12px');
      await expect(rename).toHaveCSS('padding-inline-end', '12px');
      await expect(rename).toHaveCSS('height', '24px');
      await rename.hover();
      if (platform === 'Macintosh') {
        await expect(menu).toHaveCSS('border-radius', '13px');
        const pin = menu.getByRole('menuitem', { name: 'Pin session' });
        const remove = menu.getByRole('menuitem', { name: 'Move to Recycle Bin' });
        for (const [colorScheme, text] of [
          ['dark', 'rgb(248, 248, 248)'],
          ['light', 'rgb(25, 25, 26)'],
        ] as const) {
          await page.emulateMedia({ colorScheme });
          await expect(pin).toHaveCSS('color', text);
          // Native menus highlight every row in the accent color, destructive ones included.
          for (const row of [remove, rename]) {
            await row.hover();
            await expect(row).toHaveCSS('background-color', 'rgb(0, 122, 255)');
            await expect(row).toHaveCSS('color', 'rgb(255, 255, 255)');
          }
        }
        await page.evaluate(() => document.body.classList.add('vscode-high-contrast'));
        await expect(menu).toHaveCSS('backdrop-filter', 'none');
      }
      await expect(menu).toHaveCSS('background-color', 'rgb(32, 33, 34)');
      await expect(rename).toHaveCSS('background-color', 'rgb(0, 120, 212)');
    });
  });
}

test('context menus reserve an icon column only while a leading icon is present', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');
  await page.locator('.session-item').first().click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Session actions' });
  const rename = menu.getByRole('menuitem', { name: 'Rename', exact: true });
  const pin = menu.getByRole('menuitem', { name: 'Pin session' });
  // The standard session commands are text-only. Simulate a command with a leading check.
  await pin.evaluate((button) => {
    const icon = document.createElement('span');
    icon.className = 'ui-icon';
    button.prepend(icon);
  });
  await expect(pin).toHaveCSS('padding-inline-start', '32px');
  await expect(rename).toHaveCSS('padding-inline-start', '32px');
  await expect(rename).toHaveCSS('padding-inline-end', '12px');
  await pin.locator('.ui-icon').evaluate((icon) => icon.remove());
  await expect(rename).toHaveCSS('padding-inline-start', '12px');
});

test.describe('dropdowns in a dark editor with light macOS appearance', () => {
  test.use({ userAgent: 'Mozilla/5.0 (Macintosh)', colorScheme: 'light' });

  test('the Folder and Nested dropdown keeps its editor styling', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=session-search&sparseHistory');
    await page.getByRole('button', { name: 'Session history: Folder' }).click();
    await page.getByRole('menuitem', { name: 'Check older sessions' }).click();
    const menu = page.locator('.session-history-scope-menu');
    await expect(menu).toHaveCSS('backdrop-filter', 'none');
    for (const name of ['Folder', 'Nested']) {
      const row = menu.getByRole('menuitemradio', { name, exact: true });
      await expect(row).toHaveCSS('padding-inline', '8px');
      await expect(row).toHaveCSS('min-height', '28px');
      await expect(row.locator('.ui-icon')).toHaveCSS('position', 'static');
    }
  });

  test('the reasoning dropdown keeps its toolbar layout', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=model-search');
    await page.getByLabel('Thinking level', { exact: true }).click();
    const picker = page.locator('.variant-popover');
    await expect(picker).toHaveCSS('backdrop-filter', 'none');
    await expect(picker).toHaveCSS('padding', '5px');
    await expect(picker.locator('.selected')).toHaveCSS('font-size', '12px');
    await expect(picker.locator('.selected')).toHaveCSS('padding-inline', '9px');
    await expect(picker.locator('button:not(.selected)').first()).toHaveCSS(
      'padding-inline',
      '9px'
    );
  });
});
