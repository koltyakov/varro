import { expect, test } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import { postWebviewMessage, waitForHarnessStartup } from './helpers';

// The list and session events report the agent that last ran, which is not the chosen one.
for (const { name, title, id, group } of [
  {
    name: 'in this folder',
    title: 'Alpha release checklist',
    id: 'session-search-alpha',
    group: 'varro (2)',
  },
  {
    name: 'in another folder',
    title: 'Beta rollout notes',
    id: 'session-search-beta',
    group: 'feature (1)',
  },
]) {
  test(`opens a Plan chat ${name} without showing Build first`, async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=session-search&worktreeGroups=1&planAfterBuild=1'
    );
    await waitForHarnessStartup(page);
    await page.getByText(group).click();
    const row = page.locator('.session-item').filter({ hasText: title });
    await expect(row).toBeVisible();

    await postWebviewMessage(page, {
      type: 'session-plan-state/update',
      payload: { sessionId: id, agent: 'plan' },
    });
    await page.evaluate((sessionID) => {
      // SAFETY: The isolated harness installs this event transport.
      const harness = (
        window as typeof window & {
          __varroE2E: { replayServerEvent: (event: ServerEvent) => void };
        }
      ).__varroE2E;
      harness.replayServerEvent({
        type: 'session.next.agent.switched',
        properties: { sessionID, agent: 'build' },
      });
    }, id);
    await expect(page.getByLabel('Select agent')).toHaveText('Build');

    // Record every committed state, including ones shorter than a frame.
    await page.evaluate((chatTitle) => {
      const agents: string[] = [];
      Object.assign(window, { openingAgents: agents });
      new MutationObserver(() => {
        if (document.querySelector('.chat-header-title-text')?.textContent !== chatTitle) return;
        const agent = document.querySelector('[aria-label="Select agent"]')?.textContent.trim();
        if (agent && agents.at(-1) !== agent) agents.push(agent);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    }, title);
    await row.locator('.session-item-main').click();

    await expect(page.locator('.chat-header-title-text').first()).toHaveText(title);
    await expect(page.getByLabel('Select agent')).toHaveText('Plan');
    const openingAgents = await page.evaluate(() => {
      // SAFETY: The observer installed above owns this array.
      return (window as Window & { openingAgents?: string[] }).openingAgents;
    });
    expect(openingAgents).toEqual(['Plan']);
  });
}
