/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: This E2E callback updates protocol-shaped MCP state owned by the controlled harness fixture. */
import { expect, test } from '@playwright/test';
import type { ExtensionMessage } from '../../src/shared/protocol';
import { getE2EState, waitForHarnessStartup } from './helpers';

for (const action of ['Sign out', 'Switch account'] as const) {
  test(`${action} clears a connected MCP login without changing its configuration`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 850 });
    await page.goto('/e2e/harness/index.html?scenario=mcp-pickers&mcpAccount=1');
    await page.getByRole('button', { name: /MCPs? enabled/i }).click();
    const picker = page.locator('.dropdown-menu');
    await expect(
      picker.getByRole('button', { name: 'atlassian connected', exact: true })
    ).toBeVisible();
    await expect(
      picker.getByRole('button', { name: 'Sign out of browser-bridge', exact: true })
    ).toHaveCount(0);
    const selection = await page.evaluate(() => localStorage.getItem('varro.sessionSelectedMcps'));
    const line = picker.locator('.mcp-picker-server-line').filter({ hasText: 'atlassian' });
    const positions = await line.evaluate((element) => {
      const selectors = [
        '.dropdown-name',
        '[aria-label="Switch account for atlassian"]',
        '[aria-label="Sign out of atlassian"]',
        '.mcp-status-tag',
      ];
      return selectors.map((selector) => {
        const bounds = element.querySelector(selector)!.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          center: bounds.top + bounds.height / 2,
          width: bounds.width,
        };
      });
    });
    expect(positions[0]!.width).toBeGreaterThan(40);
    for (let index = 1; index < positions.length; index += 1) {
      expect(Math.abs(positions[index]!.center - positions[0]!.center)).toBeLessThan(1);
      expect(positions[index - 1]!.right).toBeLessThanOrEqual(positions[index]!.left);
    }
    expect(await picker.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
    await page.screenshot({ path: testInfo.outputPath('mcp-account-actions.png') });
    const control = picker.getByRole('button', {
      name: action === 'Sign out' ? 'Sign out of atlassian' : 'Switch account for atlassian',
      exact: true,
    });
    if (action === 'Sign out') await control.press('Enter');
    else await control.click();
    await expect(picker).toBeVisible();
    if (action === 'Sign out') {
      await expect(picker).toContainText('Signed out of atlassian');
      await expect(
        picker.getByRole('button', { name: 'Sign in to atlassian', exact: true })
      ).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    } else {
      const dialog = page.getByRole('dialog', { name: 'Authorize MCP server' });
      await expect(dialog).toContainText('Choose the other account or customer tenant');
      await expect(dialog).toContainText('does not sign you out of that website');
      await expect
        .poll(() =>
          getE2EState(
            page,
            () =>
              (
                window as Window & {
                  __varroE2E?: { externalUrls: string[] };
                }
              ).__varroE2E?.externalUrls.length ?? 0
          )
        )
        .toBe(1);
      await page.evaluate(() => {
        const update = (
          window as Window & {
            __varroE2E?: {
              updateMcpStatus?: (name: string, status: { status: 'connected' }) => void;
            };
          }
        ).__varroE2E?.updateMcpStatus;
        if (!update) throw new Error('MCP account-switch fixture is unavailable');
        update('atlassian', { status: 'connected' });
      });
      await expect(dialog).toContainText('Authorization successful');
      await dialog.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(
        picker.getByRole('button', { name: 'Switch account for atlassian', exact: true })
      ).toBeVisible();
    }
    expect(await page.evaluate(() => localStorage.getItem('varro.sessionSelectedMcps'))).toBe(
      selection
    );
    await expect(
      picker.getByRole('button', { name: 'browser-bridge connected', exact: true })
    ).toBeVisible();
    const writes = await getE2EState(
      page,
      () =>
        (
          window as Window & {
            __varroE2E?: { requests: Array<{ method: string; path: string }> };
          }
        ).__varroE2E?.requests
          .filter(
            (request) => request.path.startsWith('/mcp/atlassian/') && request.method !== 'GET'
          )
          .map((request) => `${request.method} ${request.path}`) ?? []
    );
    expect(writes).toEqual(
      action === 'Sign out'
        ? ['POST /mcp/atlassian/disconnect', 'DELETE /mcp/atlassian/auth']
        : [
            'POST /mcp/atlassian/disconnect',
            'DELETE /mcp/atlassian/auth',
            'POST /mcp/atlassian/auth',
          ]
    );
  });
}

for (const scope of ['Global', 'This project'] as const) {
  test(`adds MCP JSON to ${scope} from the empty-state management screen`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 850 });
    await page.goto('/e2e/harness/index.html?scenario=mcp-pickers&mcpEmpty=1');
    const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
    await composer.fill(scope === 'Global' ? '/mcp' : '/mcps');
    await composer.press('Enter');
    const settings = page.getByRole('region', { name: 'MCP settings', exact: true });
    await expect(settings).toBeVisible();
    await expect(settings).toContainText('No MCP servers configured.');
    await expect(page.locator('.dropdown-menu')).toHaveCount(0);
    await expect(
      settings.getByRole('button', { name: 'Open OpenCode config', exact: true })
    ).toHaveCount(0);
    await settings.getByRole('tab', { name: scope, exact: true }).click();
    await settings.getByRole('button', { name: 'Add', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add MCP server', exact: true });
    await expect(dialog).toContainText(`Scope: ${scope}`);
    await dialog.getByRole('button', { name: 'Paste JSON', exact: true }).click();
    await expect(dialog.getByRole('textbox', { name: 'MCP JSON', exact: true })).toHaveAttribute(
      'placeholder',
      /\n  "browser-bridge": \{/
    );
    const json =
      scope === 'Global'
        ? '{"url":"https://example.com/mcp"}'
        : '{"mcpServers":{"docs":{"command":"npx","args":["-y","docs-mcp"]}}}';
    await dialog.getByRole('textbox', { name: 'MCP JSON', exact: true }).fill(json);
    if (scope === 'Global') {
      await expect(
        dialog.getByRole('button', { name: 'Add MCP servers', exact: true })
      ).toBeDisabled();
      await dialog.getByRole('textbox', { name: 'Server name', exact: true }).fill('docs');
    }
    await expect(dialog).toContainText('Detected servers: docs.');
    await dialog.getByRole('button', { name: 'Add MCP servers', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(settings).toContainText(`Added docs to ${scope}.`);
    await expect(settings.getByRole('checkbox', { name: 'docs', exact: true })).toBeChecked();
    const requests = await getE2EState(
      page,
      () =>
        (
          window as Window & {
            __varroE2E?: { requests: Array<{ path: string; body?: unknown }> };
          }
        ).__varroE2E?.requests.filter((request) => request.path.startsWith('/varro/mcp-config')) ??
        []
    );
    const importBody =
      scope === 'Global' ? { scope: 'global', json, name: 'docs' } : { scope: 'project', json };
    expect(requests).toEqual([
      {
        method: 'POST',
        path: '/varro/mcp-config',
        body: importBody,
      },
    ]);
    expect(await settings.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
    await page.screenshot({ path: testInfo.outputPath('mcp-json-import.png') });
  });
}

for (const [width, command] of [
  [390, '/mcp'],
  [500, '/mcps'],
] as const) {
  test(`${command} keeps sign-in usable with long errors at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/e2e/harness/index.html?scenario=mcp-pickers&mcpAuth=1');
    const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
    await composer.fill(`${command} at`);
    await composer.press('Enter');
    const picker = page.locator('.dropdown-menu');
    await expect(picker).toBeVisible();
    await expect(composer).toBeEmpty();
    await expect(picker.getByRole('textbox', { name: 'Search MCPs' })).toHaveValue('at');
    await expect(picker.locator('.dropdown-name')).toHaveText('atlassian');
    const server = picker.locator('.mcp-picker-server').filter({ hasText: 'atlassian' });
    const toggle = server.getByRole('button', { name: 'atlassian', exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(
      await getE2EState(
        page,
        () =>
          (window as Window & { __varroE2E?: { externalUrls: string[] } }).__varroE2E
            ?.externalUrls ?? []
      )
    ).toEqual([]);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(server.locator('.mcp-picker-action')).toHaveText('Sign in');
    await expect(server.locator('.mcp-status-tag')).toHaveCount(0);
    await expect(server.locator('.mcp-error-hint')).toHaveCount(0);
    const geometry = await server.evaluate((element) => {
      const name = element.querySelector('.dropdown-name')!;
      const bounds = element.getBoundingClientRect();
      const nameBounds = name.getBoundingClientRect();
      return {
        overflows: element.scrollWidth > element.clientWidth,
        nameWidth: nameBounds.width,
        nameInside: nameBounds.left >= bounds.left && nameBounds.right <= bounds.right,
      };
    });
    expect(geometry.overflows).toBe(false);
    expect(geometry.nameWidth).toBeGreaterThan(40);
    expect(geometry.nameInside).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('mcp-sign-in-picker.png') });
    await server.getByRole('button', { name: 'Sign in to atlassian', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Authorize MCP server' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('updates automatically');
    await dialog.locator('summary').click();
    const code = dialog.getByRole('textbox', { name: 'Authorization code' });
    await code.click();
    await code.fill('test-oauth-code');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(picker).toBeVisible();
    await server.getByRole('button', { name: 'Sign in to atlassian', exact: true }).click();
    await dialog.locator('summary').click();
    await code.fill('test-oauth-code');
    await dialog.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(dialog).toContainText('Authorization successful');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('button', { name: /atlassian connected/ })).toBeVisible();
    await expect(page.locator('.user-message-card')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);
    await page.getByRole('button', { name: /MCPs? enabled/i }).click();
    await expect(picker.locator('.dropdown-name')).toHaveCount(3);
  });
}

test('opens the MCP picker and syncs connection requests', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers');

  await page.getByRole('button', { name: /MCPs? enabled/i }).click();

  await expect(page.getByText('chrome', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in to figma', exact: true })).toBeVisible();
  await expect(page.getByText('cli not authenticated', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('img', { name: 'CLI not authenticated', exact: true })).toBeVisible();
  const mcpList = page.locator('.model-picker-list');
  await expect(mcpList.locator('.dropdown-item').first()).toHaveCSS('border-radius', '0px');

  await mcpList.getByRole('button', { name: /github/i }).click();

  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('varro.sessionSelectedMcps')))
    .toContain('github');
  await expect(mcpList.getByRole('button', { name: /github connected/i })).toBeVisible();

  await mcpList.getByRole('button', { name: /github connected/i }).click();

  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: { requests: Array<{ method: string; path: string }> };
          }
        ).__varroE2E;
        return (
          value?.requests
            .filter((request) => request.path.startsWith('/mcp/github/'))
            .map((request) => `${request.method} ${request.path}`) || []
        );
      })
    )
    .toEqual(['POST /mcp/github/connect', 'POST /mcp/github/disconnect']);
});

test('recognizes a completed browser callback without asking for an authorization code', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers&mcpAuth=1');
  const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
  await composer.fill('/mcps at');
  await composer.press('Enter');
  await page.getByRole('button', { name: 'Sign in to atlassian', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Authorize MCP server' });
  await expect(dialog).toContainText('updates automatically');
  await expect(dialog.getByRole('textbox', { name: 'Authorization code' })).not.toBeVisible();
  await expect
    .poll(() =>
      getE2EState(
        page,
        () =>
          (window as Window & { __varroE2E?: { externalUrls: string[] } }).__varroE2E?.externalUrls
            .length ?? 0
      )
    )
    .toBe(1);
  await page.evaluate(() => {
    const harness = (
      window as Window & {
        __varroE2E?: { updateMcpStatus?: (name: string, status: { status: 'connected' }) => void };
      }
    ).__varroE2E;
    if (!harness?.updateMcpStatus) throw new Error('MCP callback fixture is unavailable');
    harness.updateMcpStatus('atlassian', { status: 'connected' });
  });
  await expect(dialog).toContainText('Authorization successful');
  await expect(dialog).toContainText('atlassian is connected');
  await expect(dialog.getByRole('textbox', { name: 'Authorization code' })).toHaveCount(0);
  expect(
    await getE2EState(
      page,
      () =>
        (
          window as Window & { __varroE2E?: { requests: Array<{ path: string }> } }
        ).__varroE2E?.requests.filter((request) => request.path.endsWith('/auth/callback')) ?? []
    )
  ).toEqual([]);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'atlassian connected', exact: true })
  ).toBeVisible();
});

test('restores preselected MCPs after reload', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers');

  const mcpButton = page.getByRole('button', { name: /MCPs? enabled/i });
  await mcpButton.click();

  await expect(page.getByRole('button', { name: /chrome connected/i })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.reload();
  await mcpButton.click();

  await expect(page.getByRole('button', { name: /chrome connected/i })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('varro.sessionSelectedMcps')))
    .toContain('chrome');
});

for (const width of [390, 1050]) {
  test(`opens a separate MCP settings screen at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/e2e/harness/index.html?scenario=mcp-pickers');
    const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
    await composer.fill('Keep this draft');
    const mcpButton = page.getByRole('button', { name: /MCPs? enabled/i });
    await mcpButton.click();
    const popup = page.locator('.dropdown-menu');
    await expect(popup.locator('select')).toHaveCount(0);
    await expect(popup.getByRole('button')).toHaveCount(6);
    await popup
      .locator('.dropdown-header')
      .getByRole('button', { name: 'Manage', exact: true })
      .click();
    const settings = page.getByRole('region', { name: 'MCP settings', exact: true });
    await expect(settings).toBeVisible();
    await expect(settings.getByRole('heading', { name: 'This session', exact: true })).toHaveCount(
      0
    );
    await expect(settings).not.toContainText('Connections are shared');
    await expect(mcpButton).not.toBeVisible();
    await expect(popup).toHaveCount(0);
    await expect(settings.locator('select')).toHaveCount(0);
    const projectTab = settings.getByRole('tab', { name: 'This project', exact: true });
    const globalTab = settings.getByRole('tab', { name: 'Global', exact: true });
    const server = settings.getByRole('checkbox', { name: 'playwright', exact: true });
    const useGlobal = settings.getByRole('button', {
      name: 'Use global setting for playwright',
      exact: true,
    });
    await expect(globalTab).toHaveAttribute('aria-selected', 'true');
    await expect(server).not.toBeChecked();
    await server.check();
    await expect(server).toBeEnabled();
    await expect(server).toBeChecked();
    await projectTab.click();
    await expect(server).toBeChecked();
    await expect(useGlobal).toHaveCount(0);
    await server.uncheck();
    await expect(server).toBeEnabled();
    await expect(server).not.toBeChecked();
    await expect(useGlobal).toBeVisible();
    await globalTab.click();
    await expect(server).toBeChecked();
    await expect(settings).toContainText('Off in this project');
    await projectTab.click();
    expect(await settings.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
    await page.screenshot({ path: testInfo.outputPath('mcp-settings.png') });
    await useGlobal.click();
    await expect(useGlobal).toHaveCount(0);
    await expect(server).toBeChecked();
    await settings.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(settings).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText('Keep this draft');
    await mcpButton.click();
    await popup
      .locator('.dropdown-header')
      .getByRole('button', { name: 'Manage', exact: true })
      .click();
    await expect(settings).toBeVisible();
    await settings.getByRole('heading', { name: 'MCP settings', exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await expect(mcpButton).toBeVisible();
    await expect(composer).toBeFocused();
  });
}

test('toolbar pickers stay anchored to their triggers with a quota warning', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 465, height: 850 });
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers');
  await waitForHarnessStartup(page);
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
        usageLimitResets: { availableCount: 3, credits: null },
        windows: [
          {
            id: 'seven_day',
            label: 'Weekly limit',
            unit: 'unknown',
            remaining: 8,
            limit: 100,
            resetAt: checkedAt + 76 * 60 * 60_000,
          },
        ],
      },
    },
  };
  await page.evaluate(
    (data) => window.dispatchEvent(new MessageEvent('message', { data })),
    message
  );
  const warning = page.locator('.chat-quota-warning');
  await expect(warning).toContainText('Weekly limit: 8% left');

  // The MCP popup floats above its toolbar count, right-aligned to the composer like the limits popup.
  const mcpTrigger = page.getByRole('button', { name: /MCPs? enabled/i });
  const mcpMenu = page.locator('.mcp-picker-menu');
  await mcpTrigger.click();
  await expect(mcpMenu).toBeVisible();
  await expect
    .poll(async () => {
      const [menuBox, triggerBox, frameBox] = await Promise.all([
        mcpMenu.boundingBox(),
        mcpTrigger.boundingBox(),
        page.locator('.chat-input-container').boundingBox(),
      ]);
      if (!menuBox || !triggerBox || !frameBox) return false;
      return (
        menuBox.y + menuBox.height <= triggerBox.y &&
        Math.abs(menuBox.x + menuBox.width - (frameBox.x + frameBox.width)) <= 1 &&
        menuBox.width < frameBox.width
      );
    })
    .toBe(true);
  await mcpMenu.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished))
  );
  await page.screenshot({ path: testInfo.outputPath('mcp-picker-above-toolbar-count.png') });
  await page.keyboard.press('Escape');
  await expect(mcpMenu).toHaveCount(0);

  await page.setViewportSize({ width: 500, height: 300 });
  for (const [name, trigger, menu] of [
    ['agent', page.getByLabel('Select agent'), page.locator('.agent-popover')],
    ['reasoning', page.getByLabel('Thinking level'), page.locator('.variant-popover')],
    ['model', page.getByLabel('GitHub Copilot / GPT-5 mini'), page.locator('.model-picker-menu')],
  ] as const) {
    await trigger.click();
    await expect(menu).toBeVisible();
    await expect(warning).toBeVisible();
    await expect
      .poll(async () => {
        const [menuBox, triggerBox] = await Promise.all([
          menu.boundingBox(),
          trigger.boundingBox(),
        ]);
        if (!menuBox || !triggerBox) return null;
        return Math.round(triggerBox.y - (menuBox.y + menuBox.height));
      })
      .toBe(6);
    await expect(menu).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(`${name}-picker-above-trigger.png`) });
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }
});

for (const width of [390, 500] as const) {
  test(`LSP list opens above its toolbar count at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/e2e/harness/index.html?scenario=mcp-pickers&mcpAccount=1&lsp=1');

    const trigger = page.getByRole('button', { name: /active LSPs?:/i });
    await trigger.click();
    const menu = page.locator('.lsp-picker-menu');
    await expect(menu).toBeVisible();
    await expect(menu.locator('.lsp-picker-item .dropdown-name')).toHaveText([
      'ESLint',
      'Oxlint',
      'TypeScript',
    ]);
    await expect(menu).toBeFocused();

    await expect
      .poll(async () => {
        const [menuBox, triggerBox, frameBox] = await Promise.all([
          menu.boundingBox(),
          trigger.boundingBox(),
          page.locator('.chat-input-container').boundingBox(),
        ]);
        if (!menuBox || !triggerBox || !frameBox) return false;
        return (
          menuBox.y + menuBox.height <= triggerBox.y &&
          Math.abs(menuBox.x + menuBox.width - (frameBox.x + frameBox.width)) <= 1 &&
          menuBox.width < frameBox.width
        );
      })
      .toBe(true);

    // A long root path ellipsizes inside the compact popup instead of pushing the status out.
    const longRoot = menu.locator('.dropdown-hint[title$="really-long-package-name/src"]');
    expect(await longRoot.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
      true
    );
    for (const status of await menu.locator('.mcp-status-tag').all()) {
      const [statusBox, menuBox] = await Promise.all([status.boundingBox(), menu.boundingBox()]);
      expect(statusBox!.x + statusBox!.width).toBeLessThanOrEqual(menuBox!.x + menuBox!.width);
    }

    await menu.evaluate((element) =>
      Promise.all(element.getAnimations().map((animation) => animation.finished))
    );
    await page.screenshot({ path: testInfo.outputPath(`lsp-picker-${width}px.png`) });

    // Errors carry the same (!) details hint as failed MCPs.
    const errorHint = menu.getByRole('img', { name: /OpenCode server log/ });
    await expect(errorHint).toHaveCount(1);
    await errorHint.hover();
    await expect(page.locator('.themed-tooltip')).toContainText('OpenCode server log');
    await page.screenshot({ path: testInfo.outputPath(`lsp-picker-${width}px-error-hint.png`) });
    await menu.focus();

    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  });
}

test('LSP Docs opens the OpenCode LSP configuration guide', async ({ page }, testInfo) => {
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers&mcpAccount=1&lsp=1');
  await page.getByRole('button', { name: /active LSPs?:/i }).click();
  const menu = page.locator('.lsp-picker-menu');
  const docs = menu.getByRole('button', { name: 'Docs', exact: true });
  await expect(docs).toBeVisible();
  await menu.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished))
  );
  await page.screenshot({ path: testInfo.outputPath('lsp-picker-docs.png') });

  await docs.click();

  await expect(menu).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (window as Window & { __varroE2E?: { externalUrls?: string[] } }).__varroE2E;
        return value?.externalUrls ?? [];
      })
    )
    .toEqual(['https://opencode.ai/docs/lsp/']);
});
