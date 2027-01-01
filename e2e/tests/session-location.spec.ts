import { expect, test, type Page } from '@playwright/test';
import { waitForHarnessStartup } from './helpers';

test('shows the selected worktree beside New Chat before the first send', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 460, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=session-search&worktreeGroups=1');
  await waitForHarnessStartup(page);
  await page.getByRole('button', { name: 'New session in feature' }).click();

  const header = page.locator('.chat-header-session-meta:visible');
  await expect(header.locator('.chat-header-title-text')).toHaveText('New Chat');
  const icon = header.getByRole('img', { name: 'Git worktree: feature' });
  await expect(icon).toBeVisible();
  await icon.hover();
  await expect(page.getByRole('tooltip')).toHaveText('feature');
  await page.screenshot({ path: testInfo.outputPath('draft-worktree.png') });

  await page.getByRole('button', { name: 'Back to sessions', exact: true }).click();
  await page.getByRole('button', { name: 'New session in varro' }).click();
  await expect(header.locator('.chat-header-title-text')).toHaveText('New Chat');
  await expect(header.locator('.chat-header-location')).toHaveCount(0);
});

test('clears worktree chats when switching to a folder without chats', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search&worktreeGroups=1&emptyFolder=1');
  await waitForHarnessStartup(page);
  const picker = page.locator('.session-history-scope-trigger');
  const choose = async (label: string) => {
    await picker.click();
    await page.locator('.session-history-scope-option', { hasText: label }).click();
  };
  const other = page.getByRole('button', { name: 'New session in other' });
  await expect(other).toBeVisible();

  await choose('Folder');
  await expect(page.locator('.session-worktree-group-header')).toHaveCount(0);
  await expect(page.locator('.session-item')).toHaveCount(0);

  await choose('Worktree');
  await expect(other).toBeVisible();
});

for (const from of ['banner', 'picker'])
  test(`retries a failed history mode from the ${from} without reloading the view`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=session-search&worktreeGroups=1&historyScopeFails=1'
    );
    await waitForHarnessStartup(page);
    const retry = page.getByRole('button', { name: 'Retry loading session history mode' });
    const mode = page.getByRole('button', { name: /^Session history:/ });
    await expect(retry).toBeVisible();
    await expect(mode).toHaveCount(0);
    const banner = page.locator('.chat-transport-notice.is-error').filter({ hasText: 'OpenCode request timed out' });
    await expect(banner).toBeVisible();
    // The button stays inside the search field, clear of its placeholder.
    const field = (await page.getByLabel('Search sessions').boundingBox())!;
    const button = (await retry.boundingBox())!;
    expect(button.x + button.width).toBeLessThanOrEqual(field.x + field.width);
    expect(button.x).toBeGreaterThanOrEqual(field.x + field.width - 100);
    expect(button.y).toBeGreaterThanOrEqual(field.y);
    expect(button.y + button.height).toBeLessThanOrEqual(field.y + field.height);
    await page.screenshot({ path: testInfo.outputPath('failed.png') });

    if (from === 'banner') {
      await banner.getByRole('button', { name: 'Retry' }).focus();
    } else {
      await banner.getByRole('button', { name: 'Dismiss error' }).click();
      await page.screenshot({ path: testInfo.outputPath('dismissed.png') });
      await retry.focus();
    }
    await page.keyboard.press('Enter');
    await expect(mode).toHaveAccessibleName('Session history: Worktree');
    await expect(mode).toBeFocused();
    await expect(retry).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New session in feature' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('restored.png') });
  });

for (const width of [170, 300, 480])
  test(`keeps the history Retry clear of its banner and tooltip at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=session-search&worktreeGroups=1&historyScopeFails=1'
    );
    await waitForHarnessStartup(page);
    const retry = page.getByRole('button', { name: 'Retry loading session history mode' });
    const banner = page.locator('.chat-transport-notice.is-error').filter({ hasText: 'OpenCode request timed out' });
    const tooltip = page.getByRole('tooltip').filter({ hasText: 'saved history mode' });
    await expect(banner).toBeVisible();
    const button = (await retry.boundingBox())!;
    const buttonBottom = button.y + button.height;
    // Its entry animation ends at the final position.
    await expect
      .poll(async () => (await banner.boundingBox())!.y)
      .toBeGreaterThanOrEqual(buttonBottom);
    await page.screenshot({ path: testInfo.outputPath('banner.png') });

    // The banner already gives the reason, so the focused button shows no tooltip over it.
    await retry.focus();
    await page.waitForTimeout(1_300);
    await expect(tooltip).toHaveCount(0);

    await banner.getByRole('button', { name: 'Dismiss error' }).click();
    await retry.focus();
    await expect(tooltip).toBeVisible();
    const box = (await tooltip.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(buttonBottom);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath('tooltip.png') });
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Session history: Worktree' })).toBeFocused();
  });

test.describe('when startup cannot look up the projects of several folders', () => {
  const url =
    '/e2e/harness/index.html?scenario=session-search&worktreeGroups=1&severalFolders=1&projectLookupFails=1';
  const chat = (page: Page, title: string) => page.locator('.session-item', { hasText: title });

  async function selectFolder(page: Page, folder: string) {
    await page.locator('.session-list-workspace-selector .workspace-picker-button').click();
    await page.locator(`[data-workspace-path="${folder}"]`).click();
  }

  test('recovers the saved mode before a folder is selected', async ({ page }) => {
    await page.setViewportSize({ width: 300, height: 800 });
    await page.goto(url);
    await waitForHarnessStartup(page);
    const retry = page.getByRole('button', { name: 'Retry loading session history mode' });
    await expect(chat(page, 'Alpha release checklist')).toBeVisible();
    await expect(chat(page, 'Gamma cleanup pass')).toBeVisible();
    await expect(chat(page, 'Beta rollout notes')).toHaveCount(0);
    // The history mode belongs to one folder, so nothing offers to retry it yet.
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.evaluate(() => window.dispatchEvent(new Event('harness:restore-project-lookup')));
    await expect(chat(page, 'Beta rollout notes')).toBeVisible();
    await selectFolder(page, '/workspace/varro');
    await expect(page.getByRole('button', { name: 'Session history: Worktree' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New session in feature' })).toBeVisible();
    await expect(retry).toHaveCount(0);
  });

  for (const width of [170, 300])
    test(`offers a usable Retry after a folder is selected at ${width}px`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(url);
      await waitForHarnessStartup(page);
      await selectFolder(page, '/workspace/varro');
      const retry = page.getByRole('button', { name: 'Retry loading session history mode' });
      const banner = page.locator('.chat-transport-notice.is-error').filter({ hasText: 'Project list unavailable' });
      const mode = page.getByRole('button', { name: /^Session history:/ });
      await expect(retry).toBeVisible();
      await expect(banner).toBeVisible();
      await expect(mode).toHaveCount(0);
      await expect(chat(page, 'Alpha release checklist')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('several-folders.png') });
      // The folder selector above the search field moves this Retry down.
      const button = (await retry.boundingBox())!;
      await expect
        .poll(async () => (await banner.boundingBox())!.y)
        .toBeGreaterThanOrEqual(button.y + button.height);

      await banner.getByRole('button', { name: 'Dismiss error' }).click();
      await expect(banner).toHaveCount(0);
      await retry.click();
      await expect(banner).toBeVisible();
      await expect(retry).toBeFocused();

      await banner.getByRole('button', { name: 'Dismiss error' }).click();
      await page.evaluate(() => window.dispatchEvent(new Event('harness:allow-project-lookup')));
      await retry.focus();
      await page.keyboard.press('Enter');
      await expect(mode).toHaveAccessibleName('Session history: Worktree');
      await expect(mode).toBeFocused();
      await expect(retry).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'New session in feature' })).toBeVisible();
    });
});

test('keeps the same chat and draft through a worktree round trip', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=restored-session&sessionMoves=1');
  await waitForHarnessStartup(page);
  const messages = page.getByLabel('Chat messages', { exact: true });
  await expect(messages).toBeVisible();
  const firstMessageId = await messages
    .locator('[data-msg-id]')
    .first()
    .getAttribute('data-msg-id');
  expect(firstMessageId).toBeTruthy();
  const composer = page.locator('[contenteditable="true"][role="textbox"]');
  await composer.fill('Keep my unsent draft');
  for (const directory of ['/worktrees/feature', '/workspace/varro']) {
    await page.evaluate((target) => {
      // SAFETY: Only the isolated harness exposes this fixture mutation and request log.
      const harness = (
        window as typeof window & {
          __varroE2E: {
            updateSessionLocation(sessionId: string, directory: string): void;
            requests: unknown[];
          };
        }
      ).__varroE2E;
      harness.requests.length = 0;
      harness.updateSessionLocation('session-restored', target);
    }, directory);
    await waitForHarnessStartup(page);
    await expect
      .poll(() =>
        page.evaluate(() => {
          // SAFETY: The harness records every request made by this webview.
          const { requests } = (
            window as typeof window & {
              __varroE2E: { requests: Array<{ method: string; path: string }> };
            }
          ).__varroE2E;
          return requests
            .filter(
              (request) =>
                request.method === 'GET' &&
                /^\/session\/session-restored(?:\/message)?\?/.test(request.path)
            )
            .map((request) => new URL(request.path, location.href).searchParams.get('directory'));
        })
      )
      .toEqual([directory, directory]);
    await expect(messages.locator(`[data-msg-id="${firstMessageId}"]`)).toBeVisible();
    await expect(composer).toHaveText('Keep my unsent draft');
    await expect(page.getByText('This conversation is unavailable', { exact: false })).toHaveCount(
      0
    );
    await expect(page.getByText('Failed to load messages', { exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: 'Send (Enter)', exact: true })).toBeEnabled();
});

for (const [width, isGitWorktree] of [
  [460, false],
  [460, true],
  [1600, false],
  [1600, true],
] as const) {
  test(`aligns header and list location icons at ${width}px with worktree=${isGitWorktree}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=restored-session&locationAlignment=1');
    await waitForHarnessStartup(page);
    await expect(page.locator('.chat-header-location:visible')).toHaveCount(0);
    await page.evaluate((worktree) => {
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'session.updated',
            properties: {
              info: {
                id: 'session-restored',
                projectID: 'project-varro',
                directory: '/workspace/varro',
                title: 'Fix top three reliability issues',
                version: '1',
                isGitWorktree: worktree,
                transfer: worktree
                  ? undefined
                  : { originDirectory: '/workspace/origin', available: true },
                time: { created: 1, updated: Date.now() + 1_000 },
              },
            },
          },
        },
        '*'
      );
    }, isGitWorktree);
    const header = page.locator('.chat-header-session-meta:visible');
    const location = header.getByRole('button', {
      name: isGitWorktree ? 'Session Git worktree' : 'Session folder',
    });
    await expect(location).toBeVisible();
    const gitMask = await location
      .locator('.ui-icon')
      .evaluate((element) => getComputedStyle(element).getPropertyValue('--ui-icon-mask'));
    expect(gitMask).not.toBe('');
    await header.hover();
    await expect(header.locator('.chat-header-session-duration')).toContainText('5m');
    const centers = await header.evaluate((element) =>
      [
        '.chat-header-title-text',
        '.chat-header-location .ui-icon',
        '.chat-header-session-duration',
      ].map((selector) => {
        const box = element.querySelector(selector)!.getBoundingClientRect();
        return box.top + box.height / 2;
      })
    );
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('header-location.png') });
    await location.hover();
    await expect(page.getByRole('tooltip')).toHaveText(
      isGitWorktree ? 'varro' : '/workspace/varro'
    );
    await location.click({ button: 'right' });
    await expect(
      page.getByRole('menuitem', {
        name: 'Open in Editor',
        exact: true,
      })
    ).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Copy path', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Merge changes', exact: true })).toHaveCount(
      isGitWorktree ? 1 : 0
    );
    await page.keyboard.press('Escape');
    await location.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Move changes', exact: true })).toHaveCount(
      isGitWorktree ? 1 : 0
    );
    await page.keyboard.press('Escape');
    if (!isGitWorktree) return;
    if (width < 1400)
      await page.getByRole('button', { name: 'Back to sessions', exact: true }).click();
    const row = page.locator('.session-item[data-session-id="session-restored"]');
    await expect(row.locator('.session-item-folder')).toHaveText(/^varro$/i);
    await expect(row.locator('.session-item-folder [aria-label="Git worktree"]')).toBeVisible();
    await expect(row.locator('.session-item-folder [aria-label="Git worktree"]')).toHaveCSS(
      '--ui-icon-mask',
      gitMask
    );
    const rowCenters = await row.locator('.session-item-folder').evaluate((element) => {
      const icon = element.querySelector('.session-item-folder-meta-icon')!.getBoundingClientRect();
      const text = element.querySelector('span:not(.ui-icon)')!.getBoundingClientRect();
      return [icon.top + icon.height / 2, text.top + text.height / 2];
    });
    expect(Math.abs(rowCenters[0]! - rowCenters[1]!)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('list-worktree.png') });
  });
}

test('keeps the whole worked time on hover and truncates the title only for missing room', async ({
  page,
}) => {
  await page.setViewportSize({ width: 475, height: 800 });
  await page.goto(
    '/e2e/harness/index.html?scenario=subagent-sessions&childTaskState=running&subagentResult=1&locationAlignment=1'
  );
  await waitForHarnessStartup(page);
  await page.evaluate(() => {
    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'session.updated',
          properties: {
            info: {
              id: 'session-parent',
              projectID: 'project-varro',
              directory: '/workspace/varro',
              title: 'Skeptical test assessment with Astra and GLM-5.4',
              version: '1',
              time: { created: 1, updated: Date.now() + 1_000 },
            },
          },
        },
      },
      '*'
    );
  });
  const header = page.locator('.chat-header-session-meta:visible');
  const title = header.locator('.chat-header-title-text');
  await expect(title).toHaveText('Skeptical test assessment with Astra and GLM-5.4');
  await expect(header.locator('.chat-header-session-duration')).toHaveText('5m 58s');
  const truncated = new Set<boolean>();
  for (let width = 475; width >= 375; width -= 10) {
    await page.setViewportSize({ width, height: 800 });
    await title.hover();
    const duration = header.locator('.chat-header-session-duration');
    await expect(duration).toHaveCSS('opacity', '1');
    const layout = await header.evaluate((element) => {
      const find = (selector: string) => element.querySelector<HTMLElement>(selector)!;
      const box = (selector: string) => find(selector).getBoundingClientRect();
      const naturalWidth = (selector: string) => {
        const range = document.createRange();
        range.selectNodeContents(find(selector));
        return range.getBoundingClientRect().width;
      };
      const time = box('.chat-header-session-duration');
      const actions = element
        .closest('.chat-header-inner')!
        .querySelector('.chat-header-actions')!
        .getBoundingClientRect();
      return {
        timeCut: naturalWidth('.chat-header-session-duration') - time.width,
        titleCut: naturalWidth('.chat-header-title-text') - box('.chat-header-title-text').width,
        iconGap: box('.session-item-subagents-icon').left - box('.chat-header-title-text').right,
        timeGap: time.left - box('.session-item-subagents-count').right,
        spare: actions.left - time.right,
      };
    });
    expect(layout.timeCut, `worked time at ${width}px`).toBeLessThan(0.5);
    expect(layout.iconGap, `gap after the title at ${width}px`).toBeLessThanOrEqual(6.1);
    expect(layout.timeGap, `gap before the time at ${width}px`).toBeLessThanOrEqual(6.1);
    const isTruncated = layout.titleCut > 0.5;
    if (isTruncated) expect(layout.spare, `unused room at ${width}px`).toBeLessThanOrEqual(8.1);
    truncated.add(isTruncated);
  }
  expect([...truncated]).toEqual([false, true]);
});
