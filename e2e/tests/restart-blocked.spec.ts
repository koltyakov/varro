import { expect, test } from '@playwright/test';
import { postWebviewMessage } from './helpers';

for (const theme of ['dark', 'light']) {
  test(`restart status and confirmation fit the ${theme} sidebar`, async ({ page }) => {
    await page.goto(`/e2e/harness/index.html?scenario=blank&theme=${theme}`);
    await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
    const workspacePath = '/Users/dev/Projects/GitHub/varro';
    await postWebviewMessage(page, {
      type: 'context/update',
      payload: { workspacePath, activeFile: null, selection: null, diagnostics: [] },
    });
    await postWebviewMessage(page, {
      type: 'server/restart-blocked',
      payload: {
        totalSessionCount: 2,
        directories: [
          { directory: workspacePath, sessionCount: 1 },
          { directory: `${workspacePath}-openjet`, sessionCount: 1 },
        ],
      },
    });

    const panel = page.locator('.restart-panel');
    const forceRestart = panel.getByRole('button', { name: 'Force restart', exact: true });
    await expect(panel).toHaveCSS(
      'background-color',
      theme === 'light' ? 'rgb(250, 251, 252)' : 'rgb(29, 31, 35)'
    );
    await expect(panel.getByRole('listitem')).toHaveCount(2);
    await expect(panel).toContainText('~/Projects/GitHub/varro-openjet');

    for (const width of [300, 360, 478]) {
      await page.setViewportSize({ width, height: 440 });
      for (const stage of ['waiting', 'confirming']) {
        if (stage === 'confirming') {
          await forceRestart.click();
          await expect(page.getByRole('button', { name: 'Keep waiting' })).toBeFocused();
          await expect(forceRestart).toHaveAccessibleDescription(/may interrupt both sessions/);
        }
        await expect(forceRestart).toBeInViewport({ ratio: 1 });
        expect(
          await panel.evaluate(
            (element) =>
              element.scrollWidth <= element.clientWidth &&
              element.scrollHeight <= element.clientHeight
          )
        ).toBe(true);
        await page.screenshot({
          path: test.info().outputPath(`${theme}-${stage}-${width}.png`),
          animations: 'disabled',
        });
      }
      await page.keyboard.press('Escape');
      await expect(forceRestart).toBeFocused();
      await expect(panel.getByRole('button', { name: 'Cancel restart' })).toBeVisible();
    }

    await page.setViewportSize({ width: 300, height: 440 });
    await postWebviewMessage(page, {
      type: 'server/restart-blocked',
      payload: {
        checkId: 1,
        totalSessionCount: 12,
        directories: Array.from({ length: 12 }, (_, i) => ({
          directory: `${workspacePath}/packages/long-project-name-${i}`,
          sessionCount: 1,
        })),
      },
    });
    const projects = panel.getByRole('list');
    await expect(projects.getByRole('listitem')).toHaveCount(12);
    expect(await projects.evaluate((list) => list.scrollHeight > list.clientHeight)).toBe(true);
    await forceRestart.click();
    await expect(panel.getByText(/may interrupt all 12 sessions/)).toBeInViewport({ ratio: 1 });
    await expect(forceRestart).toBeInViewport({ ratio: 1 });
    await postWebviewMessage(page, {
      type: 'server/restart-blocked',
      payload: {
        checkId: 2,
        totalSessionCount: 1,
        directories: [{ directory: workspacePath, sessionCount: 1 }],
      },
    });
    await expect(forceRestart).toHaveAccessibleDescription(/may interrupt the last session/);
    await forceRestart.click();
    await expect(page.getByRole('heading', { name: 'Restarting OpenCode' })).toBeVisible();
  });
}
