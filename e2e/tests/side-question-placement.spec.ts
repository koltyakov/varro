import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openComposerBlocks } from './composer-block-fixture';
import {
  getListDistanceFromBottom,
  getVisibleMessageAnchor,
  postWebviewMessage,
  scrollToBottom,
  waitForAnimationFrames,
} from './helpers';
import type { VisibleMessageAnchor } from './helpers';
import {
  answerSideQuestion,
  captureSideQuestions,
  sidePanel,
  sideRow,
} from './side-question-fixture';

type SampledWindow = Window & { steadyTops?: Array<number | null>; steadySampling?: boolean };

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

/** Fails when the message leaves its place in any painted frame from the action until it settles. */
async function expectSteadyMessage(
  page: Page,
  anchor: VisibleMessageAnchor,
  action: () => Promise<void>
) {
  await page.evaluate((id) => {
    // SAFETY: Only this test reads and writes these fields.
    const host = window as SampledWindow;
    host.steadyTops = [];
    host.steadySampling = true;
    const sample = () => {
      if (!host.steadySampling) return;
      requestAnimationFrame(() => {
        // Runs after the frame is painted, so corrections made before that are not reported.
        setTimeout(() => {
          const list = document.querySelector('.interactive-list')!;
          const row = list.querySelector(`[data-msg-id="${CSS.escape(id)}"]`);
          host.steadyTops!.push(
            row ? row.getBoundingClientRect().top - list.getBoundingClientRect().top : null
          );
          sample();
        });
      });
    };
    sample();
  }, anchor.id);
  await waitForAnimationFrames(page, 3);
  await action();
  await waitForAnimationFrames(page, 20);
  const tops = await page.evaluate(() => {
    // SAFETY: Only this test reads and writes these fields.
    const host = window as SampledWindow;
    host.steadySampling = false;
    return host.steadyTops!;
  });
  expect(tops.length).toBeGreaterThan(10);
  expect(tops).not.toContain(null);
  const drift = Math.max(...tops.map((top) => Math.abs((top ?? 0) - anchor.top)));
  expect(drift).toBeLessThanOrEqual(2);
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
  // Escape in the chat goes back to the list, as without a side question, and closes nothing.
  await page.keyboard.press('Escape');
  await expect(page.locator('.session-list-view')).toBeVisible();
  await expect(sidePanel(page)).toHaveCount(0);
  await page.locator('.session-item').first().click();
  await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(1);
  await expect(sideRow(page)).toHaveCount(0);
  await sidePanel(page).getByLabel('Follow-up question').click();
  await page.keyboard.press('Escape');
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(sideRow(page)).toContainText('Side question closed');
  await expect(chatInput(page)).toBeFocused();
});

test('resizing keeps the end of the latest answer in view, or the place being read', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1050, height: 800 });
  await openChat(page);
  await ask(page);
  await answerSideQuestion(
    page,
    'A paragraph of the answer that wraps in the column.\n\n'.repeat(60)
  );
  const body = sidePanel(page).locator('.side-question-body');
  const distance = () => body.evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  await expect.poll(distance).toBeLessThanOrEqual(1);
  // The column stays a column, crosses the session list's breakpoint, and becomes a dialog.
  for (const width of [960, 1390, 1500, 1010, 420, 700]) {
    await page.setViewportSize({ width, height: 800 });
    await waitForAnimationFrames(page, 4);
    await expect.poll(distance).toBeLessThanOrEqual(1);
  }
  // A taller input takes its space from the answers.
  await sidePanel(page).getByLabel('Follow-up question').fill('One\nTwo\nThree\nFour\nFive');
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await body.evaluate((element) => {
    element.scrollTop = 200;
  });
  await waitForAnimationFrames(page, 2);
  await page.setViewportSize({ width: 960, height: 800 });
  await waitForAnimationFrames(page, 4);
  expect(await distance()).toBeGreaterThan(500);
});

for (const width of [420, 1200]) {
  test(`asking from the session list returns to the conversation at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openChat(page);
    await chatInput(page).fill('Draft of this chat');
    await page.getByRole('button', { name: 'Back to sessions' }).first().click();
    await expect(page.locator('.session-list-new-session')).toBeVisible();
    await page.locator('.session-item').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Ask side-question', exact: true }).click();
    await expect(sidePanel(page)).toBeVisible();
    await expect(page.locator('.session-list-new-session')).toHaveCount(0);
    await expect(sidePanel(page).getByLabel('Question', { exact: true })).toBeFocused();
    await expect(page.locator('.chat-main-column-shell .rich-composer')).toHaveText(
      'Draft of this chat'
    );
  });
}

test('Escape closes settings before the side question they cover', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  await openChat(page);
  await ask(page);
  await answerSideQuestion(page);
  await postWebviewMessage(page, { type: 'command/open-mcp-settings' });
  const settings = page.locator('.mcp-settings-panel');
  await expect(settings).toBeVisible();
  await expect(sidePanel(page)).toBeHidden();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await expect(sidePanel(page).locator('.side-question-answer')).toBeVisible();
  await expect(sideRow(page)).toHaveCount(0);
});

test('editing a message keeps the row reachable below the chat', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openChat(page);
  await ask(page);
  await answerSideQuestion(page);
  await page.locator('.interactive-list .user-message-card').first().click();
  const inline = page.locator('.inline-edit-composer-slot .rich-composer');
  await expect(inline).toBeVisible();
  await act(page, 'Close side question');
  await expect(sideRow(page)).toBeInViewport({ ratio: 1 });
  await sideRow(page).getByRole('button', { name: 'Undo' }).click();
  await act(page, 'Minimize');
  await expect(inline).toBeFocused();
  await expect(sideRow(page)).toBeInViewport({ ratio: 1 });
  // It moves back above the composer when that returns.
  await inline.press('Escape');
  await expect(inline).toHaveCount(0);
  await expect(sideRow(page)).toHaveCount(1);
  await expect(page.locator('.composer-block-group .chat-side-question')).toBeVisible();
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
  await page.clock.install();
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
  await page.clock.runFor(6_000);
  await expect(sideRow(page).locator('.side-question-countdown')).toHaveText(left!);
  // The request survived the close, so its answer still arrives.
  await undo.click();
  await answerSideQuestion(page);
  await expect(sidePanel(page).locator('.side-question-answer')).toHaveCount(1);
  await act(page, 'Close side question');
  await page.mouse.move(5, 300);
  await expect(sideRow(page)).toHaveCount(1);
  await page.clock.runFor(3_000);
  await expect(sideRow(page)).toHaveCount(1);
  await page.clock.runFor(2_000);
  await expect(sideRow(page)).toHaveCount(0, { timeout: 1_000 });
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
  const steady = (action: () => Promise<void>) => expectSteadyMessage(page, anchor, action);
  await steady(async () => {
    await ask(page);
    await answerSideQuestion(page);
  });
  await steady(() => act(page, 'Expand'));
  await steady(() => act(page, 'Collapse'));
  await steady(() => act(page, 'Minimize'));
  await steady(async () => {
    await sideRow(page).getByRole('button', { name: 'Close side question' }).click();
    await page.mouse.move(5, 300);
    await expect(sideRow(page)).toHaveCount(0, { timeout: 8000 });
  });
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

test('a Ralph dashboard keeps the minimized row off its bottom edge', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=ralph-dashboard');
  await expect(page.locator('.ralph-dashboard')).toBeVisible();
  await captureSideQuestions(page);
  await page.locator('.chat-header-session-title:visible').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Ask side-question', exact: true }).click();
  const input = sidePanel(page).getByLabel('Question', { exact: true });
  await input.fill('Which task is left?');
  await input.press('Enter');
  await answerSideQuestion(page);
  await act(page, 'Minimize');
  await expect(sideRow(page)).toContainText('Which task is left?');
  const row = (await sideRow(page).boundingBox())!;
  expect(800 - row.y - row.height).toBeGreaterThanOrEqual(12);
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

test('an expanded diff keeps the row reachable below it', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openChat(page, 'diff-preview-large-transcript&expandedActivity=1');
  await ask(page);
  await answerSideQuestion(page);
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'message-diff-preview-assistant-59-patch',
          sessionID: 'session-diff-preview-large-transcript',
          messageID: 'message-diff-preview-assistant-59',
          type: 'tool',
          callID: 'patch-call',
          tool: 'apply_patch',
          state: {
            status: 'running',
            input: {
              // Only a diff that does not fit its preview can be expanded.
              patchText: [
                '*** Begin Patch',
                '*** Update File: src/report.ts',
                '@@',
                ...Array.from(
                  { length: 60 },
                  (_, index) => `+export const row${index} = ${index};`
                ),
                '*** End Patch',
              ].join('\n'),
            },
            title: 'apply_patch',
            metadata: {},
            time: { start: 1 },
          },
        },
      },
    },
  });
  await page
    .locator('[data-msg-id="message-diff-preview-assistant-59"] .diff-view-toggle')
    .first()
    .click();
  const diff = page.locator('.diff-view-overlay');
  await expect(diff).toBeVisible();
  await act(page, 'Close side question');
  await expect(sideRow(page)).toBeInViewport({ ratio: 1 });
  await sideRow(page).getByRole('button', { name: 'Undo' }).click();
  await expect(sidePanel(page)).toBeVisible();
  await expect(diff).toBeVisible();
});
