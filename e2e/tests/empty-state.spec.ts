import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { EditorContext, StarterContext } from '../../src/shared/protocol';

const url = '/e2e/harness/index.html?scenario=blank';
const path = '/workspace/varro';

async function editor(page: Page, changes: Partial<EditorContext>) {
  const payload = {
    workspacePath: path,
    activeFile: null,
    selection: null,
    diagnostics: [],
    ...changes,
  };
  await page.evaluate(
    (data) => window.postMessage({ type: 'context/update', payload: data }, '*'),
    payload
  );
}

async function project(page: Page, changes: Partial<StarterContext>) {
  const payload = {
    path,
    empty: false,
    branch: 'trunk',
    defaultBranch: 'trunk',
    changed: false,
    ...changes,
  };
  await page.evaluate(
    (data) => window.postMessage({ type: 'starters/update', payload: data }, '*'),
    payload
  );
}

test('starters focus an editable draft and Undo expires at the first edit', async ({ page }) => {
  await page.goto(url);
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  const prompts = page.locator('.chat-starter-prompt');
  const undo = page.locator('.chat-starter-undo');
  const shortcuts = page.getByRole('button', { name: 'Shortcuts', exact: true });
  await expect(prompts).toHaveCount(3);
  await prompts.first().click();
  await expect(composer).toBeFocused();
  await expect(composer).toContainText('Show me the entry point');
  await expect(shortcuts).toBeVisible();
  await expect(prompts).toHaveCount(0);
  await undo.click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveAttribute('data-empty', 'true');
  await prompts.last().press('Enter');
  await expect(composer).toBeFocused();
  await page.keyboard.type(' Only on macOS.');
  await expect(undo).toBeHidden();
  await shortcuts.click();
  await expect(page.locator('.chat-shortcut-list')).toBeVisible();
  await page.keyboard.press('Escape');
  await editor(page, {
    activeFile: { path: `${path}/index.ts`, relativePath: 'index.ts', language: 'typescript' },
  });
  await expect(composer).toContainText('one test file. Only on macOS.');
  await expect(prompts).toHaveCount(0);
  await composer.fill('');
  await expect(page.locator('.chat-starter-scope')).toHaveText('index.ts');
});

test('selection takes priority over file and disabled live context falls back to the project', async ({
  page,
}) => {
  await page.goto(url);
  const scope = page.locator('.chat-starter-scope');
  await expect(scope).toHaveText('varro');
  const activeFile = {
    path: `${path}/src/app.ts`,
    relativePath: 'src/app.ts',
    language: 'typescript',
  };
  await editor(page, { activeFile });
  await expect(scope).toHaveText('app.ts');
  await project(page, { branch: 'feature/signup' });
  await expect(page.getByText('What changed here on this branch?')).toBeVisible();
  await editor(page, { activeFile, selection: { startLine: 2, endLine: 8 } });
  await expect(scope).toHaveText('app.ts · Lines 2 to 8');
  await page
    .getByTitle(/Click to disable current document context/)
    .first()
    .click();
  await expect(scope).toHaveText('varro · feature/signup');
  await expect(page.getByText('What changed since trunk?')).toBeVisible();
});

test('empty folders, default branches and feature branches have distinct actions', async ({
  page,
}) => {
  await page.goto(url);
  const prompts = page.locator('.chat-starter-prompt');
  await expect(prompts).toHaveCount(3);
  await project(page, { empty: true });
  await expect(prompts.first()).toHaveText('Plan a first version');
  await project(page, { changed: true });
  await expect(prompts.first()).toHaveText('Review my local changes');
  await expect(prompts.nth(1)).toHaveText('Summarize my changes');
  await project(page, { changeKind: 'mixed', changed: true });
  await expect(prompts.nth(1)).toHaveText('Is the staged work self-contained?');
  await project(page, { changeKind: 'conflicts', changed: true });
  await expect(page.getByText('Resolve merge conflicts')).toBeVisible();
  await project(page, {});
  await expect(prompts.nth(1)).toHaveText('What changed recently?');
  await project(page, { branch: 'fix/sync', defaultBranch: null });
  await expect(prompts.first()).toHaveText('Where does this app start?');
  await project(page, { branch: 'fix/sync' });
  await expect(prompts.first()).toHaveText('What changed since trunk?');
  await expect(prompts.last()).toHaveText('Would a test catch the original bug?');
  await project(page, { path: '/workspace/other', empty: true });
  await prompts.first().click();
  await expect(page.locator('.rich-composer')).toContainText('default branch (trunk)');
});

test('late initial metadata cannot replace already visible suggestions', async ({ page }) => {
  await page.goto(`${url}&deferStarters=1`);
  const first = page.locator('.chat-starter-prompt').first();
  await expect(first).toBeVisible();
  await expect(first).toHaveText('Where does this app start?');
  await project(page, { branch: 'feature/signup' });
  await first.click();
  await expect(page.locator('.rich-composer')).toContainText('Show me the entry point');
});

for (const interaction of ['hover', 'focus'] as const) {
  test(`keeps the draft stable during ${interaction} and refreshes after leaving`, async ({
    page,
  }) => {
    await page.goto(url);
    const first = page.locator('.chat-starter-prompt').first();
    await expect(first).toBeVisible();
    await first[interaction]();
    await project(page, { changed: true });
    await expect(first).toHaveText('Where does this app start?');
    await page.mouse.move(0, 0);
    await first.blur();
    await expect(first).toHaveText('Review my local changes');
    await first[interaction]();
    await project(page, { branch: 'feature/signup' });
    if (interaction === 'focus') await first.press('Enter');
    else await first.click();
    await expect(page.locator('.rich-composer')).toContainText('Review my local changes');
  });
}

test('workspace-wide starters name the roots and do not borrow a single branch', async ({
  page,
}) => {
  await page.goto(url);
  const scope = page.locator('.chat-starter-scope');
  await expect(scope).toHaveText('varro');
  await project(page, { branch: 'fix/sync' });
  await expect(scope).toHaveText('varro · fix/sync');
  await editor(page, {
    workspaceFolders: [
      { path, name: 'App' },
      { path: '/workspace/api', name: 'API' },
    ],
  });
  await expect(scope).toHaveText('2 folders · App, API');
  await expect(page.getByText('How do these projects fit together?')).toBeVisible();
});

test('an empty window never offers to inspect the private scratch folder', async ({ page }) => {
  await page.goto(`${url}&noProject=1`);
  await expect(page.locator('.chat-starter-scope')).toHaveText('No folder open');
  await page.getByText('Explain a code snippet').click();
  await expect(page.locator('.rich-composer')).toContainText(
    'Explain what this code does in plain language:'
  );
});

test('quiet mode persists, keeps shortcuts keyboard accessible and can be reversed', async ({
  page,
}) => {
  await page.goto(url);
  await page.getByRole('button', { name: 'Hide suggestions' }).press('Enter');
  const show = page.getByRole('button', { name: 'Suggestions', exact: true });
  await expect(show).toBeFocused();
  await page.reload();
  await expect(page.locator('.chat-empty-logo')).toBeVisible();
  const shortcuts = page.getByRole('button', { name: 'Shortcuts', exact: true });
  await shortcuts.press('Enter');
  await expect(page.getByRole('button', { name: 'Close shortcuts' })).toBeFocused();
  await expect(page.locator('.chat-shortcut-list kbd')).toHaveCount(8);
  await page.keyboard.press('Escape');
  await expect(shortcuts).toBeFocused();
  await expect(shortcuts).toHaveAttribute('aria-expanded', 'false');
  await shortcuts.click();
  await page.locator('.rich-composer').click();
  await expect(page.locator('.chat-shortcut-list')).toBeHidden();
  await show.click();
  await expect(page.locator('.chat-starter-prompt').first()).toBeFocused();
  await page.reload();
  await expect(page.locator('.chat-starter-plane')).toBeVisible();
});

test('the illustration yields space to prompts and the composer on short screens', async ({
  page,
}) => {
  await page.goto(url);
  for (const { width, height } of [
    { width: 240, height: 400 },
    { width: 320, height: 490 },
    { width: 506, height: 1272 },
    { width: 1440, height: 800 },
  ]) {
    await page.setViewportSize({ width, height });
    const plane = page.locator('.chat-starter-plane');
    if (height < 500) await expect(plane).toBeHidden();
    else await expect(plane).toBeVisible();
    await expect(page.locator('.chat-starter-prompt')).toHaveCount(3);
    const bounds = await page.locator('.chat-starter-canvas').evaluate((el) => ({
      extra: el.scrollWidth - el.clientWidth,
      bottom: el.getBoundingClientRect().bottom,
    }));
    expect(bounds.extra).toBe(0);
    const composer = await page.locator('.chat-input-container').boundingBox();
    expect(bounds.bottom).toBeLessThan(composer!.y);
    await expect(page.locator('.chat-starter-hide')).toBeInViewport();
    await expect(page.locator('.rich-composer')).toBeInViewport();
  }
});

test('the quiet logo stays centered in the initial area as the composer grows', async ({
  page,
}) => {
  await page.setViewportSize({ width: 515, height: 952 });
  await page.goto(url);
  await page.getByRole('button', { name: 'Hide suggestions' }).click();
  const logo = page.locator('.chat-empty-logo');
  const initial = await logo.boundingBox();
  const area = await page.locator('.interactive-list-shell').boundingBox();
  expect(initial!.y + initial!.height / 2).toBeCloseTo(area!.y + area!.height / 2, 0);
  await page.locator('.interactive-input-part').evaluate((el) => {
    el.style.minHeight = '240px';
  });
  expect(await logo.boundingBox()).toEqual(initial);
});
