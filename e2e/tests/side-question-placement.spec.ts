import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openComposerBlocks } from './composer-block-fixture';
import {
  getListDistanceFromBottom,
  getVisibleMessageAnchor,
  postWebviewMessage,
  sampleMessageTopAcrossFrames,
  scrollToBottom,
  waitForAnimationFrames,
} from './helpers';
import {
  answerSideQuestion,
  captureSideQuestions,
  sidePanel,
  sideRow,
} from './side-question-fixture';

const chatInput = (page: Page) => page.getByRole('textbox', { name: 'Message composer' });
const act = (page: Page, name: string) =>
  sidePanel(page).getByRole('button', { name, exact: true }).click();
const tab = (page: Page, name: RegExp) => page.getByRole('tab', { name });

async function openChat(page: Page, scenario = 'restored-session', paneSide?: 'left' | 'right') {
  if (paneSide) {
    await page.addInitScript((desktopSessionPaneSide) => {
      // SAFETY: The isolated harness reads these overrides before it mounts the webview.
      const host = window as Window & { varroInitialStateOverrides?: unknown };
      host.varroInitialStateOverrides = { desktopSessionPaneSide };
    }, paneSide);
  }
  await page.goto(`/e2e/harness/index.html?scenario=${scenario}`);
  await expect(chatInput(page)).toBeVisible();
  await captureSideQuestions(page);
}

async function ask(page: Page, question = 'Why did that fail?') {
  await chatInput(page).fill(`/btw ${question}`);
  await chatInput(page).press('Enter');
  await expect(sidePanel(page)).toBeVisible();
}

for (const width of [420, 1200, 1500]) {
  test(`the chat header stays usable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openChat(page);
    await ask(page);
    await answerSideQuestion(page);
    await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(1);
    for (const expanded of width < 960 ? [false] : [false, true]) {
      if (expanded) await act(page, 'Expand');
      const blocked = await page.evaluate(() =>
        [...document.querySelectorAll('.chat-header button, .chat-header-session-title')]
          .filter((element) => {
            const rect = element.getBoundingClientRect();
            if (!rect.width) return false;
            const hit = document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2
            );
            return !hit || !(element.contains(hit) || hit.contains(element));
          })
          .map((element) => element.getAttribute('aria-label') ?? element.textContent)
      );
      expect(blocked).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
    }
    // The title menu opens above the panel.
    await page.locator('.chat-header-session-title:visible').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Ask side-question', exact: true }).click();
    await expect(page.getByRole('menuitem')).toHaveCount(0);
    await expect(sidePanel(page).getByLabel('Follow-up question')).toBeFocused();
    await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(1);
  });
}

test('keyboard focus leaves the dialog for the header, never for the covered chat', async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 800 });
  await openChat(page);
  await ask(page);
  await answerSideQuestion(page);
  await expect(sidePanel(page).getByLabel('Follow-up question')).toBeFocused();
  const visited = new Set<string>();
  for (let step = 0; step < 14; step += 1) {
    await page.keyboard.press('Shift+Tab');
    visited.add(
      await page.evaluate(() => {
        const active = document.activeElement;
        if (active?.closest('.side-question-dialog')) return 'panel';
        if (active?.closest('.chat-header')) return 'header';
        if (active?.closest('.chat-main-column-shell')) return 'chat';
        return 'page';
      })
    );
  }
  expect(visited).toContain('panel');
  expect(visited).toContain('header');
  expect(visited).not.toContain('chat');
});

for (const paneSide of ['left', 'right'] as const) {
  test(`the column takes its space from the chat with sessions on the ${paneSide}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1500, height: 800 });
    await openChat(page, 'restored-session', paneSide);
    const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
    const list = await box('.chat-session-sidebar');
    await ask(page);
    const chat = await box('.chat-main-column-shell');
    const column = await box('.side-question-overlay');
    expect(await box('.chat-session-sidebar')).toEqual(list);
    expect(column.width).toBe(420);
    expect(column.x).toBeCloseTo(chat.x + chat.width, 0);
    if (paneSide === 'right') expect(list.x).toBeCloseTo(column.x + column.width, 0);
    else expect(chat.x).toBeCloseTo(list.x + list.width, 0);
    // The three headers share one line.
    const bottoms = await page.evaluate(() =>
      ['.chat-header-chat-desktop', '.side-question-header', '.chat-session-sidebar-header'].map(
        (selector) => document.querySelector(selector)!.getBoundingClientRect().bottom
      )
    );
    expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(1);
    await act(page, 'Expand');
    expect(await box('.chat-session-sidebar')).toEqual(list);
    expect((await box('.side-question-overlay')).width).toBeCloseTo(chat.width + column.width, 0);
  });
}

test('crossing a width keeps the same panel, draft, and running request', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 800 });
  await openChat(page);
  await ask(page);
  await answerSideQuestion(page);
  const input = sidePanel(page).getByLabel('Follow-up question');
  await input.fill('And in CI?');
  await input.press('Enter');
  await input.fill('Keep me');
  await sidePanel(page).evaluate((element) => element.setAttribute('data-same', ''));
  const overlay = page.locator('.side-question-overlay');
  for (const [width, placement] of [
    [1200, 'column'],
    [959, 'dialog'],
    [960, 'column'],
    [420, 'dialog'],
    [1400, 'column'],
  ] as const) {
    await page.setViewportSize({ width, height: 800 });
    await expect(overlay).toHaveAttribute('data-placement', placement);
    await expect(sidePanel(page)).toHaveAttribute('data-same', '');
    await expect(input).toHaveText('Keep me');
    await expect(sidePanel(page).getByRole('button', { name: 'Expand' })).toHaveCount(
      placement === 'dialog' ? 0 : 1
    );
  }
  await answerSideQuestion(page);
  await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(2);
  await expect(input).toHaveText('Keep me');
});

test('beside the chat, an answer and Escape leave the chat composer alone', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openChat(page);
  await ask(page);
  await chatInput(page).click();
  await page.keyboard.type('Keep going ');
  await answerSideQuestion(page);
  await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(1);
  await page.keyboard.type('please');
  await expect(chatInput(page)).toHaveText('Keep going please');
  await sidePanel(page).getByLabel('Follow-up question').click();
  await page.keyboard.press('Escape');
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(chatInput(page)).toBeFocused();
});

test('minimizing keeps the request, answers, draft, and scroll position', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  await openChat(page);
  await ask(page);
  await act(page, 'Minimize');
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(chatInput(page)).toBeFocused();
  await expect(sideRow(page)).toContainText('Why did that fail?');
  await expect(sideRow(page)).toContainText('Running');
  await answerSideQuestion(page, 'A paragraph of the answer.\n\n'.repeat(40));
  await expect(sideRow(page)).toContainText('Answer ready');
  const open = sideRow(page).getByRole('button', { name: /^Open side question/ });
  await open.click();
  await expect(sideRow(page)).toHaveCount(0);
  const body = sidePanel(page).locator('.side-question-body');
  await expect
    .poll(() => body.evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop))
    .toBeLessThanOrEqual(1);
  await sidePanel(page).getByLabel('Follow-up question').fill('A draft');
  await body.evaluate((element) => {
    element.scrollTop = 300;
  });
  await waitForAnimationFrames(page, 2);
  await act(page, 'Minimize');
  await expect(sideRow(page)).not.toContainText('Answer ready');
  await open.click();
  await expect(sidePanel(page).getByLabel('Follow-up question')).toHaveText('A draft');
  await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBe(300);
});

test('closing offers Undo on the right, and pauses under the pointer', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  await openChat(page);
  await ask(page);
  await page.keyboard.press('Escape');
  const undo = sideRow(page).getByRole('button', { name: 'Undo' });
  await expect(sideRow(page)).toContainText('Side question closed');
  const rowBox = (await sideRow(page).boundingBox())!;
  const undoBox = (await undo.boundingBox())!;
  expect(rowBox.x + rowBox.width - undoBox.x - undoBox.width).toBeLessThan(8);
  await undo.hover();
  const left = await sideRow(page).locator('.side-question-countdown').textContent();
  await page.waitForTimeout(6000);
  await expect(sideRow(page).locator('.side-question-countdown')).toHaveText(left!);
  // The request survived the close, so its answer still arrives.
  await undo.click();
  await answerSideQuestion(page);
  await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(1);
  await act(page, 'Close side question');
  await page.mouse.move(5, 300);
  await expect(sideRow(page)).toHaveCount(1);
  await expect(sideRow(page)).toHaveCount(0, { timeout: 8000 });
});

test('with tabs, the side question gets its own tab', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  await openComposerBlocks(page, {
    queue: 1,
    todos: { completed: 2, total: 4 },
    background: 1,
  });
  await captureSideQuestions(page);
  await tab(page, /Todos/).click();
  await ask(page);
  await act(page, 'Minimize');
  await expect(tab(page, /^Side question, running/)).toHaveAttribute('aria-selected', 'true');
  // Four tabs fit one line of the sidebar.
  await expect(page.getByRole('tab')).toHaveCount(4);
  await expect(page.getByRole('button', { name: 'More panels' })).toHaveCount(0);
  await tab(page, /Queue/).click();
  await expect(sideRow(page)).toBeHidden();
  await answerSideQuestion(page);
  await tab(page, /^Side question, answer ready/).click();
  await sideRow(page)
    .getByRole('button', { name: /^Open side question/ })
    .click();
  await expect(page.getByRole('tab')).toHaveCount(3);

  await act(page, 'Close side question');
  await expect(tab(page, /^Side question, closed/)).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, /^Side question/)).toContainText(/[1-5]s/);
  await expect(sideRow(page).locator('.side-question-countdown')).toBeHidden();
  await expect(sideRow(page).getByRole('button', { name: 'Undo' })).toBeVisible();
  await page.mouse.move(5, 300);
  await expect(page.getByRole('tab')).toHaveCount(3, { timeout: 8000 });
});

test('a new /btw continues the minimized side question', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  await openChat(page);
  await ask(page);
  await answerSideQuestion(page);
  await act(page, 'Minimize');
  await ask(page, 'And in CI?');
  await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(1);
  await expect(sidePanel(page).locator('.user-message-card').last()).toContainText('And in CI?');
  await answerSideQuestion(page);
  await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(2);
});

test('the column and the row keep the reading position of a long chat', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openChat(page, 'large-transcript');
  const list = page.locator('.interactive-list').first();
  await list.hover();
  await page.mouse.wheel(0, -1500);
  await page.waitForTimeout(500);
  const anchor = await getVisibleMessageAnchor(list);
  const expectAnchor = async () => {
    const tops = await sampleMessageTopAcrossFrames(list, anchor.id, 20);
    expect(Math.abs((tops.at(-1) ?? Number.POSITIVE_INFINITY) - anchor.top)).toBeLessThanOrEqual(2);
  };
  await ask(page);
  await answerSideQuestion(page);
  await expectAnchor();
  await act(page, 'Expand');
  await expectAnchor();
  await act(page, 'Collapse');
  await act(page, 'Minimize');
  await expectAnchor();
  await sideRow(page).getByRole('button', { name: 'Close side question' }).click();
  await page.mouse.move(5, 300);
  await expect(sideRow(page)).toHaveCount(0, { timeout: 8000 });
  await expectAnchor();
});

test('the column and the row keep a chat that follows the latest reply at the bottom', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openChat(page, 'large-transcript');
  await scrollToBottom(page.locator('.interactive-list').first());
  const expectBottom = () =>
    expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await expectBottom();
  await ask(page);
  await expectBottom();
  await act(page, 'Minimize');
  await expectBottom();
  await sideRow(page).getByRole('button', { name: 'Close side question' }).click();
  await page.mouse.move(5, 300);
  await expect(sideRow(page)).toHaveCount(0, { timeout: 8000 });
  await expectBottom();
});

test('a subagent chat without a composer keeps the minimized row above its footer', async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 800 });
  await openChat(page, 'subagent-sessions&childTaskState=completed&subagentResult=1');
  await page.locator('.tool-invocation-task .tool-invocation-header').click();
  await page.getByRole('button', { name: 'Open subagent session', exact: true }).click();
  const footer = page.locator('.managed-subagent-footer');
  await expect(footer).toBeVisible();
  await page.locator('.chat-header-session-title:visible').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Ask side-question', exact: true }).click();
  await sidePanel(page).getByLabel('Question', { exact: true }).fill('What is it checking?');
  await sidePanel(page).getByLabel('Question', { exact: true }).press('Enter');
  await answerSideQuestion(page);
  await act(page, 'Minimize');
  await expect(sideRow(page)).toBeVisible();
  const row = (await sideRow(page).boundingBox())!;
  expect(row.y + row.height).toBeLessThanOrEqual((await footer.boundingBox())!.y);
  await sideRow(page).getByRole('button', { name: 'Close side question' }).click();
  await sideRow(page).getByRole('button', { name: 'Undo' }).click();
  await expect(sideRow(page)).toContainText('What is it checking?');
});

test('a detached chat window without a header keeps the column controls free', async ({ page }) => {
  await page.addInitScript(() => {
    // SAFETY: The isolated harness reads these overrides before it mounts the webview.
    const host = window as Window & { varroInitialStateOverrides?: unknown };
    host.varroInitialStateOverrides = {
      webviewContext: {
        viewId: 'window-test',
        surface: 'editor',
        initialRoute: { type: 'session', sessionId: 'session-restored' },
      },
    };
  });
  await page.setViewportSize({ width: 1500, height: 800 });
  await openChat(page);
  await postWebviewMessage(page, {
    type: 'theme/update',
    payload: {
      theme: 'dark',
      windowChatTheme: {
        source: 'Dark Modern',
        counterpart: { name: 'Light Modern', kind: 'light', colors: {} },
      },
    },
  });
  const toggle = page.locator('.window-chat-theme-toolbar');
  await expect(page.locator('.chat-header:visible')).toHaveCount(0);
  await expect(toggle).toBeVisible();
  await ask(page);
  await answerSideQuestion(page);
  await expect(toggle).toBeHidden();
  const overlay = (await page.locator('.side-question-overlay').boundingBox())!;
  expect(overlay.y).toBeLessThanOrEqual(1);
  expect(overlay.height).toBeGreaterThanOrEqual(798);
  await act(page, 'Expand');
  await act(page, 'Minimize');
  await expect(toggle).toBeVisible();
  await expect(sideRow(page)).toBeVisible();
});

test('the dialog keeps its own size after a column was narrowed', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openChat(page);
  await chatInput(page).fill('/btw');
  await chatInput(page).press('Enter');
  await expect(sidePanel(page)).toBeVisible();
  await page.setViewportSize({ width: 420, height: 800 });
  await expect(page.locator('.side-question-overlay')).toHaveAttribute('data-placement', 'dialog');
  expect((await sidePanel(page).boundingBox())!.height).toBeLessThan(500);
});
