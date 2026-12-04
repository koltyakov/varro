import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { MessageEntry, Session } from '../../src/webview/types';
import { installPlaybackCapture } from './helpers';

const sessionId = 'undo-long-turn';
const created = 1_780_000_000_000;
// 300 short turns, then one prompt whose 450 steps span more than two 200-message pages.
const PROMPT_INDEX = 600;
const LAST_INDEX = 1_050;
const id = (index: number) => `message-${String(index).padStart(5, '0')}`;
const row = (page: Page, index: number) =>
  page.locator(`.interactive-list [data-msg-id="${id(index)}"]`);

function history(lastIndex = LAST_INDEX): MessageEntry[] {
  let parentID = id(0);
  return Array.from({ length: lastIndex + 1 }, (_, index): MessageEntry => {
    const messageID = id(index);
    const time = created + index * 10;
    const text = (value: string) => [
      {
        id: `text-${messageID}`,
        messageID,
        sessionID: sessionId,
        type: 'text' as const,
        text: value,
      },
    ];
    if (index === PROMPT_INDEX || (index < PROMPT_INDEX && index % 2 === 0)) {
      parentID = messageID;
      return {
        info: {
          id: messageID,
          sessionID: sessionId,
          role: 'user',
          agent: 'build',
          model: { providerID: 'test', modelID: 'test' },
          time: { created: time },
        },
        parts: text(index === PROMPT_INDEX ? 'Undo this long prompt' : `Short prompt ${index}`),
      };
    }
    return {
      info: {
        id: messageID,
        parentID,
        sessionID: sessionId,
        role: 'assistant',
        mode: 'build',
        agent: 'build',
        providerID: 'test',
        modelID: 'test',
        time: { created: time, completed: time + 1 },
        finish: index < PROMPT_INDEX || index === LAST_INDEX ? 'stop' : 'tool-calls',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: text(`Step ${index} result.`),
    };
  });
}

async function open(
  page: Page,
  options: { query?: string; revert?: Session['revert']; lastIndex?: number } = {}
) {
  const lastIndex = options.lastIndex ?? LAST_INDEX;
  await page.setViewportSize({ width: 486, height: 850 });
  const session: Session = {
    id: sessionId,
    projectID: 'test',
    directory: '/workspace',
    title: 'Undo a long turn',
    version: '1',
    time: { created, updated: created + 1 },
  };
  if (options.revert) session.revert = options.revert;
  await installPlaybackCapture(page, { session, initialMessages: history(lastIndex) });
  await page.goto(
    `/e2e/harness/index.html?scenario=session-playback&windowed=1${options.query ?? ''}`
  );
  if (!options.revert) await expect(row(page, lastIndex)).toBeVisible();
}

async function undo(page: Page) {
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('/undo');
  await composer.press('Enter');
  await expect(page.getByRole('group', { name: 'Staged rewind' })).toBeVisible();
}

const stagedBoundaries = (page: Page) =>
  page.evaluate((sessionID) => {
    // SAFETY: The isolated harness exposes its request log for rewind assertions.
    const harness = window as typeof window & {
      __varroE2E: { requests: Array<{ path: string; body?: { messageID?: string } }> };
    };
    return harness.__varroE2E.requests.flatMap((request) =>
      request.path.startsWith(`/session/${sessionID}/revert`) ? [request.body?.messageID] : []
    );
  }, sessionId);

const olderPages = (page: Page) =>
  page.evaluate((sessionID) => {
    // SAFETY: The isolated harness exposes its request log for pagination assertions.
    const harness = window as typeof window & {
      __varroE2E: { requests: Array<{ method: string; path: string }> };
    };
    return harness.__varroE2E.requests.flatMap((request) => {
      const url = new URL(request.path, 'http://localhost');
      const before = url.searchParams.get('before');
      return before && url.pathname === `/session/${sessionID}/message` ? [before] : [];
    });
  }, sessionId);

const releaseHistory = (page: Page) =>
  page.evaluate(() => {
    // SAFETY: The isolated harness holds older pages until this control releases them.
    const harness = window as typeof window & {
      __varroE2E: { releaseHistoryRequests: () => void };
    };
    harness.__varroE2E.releaseHistoryRequests();
  });

const bottomGap = (page: Page) =>
  page
    .locator('.interactive-list')
    .evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop);

async function expectRewoundTranscript(page: Page) {
  await expect(row(page, PROMPT_INDEX - 1)).toBeVisible();
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(1);
  await expect(page.getByText('Undo this long prompt')).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Staged rewind' })).toContainText(
    'Rewound 1 prompt'
  );
  const shown = await page
    .locator('.interactive-list [data-msg-id]')
    .evaluateAll((rows) => rows.map((element) => element.getAttribute('data-msg-id')!));
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.every((messageID) => messageID < id(PROMPT_INDEX))).toBe(true);
}

test('undoing a turn longer than the loaded page shows the turn before it, and Restore returns', async ({
  page,
}) => {
  await open(page);
  await expect(page.locator(`[data-sticky-msg-id="${id(PROMPT_INDEX)}"]`)).toBeVisible();
  await undo(page);
  await expectRewoundTranscript(page);

  // The walk stops on the page holding the boundary. One further page is prompt prefetch.
  const pages = await olderPages(page);
  expect(new Set(pages).size).toBe(pages.length);
  expect(pages.length).toBeLessThanOrEqual(3);
  await expect(page.locator('.interactive-list')).toHaveAttribute(
    'data-first-loaded-message-id',
    id(451)
  );
  await page.waitForTimeout(500);
  expect(await olderPages(page)).toEqual(pages);

  await page.getByRole('button', { name: 'Restore rewound messages' }).click();
  await expect(page.getByRole('group', { name: 'Staged rewind' })).toHaveCount(0);
  await expect(row(page, LAST_INDEX)).toBeVisible();
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(1);
  await expect(page.locator(`[data-sticky-msg-id="${id(PROMPT_INDEX)}"]`)).toBeVisible();
});

test('Restore keeps a reader who scrolled up after the rewind in place', async ({ page }) => {
  await open(page);
  await undo(page);
  await expectRewoundTranscript(page);
  await page.locator('.interactive-list').hover();
  for (let step = 0; step < 4; step += 1) await page.mouse.wheel(0, -180);
  await expect.poll(() => bottomGap(page)).toBeGreaterThan(600);
  await page.waitForTimeout(700);
  const anchor = await page.locator('.interactive-list').evaluate((list) => {
    const top = list.getBoundingClientRect().top;
    const element = [...list.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
      (candidate) => candidate.getBoundingClientRect().top >= top + 120
    )!;
    return { id: element.dataset.msgId!, top: element.getBoundingClientRect().top };
  });

  await page.getByRole('button', { name: 'Restore rewound messages' }).click();
  await expect(page.getByRole('group', { name: 'Staged rewind' })).toHaveCount(0);
  await page.waitForTimeout(700);
  const after = await page.locator(`.interactive-list [data-msg-id="${anchor.id}"]`).boundingBox();
  expect(Math.abs(after!.y - anchor.top)).toBeLessThanOrEqual(1);
  expect(await bottomGap(page)).toBeGreaterThan(600);
});

test('wheel input before the older pages arrive still ends at the rewind boundary', async ({
  page,
}) => {
  await open(page, { query: '&deferHistory=1' });
  await page.locator('.interactive-list').hover();
  await page.mouse.wheel(0, -900);
  await expect.poll(() => bottomGap(page)).toBeGreaterThan(300);
  await undo(page);
  await expect(page.getByText('Undo this long prompt')).toHaveCount(0);
  await expect(page.locator('.interactive-list [data-msg-id]')).toHaveCount(0);
  await page.locator('.interactive-list').hover();
  for (let step = 0; step < 3; step += 1) await page.mouse.wheel(0, -240);

  await expect(async () => {
    await releaseHistory(page);
    await expect(row(page, PROMPT_INDEX - 1)).toBeVisible({ timeout: 100 });
  }).toPass();
  await expectRewoundTranscript(page);
});

test('leaving the chat stops the rewind walk, and reopening resumes it', async ({ page }) => {
  await open(page, { query: '&deferHistory=1' });
  await undo(page);
  await expect(page.locator('.interactive-list [data-msg-id]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to sessions' }).click();
  await expect(page.locator(`.session-item[data-session-id="${sessionId}"]`)).toBeVisible();
  await releaseHistory(page);
  await page.waitForTimeout(400);
  expect((await olderPages(page)).length).toBeLessThanOrEqual(2);

  await page.locator(`.session-item[data-session-id="${sessionId}"] .session-item-main`).click();
  await expect(async () => {
    await releaseHistory(page);
    await expect(row(page, PROMPT_INDEX - 1)).toBeVisible({ timeout: 100 });
  }).toPass();
  await expectRewoundTranscript(page);
});

test('cold opening a chat with a staged long rewind shows the turn before it', async ({ page }) => {
  await open(page, { revert: { messageID: id(PROMPT_INDEX) } });
  await expectRewoundTranscript(page);
  const pages = await olderPages(page);
  expect(new Set(pages).size).toBe(pages.length);
  expect(pages.length).toBeLessThanOrEqual(3);
});

test('repeated undo steps back one turn at a time and Restore returns all of them', async ({
  page,
}) => {
  await open(page);
  await undo(page);
  await expectRewoundTranscript(page);

  const rewind = page.getByRole('group', { name: 'Staged rewind' });
  for (const count of [2, 3]) {
    const prompt = PROMPT_INDEX - 2 * (count - 1);
    await undo(page);
    await expect(rewind).toContainText(`Rewound ${count} prompts`);
    await expect(row(page, prompt)).toHaveCount(0);
    await expect(row(page, prompt - 1)).toBeVisible();
  }
  expect(await stagedBoundaries(page)).toEqual([id(600), id(598), id(596)]);

  await page.getByRole('button', { name: 'Restore rewound messages' }).click();
  await expect(rewind).toHaveCount(0);
  await expect(row(page, LAST_INDEX)).toBeVisible();

  await undo(page);
  await expectRewoundTranscript(page);
  expect((await stagedBoundaries(page)).at(-1)).toBe(id(600));
});

test('a second undo waits for the page that holds the turn before the rewind', async ({ page }) => {
  await open(page, { query: '&deferHistory=1' });
  await undo(page);
  await expect(page.locator('.interactive-list [data-msg-id]')).toHaveCount(0);
  await undo(page);
  await page.waitForTimeout(300);
  expect(await stagedBoundaries(page)).toEqual([id(600)]);

  await expect(async () => {
    await releaseHistory(page);
    await expect(page.getByRole('group', { name: 'Staged rewind' })).toContainText(
      'Rewound 2 prompts',
      { timeout: 100 }
    );
  }).toPass();
  expect(await stagedBoundaries(page)).toEqual([id(600), id(598)]);
  await expect(row(page, 597)).toBeVisible();
  const pages = await olderPages(page);
  expect(new Set(pages).size).toBe(pages.length);
});

test('undo at the beginning of the chat keeps the rewind and can still be restored', async ({
  page,
}) => {
  await open(page, { lastIndex: 3 });
  const rewind = page.getByRole('group', { name: 'Staged rewind' });
  await undo(page);
  await expect(rewind).toContainText('Rewound 1 prompt');
  await undo(page);
  await expect(rewind).toContainText('Rewound 2 prompts');
  await undo(page);
  await page.waitForTimeout(300);
  await expect(rewind).toContainText('Rewound 2 prompts');
  await expect(page.locator('.interactive-list [data-msg-id]')).toHaveCount(0);
  expect(await stagedBoundaries(page)).toEqual([id(2), id(0)]);

  await page.getByRole('button', { name: 'Restore rewound messages' }).click();
  await expect(rewind).toHaveCount(0);
  for (const index of [0, 1, 2, 3]) await expect(row(page, index)).toBeVisible();
});
