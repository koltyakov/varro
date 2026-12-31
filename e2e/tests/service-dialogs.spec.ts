import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ServerStatus } from '../../src/shared/protocol';
import { postWebviewMessage } from './helpers';

const unavailable =
  'No OpenCode server is running on http://127.0.0.1:64737 and automatic startup is disabled.';

for (const theme of ['dark', 'light']) {
  async function inspect(page: Page, name: string, title: string) {
    await page.mouse.move(0, 0);
    const heading = page.getByRole('heading', { name: title, exact: true });
    await expect(heading).toBeVisible();
    const panel = page.locator('.server-status-surface, .service-dialog').filter({ has: heading });
    if (name === 'startup') {
      const background = await page
        .locator('body')
        .evaluate((element) => getComputedStyle(element).backgroundColor);
      await expect(panel).toHaveCSS('background-color', background);
    } else {
      await expect(panel).toHaveCSS(
        'background-color',
        theme === 'light' ? 'rgb(250, 251, 252)' : 'rgb(29, 31, 35)'
      );
    }
    for (const width of [300, 360, 478]) {
      await page.setViewportSize({ width, height: 620 });
      const overflow = await panel.evaluate((root) =>
        [
          root,
          ...root.querySelectorAll(
            '.server-status-content, .provider-connect-body, button, pre, h2'
          ),
        ]
          .filter((element) => element.scrollWidth > element.clientWidth + 1)
          .map((element) => element.className || element.tagName)
      );
      expect(overflow, `${name} at ${width}px`).toEqual([]);
      for (const symbol of await panel.locator('.service-symbol').all()) {
        const offset = await symbol.evaluate((element) => {
          const ring = element.getBoundingClientRect();
          const icon = element.querySelector('.ui-icon')!.getBoundingClientRect();
          return Math.hypot(
            icon.x + icon.width / 2 - ring.x - ring.width / 2,
            icon.y + icon.height / 2 - ring.y - ring.height / 2
          );
        });
        expect(offset, `${name} icon at ${width}px`).toBeLessThan(0.5);
      }
      await expect(heading).toBeInViewport({ ratio: 1 });
      await expect(panel.getByRole('button').last()).toBeInViewport({ ratio: 1 });
      await page.screenshot({
        path: test.info().outputPath(`${theme}-${name}-${width}.png`),
        animations: 'disabled',
      });
    }
  }

  test(`service recovery and setup fit the ${theme} sidebar`, async ({ page }) => {
    const status = (payload: ServerStatus) =>
      postWebviewMessage(page, { type: 'server/status', payload });
    await page.goto(`/e2e/harness/index.html?scenario=server-error-generic&theme=${theme}`);
    await page.getByText('Technical details').click();
    await inspect(page, 'diagnostics', 'OpenCode couldn’t start');
    await status({ state: 'error', message: unavailable });
    await expect(page.getByText(unavailable)).toBeVisible();
    await expect(page.getByRole('button')).toHaveText([
      'Restart OpenCode',
      'Open Settings',
      'Show Output',
    ]);
    await inspect(page, 'unavailable', 'OpenCode is unavailable');
    await status({
      state: 'error',
      message: 'The server hasn’t responded yet.',
      detail: { kind: 'server-unresponsive', retrying: true },
    });
    await inspect(page, 'retrying', 'OpenCode is not responding');
    await status({
      state: 'error',
      message: 'The server exited unexpectedly. Restart OpenCode to reconnect.',
      detail: { kind: 'server-crashed' },
    });
    await inspect(page, 'stopped', 'OpenCode stopped');
    await status({ state: 'starting', waitingForWindow: true });
    await inspect(page, 'startup', 'Waiting for another window');
  });

  test(`MCP reset can be cancelled without losing the ${theme} sign-in`, async ({ page }) => {
    await page.goto(`/e2e/harness/index.html?scenario=mcp-pickers&mcpAuth=1&theme=${theme}`);
    const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
    await composer.fill('/mcps at');
    await composer.press('Enter');
    await page.getByRole('button', { name: 'Sign in to atlassian' }).click();
    await expect(page.locator('.mcp-auth-status')).toContainText('Waiting for sign-in');
    await inspect(page, 'mcp', 'Authorize MCP server');
    await page.getByText('Use a code').click();
    const code = page.getByRole('textbox', { name: 'Authorization code' });
    await code.fill('test-code');
    const reset = page.getByRole('button', { name: 'Reset sign-in' });
    await reset.click();
    await expect(page.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await inspect(page, 'reset', 'Reset sign-in?');
    await page.keyboard.press('Escape');
    await expect(reset).toBeFocused();
    await expect(code).toBeVisible();
    await expect(code).toHaveValue('test-code');
  });

  for (const size of [32, 120]) {
    test(`${size} models keep search and save visible in the ${theme} sidebar`, async ({
      page,
    }) => {
      await page.goto(`/e2e/harness/index.html?scenario=blank&theme=${theme}&catalogSize=${size}`);
      await page.evaluate(() => {
        localStorage.setItem(
          'varro.addedModels',
          JSON.stringify([
            'openai:*',
            ...Array.from({ length: 14 }, (_, i) => `openai:catalog-${i}`),
          ])
        );
      });
      await page.reload();
      await page.getByLabel('GitHub Copilot / GPT-5 mini').first().click();
      await page.getByRole('button', { name: 'Manage models', exact: true }).click();
      await page
        .locator('.models-provider')
        .filter({ hasText: 'OpenAI' })
        .getByRole('button', { name: 'Add models' })
        .click();
      const dialog = page.getByRole('dialog', { name: 'Manage models' });
      const search = dialog.getByRole('textbox');
      const list = dialog.locator('.models-model-catalog-body');
      const rows = list.getByRole('checkbox');
      const initial = size === 120 ? 14 : 32;
      await expect(rows).toHaveCount(initial);
      await rows.first().uncheck();
      await expect(dialog).toContainText(`${initial - 1} selected · 1 unsaved change`);
      const save = dialog.getByRole('button', { name: 'Save changes' });
      await expect(save).toBeEnabled();
      await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await inspect(page, `catalog-${size}`, 'Manage models');
      for (const width of [300, 360, 478]) {
        await page.setViewportSize({ width, height: 450 });
        await expect(search).toBeInViewport({ ratio: 1 });
        await expect(save).toBeInViewport({ ratio: 1 });
        await expect(dialog.locator('.models-model-catalog-status')).toBeInViewport({ ratio: 1 });
        expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        expect(
          await dialog.evaluate((el) => el.scrollHeight - el.clientHeight)
        ).toBeLessThanOrEqual(1);
        expect(
          await list
            .locator('.models-model-catalog-row')
            .evaluateAll((items) => items.every((row) => row.getBoundingClientRect().height <= 37))
        ).toBe(true);
      }
      await search.fill('catalog-31');
      await expect(rows).toHaveCount(1);
      await expect(list).toContainText('Model 31');
      await rows.first().focus();
      await expect(page.getByRole('tooltip')).toHaveText('catalog-31');
      await dialog.getByRole('button', { name: 'Clear search' }).click();
      await expect(search).toBeFocused();
      await expect(rows).toHaveCount(initial);
      expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
    });
  }

  test(`updates and installation fit the ${theme} sidebar`, async ({ page }) => {
    await page.goto(
      `/e2e/harness/index.html?scenario=server-error-cli-path-invalid&theme=${theme}`
    );
    await inspect(page, 'path', 'Can’t find OpenCode');
    await page.goto(
      `/e2e/harness/index.html?scenario=server-error-update-blocked-sessions&theme=${theme}`
    );
    await inspect(page, 'hold', 'Update on hold');
    await page.goto(
      `/e2e/harness/index.html?scenario=server-error-update-failed-windows-lock&theme=${theme}`
    );
    await inspect(page, 'locked', 'Windows can’t update OpenCode');
    await page.goto(
      `/e2e/harness/index.html?scenario=server-error-update-blocked-setting&theme=${theme}`
    );
    await inspect(page, 'update', 'OpenCode needs an update');
    await page.goto(`/e2e/harness/index.html?scenario=server-error-missing-cli&theme=${theme}`);
    await inspect(page, 'welcome', 'Ask about your code');
    await page.getByRole('button', { name: 'Set up OpenCode' }).click();
    await inspect(page, 'install', 'Install OpenCode');
    await page.getByRole('button', { name: 'Run install in terminal' }).click();
    await inspect(page, 'detect', 'Looking for OpenCode...');
    await page.getByRole('button', { name: 'Choose an installed copy' }).click();
    await inspect(page, 'locate', 'Help Varro find OpenCode');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await postWebviewMessage(page, {
      type: 'server/status',
      payload: {
        state: 'error',
        message: 'OpenCode CLI not found in PATH',
        detail: {
          kind: 'cli-missing',
          installHost: { platform: 'win32', arch: 'x64', hasNpm: false, attachOnly: false },
        },
      } satisfies ServerStatus,
    });
    await page.getByRole('button', { name: 'Set up OpenCode' }).click();
    await inspect(page, 'windows', 'Get OpenCode for Windows');
  });

  test(`provider setup and browser sign-in fit the ${theme} sidebar`, async ({ page }) => {
    await page.goto(`/e2e/harness/index.html?scenario=free-model-setup&theme=${theme}`);
    await inspect(page, 'ready', 'OpenCode is ready');
    await page.getByRole('button', { name: 'Connect my own account instead' }).click();
    await inspect(page, 'services', 'Choose an AI service');
    await page.getByRole('button', { name: 'Use an API key' }).click();
    await expect(page.getByLabel('Search providers')).toBeVisible();
    await inspect(page, 'providers', 'Use an API key');
    await page.getByRole('option', { name: /OpenAI/i }).click();
    await expect(page.getByLabel('OpenAI API key')).toBeVisible();
    await inspect(page, 'key', 'Use an API key');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Sign in with ChatGPT' }).click();
    await inspect(page, 'signin', 'Sign in with ChatGPT');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('button', { name: 'Reopen sign-in page' })).toBeVisible();
    await inspect(page, 'browser', 'Finish in your browser');
  });
}
