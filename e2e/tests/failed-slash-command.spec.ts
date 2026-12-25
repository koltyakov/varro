import { expect } from '@playwright/test';
import { test } from '../host/fixture';

for (const text of ['/changelog', '/changelog for 1.5', '/review', '/review the last commit']) {
  test(`returns "${text}" to the composer when it fails to send`, async ({ page, openSession }) => {
    const { v1 } = await openSession([]);
    const composer = page.getByRole('textbox', { name: 'Message composer', exact: true });
    v1.fail('prompt');
    await composer.fill(text);
    await composer.press('Enter');
    await expect(page.getByText('fetch failed')).toBeVisible();
    await expect(composer).toHaveText(text);
    await expect(page.getByRole('button', { name: /^Stop/ })).toBeHidden();
    expect(v1.turns).toEqual([]);

    v1.recover('prompt');
    await composer.press('Enter');
    await expect.poll(() => v1.turns.length).toBe(1);
    await expect(composer).toHaveText('');
  });
}
