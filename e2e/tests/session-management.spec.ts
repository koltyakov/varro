/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E checks inspect controlled session state exposed by the harness browser global. */
import { expect, test } from '@playwright/test';
import type { WebviewMessage } from '../../src/shared/protocol';
import { getE2EState } from './helpers';

test('the sessions pane cycles without interrupting a draft and restores each choice on reload', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 846 });
  // Stand in for VS Code settings: bootstrap only from the value sent by the previous webview.
  await page.addInitScript(() => {
    Object.assign(window, {
      varroInitialStateOverrides: {
        desktopSessionPaneSide: sessionStorage.getItem('pane') ?? 'right',
      },
    });
  });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  const pane = page.locator('.chat-session-sidebar');
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  const expectPane = async (side: string) => {
    await expect(composer).toBeVisible();
    if (side === 'hidden') {
      await expect(pane).toBeHidden();
      await expect
        .poll(() =>
          page
            .locator('.chat-main-shell')
            .evaluate((el) => el.clientWidth === el.parentElement!.clientWidth)
        )
        .toBe(true);
      await expect(page.getByRole('button', { name: 'Back to sessions' })).toBeVisible();
    } else {
      await expect(pane).toBeVisible();
      await expect
        .poll(() => pane.evaluate((el) => el.getBoundingClientRect().left < innerWidth / 2))
        .toBe(side === 'left');
    }
  };
  await expectPane('right');
  for (const side of ['left', 'hidden', 'right']) {
    await page.evaluate(() => {
      const send = window.__sendToExtension;
      window.__sendToExtension = (message) => {
        const request = message as WebviewMessage;
        if (request.type === 'config/update') {
          sessionStorage.setItem('pane', request.payload.desktopSessionPaneSide);
        }
        return send?.(message);
      };
    });
    await composer.fill('Keep this draft');
    await page.keyboard.press('ControlOrMeta+l');
    await expectPane(side);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText('Keep this draft');
    expect(await page.evaluate(() => sessionStorage.getItem('pane'))).toBe(side);
    await page.reload();
    await expectPane(side);
  }
});

for (const width of [480, 1400]) {
  test(`clicking a session focuses its composer at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 846 });
    await page.goto('/e2e/harness/index.html?scenario=session-search');
    const composer = page.getByRole('textbox', { name: 'Message composer' });
    await composer.fill('Unsent draft');
    await page.getByRole('textbox', { name: 'Search sessions' }).click();
    await page.locator('.session-item:visible').filter({ hasText: 'Beta rollout notes' }).click();
    await expect(
      page.locator('.chat-header-title-text:visible').filter({ hasText: 'Beta rollout notes' })
    ).toBeVisible();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText('Unsent draft');
  });
}

test('the editor shortcut returns the sidebar to the sessions list', async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 846 });
  await page.goto('/e2e/harness/index.html?scenario=session-search');
  const session = page.locator('.session-item').filter({ hasText: 'Beta rollout notes' });
  await session.click();
  await expect(session).toBeHidden();
  await page.getByRole('textbox', { name: 'Message composer' }).press('ControlOrMeta+e');
  await expect(session).toBeVisible();
});

test('the editor shortcut asks before discarding a draft and returns only on confirmation', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      varroInitialStateOverrides: {
        webviewContext: {
          viewId: 'editor-test',
          surface: 'editor',
          initialRoute: { type: 'session', sessionId: 'session-restored' },
        },
      },
    });
  });
  await page.goto('/e2e/harness/index.html?scenario=restored-session');
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  await composer.fill('Editor draft');
  await page.evaluate(() => {
    const send = window.__sendToExtension;
    window.__sendToExtension = (message) => {
      const request = message as WebviewMessage;
      if (request.type === 'session/open-in-sidebar')
        sessionStorage.setItem('returned', request.payload.sessionId);
      return send?.(message);
    };
  });
  const dialog = page.getByRole('alertdialog', { name: 'Move chat to sidebar?' });
  await composer.press('ControlOrMeta+e');
  await expect(dialog.getByRole('button', { name: 'Keep editing' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText('Editor draft');
  expect(await page.evaluate(() => sessionStorage.getItem('returned'))).toBeNull();

  await composer.press('ControlOrMeta+e');
  await dialog.getByRole('button', { name: 'Discard draft and move' }).click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => sessionStorage.getItem('returned'))).toBe('session-restored');
});

test('typing in an empty session list starts a draft without clicking the composer', async ({
  page,
}) => {
  await page.setViewportSize({ width: 430, height: 846 });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await page.getByRole('button', { name: 'Back to sessions' }).click();
  await expect(page.getByRole('heading', { name: 'No sessions yet' })).toBeVisible();
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  await expect(composer).toBeFocused();
  await page.keyboard.type('Start a new chat');
  await expect(composer).toHaveText('Start a new chat');

  const search = page.getByLabel('Search sessions');
  await search.click();
  await expect(search).toBeFocused();
  await page.locator('.session-empty').click({ position: { x: 80, y: 280 } });
  await expect(composer).toBeFocused();
  await page.keyboard.type(' here');
  await expect(composer).toHaveText('Start a new chat here');
  await expect(search).toHaveValue('');
});

for (const width of [800, 280]) {
  test(`per-session drafts isolate attachments and clear only the sending chat at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=session-search');
    const open = async (title: string) => {
      await page.getByLabel('Back to sessions').first().click();
      await page.locator('.session-item').filter({ hasText: title }).click();
    };
    const configure = async (draftScope: 'shared' | 'perSession') =>
      page.evaluate(
        (scope) =>
          window.postMessage(
            {
              type: 'config/update',
              payload: {
                draftScope: scope,
                desktopSessionPaneSide: 'right',
                defaultPermissionMode: 'default',
                chatFontSize: 13,
                chatEditorFontSize: 12,
                chatFontFamily: 'default',
              },
            },
            '*'
          ),
        draftScope
      );
    await page.locator('.session-item').filter({ hasText: 'Beta rollout notes' }).click();
    const composer = page.getByRole('textbox', { name: 'Message composer' });
    await composer.fill('Shared draft');
    await configure('perSession');
    await expect(composer).toHaveText('');
    await composer.fill('Beta draft');
    await page.evaluate(() =>
      window.postMessage(
        {
          type: 'files/dropped',
          payload: [{ path: '/repo/beta.ts', relativePath: 'beta.ts', type: 'file' }],
        },
        '*'
      )
    );
    const file = page.getByText('beta.ts', { exact: true }).first();
    await expect(file).toBeVisible();
    await open('Gamma cleanup pass');
    await expect(composer).toHaveText('');
    await expect(file).toBeHidden();
    await composer.fill('Gamma draft');
    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    await expect(composer).toHaveText('');
    await open('Beta rollout notes');
    await expect(composer).toHaveText('Beta draft');
    await expect(file).toBeVisible();
    await page.getByLabel('Send (Enter)').click();
    await expect(page.locator('.chat-turn-user').last()).toContainText('Beta draft');
    await open('Gamma cleanup pass');
    await expect(composer).toHaveText('Gamma draft');
    await open('Beta rollout notes');
    await expect(composer).toHaveText('');
    await configure('shared');
    await expect(composer).toHaveText('Shared draft');
  });

  test(`unsent input follows session navigation and clears after sending at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=session-search');
    await page.locator('.session-item').filter({ hasText: 'Beta rollout notes' }).click();
    const composer = page.getByRole('textbox', { name: 'Message composer' });
    await composer.fill('Keep this unsent input');

    await page.getByLabel('Back to sessions').first().click();
    await page.locator('.session-item').filter({ hasText: 'Gamma cleanup pass' }).click();
    await expect(composer).toHaveText('Keep this unsent input');
    await composer.fill('Continue the same unsent input');

    await page.getByLabel('Back to sessions').first().click();
    await page.locator('.session-item').filter({ hasText: 'Beta rollout notes' }).click();
    await expect(composer).toHaveText('Continue the same unsent input');
    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    await expect(composer).toHaveText('Continue the same unsent input');

    await page.getByLabel('Back to sessions').first().click();
    await page.locator('.session-item').filter({ hasText: 'Gamma cleanup pass' }).click();
    await expect(composer).toHaveText('Continue the same unsent input');
    await page.getByLabel('Send (Enter)').click();
    await expect(page.locator('.chat-turn-user').last()).toContainText(
      'Continue the same unsent input'
    );
    await expect(composer).toHaveText('');

    await page.getByLabel('Back to sessions').first().click();
    await page.locator('.session-item').filter({ hasText: 'Beta rollout notes' }).click();
    await expect(composer).toHaveText('');
  });
}

test('opens session actions above a bottom row without scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 460, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=session-list-load');
  await page.getByRole('textbox', { name: 'Search sessions' }).press('ArrowUp');
  // At maximum scroll, Chromium can clip a fraction of the row's bottom padding.
  const target = page.locator('.session-item[data-session-id="load-249"] .session-item-main');
  await expect(target).toBeInViewport({ ratio: 1 });
  await target.click({ button: 'right' });

  const menu = page.getByRole('menu', { name: 'Session actions' });
  const clickY = await target.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return rect.top + rect.height / 2;
  });
  const bounds = await menu.evaluate((el) => el.getBoundingClientRect());
  expect(bounds.bottom).toBeLessThanOrEqual(clickY + 1);
  expect(bounds.top).toBeGreaterThanOrEqual(8);
  expect(await menu.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
});

for (const width of [800, 486, 280]) {
  test(`rename popup has roomy controls and fits a ${width}px sidebar`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=session-search');
    await page.locator('.session-item').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();

    const form = page.locator('.session-item-rename-form');
    const input = page.getByLabel('Session name', { exact: true });
    const save = form.getByRole('button', { name: 'Save', exact: true });
    await expect(input).toBeFocused();
    await expect(form).toHaveCSS('width', `${Math.min(480, width - 26)}px`);
    await expect(input).toHaveCSS('min-height', '36px');
    await expect(save).toHaveCSS('min-height', '32px');
    await expect
      .poll(async () => {
        const box = await page.locator('.session-item-actions-menu').boundingBox();
        return box !== null && box.x >= 8 && box.x + box.width <= width - 8;
      })
      .toBe(true);

    await input.fill('');
    await expect(save).toBeDisabled();
    await input.fill('A longer session name with space to edit');
    await expect(save).toBeEnabled();
    await form.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(form).toHaveCount(0);
  });
}

test('saves a session rename with Enter without opening the session', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');
  await page
    .locator('.session-item')
    .filter({ hasText: 'Beta rollout notes' })
    .click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();

  const input = page.getByLabel('Session name', { exact: true });
  await expect(input).toBeFocused();
  await input.fill('Updated rollout notes');
  await input.press('Enter');

  await expect(input).toHaveCount(0);
  await expect(
    page.locator('.session-item-title').getByText('Updated rollout notes')
  ).toBeVisible();
});

test('host new-session command opens a draft chat and creates the session on first send', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=new-session-command');

  const countSessionCreates = () =>
    getE2EState(page, () => {
      const value = (
        window as Window & {
          __varroE2E?: { requests: Array<{ method: string; path: string }> };
        }
      ).__varroE2E;
      return (
        value?.requests.filter(
          (request) =>
            request.method === 'POST' &&
            new URL(request.path, 'http://varro.test').pathname === '/session'
        ).length || 0
      );
    });

  await expect(page.locator('.chat-header-title-text').first()).toHaveText('New Chat');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await expect(composer).toBeVisible();
  await expect.poll(countSessionCreates).toBe(0);

  await composer.fill('Start the new session now.');
  await page.getByLabel('Send (Enter)').click();

  await expect(page.locator('.chat-header-title-text').first()).toHaveText('Mock Session 2');
  await expect(page.locator('.chat-turn-user').last()).toContainText('Start the new session now.');
  await expect.poll(countSessionCreates).toBe(1);
});

test('filters sessions through the session search input', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');

  const search = page.getByLabel('Search sessions');
  await expect(search).toBeVisible();
  await expect(search).toBeFocused();

  await search.fill('beta');
  await expect(page.locator('.session-item-title')).toContainText(['Beta rollout notes']);
  await expect(page.locator('.session-item')).toHaveCount(1);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const requests = (
          window as Window & {
            __varroE2E?: { requests: Array<{ method: string; path: string }> };
          }
        ).__varroE2E?.requests;
        return requests?.some((request) => {
          if (request.method !== 'GET') return false;
          const url = new URL(request.path, 'http://varro.test');
          return (
            url.pathname === '/session' &&
            url.searchParams.get('search') === 'beta' &&
            url.searchParams.get('roots') === 'true' &&
            url.searchParams.get('limit') === '30'
          );
        });
      })
    )
    .toBe(true);

  await search.fill('zzz');
  await expect(page.getByText('No matching sessions', { exact: true })).toBeVisible();
  await expect(search).toBeFocused();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(page.locator('.session-item-title')).toContainText([
    'Beta rollout notes',
    'Gamma cleanup pass',
  ]);
});

test('checks older scopes and continues a sparse wildcard search in a narrow sidebar', async ({
  page,
}) => {
  await page.setViewportSize({ width: 280, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=session-search&sparseHistory');
  await page.getByRole('button', { name: 'Session history: Folder' }).click();
  const nested = page.getByRole('menuitemradio', { name: 'Nested' });
  await expect(nested).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Check older sessions' }).click();
  await nested.click();
  await page.getByLabel('Search sessions').fill('*');
  await page.getByRole('button', { name: 'Search older sessions' }).click();
  await expect(page.locator('.session-item-title-text')).toHaveText(['Older session 1']);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.locator('.session-item-title-text')).toHaveText([
    'Older session 1',
    'Older session 2',
  ]);
  await expect(page.locator('.session-search-continue')).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(page.getByRole('button', { name: 'Session history: Nested' })).toBeVisible();
});

test('activates scope and search controls with Enter while sessions are visible', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search&sparseHistory');
  await expect(page.locator('.session-item').first()).toBeVisible();
  const trigger = page.getByRole('button', { name: 'Session history: Folder' });
  await trigger.press('Enter');
  await page.getByRole('menuitem', { name: 'Check older sessions' }).press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.press('Enter');
  await page.getByRole('menuitem', { name: 'Check older sessions' }).press('Enter');
  await page.getByRole('menuitemradio', { name: 'Nested' }).press('Enter');
  const search = page.getByLabel('Search sessions');
  await search.fill('*');
  await page.getByRole('button', { name: 'Search older sessions' }).press('Enter');
  await expect(page.locator('.session-item-title-text')).toHaveText(['Older session 1']);
  await search.press('ArrowDown');
  await page.getByRole('button', { name: 'Load more' }).press('Enter');
  await expect(page.locator('.session-item-title-text')).toHaveText([
    'Older session 1',
    'Older session 2',
  ]);
  await page.getByRole('button', { name: 'Clear search' }).press('Enter');
  await expect(search).toHaveValue('');
});

test('opens a filtered session with keyboard navigation', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');

  const search = page.getByLabel('Search sessions');
  await expect(search).toBeVisible();

  await search.fill('gamma');
  await expect(page.locator('.session-item')).toHaveCount(1);
  await search.press('ArrowDown');
  await search.press('Enter');

  await expect(page.locator('.chat-header-title-text').first()).toHaveText('Gamma cleanup pass');
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
});

test('wraps session keyboard focus from the end of the list', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');

  const search = page.getByLabel('Search sessions');
  await expect(search).toBeVisible();

  await search.press('ArrowUp');
  await page.keyboard.press('Enter');

  await expect(page.locator('.chat-header-title-text').first()).toHaveText('Gamma cleanup pass');
});
