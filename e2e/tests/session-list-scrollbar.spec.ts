import { expect, test, type Locator } from '@playwright/test';
import { setAutoHideScrollbar, waitForAnimationFrames } from './helpers';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test('session edge shades persist when hover reveals the scrollbar', async ({ page }) => {
  await page.setViewportSize({ width: 405, height: 961 });
  await page.goto('/e2e/harness/index.html?scenario=session-list-load');
  const list = page.locator('.session-list-scroll:visible').first();
  const overlay = list.locator('.session-list-scroll-overlay');
  const thumb = list.locator('.session-list-scrollbar-thumb');
  const shades = () =>
    overlay.evaluate((el) =>
      ['::before', '::after'].map((pseudo) => getComputedStyle(el, pseudo).opacity)
    );
  await list.hover();
  await expect(thumb).toBeVisible();
  await expect.poll(shades).toEqual(['0', '0']);
  await setAutoHideScrollbar(page, true);
  await expect.poll(shades).toEqual(['0', '1']);
  await page.mouse.wheel(0, 200);
  await expect.poll(shades).toEqual(['1', '1']);
  await expect(thumb).toBeHidden();
  for (const pseudo of ['::before', '::after']) {
    const style = await overlay.evaluate((el, part) => {
      const css = getComputedStyle(el, part);
      return [css.height, css.pointerEvents];
    }, pseudo);
    expect(style).toEqual(['16px', 'none']);
  }
  const box = (await list.boundingBox())!;
  await page.mouse.move(box.x + box.width - 40, box.y + box.height / 2);
  await expect(thumb).toBeVisible();
  await expect.poll(shades).toEqual(['1', '1']);
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect.poll(shades).toEqual(['1', '0']);
  await list.hover();
  await expect(thumb).toBeHidden();
  await expect.poll(shades).toEqual(['1', '0']);
  await list.evaluate((el) => (el.scrollTop = 0));
  await expect.poll(shades).toEqual(['0', '1']);
  await page.getByRole('textbox', { name: 'Search sessions' }).fill('Load session 0019');
  await expect(list.locator('.session-item')).toHaveCount(1);
  await expect(overlay).toHaveCount(0);
});

test('Recent keeps its scroll range when returning through unseen rows', async ({ page }) => {
  await page.setViewportSize({ width: 475, height: 1050 });
  await page.goto('/e2e/harness/index.html?scenario=session-list-load');
  const list = page.locator('.session-list-scroll:visible').first();
  const thumb = list.locator('.session-list-scrollbar-thumb');
  await expect(thumb).toBeVisible();
  await setAutoHideScrollbar(page, true);
  await list.hover();
  await expect(thumb).toBeHidden();
  await waitForAnimationFrames(page, 8);
  const viewport = (await list.boundingBox())!;
  const range = await list.evaluate((el) => el.scrollHeight - el.clientHeight);
  // Skip the middle so its rows are first measured on the way back up.
  await page.mouse.wheel(0, range);
  await expect(list.locator('[data-session-id="load-249"]')).toBeInViewport();
  await waitForAnimationFrames(page, 8);
  const x = viewport.x + viewport.width - 5;
  await page.mouse.move(x, viewport.y + viewport.height - 10);
  await expect(thumb).toBeVisible();
  const box = (await thumb.boundingBox())!;
  await page.mouse.move(x, box.y + box.height / 2);
  await page.mouse.down();
  const target = viewport.y + viewport.height * 0.4;
  await page.mouse.move(x, target + box.height / 2);
  await waitForAnimationFrames(page, 10);
  expect.soft(Math.abs((await thumb.boundingBox())!.y - target)).toBeLessThan(1);
  await page.mouse.move(x, viewport.y);
  await page.mouse.up();
  await waitForAnimationFrames(page, 10);
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0);

  await list.hover();
  await expect(thumb).toBeHidden();
  await page.mouse.wheel(0, range);
  await expect(list.locator('[data-session-id="load-249"]')).toBeInViewport();
  const delta = Math.round(range * 0.75);
  await page.mouse.wheel(0, -delta);
  await waitForAnimationFrames(page, 10);
  expect(await list.evaluate((el) => el.scrollTop)).toBeCloseTo(range - delta, 0);
  await page.mouse.wheel(0, -range);
  await waitForAnimationFrames(page, 10);
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(list.locator('[data-session-id="load-0"]')).toBeInViewport({ ratio: 1 });
});

for (const step of [400, 3000]) {
  test(`scrolling ${step}px at a time away from a focused session never jumps back`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 475, height: 1288 });
    await page.goto('/e2e/harness/index.html?scenario=session-list-load');
    const list = page.locator('.session-list-scroll:visible').first();
    const top = () => list.evaluate((el) => el.scrollTop);
    await list.hover();
    await page.mouse.wheel(0, 4000);
    await expect.poll(top).toBe(4000);
    await waitForAnimationFrames(page, 8);
    // A middle click focuses the row without opening it, so the list stays mounted.
    const box = (await list.boundingBox())!;
    await page.mouse.click(box.x + 120, box.y + 500, { button: 'middle' });
    const focused = list.locator('.session-item:focus-within');
    const id = (await focused.getAttribute('data-session-id'))!;

    const end = await list.evaluate((el) => el.scrollHeight - el.clientHeight);
    // Cross the focused row in both directions, leaving it outside the mounted window each way.
    for (const [delta, limit] of [
      [-step, 0],
      [step, end],
      [-step, 0],
    ] as const) {
      for (let position = await top(); position !== limit;) {
        position = Math.max(0, Math.min(end, position + delta));
        await page.mouse.wheel(0, delta);
        await waitForAnimationFrames(page, 3);
        expect(await top()).toBeCloseTo(position, 0);
      }
    }
    await expect(focused).toHaveAttribute('data-session-id', id);
  });
}

test('keeps a pinned session in view while the keyboard reorders it', async ({ page }) => {
  await page.setViewportSize({ width: 475, height: 680 });
  await page.goto('/e2e/harness/index.html?scenario=session-list-load&pins=40');
  const list = page.locator('.session-list-scroll:visible').first();
  const row = list.locator('[data-session-id="load-5"]');
  const handle = row.locator('.session-item-drag-handle');
  await handle.focus();
  // Twenty rows are taller than the viewport, so the session passes both of its edges.
  for (const [key, previous] of [
    ['ArrowDown', 'load-25'],
    ['ArrowUp', 'load-4'],
  ] as const) {
    for (let move = 0; move < 20; move += 1) {
      await page.keyboard.press(key);
      await waitForAnimationFrames(page, 2);
      // Row heights are fractional, so a fully revealed row can round to just under 1.
      await expect(row).toBeInViewport({ ratio: 0.95 });
      await expect(handle).toBeFocused();
    }
    await expect(
      list.locator(`[data-session-id="${previous}"] + [data-session-id="load-5"]`)
    ).toHaveCount(1);
  }
});

test('Recycle Bin rows match the width and corners of session rows on wide screens', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto('/e2e/harness/index.html?scenario=row-archive');
  const row = page.locator('.session-item').first();
  const layout = (item: Locator) =>
    item.evaluate((el) => {
      const { x, width } = el.getBoundingClientRect();
      return { x, width, radius: getComputedStyle(el).borderRadius };
    });
  const expected = await layout(row);
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Recycle Bin' }).click();
  await page.getByLabel('Expand Recycle Bin').click();
  const deleted = page.locator('.recycle-bin-item');
  await expect(deleted).toHaveCount(1);
  expect(await layout(deleted)).toEqual(expected);
});

test('overlays a draggable scrollbar without narrowing session rows', async ({ page }) => {
  await page.setViewportSize({ width: 475, height: 680 });
  await page.goto('/e2e/harness/index.html?scenario=session-list-load');
  const list = page.locator('.session-list-scroll:visible').first();
  const row = list.locator('.session-item').first();
  const thumb = list.locator('.session-list-scrollbar-thumb');
  const rowGap = () =>
    row.evaluate((item) => {
      const viewport = item.closest('.session-list-scroll')!.getBoundingClientRect();
      return viewport.right - item.getBoundingClientRect().right;
    });
  await row.hover();
  expect(await rowGap()).toBe(0);
  const right = (element: Element) => element.getBoundingClientRect().right;
  const timestamp = await row.locator('.session-item-age').evaluate(right);
  expect(timestamp).toBe(
    await page.locator('.session-list-new-session .chat-input-container').evaluate(right)
  );
  expect(timestamp).toBeLessThanOrEqual(
    await page.locator('.session-list-search-input').evaluate(right)
  );
  await expect(thumb).toBeVisible();
  const box = (await thumb.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await setAutoHideScrollbar(page, true);
  await expect(thumb).toBeHidden();
  await page.mouse.move(x - 75, y);
  await expect(thumb).toBeHidden();
  await page.mouse.move(x - 45, y);
  await expect(thumb).toBeVisible();
  expect(await rowGap()).toBe(0);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 90, box.y + 150, { steps: 5 });
  await expect(thumb).toBeVisible();
  await page.mouse.up();
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(thumb).toBeHidden();
  await setAutoHideScrollbar(page, false);
  await expect(thumb).toBeVisible();
  await expect.poll(async () => (await thumb.boundingBox())!.y).toBeGreaterThan(box.y);

  await page.getByRole('textbox', { name: 'Search sessions' }).fill('Load session 0019');
  await expect(list.locator('.session-item')).toHaveCount(1);
  await expect(thumb).toBeHidden();
  expect(await rowGap()).toBe(0);
});

test('auto-hide follows the sessions sidebar on wide screens and leaves a wide list visible', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto('/e2e/harness/index.html?scenario=session-list-load&olderSessions=1');
  await page.getByLabel('Expand Older').click();
  const thumb = page.locator('.session-list-section.expanded .session-list-scrollbar-thumb');
  await expect(thumb).toBeVisible();
  await setAutoHideScrollbar(page, true);
  await page.mouse.move(250, 320);
  await expect(thumb).toBeVisible();
  await page.setViewportSize({ width: 475, height: 680 });
  await expect(thumb).toBeHidden();
  await page.mouse.move(435, 320);
  await expect(thumb).toBeVisible();

  await page.setViewportSize({ width: 1500, height: 680 });
  const sidebar = page.locator('.session-list-view-sidebar .session-list-scroll:visible').first();
  await expect(sidebar).toBeVisible();
  const sidebarThumb = sidebar.locator('.session-list-scrollbar-thumb');
  await expect(sidebarThumb).toHaveCount(1);
  const box = (await sidebar.boundingBox())!;
  await page.mouse.move(box.x + 100, box.y + 40);
  await expect(sidebarThumb).toBeHidden();
  await page.mouse.move(box.x + box.width - 40, box.y + 40);
  await expect(sidebarThumb).toBeVisible();
  await page.mouse.move(box.x + box.width + 40, box.y + 40);
  await expect(sidebarThumb).toBeHidden();
});
