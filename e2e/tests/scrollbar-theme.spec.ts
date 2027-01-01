import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { postWebviewMessage, waitForHarnessStartup } from './helpers';
import { answerSideQuestion, captureSideQuestions, sidePanel } from './side-question-fixture';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

async function setEditorThumb(page: Page, color: string) {
  await page.evaluate((value) => {
    document.documentElement.style.setProperty('--vscode-scrollbarSlider-hoverBackground', value);
  }, color);
}

async function thumbColor(scrollport: Locator) {
  await expect(scrollport).toBeVisible();
  return scrollport.evaluate(
    (element) => getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor
  );
}

for (const theme of ['dark', 'light']) {
  const editorThumb = theme === 'dark' ? 'rgba(100, 100, 100, 0.7)' : 'rgb(95, 123, 148)';

  test(`${theme} sessions, chat and side questions share a thumb across widths`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 475, height: 600 });
    await page.goto(`/e2e/harness/index.html?scenario=session-list-load&theme=${theme}`);
    const thumb = page.locator('.session-list-scrollbar-thumb:visible').first();
    await expect(thumb).toBeVisible();
    const fallback = await thumb.evaluate((el) => {
      const context = document.createElement('canvas').getContext('2d')!;
      context.fillStyle = getComputedStyle(el).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    });
    expect(fallback).toEqual(theme === 'dark' ? [95, 95, 96, 255] : [169, 169, 169, 255]);
    await setEditorThumb(page, editorThumb);
    await expect(thumb).toHaveCSS('background-color', editorThumb);

    await page.goto(`/e2e/harness/index.html?scenario=large-transcript&theme=${theme}`);
    await setEditorThumb(page, editorThumb);
    const composer = page.getByRole('textbox', { name: 'Message composer' });
    await expect(composer).toBeVisible();
    await captureSideQuestions(page);
    await composer.fill('/btw What changed?');
    await composer.press('Enter');
    await expect(sidePanel(page).getByRole('status')).toBeVisible();
    await answerSideQuestion(page, 'A long answer.\n\n'.repeat(50));
    await expect(sidePanel(page).locator('.side-question-answer')).toBeVisible();
    for (const width of [475, 1500]) {
      await page.setViewportSize({ width, height: 600 });
      expect(await thumbColor(page.locator('.interactive-list'))).toBe(editorThumb);
      expect(await thumbColor(page.locator('.side-question-body'))).toBe(editorThumb);
    }
  });

  test(`${theme} model, MCP and skill settings use the chat thumb`, async ({ page }) => {
    await page.setViewportSize({ width: 475, height: 500 });
    await page.goto(
      `/e2e/harness/index.html?scenario=mcp-pickers&manyIntegrations=1&theme=${theme}`
    );
    await waitForHarnessStartup(page);
    await setEditorThumb(page, editorThumb);
    expect(await thumbColor(page.locator('.interactive-list'))).toBe(editorThumb);
    for (const type of ['command/open-mcp-settings', 'command/open-skill-settings'] as const) {
      await postWebviewMessage(page, { type });
      expect(await thumbColor(page.locator('.mcp-settings-body'))).toBe(editorThumb);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
    }
    await page.getByLabel('GitHub Copilot / GPT-5 mini').first().click();
    await page.getByRole('button', { name: 'Manage models', exact: true }).click();
    const models = page.locator('.models-body');
    expect(await thumbColor(models)).toBe(editorThumb);
    await page.setViewportSize({ width: 1500, height: 600 });
    expect(await thumbColor(models)).toBe(editorThumb);

    const highContrast = theme === 'dark' ? 'high-contrast' : 'high-contrast-light';
    await page.evaluate(
      (kind) => document.documentElement.classList.add(`theme-${kind}`),
      highContrast
    );
    await postWebviewMessage(page, { type: 'theme/update', payload: { theme: highContrast } });
    await expect
      .poll(() => thumbColor(models))
      .toBe(theme === 'dark' ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)');
  });
}
