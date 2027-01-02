/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: This E2E check inspects controlled access-mode state exposed by the harness browser global. */
import { expect, test } from '@playwright/test';
import { getE2EState } from './helpers';

test('full access mode sends a bash request without showing a permission prompt', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=full-access');

  await expect(page.getByRole('button', { name: 'Full access permissions' })).toBeVisible();

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill(
    'In full access mode, get opencode version using bash by running opencode --version.'
  );
  await page.getByLabel('Send (Enter)').click();

  await expect(page.getByText('Permission Required')).toHaveCount(0);
  await expect(page.locator('.chat-turn-user').last()).toContainText('get opencode version');

  const promptCount = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __varroE2E?: { requests: Array<{ path: string }> };
      }
    ).__varroE2E;
    return (
      value?.requests.filter((request) =>
        new URL(request.path, 'http://varro.test').pathname.endsWith('/prompt_async')
      ).length || 0
    );
  });

  expect(promptCount).toBe(1);
});

test('answers each pending permission once when switching to full access', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=grouped-permissions');
  await expect(page.locator('.permission-prompt-count')).toContainText('2');

  await page.getByRole('button', { name: 'Default permissions' }).click();
  await page.getByText('Allow commands and edits without prompts').click();

  await expect(page.getByRole('button', { name: 'Full access permissions' })).toBeVisible();
  await expect(page.locator('.permission-prompt')).toHaveCount(0);
  // The mode change and the permission sync that it triggers both answer the first request.
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: {
              permissionResponses: Array<{ permissionId: string; response: string }>;
            };
          }
        ).__varroE2E;
        return value?.permissionResponses.map(
          ({ permissionId, response }) => `${permissionId}: ${response}`
        );
      })
    )
    .toEqual(['permission-group-1: once', 'permission-group-2: once']);
});

test('restores full access mode after reload', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=full-access');

  await expect(page.getByRole('button', { name: 'Full access permissions' })).toBeVisible();
  await page.reload();

  await expect(page.getByRole('button', { name: 'Full access permissions' })).toBeVisible();
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
});
