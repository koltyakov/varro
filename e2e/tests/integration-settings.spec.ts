import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { postWebviewMessage, waitForHarnessStartup } from './helpers';

const SCENARIO = '/e2e/harness/index.html?scenario=mcp-pickers&manyIntegrations=1';

async function openPage(page: Page) {
  await page.setViewportSize({ width: 465, height: 850 });
  await page.goto(SCENARIO);
  await waitForHarnessStartup(page);
}

// Toggle items must stay concentric with their frame.
async function expectConcentricToggle(page: Page, selector: string) {
  const radii = await page.locator(selector).evaluate((frame) => {
    const outer = getComputedStyle(frame);
    const item = getComputedStyle(frame.querySelector('button')!);
    return {
      expected:
        parseFloat(outer.borderTopLeftRadius) -
        parseFloat(outer.borderTopWidth) -
        parseFloat(outer.paddingTop),
      inner: parseFloat(item.borderTopLeftRadius),
    };
  });
  expect(radii.expected).toBeGreaterThan(0);
  expect(radii.inner).toBe(radii.expected);
}

async function expectDialogActions(dialog: Locator, submitLabel: string) {
  const actions = dialog.locator('.mcp-settings-form-actions button');
  await expect(actions).toHaveText(['Cancel', submitLabel]);
  const measurements = await actions.evaluateAll((buttons) =>
    buttons.map((button) => {
      const frame = button.getBoundingClientRect();
      const label = button.querySelector('span:not(.ui-icon)')!.getBoundingClientRect();
      return {
        offset: Math.abs(label.top + label.height / 2 - frame.top - frame.height / 2),
        labelHeight: label.height,
        lineHeight: parseFloat(getComputedStyle(button).lineHeight),
      };
    })
  );
  for (const { offset, labelHeight, lineHeight } of measurements) {
    // A centered line box can still leave the visible letters too high.
    expect(labelHeight).toBeLessThan(lineHeight);
    expect(offset).toBeLessThan(0.5);
  }
}

async function isScrollable(page: Page, selector: string) {
  return page
    .locator(selector)
    .evaluate((element) => element.scrollHeight > element.clientHeight + 1);
}

test('MCP picker keeps many servers searchable and scrollable with Manage in its header', async ({
  page,
}, testInfo) => {
  await openPage(page);
  await page.getByRole('button', { name: /MCPs? enabled/i }).click();
  const picker = page.locator('.dropdown-menu');
  const header = picker.locator('.dropdown-header');
  await expect(header.getByRole('button', { name: 'Manage', exact: true })).toBeVisible();
  await expect(picker.locator('.dropdown-footer')).toHaveCount(0);
  await expect(picker.getByRole('textbox', { name: 'Search MCPs' })).toBeFocused();
  // Measure the layout height without rounding from the opening transform.
  const height = await picker.evaluate((element) => parseFloat(getComputedStyle(element).height));
  expect(height).toBeLessThanOrEqual(396);
  expect(await isScrollable(page, '.mcp-picker-list')).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath('01-mcp-picker-many.png'),
    animations: 'disabled',
  });

  await picker.getByRole('textbox', { name: 'Search MCPs' }).fill('git');
  await expect(picker.locator('.mcp-picker-server')).toHaveCount(2);
  // Errors stay on one row as an icon whose message appears on hover.
  await expect(picker).not.toContainText('CLI not authenticated');
  const githubLine = picker.locator('.mcp-picker-server-line').filter({ hasText: 'github' });
  expect((await githubLine.boundingBox())!.height).toBeLessThan(40);
  await githubLine.locator('.mcp-error-hint').hover();
  await expect(page.getByRole('tooltip')).toHaveText('CLI not authenticated');
  await page.screenshot({
    path: testInfo.outputPath('02-mcp-picker-search.png'),
    animations: 'disabled',
  });

  await header.getByRole('button', { name: 'Manage', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'MCP settings' })).toBeVisible();
});

test('MCP settings lists many servers with search and both ways to add one', async ({
  page,
}, testInfo) => {
  await openPage(page);
  await page.getByRole('button', { name: /MCPs? enabled/i }).click();
  await page.locator('.dropdown-header').getByRole('button', { name: 'Manage' }).click();
  const panel = page.getByRole('region', { name: 'MCP settings' });
  await expect(panel.locator('.mcp-settings-server')).toHaveCount(39);
  await expectConcentricToggle(page, '.mcp-settings-panel [role="tablist"]');
  await expect(panel.getByRole('button', { name: 'Open OpenCode config' })).toHaveCount(0);
  await expect(panel).not.toContainText('Login required');
  await expect(panel).not.toContainText('CLI not authenticated');
  await panel.getByRole('img', { name: 'Login required' }).hover();
  await expect(page.getByRole('tooltip')).toHaveText('Login required');
  await page.screenshot({
    path: testInfo.outputPath('03-mcp-settings-many.png'),
    animations: 'disabled',
  });
  await page.mouse.move(0, 0);

  await panel.getByRole('textbox', { name: 'Search MCP servers' }).fill('cloud');
  await expect(panel.locator('.mcp-settings-server')).toHaveCount(1);
  await page.screenshot({
    path: testInfo.outputPath('04-mcp-settings-search.png'),
    animations: 'disabled',
  });
  await panel.getByRole('button', { name: 'Clear search' }).click();

  const enabledCount = await panel.locator('.mcp-settings-server input:checked').count();
  const hideDisabled = panel.getByRole('checkbox', {
    name: `Hide disabled (${39 - enabledCount})`,
  });
  await hideDisabled.check();
  await expect(panel.locator('.mcp-settings-server')).toHaveCount(enabledCount);
  await page.screenshot({
    path: testInfo.outputPath('04b-mcp-settings-hide-disabled.png'),
    animations: 'disabled',
  });
  await hideDisabled.uncheck();
  await expect(panel.locator('.mcp-settings-server')).toHaveCount(39);

  await panel.getByRole('tab', { name: 'This project' }).click();
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add MCP server' });
  await expect(dialog).toContainText('Scope: This project');
  await expectDialogActions(dialog, 'Start setup chat');
  const prompt = dialog.getByRole('textbox', { name: 'Which server do you want to add?' });
  await expect(prompt).toBeFocused();
  const describeHeight = (await prompt.boundingBox())!.height;
  const dialogHeight = (await dialog.boundingBox())!.height;
  await prompt.fill('The official GitHub MCP server, using my GITHUB_TOKEN');
  await page.screenshot({
    path: testInfo.outputPath('05-mcp-settings-add-describe.png'),
    animations: 'disabled',
  });

  await dialog.getByRole('button', { name: 'Paste JSON' }).click();
  await expect(dialog.getByRole('textbox', { name: 'MCP JSON' })).toBeFocused();
  await expectDialogActions(dialog, 'Add MCP servers');
  // Both modes share one field height, so switching does not resize the dialog.
  expect((await dialog.getByRole('textbox', { name: 'MCP JSON' }).boundingBox())!.height).toBe(
    describeHeight
  );
  expect((await dialog.boundingBox())!.height).toBe(dialogHeight);
  await expectConcentricToggle(page, '.mcp-add-dialog .mcp-settings-segmented');
  await dialog
    .getByRole('textbox', { name: 'MCP JSON' })
    .fill(
      '{\n  "context8": {\n    "type": "remote",\n    "url": "https://example.com/mcp"\n  }\n}'
    );
  await expect(dialog).toContainText('Detected servers: context8.');
  await page.screenshot({
    path: testInfo.outputPath('06-mcp-settings-add-json.png'),
    animations: 'disabled',
  });

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(panel).toBeVisible();

  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  await prompt.fill('The official GitHub MCP server, using my GITHUB_TOKEN');
  await dialog.getByRole('button', { name: 'Start setup chat' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await expect(
    page
      .getByRole('log', { name: 'Chat messages' })
      .getByText('The official GitHub MCP server, using my GITHUB_TOKEN')
  ).toBeVisible();
  const created = await page.evaluate(
    () =>
      // SAFETY: The isolated harness records every request it serves on window.__varroE2E.
      (
        window as Window & {
          __varroE2E?: { requests: Array<{ method: string; path: string; body?: unknown }> };
        }
      ).__varroE2E?.requests.filter(
        (request) => request.method === 'POST' && /^\/session(?:\?|$)/.test(request.path)
      ) ?? []
  );
  expect(created.at(-1)?.body).toEqual(
    expect.objectContaining({
      metadata: expect.objectContaining({
        varro: expect.objectContaining({ setup: { kind: 'mcp', scope: 'project' } }),
      }),
    })
  );
  await page.screenshot({
    path: testInfo.outputPath('07-mcp-setup-chat.png'),
    animations: 'disabled',
  });
});

test('MCP and skill row menus hide, restore, and delete entries', async ({ page }, testInfo) => {
  await openPage(page);
  await postWebviewMessage(page, { type: 'command/open-mcp-settings' });
  const rows = page.locator('.mcp-settings-server');
  const row = (name: string) => rows.filter({ has: page.getByText(name, { exact: true }) });
  const menu = page.getByRole('menu');
  const action = (name: string) => menu.getByRole('menuitem', { name, exact: true });
  const capture = async (name: string) => {
    await expect(menu).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(name), animations: 'disabled' });
  };
  const browser = row('browser-bridge');
  await expect(rows).toHaveCount(39);
  await browser.click({ button: 'right' });
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Show definition',
    'Hide from list',
    'Delete MCP server',
  ]);
  await capture('01-mcp-menu.png');
  await action('Hide from list').click();
  await expect(browser).toHaveCount(0);
  await row('aws-docs').click({ button: 'right' });
  await action('Hide from list').click();
  await page.getByRole('checkbox', { name: 'Show hidden (2)' }).check();
  await expect(row('aws-docs').getByRole('checkbox')).toBeChecked();
  await expect(browser).toHaveClass(/is-hidden/);
  await browser.click({ button: 'right' });
  await expect(action('Show in list')).toBeVisible();
  await capture('02-mcp-show-hidden.png');
  await action('Show in list').click();
  await page.getByRole('checkbox', { name: 'Show hidden (1)' }).uncheck();
  await expect(browser).toBeVisible();
  await page.setViewportSize({ width: 300, height: 530 });
  const control = row('control');
  await control.click({ button: 'right', position: { x: 264, y: 3 } });
  await capture('04-narrow.png');
  const box = (await menu.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(292);
  expect(box.y + box.height).toBeLessThanOrEqual(522);
  await action('Delete MCP server').click();
  await expect(control).toHaveCount(0);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.setViewportSize({ width: 465, height: 850 });
  // The picker leaves out the hidden aws-docs. The deleted server stays until OpenCode reloads.
  await page.getByRole('button', { name: /of 38 MCPs enabled/ }).click();
  const picker = page.locator('.mcp-picker-menu');
  await expect(picker.locator('.mcp-picker-server')).toHaveCount(38);
  await expect(picker).not.toContainText('aws-docs');
  await page.screenshot({
    path: testInfo.outputPath('05-mcp-picker-hidden.png'),
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
  await postWebviewMessage(page, { type: 'command/open-skill-settings' });
  await expect(rows).toHaveCount(34);
  const review = row('code-review');
  await review.click({ button: 'right', position: { x: 188, y: 26 } });
  await capture('03-skill-menu.png');
  await action('Hide from list').click();
  await expect(review).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Show hidden (1)' }).check();
  const checkbox = review.getByRole('checkbox');
  await checkbox.press('Shift+F10');
  await expect(action('Show definition')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(checkbox).toBeFocused();
  await review.getByRole('button', { name: 'More actions for code-review' }).click();
  await action('Delete skill').click();
  await expect(review).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /Show hidden/ })).toHaveCount(0);
});

test('a skill hidden in settings leaves the composer list until it is restored', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 465, height: 850 });
  await page.goto(`${SCENARIO}&skillCommand=1`);
  await waitForHarnessStartup(page);
  const editor = page.getByRole('textbox', { name: 'Message composer' });
  const suggestion = page.locator('.composer-completion-title').getByText('control', {
    exact: true,
  });
  const row = page
    .locator('.mcp-settings-server')
    .filter({ has: page.getByText('control', { exact: true }) });
  const toggleHidden = async (name: string) => {
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  const back = page.getByRole('button', { name: 'Back', exact: true });

  await editor.fill('/skills ');
  await expect(suggestion).toBeVisible();

  await postWebviewMessage(page, { type: 'command/open-skill-settings' });
  await toggleHidden('Hide from list');
  await expect(row).toHaveCount(0);
  await back.click();
  await editor.fill('/skills c');
  await expect(editor).toHaveText('/skills c');
  await expect(suggestion).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('06-skill-hidden-composer.png'),
    animations: 'disabled',
  });

  await postWebviewMessage(page, { type: 'command/open-skill-settings' });
  await page.getByRole('checkbox', { name: 'Show hidden (1)' }).check();
  await toggleHidden('Show in list');
  await back.click();
  await editor.fill('/skills ');
  await expect(suggestion).toBeVisible();
});

test('Skill settings lists many skills with search, hide disabled, and Add', async ({
  page,
}, testInfo) => {
  await openPage(page);
  await postWebviewMessage(page, { type: 'command/open-skill-settings' });
  const panel = page.getByRole('region', { name: 'Skill settings' });
  await expect(panel.locator('.mcp-settings-server')).toHaveCount(34);
  await expect(panel).toContainText('Hide disabled (6)');
  await expect(
    panel.getByRole('checkbox', { name: 'browser-bridge MCP', exact: true })
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('08-skill-settings-many.png'),
    animations: 'disabled',
  });

  // Matches IDs and descriptions: architecture-review, code-review, and terraform.
  await panel.getByRole('textbox', { name: 'Search skills' }).fill('review');
  await expect(panel.locator('.mcp-settings-server')).toHaveCount(3);
  await page.screenshot({
    path: testInfo.outputPath('09-skill-settings-search.png'),
    animations: 'disabled',
  });
  await panel.getByRole('button', { name: 'Clear search' }).click();

  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add skill' });
  await expect(dialog).toContainText('Scope: Global');
  await expectDialogActions(dialog, 'Start setup chat');
  await dialog
    .getByRole('textbox', { name: 'What should the skill do?' })
    .fill('A skill that writes release notes from merged pull requests');
  await page.screenshot({
    path: testInfo.outputPath('10-skill-settings-add.png'),
    animations: 'disabled',
  });
});
