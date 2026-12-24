import { expect, test, type Page } from '@playwright/test';
import type { AssistantMessage, MessageEntry } from '../../src/webview/types';
import type { ServerEvent } from '../../src/shared/protocol';
import { installPlaybackCapture, waitForAnimationFrames } from './helpers';

const sessionID = 'code-chat';
const created = 1_780_000_000_000;
const model = { providerID: 'test', modelID: 'test' };
const pad = (turn: number) => String(turn).padStart(2, '0');

function prompt(turn: number): MessageEntry {
  const id = `chat-${pad(turn)}-a`;
  const time = { created: created + turn * 1_000 };
  // One prompt is long enough to be clipped behind "Show more".
  const text = turn === 5 ? `Prompt 5.${'\nClipped line.'.repeat(10)}` : `Prompt ${turn}.`;
  return {
    info: { id, sessionID, role: 'user', agent: 'build', model, time },
    parts: [{ id: `${id}-text`, sessionID, messageID: id, type: 'text', text }],
  };
}

function answerInfo(turn: number, completed = true): AssistantMessage {
  const time = created + turn * 1_000 + 100;
  return {
    ...model,
    role: 'assistant',
    sessionID,
    id: `chat-${pad(turn)}-b`,
    parentID: `chat-${pad(turn)}-a`,
    agent: 'build',
    mode: 'build',
    time: completed ? { created: time, completed: time + 1 } : { created: time },
    ...(completed && { finish: 'stop' }),
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function answer(turn: number): MessageEntry {
  const info = answerInfo(turn);
  const code = Array.from({ length: 64 + turn * 4 }, (_, line) => `const v${line} = f(${turn});`);
  const text = [`Answer ${turn} starts.`, '```ts', ...code, '```', `Answer ${turn} ends.`];
  return {
    info,
    parts: [
      {
        id: `${info.id}-text`,
        sessionID,
        messageID: info.id,
        type: 'text',
        text: text.join('\n'),
      },
    ],
  };
}

async function openChat(page: Page, turns: number) {
  await page.setViewportSize({ width: 486, height: 900 });
  await installPlaybackCapture(page, {
    session: {
      id: sessionID,
      projectID: 'test',
      directory: '/workspace',
      title: 'Code chat',
      version: '1',
      time: { created, updated: created },
    },
    initialMessages: Array.from({ length: turns }, (_, turn) => [
      prompt(turn),
      answer(turn),
    ]).flat(),
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  const list = page.locator('.interactive-list');
  await expect(list).not.toHaveClass(/is-session-hydrating/);
  await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(list.locator('[data-msg-id]').first()).toBeAttached();
  await waitForAnimationFrames(page, 20);
  return list;
}

const mountedRows = (page: Page) => page.locator('.interactive-list [data-msg-id]').count();

/** Which prompts and answers a text contains from start to end. */
function covered(text: string) {
  const count = (pattern: RegExp) => new Set(text.match(pattern)).size;
  return {
    prompts: count(/Prompt \d+\./g),
    starts: count(/Answer \d+ starts\./g),
    ends: count(/Answer \d+ ends\./g),
  };
}

const selectedText = (page: Page) => page.evaluate(() => getSelection()?.toString() ?? '');

/** Copying skips CSS casing, which the selection text applies to code language labels. */
const uncased = (text: string) => text.toLowerCase();

async function copiedText(page: Page) {
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe('');
  return page.evaluate(() => navigator.clipboard.readText());
}

async function wheel(page: Page, deltaY: number, steps: number) {
  for (let step = 0; step < steps; step++) {
    await page.mouse.wheel(0, deltaY);
    await waitForAnimationFrames(page, 3);
  }
}

/** Visible transcript text away from the viewport edges, with no overlay above it. */
async function visibleText(page: Page) {
  const point = await page.locator('.interactive-list').evaluate((list) => {
    const bounds = list.getBoundingClientRect();
    for (let y = bounds.bottom - 60; y > bounds.top + 60; y -= 5) {
      const text = document.caretPositionFromPoint(bounds.left + 60, y)?.offsetNode;
      if (text?.nodeType === Node.TEXT_NODE && text.parentElement?.closest('[data-msg-id]'))
        return { x: bounds.left + 60, y };
    }
    return null;
  });
  if (!point) throw new Error('No transcript text is visible');
  return point;
}

/** Record the largest painted move of any visible row, and any row that plays its entrance. */
async function watchRows(page: Page) {
  await page.locator('.interactive-list').evaluate((list) => {
    const watch = { move: 0, entrances: 0, frame: 0 };
    let previous = new Map<string, number>();
    const sample = () => {
      const bounds = list.getBoundingClientRect();
      const tops = new Map<string, number>();
      for (const row of list.querySelectorAll<HTMLElement>('[data-msg-id]')) {
        const rect = row.getBoundingClientRect();
        if (row.classList.contains('interactive-item-entering')) watch.entrances++;
        if (rect.bottom <= bounds.top || rect.top >= bounds.bottom || !rect.height) continue;
        tops.set(row.dataset.msgId!, rect.top);
        const before = previous.get(row.dataset.msgId!);
        if (before !== undefined) watch.move = Math.max(watch.move, Math.abs(rect.top - before));
      }
      // Rows that jumped fully out of view have no earlier position to compare.
      if (previous.size && ![...tops.keys()].some((id) => previous.has(id))) watch.move = Infinity;
      previous = tops;
      watch.frame = requestAnimationFrame(sample);
    };
    sample();
    Object.assign(window, { rowWatch: watch });
  });
  return () =>
    page.evaluate(() => {
      // SAFETY: Installed by the evaluate call above in this page.
      const { rowWatch } = window as typeof window & {
        rowWatch: { move: number; entrances: number; frame: number };
      };
      cancelAnimationFrame(rowWatch.frame);
      return { move: rowWatch.move, entrances: rowWatch.entrances };
    });
}

test.describe('selecting in a short code-heavy chat', () => {
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

  for (const position of ['bottom', 'middle', 'top'] as const) {
    test(`Select All copies every message from the ${position} without moving it`, async ({
      page,
    }) => {
      const list = await openChat(page, 12);
      const box = (await list.boundingBox())!;
      await page.mouse.move(box.x + 100, box.y + 300);
      if (position === 'middle') await wheel(page, -900, 6);
      if (position === 'top') await wheel(page, -3_000, 14);
      // Let the direct-input window pass, so a leftover correction cannot hide behind it.
      await page.waitForTimeout(300);
      const mounted = await mountedRows(page);
      expect(mounted).toBeLessThan(24);
      await page.mouse.click(box.x + 100, box.y + 300);
      const stopWatching = await watchRows(page);

      await page.keyboard.press('ControlOrMeta+a');
      const selected = await selectedText(page);
      expect(covered(selected)).toEqual({ prompts: 12, starts: 12, ends: 12 });
      await expect(list.locator('.prompt-toggle')).toHaveCount(1);
      expect(selected.match(/Clipped line\./g)).toHaveLength(10);
      expect(selected).not.toContain('Show more');
      expect(uncased(await copiedText(page))).toBe(uncased(selected));
      await waitForAnimationFrames(page, 30);
      expect(await mountedRows(page)).toBe(24);

      const text = await visibleText(page);
      await page.mouse.click(text.x, text.y);
      await expect.poll(() => mountedRows(page)).toBe(mounted);
      await waitForAnimationFrames(page, 30);
      const { move, entrances } = await stopWatching();
      expect(move).toBeLessThanOrEqual(1);
      expect(entrances).toBe(0);
    });
  }

  test('a drag keeps the rows it has scrolled past', async ({ page }) => {
    const list = await openChat(page, 12);
    const start = await visibleText(page);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 40, start.y - 40, { steps: 4 });
    await wheel(page, -600, 14);
    await page.mouse.move(start.x + 44, start.y - 60, { steps: 3 });
    expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBe(
      8_400
    );
    const selected = await selectedText(page);
    expect(covered(selected).starts).toBeGreaterThanOrEqual(4);
    await page.mouse.up();
    expect(uncased(await copiedText(page))).toBe(uncased(selected));
  });

  test('a selection inside a code block survives scrolling away and back', async ({ page }) => {
    const list = await openChat(page, 12);
    const box = (await list.boundingBox())!;
    // Colors arrive after the block mounts and replace its text nodes once.
    const code = list.locator('[data-msg-id="chat-11-b"] pre code');
    await expect(code.locator('span').first()).toBeAttached();
    await waitForAnimationFrames(page, 10);
    const line = await code.evaluate((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const texts: Text[] = [];
      while (walker.nextNode())
        if (walker.currentNode instanceof Text) texts.push(walker.currentNode);
      const range = document.createRange();
      range.setStart(texts.at(-12)!, 0);
      range.setEnd(texts.at(-2)!, texts.at(-2)!.length);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
    expect(line.length).toBeGreaterThan(10);
    await page.mouse.move(box.x + 100, box.y + 300);
    await wheel(page, -900, 14);
    expect(await selectedText(page)).toBe(line);
    await wheel(page, 900, 14);
    expect(await selectedText(page)).toBe(line);
    expect(await copiedText(page)).toBe(line);
  });

  test('Select All stays whole while a reply takes the chat past 50 messages', async ({ page }) => {
    const list = await openChat(page, 24);
    const box = (await list.boundingBox())!;
    await page.mouse.click(box.x + 100, box.y + 300);
    await page.keyboard.press('ControlOrMeta+a');
    await waitForAnimationFrames(page, 10);
    await page.evaluate(
      (events) => {
        // SAFETY: The session-playback fixture installs this transport in its isolated webview.
        const { replayServerEvent } = (
          window as typeof window & { __varroE2E: { replayServerEvent(event: ServerEvent): void } }
        ).__varroE2E;
        for (const event of events) replayServerEvent(event);
      },
      [24, 25].flatMap((turn): ServerEvent[] =>
        [prompt(turn), answer(turn)].flatMap(({ info, parts }) => [
          { type: 'message.updated', properties: { info } },
          { type: 'message.part.updated', properties: { part: parts[0]! } },
        ])
      )
    );
    await expect.poll(() => mountedRows(page)).toBe(52);
    await expect
      .poll(async () => covered(await selectedText(page)))
      .toEqual({ prompts: 26, starts: 26, ends: 26 });

    const text = await visibleText(page);
    await page.mouse.click(text.x, text.y);
    await expect.poll(() => mountedRows(page)).toBeLessThan(20);
    // Now a long chat, which keeps its bounded range whatever is selected.
    await page.keyboard.press('ControlOrMeta+a');
    await waitForAnimationFrames(page, 20);
    expect(await mountedRows(page)).toBeLessThan(20);
  });

  test('Select All in the composer mounts nothing', async ({ page }) => {
    await openChat(page, 12);
    const mounted = await mountedRows(page);
    const composer = page.locator('.rich-composer').first();
    await composer.fill('Draft text');
    await composer.press('ControlOrMeta+a');
    await waitForAnimationFrames(page, 20);
    expect(await mountedRows(page)).toBe(mounted);
  });
});
