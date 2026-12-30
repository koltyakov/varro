import { expect, test, type Page } from '@playwright/test';
import { createChatAnnotation } from '../../src/shared/chat-annotation';
import type { InitialWebviewState } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import { installPlaybackCapture, postWebviewMessage } from './helpers';
import {
  answerSideQuestion,
  captureSideQuestions,
  sidePanel,
  sideRow,
} from './side-question-fixture';

const created = 1_780_000_000_000;
const directory = '/workspace';
const reading = 'reading-long';
const other = 'reading-other';
const paragraph = 'A longer response paragraph with enough words to wrap. '.repeat(8);

function message(sessionID: string, index: number, text: string): MessageEntry {
  const id = `${sessionID}-${String(index).padStart(4, '0')}`;
  const time = created + index * 10;
  const parts: MessageEntry['parts'] = [
    { id: `text-${id}`, messageID: id, sessionID, type: 'text', text },
  ];
  if (index % 2 === 0) {
    return {
      info: {
        id,
        sessionID,
        role: 'user',
        agent: 'build',
        model: { providerID: 'test', modelID: 'test' },
        time: { created: time },
      },
      parts,
    };
  }
  return {
    info: {
      id,
      parentID: `${sessionID}-${String(index - 1).padStart(4, '0')}`,
      sessionID,
      role: 'assistant',
      mode: 'build',
      agent: 'build',
      providerID: 'test',
      modelID: 'test',
      time: { created: time, completed: time + 1 },
      finish: 'stop',
      path: { cwd: directory, root: directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
  };
}

function history(sessionID: string, count: number, answer: (index: number) => string) {
  return Array.from({ length: count }, (_, index) =>
    message(sessionID, index, index % 2 === 0 ? `Prompt ${index}` : answer(index))
  );
}

const shortAnswer = (index: number) =>
  `Response ${index}.\n\n${Array.from({ length: 1 + (index % 5) }, () => paragraph).join('\n\n')}`;

const session = (id: string, title: string) => ({
  id,
  projectID: 'test',
  directory,
  title,
  version: '1',
  time: { created, updated: created },
});

async function open(
  page: Page,
  messages: MessageEntry[],
  query = '',
  followups?: {
    cacheDelayMs: number;
    generationDelayMs: number;
    cached: { summary: string; actions: { title: string; prompt: string }[] };
  },
  otherDirectory = directory
) {
  await page.setViewportSize({ width: 480, height: 850 });
  await installPlaybackCapture(page, {
    session: session(reading, 'Reading chat'),
    initialMessages: messages,
    followups,
    childSessions: [
      {
        session: { ...session(other, 'Other chat'), directory: otherDirectory },
        messages: history(other, 40, shortAnswer),
        status: { type: 'idle' },
      },
    ],
  });
  await page.goto(`/e2e/harness/index.html?scenario=session-playback${query}`);
  await expect(page.locator(`[data-msg-id="${messages.at(-1)!.info.id}"]`)).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);
}

const bottomDistance = (page: Page) =>
  page
    .locator('.interactive-list')
    .evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);

/** Scrolls up like a reader, then waits until the rows stop moving. */
async function readAt(page: Page, distance: number) {
  const list = page.locator('.interactive-list');
  await list.hover();
  for (let moved = 0; moved < distance; moved += 600) {
    await page.mouse.wheel(0, -Math.min(600, distance - moved));
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(400);
  return firstBlock(page);
}

/** The first text block fully on screen, identified by its row, order in the row and offset. */
function firstBlock(page: Page) {
  return page.locator('.interactive-list').evaluate((element) => {
    const view = element.getBoundingClientRect();
    for (const row of element.querySelectorAll<HTMLElement>('[data-msg-id]')) {
      const blocks = [...row.querySelectorAll<HTMLElement>('.rendered-markdown p')];
      for (const [index, block] of blocks.entries()) {
        const rect = block.getBoundingClientRect();
        if (rect.top >= view.top + 8 && rect.bottom <= view.bottom)
          return { id: row.dataset.msgId!, index, top: rect.top - view.top };
      }
    }
    throw new Error('No text block is visible');
  });
}

type Block = Awaited<ReturnType<typeof firstBlock>>;

/** Samples one block on every painted frame while the transcript is revealed. */
async function sampleReveal(page: Page, block: Block) {
  await page.evaluate(({ id, index }) => {
    const samples: Array<number | null> = [];
    Object.assign(window, { readingSamples: samples });
    const sample = () => {
      const list = document.querySelector('.interactive-list');
      const covered = !!document.querySelector('.chat-messages-loading');
      // Frames of the other chat, before and after the switch, are not part of this reveal.
      if (list && !covered && list.querySelector(`[data-msg-id^="${id.slice(0, -5)}"]`)) {
        const row = [...list.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
          (candidate) => candidate.dataset.msgId === id
        );
        const target = row?.querySelectorAll('.rendered-markdown p')[index];
        samples.push(
          target ? target.getBoundingClientRect().top - list.getBoundingClientRect().top : null
        );
      }
      if (samples.length < 45) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, block);
}

const samples = (page: Page) =>
  page.evaluate(
    // SAFETY: `sampleReveal` installs this array on the isolated harness page.
    () => (window as typeof window & { readingSamples: Array<number | null> }).readingSamples
  );

async function expectSteadyReveal(page: Page, block: Block) {
  await expect.poll(async () => (await samples(page)).length).toBeGreaterThanOrEqual(45);
  const tops = await samples(page);
  for (const top of tops) {
    expect(top, JSON.stringify({ block, tops })).not.toBeNull();
    expect(Math.abs(top! - block.top), JSON.stringify({ block, tops })).toBeLessThanOrEqual(1);
  }
}

async function openFromList(page: Page, title: string) {
  await page.getByLabel('Back to sessions').click();
  await expect(page.locator('.interactive-list')).toHaveCount(0);
  await page.locator('.session-item').filter({ hasText: title }).click();
}

async function visitOther(page: Page) {
  await openFromList(page, 'Other chat');
  await expect(page.locator(`[data-msg-id="${other}-0039"]`)).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);
}

function appendReply(page: Page, index: number) {
  const entry = message(reading, index, `Late reply ${index}`);
  return page.evaluate(({ info, parts }) => {
    // SAFETY: The isolated harness exposes its transcript mutators for these assertions.
    const harness = (
      window as typeof window & {
        __varroE2E: {
          updateMessageInfo: (value: MessageEntry['info']) => void;
          updateMessagePart: (value: MessageEntry['parts'][number]) => void;
        };
      }
    ).__varroE2E;
    harness.updateMessageInfo(info);
    for (const part of parts) harness.updateMessagePart(part);
  }, entry);
}

const jumpButton = (page: Page) => page.getByRole('button', { name: 'Scroll to latest message' });
const newRepliesButton = (page: Page) => page.getByRole('button', { name: 'Jump to new replies' });

for (const [name, count, distance] of [
  ['a virtualized transcript', 160, 9_000],
  ['a short transcript', 12, 700],
] as const) {
  test(`returning to ${name} reveals the message that was being read`, async ({ page }) => {
    await open(page, history(reading, count, shortAnswer));
    const block = await readAt(page, distance);
    await visitOther(page);
    await sampleReveal(page, block);
    await openFromList(page, 'Reading chat');
    await expectSteadyReveal(page, block);
    await expect(jumpButton(page)).toBeVisible();
    await expect(newRepliesButton(page)).toHaveCount(0);
  });
}

for (const [name, lines, distances] of [
  ['an empty composer', 1, [60, 120]],
  ['a tall draft', 10, [120, 300]],
] as const) {
  for (const distance of distances) {
    test(`leaving ${distance}px from the end with ${name} keeps that place`, async ({ page }) => {
      await open(page, history(reading, 40, shortAnswer));
      if (lines > 1) {
        const draft = Array.from({ length: lines }, (_, line) => `Draft line ${line}`).join('\n');
        await page.locator('.rich-composer').first().fill(draft);
        await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);
      }
      const block = await readAt(page, distance);
      // The list grows by the composer's height on leaving, which would clamp this offset.
      expect(await bottomDistance(page)).toBeGreaterThan(10);
      await visitOther(page);
      await sampleReveal(page, block);
      await openFromList(page, 'Reading chat');
      await expectSteadyReveal(page, block);
    });
  }
}

for (const lookupMs of [0, 60, 300]) {
  test(`a place beside the follow-up card survives a ${lookupMs}ms lookup`, async ({ page }) => {
    await open(page, history(reading, 40, shortAnswer), '', {
      cacheDelayMs: lookupMs,
      generationDelayMs: lookupMs,
      cached: {
        summary: 'The parser issue remains unresolved. An investigation would find the next fix.',
        actions: [{ title: 'Inspect parser failures', prompt: 'Investigate the parser issue.' }],
      },
    });
    await expect(page.locator('.followup-suggestions')).toBeVisible();
    const block = await readAt(page, 60);
    await visitOther(page);
    await sampleReveal(page, block);
    await openFromList(page, 'Reading chat');
    await expectSteadyReveal(page, block);
    await expect(page.locator('.followup-suggestions')).toBeAttached();
  });
}

test('closing and reopening the active chat keeps its place', async ({ page }) => {
  await open(page, history(reading, 160, shortAnswer));
  const block = await readAt(page, 6_000);
  await openFromList(page, 'Reading chat');
  await expect(page.locator('.interactive-list [data-msg-id]').first()).toBeAttached();
  await expect(page.locator('.chat-messages-loading')).toHaveCount(0);
  await expect.poll(async () => (await firstBlock(page)).id).toBe(block.id);
  expect(Math.abs((await firstBlock(page)).top - block.top)).toBeLessThanOrEqual(1);
});

const longAnswer = (index: number) =>
  index === 5
    ? Array.from({ length: 80 }, (_, line) => `Paragraph ${line}. ${paragraph}`).join('\n\n')
    : shortAnswer(index);

for (const [kind, shortcut] of [
  ['new draft', 'Control+s'],
  ['paused edit', 'Meta+s'],
  ['paused edit', 'Enter'],
] as const) {
  test(`saving a ${kind} with ${shortcut} keeps the paragraph being read`, async ({ page }) => {
    await open(page, history(reading, 8, longAnswer));
    const composer = page.getByRole('textbox', { name: 'Message composer' });
    const row = page.locator('.chat-queue-item.is-paused');
    if (kind === 'paused edit') {
      await composer.fill('Draft for later');
      await composer.press('Meta+s');
      await row.hover();
      await row.getByRole('button', { name: 'Edit queued message' }).click();
      await expect(composer).toHaveText('Draft for later');
    }
    const block = await readAt(page, 5_000);
    expect(block.id).toBe(`${reading}-0005`);
    expect(block.index).toBeGreaterThan(5);
    await composer.fill('Revised draft\nwith several lines\nwhile reading the answer.');
    await expect(jumpButton(page)).toBeVisible();
    await sampleReveal(page, block);
    await composer.press(shortcut);
    await expect(row).toContainText('Revised draft');
    await expect(composer).toHaveText('');
    await expectSteadyReveal(page, block);
    await expect(jumpButton(page)).toBeVisible();
  });
}

test('switching chats from the right pane preserves a paused review and reading position', async ({
  page,
}) => {
  const notes = Array.from({ length: 11 }, (_, i) => `Review comment ${i + 1}`);
  const files = notes.map((note, i) => createChatAnnotation(`Passage ${i + 1}`, note, reading));
  await page.addInitScript(
    (varroInitialStateOverrides) => {
      Object.assign(window, { varroInitialStateOverrides });
    },
    {
      desktopSessionPaneSide: 'right',
      queuedMessages: [
        {
          id: 'paused-review',
          sessionId: reading,
          text: files.map((file) => `@${file.relativePath}`).join(' '),
          paused: true,
          droppedFiles: files,
          clipboardImages: [],
          terminalSelection: null,
        },
      ],
    } satisfies Partial<InitialWebviewState>
  );
  await open(page, history(reading, 8, longAnswer));
  await page.setViewportSize({ width: 1600, height: 960 });
  await captureSideQuestions(page);
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  await composer.fill('/btw What should we change?');
  await composer.press('Enter');
  const panel = sidePanel(page);
  await expect(panel.getByRole('status')).toBeVisible();
  await answerSideQuestion(page);
  await panel.getByLabel('Follow-up question').fill('What about the other case?');
  await panel.getByRole('button', { name: 'Minimize' }).click();
  await expect(sideRow(page)).toBeVisible();

  const row = page.locator('.chat-queue-item.is-paused');
  const edit = async () => {
    await row.hover();
    await row.getByRole('button', { name: 'Edit queued message' }).click();
  };
  await edit();
  const chips = composer.locator('.inline-chip');
  await expect(chips).toHaveText(notes);
  const block = await readAt(page, 2_500);
  expect(block.id).toBe(`${reading}-0005`);
  const passage = page
    .locator(`[data-msg-id="${block.id}"] .rendered-markdown p`)
    .nth(block.index + 2);
  await passage.click({ clickCount: 3 });
  await passage.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Annotate', exact: true }).click();
  const note = page.getByRole('textbox', { name: 'Annotation', exact: true });
  await note.fill('Поддерживаю');
  await note.press('ControlOrMeta+Enter');
  await expect(chips).toHaveText([...notes, 'Поддерживаю']);
  await page.keyboard.insertText('Ещё один вопрос');
  const sessions = page.locator('.chat-session-sidebar .session-item');
  await sessions.filter({ hasText: 'Other chat' }).click();
  await expect(page.locator(`[data-msg-id="${other}-0039"]`)).toBeInViewport();
  await expect(composer).toHaveText('');
  await expect(row).toHaveCount(0);
  await expect(sideRow(page)).toHaveCount(0);

  await sampleReveal(page, block);
  await sessions.filter({ hasText: 'Reading chat' }).click();
  await expectSteadyReveal(page, block);
  await expect(row.getByLabel('12 attachments', { exact: true })).toBeVisible();
  await expect(row).toContainText('Ещё один вопрос');
  await edit();
  await expect(chips).toHaveText([...notes, 'Поддерживаю']);
  await expect(composer).toContainText('Ещё один вопрос');
  await chips.last().hover();
  await expect(page.locator('.chat-annotation-tooltip-quote')).toContainText(
    `Paragraph ${block.index + 2}.`
  );
  await sideRow(page).click();
  await expect(panel.getByLabel('Follow-up question')).toHaveText('What about the other case?');
  await expect(panel.locator('strong')).toHaveText('The default was missing.');
});

test('returning inside one very long reply keeps the same paragraph', async ({ page }) => {
  await open(page, history(reading, 8, longAnswer));
  const block = await readAt(page, 5_000);
  expect(block).toMatchObject({ id: `${reading}-0005` });
  expect(block.index).toBeGreaterThan(5);
  await visitOther(page);
  await sampleReveal(page, block);
  await openFromList(page, 'Reading chat');
  await expectSteadyReveal(page, block);
});

test('a chat left at its end reopens at its end', async ({ page }) => {
  await open(page, history(reading, 160, shortAnswer));
  await visitOther(page);
  await appendReply(page, 161);
  await openFromList(page, 'Reading chat');
  await expect(page.locator(`[data-msg-id="${reading}-0161"]`)).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);
  await expect(newRepliesButton(page)).toHaveCount(0);
});

test('replies that arrived while away offer a labelled jump', async ({ page }) => {
  await open(page, history(reading, 160, shortAnswer));
  const block = await readAt(page, 3_000);
  await visitOther(page);
  await appendReply(page, 161);
  await sampleReveal(page, block);
  await openFromList(page, 'Reading chat');
  await expectSteadyReveal(page, block);

  await expect(newRepliesButton(page)).toBeVisible();
  await expect(newRepliesButton(page)).toHaveText('New replies');
  await newRepliesButton(page).click();
  await expect(page.locator(`[data-msg-id="${reading}-0161"]`)).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);

  // They have been seen now, so scrolling back up offers the ordinary button.
  await readAt(page, 1_200);
  await expect(jumpButton(page)).toBeVisible();
});

test('a notification opens the latest message and drops the saved place', async ({ page }) => {
  await open(page, history(reading, 160, shortAnswer));
  await readAt(page, 6_000);
  await visitOther(page);
  await appendReply(page, 161);
  await postWebviewMessage(page, {
    type: 'command/open-session',
    payload: { sessionId: reading, directory },
  });
  await expect(page.locator(`[data-msg-id="${reading}-0161"]`)).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);

  await visitOther(page);
  await openFromList(page, 'Reading chat');
  await expect(page.locator(`[data-msg-id="${reading}-0161"]`)).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);
});

for (const otherDirectory of [directory, '/worktrees/feature']) {
  test(`a notification leaving for a chat in ${otherDirectory} keeps the place`, async ({
    page,
  }) => {
    await open(page, history(reading, 160, shortAnswer), '', undefined, otherDirectory);
    const block = await readAt(page, 4_000);
    // A direct switch replaces the rows in place, without going through the session list.
    await postWebviewMessage(page, {
      type: 'command/open-session',
      payload: { sessionId: other, directory: otherDirectory },
    });
    await expect(page.locator(`[data-msg-id="${other}-0039"]`)).toBeInViewport();
    await sampleReveal(page, block);
    await openFromList(page, 'Reading chat');
    await expectSteadyReveal(page, block);
  });
}

for (const distance of [4_000, 0]) {
  test(`a slow switch that fails returns to ${distance}px from the end`, async ({ page }) => {
    await open(page, history(reading, 160, shortAnswer));
    const block = distance ? await readAt(page, distance) : await firstBlock(page);
    await page.evaluate(() => {
      // Hold the pending switch open for painted frames, like a real folder lookup.
      const send = window.postMessage.bind(window);
      window.postMessage = (
        reply: MessageEvent['data'],
        options?: string | WindowPostMessageOptions
      ) => {
        const delay = JSON.stringify(reply)?.includes('Unknown session: missing-chat') ? 300 : 0;
        // SAFETY: Harness replies pass a target origin or options object straight through.
        setTimeout(() => send(reply, options as WindowPostMessageOptions), delay);
      };
    });
    await postWebviewMessage(page, {
      type: 'command/open-session',
      payload: { sessionId: 'missing-chat', directory: '/worktrees/gone' },
    });
    await expect(page.locator('.interactive-list [data-msg-id]')).toHaveCount(0);
    await sampleReveal(page, block);
    // The notice splits the message at its colon into a title and a summary.
    await expect(
      page
        .locator('.chat-transport-notice.is-error')
        .filter({ hasText: 'Unknown session missing-chat' })
    ).toBeVisible();
    await expect.poll(async () => (await samples(page)).length).toBe(45);
    // The end follows small composer changes; a scroll through the chat moves much further.
    for (const top of await samples(page)) {
      expect(top).not.toBeNull();
      expect(Math.abs(top! - block.top)).toBeLessThanOrEqual(distance ? 1 : 4);
    }
  });
}

test('a question that arrives while the saved place is restored is shown instead', async ({
  page,
}) => {
  // The card's lookup holds the restore open long enough for the question to arrive during it.
  await open(page, history(reading, 40, shortAnswer), '', {
    cacheDelayMs: 1_000,
    generationDelayMs: 1_000,
    cached: {
      summary: 'The parser issue remains unresolved. An investigation would find the next fix.',
      actions: [{ title: 'Inspect parser failures', prompt: 'Investigate the parser issue.' }],
    },
  });
  await expect(page.locator('.followup-suggestions')).toBeVisible();
  await readAt(page, 2_000);
  await visitOther(page);
  await openFromList(page, 'Reading chat');
  await expect(page.locator(`[data-msg-id^="${reading}"]`).first()).toBeAttached();
  await expect(page.locator('.chat-messages-loading')).toBeVisible();
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'question.asked',
      properties: {
        id: 'question-while-opening',
        sessionID: reading,
        questions: [
          {
            header: 'Rollout',
            question: 'Which rollout should we use?',
            options: [{ label: 'Canary', description: 'Small group first' }],
          },
        ],
      },
    },
  });
  await expect(page.getByText('Which rollout should we use?').first()).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);
});

test('a saved place on an older page is loaded before the chat is shown', async ({ page }) => {
  await open(page, history(reading, 300, shortAnswer), '&windowed=1&messagePageSize=40');
  // Reading past the newest page loads the one before it.
  await expect
    .poll(async () => Number((await readAt(page, 1_800)).id.slice(-4)), { timeout: 20_000 })
    .toBeLessThan(255);
  const block = await firstBlock(page);
  await visitOther(page);
  await sampleReveal(page, block);
  await openFromList(page, 'Reading chat');
  await expectSteadyReveal(page, block);
});

test('scrolling right after returning keeps the reader in charge', async ({ page }) => {
  await open(page, history(reading, 160, shortAnswer));
  const block = await readAt(page, 6_000);
  await visitOther(page);
  await openFromList(page, 'Reading chat');
  const row = page.locator(`[data-msg-id="${block.id}"]`);
  await expect(row).toBeInViewport();
  const list = page.locator('.interactive-list');
  await list.hover();
  const before = await list.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, -900);
  await expect
    .poll(() => list.evaluate((element) => element.scrollTop))
    .not.toBeCloseTo(before, -1);
  await page.waitForTimeout(300);
  const settled = await firstBlock(page);
  await page.waitForTimeout(500);
  expect(await firstBlock(page)).toEqual(settled);
  expect(settled.id).not.toBe(block.id);
});

test('a saved place expires after eight hours', async ({ page }) => {
  await open(page, history(reading, 160, shortAnswer));
  await readAt(page, 6_000);
  await visitOther(page);
  await page.evaluate(() => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + 8 * 60 * 60 * 1000;
  });
  await openFromList(page, 'Reading chat');
  await expect(page.locator(`[data-msg-id="${reading}-0159"]`)).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);
});

test('a waiting permission is shown instead of the saved place', async ({ page }) => {
  await open(page, history(reading, 160, shortAnswer));
  await readAt(page, 6_000);
  await visitOther(page);
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'permission.asked',
      properties: {
        id: 'permission-while-away',
        sessionID: reading,
        permission: 'bash',
        title: 'Run tests',
        metadata: { command: 'npm test' },
        patterns: ['npm test'],
        time: { created: Date.now() },
      },
    },
  });
  await openFromList(page, 'Reading chat');
  await expect(page.locator('.interactive-list .permission-command')).toBeInViewport();
  await expect.poll(() => bottomDistance(page)).toBeLessThanOrEqual(1);
});
