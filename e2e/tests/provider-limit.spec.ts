/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: This E2E check reads the controlled harness URL log. */
import { expect, test } from '@playwright/test';
import { getE2EState } from './helpers';

test('exhausted provider limit shows retry context and a descriptive toolbar chip', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  await expect(page.getByRole('timer')).toBeVisible();
  const details = page.getByRole('button', { name: '429 details' });
  const response = page.locator('.chat-usage-limit-message');
  await expect(response).toBeHidden();
  await details.click();
  await expect(response).toBeVisible();
  await expect(response).toContainText('retry in 45s');
  await details.click();
  await expect(response).toBeHidden();
  const chip = page.locator('.toolbar-limit-chip');
  const badge = chip.locator('.toolbar-limit-chip-badge');
  await expect(chip).toBeVisible();
  await expect(badge).toHaveClass(/\berror\b/);
  await expect(chip).toContainText('0%');
  await expect(chip).toHaveAttribute(
    'aria-label',
    /^Messages: 100% used, resets (?:<1s|\d+[smhd])\nProvider usage window exhausted in mock scenario\.$/
  );
});

test('provider limit popup responds to repeated clicks', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  const chip = page.locator('.toolbar-limit-chip');
  const popup = page.locator('.provider-limit-popup');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await chip.click();
    await expect(popup).toBeVisible();
    await chip.click();
    await expect(popup).toHaveCount(0);
  }
});

test('provider limit popup expands OpenAI usage-limit reset details', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  await page.locator('.toolbar-limit-chip').click();
  const toggle = page.locator('.provider-limit-reset-toggle');
  const rows = page.locator('.provider-limit-reset-rows');
  await expect(toggle).toContainText('Usage limit resets (2)');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(rows).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'ChatGPT Usage' })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(rows).toBeVisible();
  await expect(rows).toHaveRole('list');
  await expect(rows.locator('.provider-limit-reset-row')).toHaveCount(2);
  await expect(rows).not.toContainText('Full reset');
  await expect(rows).toContainText('Expires');
  await expect(page.getByRole('button', { name: 'Use reset' })).toHaveCount(0);

  const usageLink = page.getByRole('link', { name: 'ChatGPT Usage' });
  await expect(usageLink).toHaveAttribute(
    'href',
    'https://chatgpt.com/settings/usage?tab=overview'
  );
  await usageLink.click();
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __varroE2E?: { externalUrls?: string[] };
          }
        ).__varroE2E;
        return value?.externalUrls?.[0] || null;
      })
    )
    .toBe('https://chatgpt.com/settings/usage?tab=overview');
});

test('provider limit chip is absent for scenarios without a rate-limited provider', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  const chip = page.locator('.toolbar-limit-chip');
  await expect(chip).toBeVisible();

  await page.goto('/e2e/harness/index.html?scenario=plan-ready');
  await expect(page.locator('.toolbar-limit-chip')).toHaveCount(0);
});

test('narrow toolbar keeps provider limit and composer controls within their rows', async ({
  page,
}) => {
  await page.setViewportSize({ width: 348, height: 260 });
  await page.goto('/e2e/harness/index.html?scenario=usage-limit');

  await expect(page.locator('.toolbar-limit-chip')).toBeVisible();
  // The turn is still running while it waits to retry, so the composer offers Stop.
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  const metaRow = page.locator('.chat-input-toolbars.toolbar-meta');
  for (const width of [348, 260]) {
    await page.setViewportSize({ width, height: 260 });
    await expect
      .poll(() =>
        metaRow.evaluate((row) => {
          const left = row.querySelector<HTMLElement>('.toolbar-meta-left');
          const right = row.querySelector<HTMLElement>('.toolbar-meta-right');
          if (!left || !right) return false;
          return (
            Math.abs(left.getBoundingClientRect().top - right.getBoundingClientRect().top) <= 1
          );
        })
      )
      .toBe(true);
    await expect(metaRow.locator('.permission-mode-button .toolbar-picker-label')).toBeHidden();
    const compactLimitLabel = metaRow.locator(
      '.toolbar-limit-chip-label .toolbar-meta-compact-label'
    );
    await expect(compactLimitLabel).toBeVisible();
    await expect(compactLimitLabel).toHaveText('L');
    await expect(
      metaRow.locator('.toolbar-limit-chip-label .toolbar-meta-full-label')
    ).toBeHidden();
    await expect
      .poll(() =>
        page
          .locator('.chat-input-toolbars')
          .evaluateAll((rows) => rows.every((row) => row.scrollWidth <= row.clientWidth + 1))
      )
      .toBe(true);
  }
});

test('narrow toolbar abbreviates the MCP label', async ({ page }) => {
  await page.setViewportSize({ width: 260, height: 260 });
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers');

  const mcpLabel = page.locator('.toolbar-mcp-count-label');
  await expect(mcpLabel.locator('.toolbar-meta-compact-label')).toBeVisible();
  await expect(mcpLabel.locator('.toolbar-meta-compact-label')).toHaveText('M');
  await expect(mcpLabel.locator('.toolbar-meta-full-label')).toBeHidden();
});
