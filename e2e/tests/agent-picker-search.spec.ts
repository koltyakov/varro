import { expect, test } from '@playwright/test';

test.describe('agent picker with many agents', () => {
  test('keeps the compact picker for the default agents', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=model-search');
    await page.getByLabel('Select agent').click();

    const popover = page.locator('.agent-popover');
    await expect(popover).toBeVisible();
    await expect(popover).not.toHaveClass(/searchable/);
    await expect(popover.getByLabel('Search agents')).toHaveCount(0);
    await expect(popover.locator('.toolbar-popover-header')).toHaveText('Agent');
    await expect(popover.locator('.toolbar-popover-item')).toHaveText([/^Build/, /^Plan/]);
  });

  test('keeps four agents compact and fully visible', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=model-search&agents=4');
    await page.getByLabel('Select agent').click();

    const popover = page.locator('.agent-popover:not([data-popup-position-pending])');
    await expect(popover).not.toHaveClass(/searchable/);
    await expect(popover.locator('.toolbar-popover-item')).toHaveCount(4);
    // The compact popover hides its scrollbar, so all four rows must fit without scrolling.
    expect(await popover.evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(
      true
    );
  });

  test('switches to search at five agents', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=model-search&agents=5');
    await page.getByLabel('Select agent').click();

    const popover = page.locator('.agent-popover.searchable');
    await expect(popover.getByLabel('Search agents')).toBeFocused();
    await expect(popover.locator('.toolbar-popover-item')).toHaveCount(5);
  });

  test('searches, groups, pins, and selects nested agents', async ({ page }) => {
    await page.setViewportSize({ width: 460, height: 760 });
    await page.goto('/e2e/harness/index.html?scenario=model-search&agents=many');
    await page.getByLabel('Select agent').click();

    const popover = page.locator('.agent-popover.searchable');
    const search = popover.getByLabel('Search agents');
    await expect(search).toBeFocused();
    await expect(popover.locator('.agent-picker-group-header')).toHaveText([
      'Agents',
      'Experiments',
      'Review',
      'Team',
      'Writers',
    ]);

    const box = await popover.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(460);
    const list = popover.locator('.agent-picker-list');
    expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
      true
    );

    await popover.locator('.agent-picker-row', { hasText: 'Security Auditor' }).hover();
    await popover.getByRole('button', { name: 'Pin Review/Security Auditor' }).click();
    await expect(popover.locator('.agent-picker-group-header').first()).toHaveText('Pinned');
    await expect(
      popover.locator('[data-agent-group="pinned"] .agent-picker-option-label')
    ).toHaveText('Security AuditorReview');

    await search.fill('audit');
    await expect(popover.locator('.agent-picker-group-header')).toHaveText(['Pinned']);
    await search.fill('release');
    await expect(popover.locator('.agent-picker-group-header')).toHaveText(['Writers']);
    await search.press('Enter');

    await expect(page.locator('.agent-popover')).toHaveCount(0);
    await expect(page.getByLabel('Select agent')).toContainText('Writers/Release Notes');

    // Pins survive reopening the picker.
    await page.getByLabel('Select agent').click();
    await expect(
      page.locator('.agent-popover [data-agent-group="pinned"] .agent-picker-option-label')
    ).toHaveText('Security AuditorReview');
    await page.keyboard.press('Escape');
    await expect(page.locator('.agent-popover')).toHaveCount(0);
  });

  test('marks configured models by provider and details them on hover', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=model-search&agents=many');
    await page.getByLabel('Select agent').click();
    await page.getByLabel('Search agents').fill('review');

    const popover = page.locator('.agent-popover.searchable');
    const auditor = popover.locator('.toolbar-popover-item', { hasText: 'Security Auditor' });
    const model = auditor.locator('.agent-picker-option-model');
    await expect(model.locator('.provider-icon')).toBeVisible();
    await expect(model.locator('.agent-picker-option-model-name')).toHaveCSS(
      'position',
      'absolute'
    );
    await expect(auditor).toHaveAccessibleName(/GPT-4\.1 · High/);

    // The mark sits beside both text lines, not on the name line.
    const rowBox = (await auditor.boundingBox())!;
    const markBox = (await model.locator('.provider-icon').boundingBox())!;
    expect(
      Math.abs(markBox.y + markBox.height / 2 - (rowBox.y + rowBox.height / 2))
    ).toBeLessThanOrEqual(1);

    await auditor.hover();
    const details = page.locator('.agent-picker-details');
    await expect(details.locator('dt')).toHaveText(['Provider', 'Model', 'Reasoning']);
    await expect(details.locator('dd')).toHaveText(['OpenAI', 'GPT-4.1', 'High']);
    // The row description fits, so the panel does not repeat it.
    await expect(details.locator('.agent-picker-details-description')).toHaveCount(0);

    // Copilot has no icon mapping in the harness, so the generic mark stands in.
    const reviewer = popover.locator('.toolbar-popover-item', { hasText: 'Code Reviewer' });
    await expect(reviewer.locator('.agent-picker-option-provider')).toBeVisible();
    await reviewer.hover();
    await expect(details.locator('dd')).toHaveText(['GitHub Copilot', 'GPT-5 mini', 'Default']);
    // A description truncated in the row is shown in full above the model.
    await expect(details.locator('.agent-picker-details-description')).toHaveText(
      'Reviews diffs for correctness, style, missing tests, and risky changes before merge'
    );

    await popover.locator('.toolbar-popover-item', { hasText: 'Performance' }).hover();
    await expect(details).toHaveCount(0);
  });

  test('names an unavailable model without repeating its provider', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=model-search&agents=many');
    await page.getByLabel('Select agent').click();
    const row = page.locator('.agent-popover .toolbar-popover-item', { hasText: 'Prototyper' });
    await row.hover();
    await expect(row.locator('.agent-picker-option-model')).toHaveClass(/unavailable/);
    await expect(row.locator('.agent-picker-option-model-name')).toHaveText(
      'claude-retired (unavailable)'
    );
    await expect(page.locator('.agent-picker-details dd')).toHaveText([
      'anthropic',
      'claude-retired (unavailable)',
      'Default',
    ]);
  });

  test('finds agents by configured provider and model', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=model-search&agents=many');
    await page.getByLabel('Select agent').click();
    const search = page.getByLabel('Search agents');
    const names = page.locator('.agent-popover .agent-picker-option-label > .truncate');

    await search.fill('openai');
    await expect(names).toHaveText(['Security Auditor']);
    await search.fill('go build');
    await expect(names).toHaveText(['Frontend']);
    await search.fill('gpt');
    await expect(names).toHaveText(['Code Reviewer', 'Security Auditor']);
  });

  test('fits a short viewport by scrolling the list', async ({ page }) => {
    await page.setViewportSize({ width: 460, height: 420 });
    await page.goto('/e2e/harness/index.html?scenario=model-search&agents=many');
    await page.getByLabel('Select agent').click();

    const popover = page.locator('.agent-popover.searchable:not([data-popup-position-pending])');
    await expect(popover.getByLabel('Search agents')).toBeInViewport({ ratio: 1 });
    const box = await popover.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(8);
  });
});
