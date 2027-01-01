import { expect, test } from '@playwright/test';
import { addPendingSteer, openComposerBlocks } from './composer-block-fixture';
import { postWebviewMessage } from './helpers';

const TODO_ITEMS = '.todo-block:not(.changed-files-block) .todo-block-item';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 460, height: 720 });
});

test('keeps warning cards as far from the input as to-do rows', async ({ page }) => {
  await openComposerBlocks(page, { queue: 0, todos: { completed: 1, total: 3 } });
  const composer = page.locator('.composer-bottom-slot .interactive-input-part');
  const gapBelow = (above: string, below: string) =>
    composer.evaluate(
      (root, [first, second]) =>
        root.querySelector(second!)!.getBoundingClientRect().top -
        root.querySelector(first!)!.getBoundingClientRect().bottom,
      [above, below]
    );
  const todoGap = await gapBelow('.todo-block', '.chat-input-container');
  expect(todoGap).toBeGreaterThan(0);

  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'session.status',
      properties: {
        sessionID: 'ses_composer_blocks',
        status: {
          type: 'retry',
          attempt: 2,
          message: '429 Too many requests',
          next: Date.now() + 60_000,
        },
      },
    },
  });
  await expect(composer.locator('.chat-usage-limit-banner')).toBeVisible();
  expect(await gapBelow('.chat-usage-limit-banner', '.chat-input-container')).toBe(todoGap);
  expect(await gapBelow('.todo-block', '.chat-usage-limit-banner')).toBe(todoGap);
});

test('centers the composer and its panels within the chat width', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1254, height: 640 });
  await openComposerBlocks(page, { queue: 1, todos: { completed: 2, total: 3 } });
  const composer = page.locator('.composer-bottom-slot .interactive-input-part');
  const track = page.locator('.interactive-list-track');
  await expect(composer).toHaveCSS('width', '880px');
  for (const [chatMaxWidth, composerMaxWidth, chat, input] of [
    ['extraWide', 'matchChat', 1120, 1120],
    ['extraWide', 'wide', 1120, 960],
    ['extraWide', 'standard', 1120, 880],
    ['extraWide', 'narrow', 1120, 800],
    ['extraWide', 'compact', 1120, 720],
    ['narrow', 'wide', 800, 800],
    ['standard', 'matchChat', 880, 880],
  ] as const) {
    await postWebviewMessage(page, {
      type: 'config/update',
      payload: {
        chatMaxWidth,
        composerMaxWidth,
        desktopSessionPaneSide: 'right',
        defaultPermissionMode: 'default',
        chatFontSize: 13,
        chatEditorFontSize: 12,
        chatFontFamily: 'default',
      },
    });
    await expect(track).toHaveCSS('width', `${chat}px`);
    await expect(composer).toHaveCSS('width', `${input}px`);
    const transcript = (await track.boundingBox())!;
    for (const selector of [
      '.chat-queue-container',
      '.todo-block',
      '.chat-input-shell',
      '.toolbar-meta',
    ]) {
      const item = composer.locator(selector).first();
      await expect(item).toBeVisible();
      const box = (await item.boundingBox())!;
      expect(box.width).toBe(input - 28);
      expect(box.x + box.width / 2).toBe(transcript.x + transcript.width / 2);
    }
    if (chatMaxWidth === 'extraWide') {
      await page.screenshot({
        path: testInfo.outputPath(`${composerMaxWidth}.png`),
        animations: 'disabled',
      });
    }
  }
  await page.setViewportSize({ width: 460, height: 720 });
  await expect(composer).toHaveCSS(
    'width',
    await page.locator('.chat-main-column-shell').evaluate((shell) => `${shell.clientWidth}px`)
  );
});

for (const theme of ['dark', 'light'] as const) {
  test(`highlights the selected tab without a second card (${theme})`, async ({ page }) => {
    await openComposerBlocks(page, {
      theme,
      queue: 1,
      todos: { completed: 1, total: 3 },
      files: 2,
    });
    const queue = page.getByRole('tab', { name: /Queue/ });
    const todos = page.getByRole('tab', { name: /Todos/ });
    await expect(queue).toHaveAttribute('aria-selected', 'true');
    const selectedColor = await queue.evaluate((tab) => getComputedStyle(tab).color);
    await expect(todos).not.toHaveCSS('color', selectedColor);

    await todos.click();
    await expect(todos).toHaveCSS('color', selectedColor);
    await expect(queue).not.toHaveCSS('color', selectedColor);
    // The pointer is still over the selected tab after the click.
    await expect(todos).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(todos).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
  });
}

test('left-aligns icon tabs and shows the selected composer block', async ({ page }) => {
  await openComposerBlocks(page, {
    queue: 2,
    goal: 'active',
    todos: { completed: 2, total: 5 },
    background: 1,
    files: 4,
  });
  const tabs = page.getByRole('tablist', { name: 'Chat input panels' });
  await expect(tabs.getByRole('tab')).toHaveText([
    'Queue 2',
    'Goal',
    'Todos 2/5',
    'Background 1',
    'Files 4',
  ]);
  await expect(tabs.locator('[role="tab"] > .ui-icon[aria-hidden="true"]')).toHaveCount(5);
  const queueTab = tabs.getByRole('tab', { name: /Queue/ });
  const todosTab = tabs.getByRole('tab', { name: /Todos/ });
  const card = page.locator('.chat-queue-container').first();
  const listBox = (await tabs.boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  expect((await queueTab.boundingBox())!.x).toBeCloseTo(cardBox.x, 0);
  expect(cardBox.y).toBeGreaterThan(listBox.y + listBox.height);

  // The first tab is selected and only its block is shown.
  await expect(queueTab).toHaveAttribute('aria-selected', 'true');
  const panel = page.getByRole('tabpanel');
  await expect(panel.getByRole('list', { name: 'Queued messages' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Session goal' })).toBeHidden();
  await expect(page.locator('.todo-block:not(.changed-files-block)')).toBeHidden();

  await todosTab.click();
  await expect(page.locator(TODO_ITEMS)).toHaveCount(5);
  await expect(panel.getByRole('list', { name: 'Queued messages' })).toBeHidden();
  // The block keeps its own header and collapses from it exactly as without tabs.
  const todoHeader = page.locator('.todo-block:not(.changed-files-block) .todo-block-header');
  await expect(todoHeader.locator('.todo-block-title')).toHaveText('Todos');
  await todoHeader.click();
  await expect(todoHeader).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator(TODO_ITEMS)).toHaveCount(0);
  await todoHeader.click();
  await expect(todoHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator(TODO_ITEMS)).toHaveCount(5);

  // A tab is always selected; selecting it again keeps its block shown.
  await todosTab.click();
  await expect(todosTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator(TODO_ITEMS).first()).toBeVisible();

  // Arrow keys move between tabs.
  await page.keyboard.press('ArrowRight');
  await expect(tabs.getByRole('tab', { name: /Background/ })).toBeFocused();
  await expect(page.getByRole('list', { name: 'Background services' })).toBeVisible();
  await page.keyboard.press('End');
  await expect(tabs.getByRole('tab', { name: /Files/ })).toHaveAttribute('aria-selected', 'true');
  // Files keeps its own collapsed header and opens from it.
  const filesHeader = page.locator('.changed-files-block .todo-block-header');
  await expect(filesHeader).toHaveAttribute('aria-expanded', 'false');
  await filesHeader.click();
  await expect(page.locator('.changed-files-item')).toHaveCount(4);
});

const ALL_BLOCKS = {
  queue: 1,
  goal: 'active',
  todos: { completed: 0, total: 2 },
  background: 1,
  files: 1,
} as const;

test('moves tabs that do not fit into a dropdown instead of wrapping', async ({ page }) => {
  await page.setViewportSize({ width: 300, height: 720 });
  await openComposerBlocks(page, ALL_BLOCKS);
  const tabList = page.getByRole('tablist');
  const more = page.getByRole('button', { name: 'More panels' });
  await expect(more).toBeVisible();
  const tabs = tabList.getByRole('tab');
  const visibleCount = await tabs.count();
  expect(visibleCount).toBeLessThan(5);
  // Everything stays on one line inside the composer width.
  const menuBox = (await page.locator('.composer-block-menu').boundingBox())!;
  const moreBox = (await more.boundingBox())!;
  for (const tab of await tabs.all()) {
    const box = (await tab.boundingBox())!;
    expect(Math.abs(box.y - moreBox.y)).toBeLessThanOrEqual(2);
    expect(box.x + box.width).toBeLessThanOrEqual(menuBox.x + menuBox.width);
  }
  expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(menuBox.x + menuBox.width);

  await more.click();
  const menu = page.getByRole('menu', { name: 'More panels' });
  const items = menu.getByRole('menuitem');
  await expect(items).toHaveCount(5 - visibleCount);
  await expect(items.first()).toBeFocused();
  const last = items.last();
  const lastKind = (await last.getAttribute('data-kind'))!;
  await last.click();
  await expect(menu).toHaveCount(0);
  // The chosen tab joins the line as the selected tab and its block shows.
  const chosen = tabList.locator(`[data-kind="${lastKind}"]`);
  await expect(chosen).toHaveAttribute('aria-selected', 'true');
  await expect(chosen).toBeFocused();
  await expect(more).toBeVisible();

  await more.click();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();
});

test('keeps keyboard navigation on the selected tab when widening removes More panels', async ({
  page,
}) => {
  await page.setViewportSize({ width: 300, height: 720 });
  await openComposerBlocks(page, ALL_BLOCKS);
  const more = page.getByRole('button', { name: 'More panels' });
  await more.press('Enter');
  const items = page.getByRole('menu', { name: 'More panels' }).getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(items.last()).toBeFocused();

  await page.setViewportSize({ width: 486, height: 720 });
  await expect(more).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /Queue/, selected: true })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: /Goal/, selected: true })).toBeFocused();

  await page.setViewportSize({ width: 300, height: 720 });
  await more.press('Enter');
  await expect(items.first()).toBeFocused();
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  await composer.focus();
  await expect(items).toHaveCount(0);
  await page.setViewportSize({ width: 486, height: 720 });
  await expect(more).toHaveCount(0);
  await expect(composer).toBeFocused();
});

test('shows every tab without a dropdown when they fit', async ({ page }) => {
  await openComposerBlocks(page, ALL_BLOCKS);
  await expect(page.getByRole('tablist').getByRole('tab')).toHaveCount(5);
  await expect(page.getByRole('button', { name: 'More panels' })).toHaveCount(0);
});

test('keeps the same height when switching between single-row blocks', async ({ page }) => {
  await openComposerBlocks(page, ALL_BLOCKS);
  const tabs = page.getByRole('tablist').getByRole('tab');
  const group = page.locator('.composer-block-group');
  await tabs.filter({ hasText: 'Todos' }).click();
  const todoHeader = page.locator('.todo-block:not(.changed-files-block) .todo-block-header');
  if ((await todoHeader.getAttribute('aria-expanded')) === 'true') await todoHeader.click();
  await expect(todoHeader).toHaveAttribute('aria-expanded', 'false');

  const heights: Record<string, number> = {};
  for (const tab of await tabs.all()) {
    await tab.click();
    const label = (await tab.getAttribute('data-kind'))!;
    heights[label] = (await group.boundingBox())!.height;
  }
  const expected = heights.queue;
  expect(heights).toEqual(Object.fromEntries(Object.keys(heights).map((kind) => [kind, expected])));
});

test('shows tabbed blocks without replaying their entrance animation', async ({ page }) => {
  await openComposerBlocks(page, ALL_BLOCKS);
  const tabs = page.getByRole('tablist');
  for (const [kind, block] of [
    ['todos', '.todo-block:not(.changed-files-block)'],
    ['files', '.changed-files-block'],
  ] as const) {
    await tabs.locator(`[data-kind="${kind}"]`).click();
    await expect(page.locator(block)).toBeVisible();
    await expect(page.locator(block)).toHaveCSS('animation-name', 'none');
  }
});

test('shows one or two blocks without tabs', async ({ page }) => {
  await openComposerBlocks(page, { todos: { completed: 1, total: 3 }, files: 2 });
  await expect(page.locator('.todo-block:not(.changed-files-block)')).toBeVisible();
  await expect(page.locator('.changed-files-block')).toBeVisible();
  await expect(page.getByRole('tablist')).toHaveCount(0);
});

test('keeps pending steers above the tabs without selecting or counting them in Queue', async ({
  page,
}) => {
  await openComposerBlocks(page, { queue: 1, todos: { completed: 1, total: 5 }, background: 1 });
  const tabs = page.getByRole('tablist', { name: 'Chat input panels' });
  const todos = tabs.getByRole('tab', { name: /Todos/ });
  await todos.click();
  await addPendingSteer(page, 'steer-1', 'Keep the current layout.');
  const steers = page.getByRole('list', { name: 'Steered messages' });
  await expect(steers).toHaveText('Keep the current layout.');
  await expect(todos).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.getByRole('tab')).toHaveText(['Queue 1', 'Todos 1/5', 'Background 1']);
  const box = (await steers.boundingBox())!;
  expect(box.y + box.height).toBeLessThan((await tabs.boundingBox())!.y);

  await tabs.getByRole('tab', { name: 'Queue 1' }).click();
  await expect(steers).toBeVisible();
  const queue = page.getByRole('list', { name: 'Queued messages' });
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await queue.getByRole('listitem').hover();
  await queue.getByRole('button', { name: 'Remove from queue' }).click();
  await expect(queue).toHaveCount(0);
  await expect(tabs).toHaveCount(0);
  await expect(steers).toBeVisible();
});

test('omits tabs for blocks without content', async ({ page }) => {
  await openComposerBlocks(page, { goal: 'paused', background: 1, files: 2 });
  await expect(page.getByRole('tablist').getByRole('tab')).toHaveText([
    'Goal',
    'Background 1',
    'Files 2',
  ]);
});

for (const [goal, status] of [
  ['active', 'running'],
  ['paused', 'paused'],
  ['complete', 'achieved'],
] as const) {
  test(`shows a dimmed ${status} icon instead of a goal counter`, async ({ page }) => {
    await openComposerBlocks(page, { goal, queue: 1, files: 1 });
    const goalTab = page.getByRole('tab', { name: /^Goal/ });
    const icon = goalTab.getByRole('img', { name: status });
    await expect(icon).toBeVisible();
    await expect(icon).toHaveCSS('opacity', '0.7');
    await expect(goalTab.locator('.composer-block-tab-count')).toHaveCount(0);
  });
}

test('groups running subagents with background services under one Background tab', async ({
  page,
}) => {
  await openComposerBlocks(page, {
    todos: { completed: 1, total: 3 },
    files: 2,
    background: 2,
    subagents: 2,
  });
  const backgroundTab = page.getByRole('tab', { name: /^Background/ });
  // Two services plus two running subagents.
  await expect(backgroundTab).toHaveText('Background 4');
  await expect(page.locator('.chat-subagent-waiting')).toBeHidden();
  await backgroundTab.click();
  const services = page.getByRole('list', { name: 'Background services' });
  const waiting = page.locator('.chat-subagent-waiting');
  await expect(services).toBeVisible();
  await expect(waiting).toBeVisible();
  await expect(waiting).toContainText('Waiting for 2 subagents');
  // They stay separate blocks, stacked as without grouping.
  const servicesBox = (await page.locator('.chat-background-services').boundingBox())!;
  const waitingBox = (await waiting.boundingBox())!;
  expect(waitingBox.y).toBeGreaterThanOrEqual(servicesBox.y + servicesBox.height);
});

test('shows the Background tab for running subagents without services', async ({ page }) => {
  await openComposerBlocks(page, { todos: { completed: 1, total: 3 }, files: 2, subagents: 1 });
  const backgroundTab = page.getByRole('tab', { name: /^Background/ });
  await expect(backgroundTab).toHaveText('Background 1');
  await backgroundTab.click();
  await expect(page.locator('.chat-subagent-waiting')).toContainText('Waiting for 1 subagent');
  await expect(page.getByRole('list', { name: 'Background services' })).toHaveCount(0);
});
