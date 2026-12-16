import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { EditorContext, StarterContext, WebviewMessage } from '../../src/shared/protocol';

const url = '/e2e/harness/index.html?scenario=blank';
const path = '/workspace/varro';
const source = {
  path: `${path}/src/login.ts`,
  relativePath: 'src/login.ts',
  language: 'typescript',
};
const visibleRows = '.chat-starter-prompt:visible';

async function fiveChoices(page: Page) {
  await page.setViewportSize({ width: 510, height: 980 });
  await page.goto(url);
  await expect(page.locator('.chat-starter-scope')).toHaveText('varro');
  await editor(page, { activeFile: source });
  await expect(page.locator('.chat-starter-scope')).toHaveText('login.ts');
  await project(page, { branch: 'feature/login', changed: true, fileStatus: 'changed' });
  await expect(page.locator(visibleRows)).toHaveCount(5);
}

async function setBudget(page: Page, height: number) {
  await page.locator('.chat-starter-canvas').evaluate((canvas, pixels) => {
    canvas.style.flex = `0 0 ${pixels}px`;
  }, height);
}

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
  await page.evaluate((data) => {
    // SAFETY: The harness records the current watch, including deferred initial requests.
    const harness = window as { __varroE2E?: { starterWatchId?: number } };
    window.postMessage(
      {
        type: 'starters/update',
        payload: { watchId: harness.__varroE2E?.starterWatchId, ...data },
      },
      '*'
    );
  }, payload);
}

test('clearing mid-flight reverses the plane without losing composer focus', async ({ page }) => {
  await page.goto(url);
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  const plane = page.locator('.chat-starter-plane');
  const logo = page.locator('.chat-empty-logo-shell');
  await expect(plane).toBeVisible();
  const start = (await plane.boundingBox())!;
  await composer.press('a');
  const flight = await plane.evaluateHandle((element) => {
    const [animation] = element.getAnimations();
    if (!animation) throw new Error('Expected the plane to take flight');
    animation.pause();
    animation.currentTime = Number(animation.effect!.getTiming().duration) * 0.45;
    return animation;
  });
  expect((await plane.boundingBox())!.y).toBeGreaterThan(start.y);
  const prompt = page.locator('.chat-starter-prompt').first();
  await prompt.focus();
  await expect(composer).toBeFocused();
  await page.keyboard.press('Backspace');
  await expect(logo).toHaveCount(0);
  expect(await flight.evaluate((animation) => animation.playbackRate)).toBeLessThan(0);
  await flight.dispose();
  expect(await plane.boundingBox()).toEqual(start);
  await expect(composer).toBeFocused();
  await prompt.focus();
  await expect(prompt).toBeFocused();
});

test('reduced motion swaps the suggestions and logo immediately in both directions', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(url);
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  const canvas = page.locator('.chat-starter-canvas');
  await expect(page.locator('.chat-starter-plane')).toBeVisible();
  for (const key of ['a', 'Backspace']) {
    await composer.press(key);
    await expect(
      page.locator(key === 'a' ? '.chat-empty-logo' : '.chat-starter-plane')
    ).toBeVisible();
    expect(await canvas.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
  }
});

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

for (const fail of [false, true]) {
  test(`first send keeps suggestions hidden until session creation ${fail ? 'fails' : 'succeeds'}`, async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=new-session-command');
    const composer = page.getByRole('textbox', { name: 'Message composer' });
    await page.locator('.chat-starter-prompt').first().click();
    await expect(composer).toContainText('Show me the entry point');
    const gate = await page.evaluateHandle(() => {
      // SAFETY: The harness supplies this bridge for the test webview.
      const harness = window as { __sendToExtension?: (message: WebviewMessage) => void };
      const send = harness.__sendToExtension;
      if (!send) throw new Error('Missing test webview bridge');
      let held: WebviewMessage | undefined;
      let watched = false;
      harness.__sendToExtension = (message) => {
        if (message.type === 'starters/watch' && message.payload.path) watched = true;
        if (
          message.type === 'api/request' &&
          message.payload.method === 'POST' &&
          new URL(message.payload.path, location.href).pathname === '/session'
        ) {
          held = message;
          return;
        }
        send(message);
      };
      return {
        waiting: () => !!held,
        release: (reject: boolean) => {
          if (held?.type !== 'api/request') throw new Error('Expected session creation request');
          if (reject)
            window.postMessage(
              {
                type: 'api/response',
                payload: {
                  id: held.payload.id,
                  error: 'Could not create test session',
                },
              },
              '*'
            );
          else send(held);
        },
        watched: () => watched,
      };
    });
    await composer.press('Enter');
    await expect.poll(() => gate.evaluate((value) => value.waiting())).toBe(true);
    await expect(composer).toHaveAttribute('data-empty', 'true');
    await expect(page.locator('.chat-starters')).toHaveCount(0);
    await gate.evaluate((value, reject) => value.release(reject), fail);
    await expect(fail ? composer : page.locator('.chat-turn-user').last()).toContainText(
      'Show me the entry point'
    );
    expect(await gate.evaluate((value) => value.watched())).toBe(false);
    if (fail) {
      await composer.fill('');
      await expect(page.locator(visibleRows)).toHaveCount(3);
    }
    await gate.dispose();
  });
}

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
  await expect(scope).toHaveText('varro');
  await project(page, { branch: 'feature/signup' });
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
  await expect(prompts.nth(1)).toHaveText('How do I run it locally?');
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
  await project(page, { branch: 'feature/signup', changed: true, discovery: true });
  await project(page, { branch: 'feature/signup', changed: true });
  await project(page, { watchId: 0, empty: true });
  await first.click();
  await expect(page.locator('.rich-composer')).toContainText('Show me the entry point');
});

test('late diagnostics and discovery wait for a real change and equivalent notifications keep the same buttons', async ({
  page,
}) => {
  await page.goto(`${url}&deferStarters=1`);
  await expect(page.locator(visibleRows)).toHaveCount(3);
  await editor(page, { activeFile: source });
  await expect(page.locator('.chat-starter-scope')).toHaveText('login.ts');
  const first = page.locator(visibleRows).first();
  const original = await first.elementHandle();
  await editor(page, {
    activeFile: source,
    diagnostics: [{ path: source.path, severity: 'error', line: 42, message: 'late' }],
  });
  await project(page, {});
  await project(page, { branch: 'feature/login', discovery: true });
  await project(page, { branch: 'feature/login' });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(await original?.evaluate((element) => element.isConnected)).toBe(true);
  await expect(first).toHaveAttribute('data-action', 'file.explain');
  await project(page, { branch: 'feature/login', changed: true, fileStatus: 'changed' });
  await expect(first).toHaveText('Explain the error on line 42');
});

test('a gap, focus transfer and Hide keep the latest update pending until both locks clear', async ({
  page,
}) => {
  await page.goto(url);
  const rows = page.locator(visibleRows);
  const first = rows.first();
  await first.hover();
  const box = (await first.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height + 2);
  await project(page, { changed: true });
  await rows.nth(1).focus();
  await page.mouse.move(0, 0);
  await project(page, { empty: true });
  await page.locator('.chat-starter-hide').focus();
  await expect(first).toHaveAttribute('data-action', 'project.entry');
  await page.locator('.rich-composer').focus();
  await expect(first).toHaveAttribute('data-action', 'project.plan');
});

test('a press cannot activate a replacement after a target change or a locked shrink', async ({
  page,
}) => {
  await fiveChoices(page);
  const rows = page.locator(visibleRows);
  await rows.last().hover();
  await page.mouse.down();
  await setBudget(page, 220);
  await expect(rows).toHaveCount(3);
  await expect(page.locator('.rich-composer')).toBeFocused();
  await setBudget(page, 640);
  await page.mouse.move(0, 0);
  await expect(rows).toHaveCount(3);
  await page.mouse.up();
  await expect(rows).toHaveCount(5);
  await rows.first().hover();
  await page.mouse.down();
  await editor(page, { activeFile: source, selection: { startLine: 2, endLine: 3 } });
  await expect(rows.first()).toHaveAttribute('data-action', 'selection.explain');
  await page.mouse.up();
  await expect(page.locator('.rich-composer')).toHaveAttribute('data-empty', 'true');
});

test('touch cancellation and window blur release an outstanding press without inserting a draft', async ({
  page,
}) => {
  await page.goto(url);
  const first = page.locator(visibleRows).first();
  for (const end of ['pointercancel', 'blur']) {
    const before = await first.textContent();
    await first.dispatchEvent('pointerdown', {
      isPrimary: true,
      pointerId: 7,
      pointerType: 'touch',
    });
    await project(page, { changed: end === 'pointercancel' });
    await expect(first).toHaveText(before!);
    if (end === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    else await first.dispatchEvent('pointercancel', { pointerId: 7, pointerType: 'touch' });
    await expect(first).not.toHaveText(before!);
    await expect(page.locator('.rich-composer')).toHaveAttribute('data-empty', 'true');
  }
});

test.describe('touch starters', () => {
  test.use({ hasTouch: true });
  test('a tap inserts the original prompt when evidence changes before release', async ({
    page,
  }) => {
    await page.goto(url);
    const first = page.locator(visibleRows).first();
    await expect(first).toBeVisible();
    const box = (await first.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    });
    await project(page, { changed: true });
    await expect(first).toHaveAttribute('data-action', 'project.entry');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(page.locator('.rich-composer')).toContainText('Show me the entry point');
    await cdp.detach();
  });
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

test('fits a monotonic prefix at measured boundaries, including zero, without exposing hidden rows', async ({
  page,
}) => {
  await fiveChoices(page);
  const rows = page.locator(visibleRows);
  const ids = ['file.impact', 'branch.compare', 'file.explain', 'file.callers', 'file.coverage'];
  for (const font of [13, 21]) {
    await page.addStyleTag({ content: `.chat-starter-prompt { font-size: ${font}px !important }` });
    await setBudget(page, 680);
    await expect(rows).toHaveCount(5);
    const sizes = await page.locator('.chat-starters').evaluate((group) => {
      const list = group.querySelector('.chat-starter-prompts')!;
      const gap = parseFloat(getComputedStyle(list).rowGap);
      const heights = Array.from(list.children, (el) => el.getBoundingClientRect().height);
      const full = group.getBoundingClientRect().height;
      const compact =
        full -
        group.querySelector('.chat-starter-plane')!.getBoundingClientRect().height -
        group.querySelector('.chat-starter-heading')!.getBoundingClientRect().height;
      return heights.map(
        (_, i) =>
          (i < 3 ? compact : full) - heights.slice(i + 1).reduce((sum, h) => sum + h + gap, 0)
      );
    });
    for (const [index, size] of sizes.entries()) {
      for (const delta of [-1, 0, 1]) {
        const count = delta < 0 ? index : index + 1;
        await setBudget(page, size + delta);
        await expect(rows).toHaveCount(count);
        await expect(page.getByRole('button', { name: /Insert as a draft/ })).toHaveCount(count);
        expect(
          await rows.evaluateAll((buttons) => buttons.map((el) => el.getAttribute('data-action')))
        ).toEqual(ids.slice(0, count));
        if (count) {
          const group = (await page.locator('.chat-starters').boundingBox())!;
          const area = (await page.locator('.chat-starter-canvas').boundingBox())!;
          expect(group.y).toBeGreaterThanOrEqual(area.y);
          expect(group.y + group.height).toBeLessThanOrEqual(area.y + area.height);
        } else {
          await expect(page.locator('.chat-starter-hide')).toBeHidden();
          await expect(page.getByRole('button', { name: 'Shortcuts', exact: true })).toBeVisible();
        }
      }
    }
  }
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
