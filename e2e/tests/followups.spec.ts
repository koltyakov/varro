import { expect, test, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import type { AssistantMessage, MessageEntry } from '../../src/webview/types';
import type { ServerEvent, WebviewMessage } from '../../src/shared/protocol';
import { combineFollowupActions, type FollowupAction } from '../../src/shared/followups';
import { installPlaybackCapture } from './helpers';

const sessionId = 'followups-fixture';
const created = 1_780_000_000_000;
const openingSuggestions = {
  summary:
    'The parser issue remains unresolved. A focused investigation would identify the next fix.',
  actions: [{ title: 'Inspect parser failures', prompt: 'Investigate the reported parser issue.' }],
};
function assistant(id: string, parentID: string): AssistantMessage {
  return {
    id,
    parentID,
    sessionID: sessionId,
    role: 'assistant',
    mode: 'build',
    agent: 'build',
    providerID: 'test',
    modelID: 'test',
    time: { created, completed: created + 1 },
    finish: 'stop',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}
function history(): MessageEntry[] {
  return Array.from({ length: 31 }, (_, i) => {
    const userId = i === 30 ? 'prompt' : `user-${i}`;
    const assistantId = i === 30 ? 'answer' : `assistant-${i}`;
    const user: MessageEntry = {
      info: {
        id: userId,
        sessionID: sessionId,
        role: 'user',
        agent: 'build',
        model: { providerID: 'test', modelID: 'test' },
        time: { created: created + i * 10 },
      },
      parts: [
        {
          id: `text-${userId}`,
          messageID: userId,
          sessionID: sessionId,
          type: 'text',
          text: 'Fix the parser and report any unresolved issues.',
        },
      ],
    };
    const answer: MessageEntry = {
      info:
        i === 30
          ? {
              ...assistant(assistantId, userId),
              time: { created: created + 300 },
              finish: undefined,
            }
          : assistant(assistantId, userId),
      parts: [
        {
          id: `text-${assistantId}`,
          messageID: assistantId,
          sessionID: sessionId,
          type: 'text',
          text:
            i === 30
              ? 'The empty-token parser issue remains unresolved.'
              : `Completed task ${i}.\n\n${'Verified the focused behavior and kept unrelated code unchanged. '.repeat(8)}`,
        },
      ],
    };
    return [user, answer];
  }).flat();
}

async function openFollowup(page: Page, messageId: string, actions: FollowupAction[]) {
  const messages = history();
  const action = actions.length === 1 ? actions[0]! : combineFollowupActions(actions);
  const entry = messages.find((message) => message.info.id === messageId);
  if (entry?.info.role !== 'user' || entry.parts[0]?.type !== 'text')
    throw new Error('Missing prompt');
  entry.info.followupTitle = action.title;
  entry.parts[0].text = action.prompt;
  messages.at(-1)!.info = assistant('answer', 'prompt');
  await installPlaybackCapture(page, {
    session: {
      id: sessionId,
      projectID: 'test',
      directory: '/workspace',
      title: 'Follow-ups',
      version: '1',
      time: { created, updated: created },
    },
    initialMessages: messages,
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  return messages.length;
}

async function openScrolledFollowup(page: Page) {
  await page.setViewportSize({ width: 476, height: 860 });
  await openFollowup(page, 'user-28', [
    {
      title: 'Investigate parser failures',
      prompt:
        'Investigate the intermittent parser failure where a request never appears in the output. Trace each step from reading the input to displaying the parsed message. Try to reproduce it with focused diagnostics. Report the likely cause and a fix plan without changing unrelated files.',
    },
    {
      title: 'Review test coverage',
      prompt:
        'Review why the current regression tests pass when malformed input leaves a partial result in the cache. Check how the existing cases clean up after failures and whether later tests can still access old results. Propose focused regression tests for both behaviors and list any remaining gaps.',
    },
  ]);
  const list = page.locator('.interactive-list');
  const label = page.locator('.followup-action-label');
  await expect(label).toBeAttached();
  await list.hover({ position: { x: 10, y: 120 } });
  await page.mouse.wheel(0, Math.round((await label.boundingBox())!.y - 215));
  await expect(label).toBeInViewport();
  await label.hover();
  return label;
}

for (const gesture of ['triple-click', 'drag into the reply'] as const) {
  test(`clears a follow-up selection on collapse and reopen after a ${gesture}`, async ({
    page,
  }) => {
    const label = await openScrolledFollowup(page);
    await label.click();
    const last = page.locator('.followup-action-prompt li').last();
    const reply = page.locator('[data-msg-id="assistant-28"] p').first();
    if (gesture === 'triple-click') {
      await last.click({ clickCount: 3, position: { x: 20, y: 10 } });
    } else {
      const start = (await last.boundingBox())!;
      const end = (await reply.boundingBox())!;
      await page.mouse.move(start.x + 2, start.y + 10);
      await page.mouse.down();
      await page.mouse.move(end.x + 50, end.y + 10, { steps: 5 });
      await page.mouse.up();
    }
    // Chromium includes the start of the next paragraph even on a triple-click.
    expect(await reply.evaluate((el) => el.contains(getSelection()?.focusNode ?? null))).toBe(true);
    expect(await page.evaluate(() => getSelection()?.toString())).toContain(
      'regression tests pass'
    );
    await label.click();
    await expect(last).toHaveCount(0);
    // A surviving range can stringify to '' while the details are absent.
    expect.soft(await page.evaluate(() => getSelection()?.isCollapsed)).toBe(true);
    await label.click();
    await expect(last).toBeVisible();
    expect(await page.evaluate(() => getSelection()?.toString())).toBe('');
  });
}

test('clears a range spanning the collapsed follow-up on first opening', async ({ page }) => {
  const label = await openScrolledFollowup(page);
  // Reproduce a drag spanning only the gap between the surrounding paragraphs.
  const previous = (await page.locator('[data-msg-id="assistant-27"] p').last().boundingBox())!;
  const reply = (await page.locator('[data-msg-id="assistant-28"] p').first().boundingBox())!;
  await page.mouse.move(previous.x + previous.width - 1, previous.y + previous.height - 10);
  await page.mouse.down();
  await page.mouse.move(reply.x - 1, reply.y + 5, { steps: 4 });
  await page.mouse.up();
  expect(
    await label.evaluate((button) => getSelection()?.getRangeAt(0).intersectsNode(button))
  ).toBe(true);
  expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe('');
  await label.click();
  await expect(page.locator('.followup-action-prompt li')).toHaveCount(2);
  expect(await page.evaluate(() => getSelection()?.isCollapsed)).toBe(true);
});

test('preserves an unrelated selection when opening and closing a follow-up', async ({ page }) => {
  const label = await openScrolledFollowup(page);
  const reply = page.locator('[data-msg-id="assistant-28"] p').first();
  await reply.dblclick({ position: { x: 16, y: 10 } });
  const selected = () => page.evaluate(() => getSelection()?.toString().trim());
  expect(await selected()).toBe('Completed');
  await label.click();
  await expect(label).toHaveAttribute('aria-expanded', 'true');
  expect(await selected()).toBe('Completed');
  await label.click();
  await expect(label).toHaveAttribute('aria-expanded', 'false');
  expect(await selected()).toBe('Completed');
});

test('keeps a scrolled follow-up and the preceding answer still without selecting the prompt', async ({
  page,
}) => {
  const label = await openScrolledFollowup(page);
  const sample = () =>
    label.evaluate(async (button) => {
      const previous = document.querySelector('[data-msg-id="assistant-27"]')!;
      const frames = [];
      for (let i = 0; i < 12; i++) {
        await new Promise(requestAnimationFrame);
        const icon = button.querySelector('.ui-icon')!.getBoundingClientRect();
        frames.push({
          answer: previous.getBoundingClientRect().top,
          title: icon.top,
          selection: getSelection()?.toString(),
          scrollTop: button.closest('.interactive-list')!.scrollTop,
        });
      }
      return frames;
    });
  const before = (await sample()).at(-1)!;
  const box = (await label.boundingBox())!;
  // A small drag before mouseup can start a selection before the title changes.
  await page.mouse.move(box.x + 52, box.y + 9);
  await page.mouse.down();
  await page.mouse.move(box.x + 58, box.y + 10, { steps: 3 });
  const selectionDuringPress = await page.evaluate(() => getSelection()?.toString());
  await page.mouse.up();
  const items = page.locator('.followup-action-prompt li');
  await expect(items).toHaveCount(2);
  expect.soft(selectionDuringPress).toBe('');
  expect.soft(await sample()).toEqual(Array(12).fill(before));
  await label.click();
  expect.soft(await sample()).toEqual(Array(12).fill(before));
  await label.click();
  expect.soft(await sample()).toEqual(Array(12).fill(before));
  await items.first().dblclick({ position: { x: 18, y: 10 } });
  expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe('Investigate');
});

test('keeps 12px around a collapsed follow-up and preserves panel and bubble spacing', async ({
  page,
}) => {
  await page.setViewportSize({ width: 483, height: 1267 });
  await openFollowup(page, 'prompt', [
    { title: 'Implement the proposed behavior', prompt: 'Apply the proposed change.' },
  ]);
  const label = page.locator('.followup-action-label');
  await expect(label).toBeInViewport();
  const gaps = () =>
    label.evaluate((button) => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const action = (button.closest('.followup-panel') ?? button).getBoundingClientRect();
      return {
        above: action.top - box('[data-msg-id="assistant-29"] .assistant-dialog-summary').bottom,
        below: box('[data-msg-id="answer"] .rendered-markdown p').top - action.bottom,
        bubble:
          box('[data-msg-id="assistant-29"] .rendered-markdown p').top -
          box('[data-msg-id="user-29"] .user-message-card').bottom,
      };
    });

  const collapsed = await gaps();
  expect.soft(collapsed.above).toBe(12);
  expect.soft(collapsed.below).toBe(12);
  // Virtual rows can add a fraction of a pixel to align the next row.
  expect.soft(Math.floor(collapsed.bubble)).toBe(16);
  await label.click();
  await expect(page.locator('.followup-action-prompt')).toHaveText('Apply the proposed change.');
  const expanded = await gaps();
  expect.soft(expanded.above).toBe(6);
  expect.soft(Math.floor(expanded.below)).toBe(16);
  expect.soft(expanded.bubble).toBe(collapsed.bubble);
  await label.click();
  await expect(label).toHaveAttribute('aria-expanded', 'false');
  expect(await gaps()).toEqual(collapsed);
});

test('opens and closes a sent All follow-up in place without changing its collapsed style', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 514, height: 900 });
  const messageCount = await openFollowup(page, 'prompt', [
    {
      title: 'Check offline safety',
      prompt:
        'Check whether `bun run test:e2e` works offline. List any steps that need network access.',
    },
    {
      title: 'Verify isolation',
      prompt: 'Verify that tests use a separate database and leave existing sessions untouched.',
    },
    {
      title: 'Review cleanup',
      prompt: 'Report any temporary profiles or servers left behind when a test fails.',
    },
  ]);
  const list = page.locator('.interactive-list');
  const message = list.locator('[data-msg-id="prompt"]');
  const row = message.locator('.followup-action');
  const label = row.locator('.followup-action-label');
  const bottomGap = () => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  const sampleTops = () =>
    row.evaluate(async (el) => {
      const tops: number[] = [];
      for (let i = 0; i < 12; i++) {
        await new Promise(requestAnimationFrame);
        tops.push(el.getBoundingClientRect().top);
      }
      return tops;
    });
  await expect(label).toBeVisible();
  await label.hover();
  await expect(label).toHaveCSS('cursor', 'pointer');
  await expect(label).toHaveText('All follow-ups');
  await expect(label).toHaveCSS('padding', '0px');
  await expect(label).toHaveCSS('font-size', '12px');
  await expect(label).toHaveCSS('line-height', '20px');
  await expect(label.locator('.ui-icon')).toHaveCSS('width', '14px');
  await expect(row).toHaveCSS('border-top-width', '0px');
  const original = await row.boundingBox();
  const collapsedHeight = (await message.boundingBox())!.height;
  await row.screenshot({ path: testInfo.outputPath('collapsed-followup.png') });
  await label.click();
  const opening = await sampleTops();
  expect(Math.max(...opening.map((y) => Math.abs(y - original!.y)))).toBeLessThanOrEqual(1);
  await expect(row.locator('li')).toHaveCount(3);
  await expect(label).toHaveText('All 3 follow-ups');
  await expect(row.locator('code')).toHaveText('bun run test:e2e');
  await expect(row.locator('.followup-panel')).toHaveCSS('border-top-width', '1px');
  await expect(row).toBeInViewport();
  await label.hover();
  await page.mouse.wheel(0, 500);
  await expect.poll(bottomGap).toBeLessThanOrEqual(1);
  await expect(row).toBeInViewport({ ratio: 1 });
  await row
    .locator('.followup-panel')
    .screenshot({ path: testInfo.outputPath('combined-followup.png') });
  const expanded = await row.boundingBox();
  const expandedHeight = (await message.boundingBox())!.height;
  expect(expandedHeight).toBeGreaterThan(collapsedHeight);
  expect(expandedHeight).toBe(Math.round(expandedHeight));

  // Force a real virtual unmount, then come back through newly measured history.
  await list.press('Home');
  await expect(list.locator('[data-msg-id="user-0"]')).toBeInViewport();
  await expect(message).toHaveCount(0);
  await list.press('End');
  await expect(row).toBeInViewport();
  await expect.poll(bottomGap).toBeLessThanOrEqual(1);
  await expect(row.locator('li')).toHaveCount(3);
  expect(await list.locator('[data-msg-id]').count()).toBeLessThan(messageCount);
  expect((await message.boundingBox())!.height).toBe(expandedHeight);
  expect(Math.abs((await row.boundingBox())!.y - expanded!.y)).toBeLessThanOrEqual(1);
  await label.press('Enter');
  const closing = await sampleTops();
  expect(Math.max(...closing.map((y) => Math.abs(y - expanded!.y)))).toBeLessThanOrEqual(1);
  await expect(row).toHaveText('All follow-ups');
  expect((await message.boundingBox())!.height).toBe(collapsedHeight);
  expect((await row.boundingBox())!.height).toBe(original!.height);
  await label.hover();
  await page.mouse.wheel(0, -120);
  await expect.poll(async () => (await row.boundingBox())!.y).toBeGreaterThan(expanded!.y + 100);
});

test('adds follow-ups at the composer caret, or attaches them without one', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 498, height: 860 });
  const messages = history();
  messages.at(-1)!.info = assistant('answer', 'prompt');
  await installPlaybackCapture(page, {
    session: {
      id: sessionId,
      projectID: 'test',
      directory: '/workspace',
      title: 'Follow-ups',
      version: '1',
      time: { created, updated: created },
    },
    initialMessages: messages,
    followups: {
      cached: {
        ...openingSuggestions,
        actions: [
          ...openingSuggestions.actions,
          { title: 'Add coverage', prompt: 'Add focused regression tests.' },
        ],
      },
      cacheDelayMs: 0,
    },
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  const suggestions = page.getByRole('group', { name: 'Suggested next actions' });
  const addToPrompt = async (title: string) => {
    await suggestions.getByRole('button', { name: title, exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Add to prompt', exact: true }).click();
  };
  await expect(suggestions).toBeVisible();
  await composer.fill('Stage changes and commit');
  for (let i = 0; i < 'commit'.length; i += 1) await composer.press('ArrowLeft');
  await addToPrompt('Inspect parser failures');
  await expect(composer.locator('.inline-chip')).toHaveText('Inspect parser failures');
  await expect(composer).toBeFocused();
  await page.keyboard.type('then ');
  await expect(composer).toHaveText(
    /^Stage changes and \u200b?Inspect parser failures\u200b? then commit$/
  );
  await page.screenshot({ path: testInfo.outputPath('followup-inline.png') });

  await composer.blur();
  await addToPrompt('Add coverage');
  await expect(composer.locator('.inline-chip')).toHaveCount(1);
  const attached = page.locator('.chat-attachment-chip').filter({ hasText: 'Add coverage' });
  await expect(attached).toHaveCount(1);
  await expect(suggestions).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('followup-attached.png') });
  await attached.locator('.chip-remove').click();
  await expect(attached).toHaveCount(0);
  await expect(composer.locator('.inline-chip')).toHaveCount(1);
});

for (const cached of [false, true]) {
  test(`opens a completed chat at its final position on the first visible frame, cached follow-ups=${cached}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 498, height: 1310 });
    const messages = history();
    messages.at(-1)!.info = assistant('answer', 'prompt');
    // The first measurement replaces several short estimates with tall answers.
    for (const entry of messages) {
      const part = entry.parts[0];
      if (entry.info.role === 'assistant' && part?.type === 'text') {
        part.text = `${part.text}\n\n${'Detailed verification results and next steps. '.repeat(entry.info.id === 'answer' ? 21 : 10)}`;
      }
    }
    await installPlaybackCapture(page, {
      session: {
        id: sessionId,
        projectID: 'test',
        directory: '/workspace',
        title: 'Completed report',
        version: '1',
        time: { created, updated: created },
      },
      initialMessages: messages,
      followups: cached ? { cached: openingSuggestions, cacheDelayMs: 150 } : undefined,
    });
    await page.addInitScript(() => {
      const samples: { gap: number; bottom: number; card: boolean }[] = [];
      const sample = () => {
        const list = document.querySelector('.interactive-list');
        const answer = list?.querySelector('[data-msg-id="answer"]');
        if (list && answer && getComputedStyle(list).visibility !== 'hidden') {
          samples.push({
            gap: list.scrollHeight - list.clientHeight - list.scrollTop,
            bottom: answer.getBoundingClientRect().bottom,
            card: !!list.querySelector('.followup-suggestions'),
          });
        }
        if (samples.length === 30)
          document.documentElement.dataset.opening = JSON.stringify(samples);
        else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    await expect(page.locator('html')).toHaveAttribute('data-opening', /./);
    const frames: { gap: number; bottom: number; card: boolean }[] = JSON.parse(
      (await page.locator('html').getAttribute('data-opening'))!
    );
    expect(frames.every((frame) => frame.card === cached)).toBe(true);
    expect(Math.max(...frames.map((frame) => frame.gap))).toBeLessThanOrEqual(1);
    const bottoms = frames.map((frame) => frame.bottom);
    expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(1);
  });
}

for (const width of [480, 1280]) {
  for (const turns of [8, 31]) {
    for (const { cacheDelayMs, cacheHit } of [
      { cacheDelayMs: 0, cacheHit: true },
      { cacheDelayMs: 350, cacheHit: true },
      { cacheDelayMs: 0, cacheHit: false },
    ]) {
      test(`follow-up first reveal at ${width}px with ${turns} turns, cache hit=${cacheHit}, delay=${cacheDelayMs}ms`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width, height: 850 });
        const messages = history().slice(-turns * 2);
        messages[messages.length - 1]!.info = assistant('answer', 'prompt');
        await page.addInitScript(
          (capture) => {
            // SAFETY: Only the isolated playback harness consumes this generated fixture.
            (
              window as typeof window & { varroPlaybackCapture: typeof capture }
            ).varroPlaybackCapture = capture;
            const frames: Array<{
              visible: boolean;
              card: boolean;
              bottomGap: number;
              answerTop: number | null;
            }> = [];
            const sample = () => {
              const list = document.querySelector<HTMLElement>('.interactive-list');
              if (list?.querySelector('[data-msg-id]')) {
                const answer = list.querySelector('[data-msg-id="answer"]');
                frames.push({
                  visible: getComputedStyle(list).visibility !== 'hidden',
                  card: !!list.querySelector('.followup-suggestions'),
                  bottomGap: list.scrollHeight - list.scrollTop - list.clientHeight,
                  answerTop: answer?.getBoundingClientRect().top ?? null,
                });
              }
              if (document.documentElement.dataset.stopFollowupFrames === 'true') {
                document.documentElement.dataset.followupOpeningFrames = JSON.stringify(frames);
              } else requestAnimationFrame(sample);
            };
            window.addEventListener('varro-test-followup-frames-start', () => {
              frames.length = 0;
              document.documentElement.dataset.stopFollowupFrames = 'false';
              delete document.documentElement.dataset.followupOpeningFrames;
              requestAnimationFrame(sample);
            });
            requestAnimationFrame(sample);
          },
          {
            session: {
              id: sessionId,
              projectID: 'test',
              directory: '/workspace',
              title: 'Cached follow-ups fixture',
              version: '1',
              time: { created, updated: created },
            },
            initialMessages: messages,
            followups: {
              cacheDelayMs,
              cached: cacheHit ? openingSuggestions : { summary: '', actions: [] },
              generated: openingSuggestions,
              generationDelayMs: 700,
            },
          }
        );
        await page.goto('/e2e/harness/index.html?scenario=session-playback');
        const list = page.locator('.interactive-list');
        for (const visit of cacheHit ? ['cold', 'warm'] : ['cold']) {
          if (visit === 'warm') {
            await page.getByLabel('Back to sessions').click();
            await expect(list).toHaveCount(0);
            await page.evaluate(() => {
              window.dispatchEvent(new Event('varro-test-followup-frames-start'));
            });
            await page
              .locator('.session-item')
              .filter({ hasText: 'Cached follow-ups fixture' })
              .click();
          }
          await expect(
            page.getByRole('button', { name: 'Inspect parser failures', exact: true })
          ).toBeVisible();
          await expect(list).not.toHaveClass(/is-session-hydrating/);
          await expect(page.locator('[data-msg-id="answer"]')).toBeVisible();
          await expect
            .poll(() =>
              list.evaluate(
                (element) => element.scrollHeight - element.scrollTop - element.clientHeight
              )
            )
            .toBeLessThanOrEqual(1);
          await page.waitForTimeout(300);
          await page.evaluate(() => {
            document.documentElement.dataset.stopFollowupFrames = 'true';
          });
          await expect(page.locator('html')).toHaveAttribute('data-followup-opening-frames', /./);
          const frames: Array<{
            visible: boolean;
            card: boolean;
            bottomGap: number;
            answerTop: number | null;
          }> = JSON.parse(
            (await page.locator('html').getAttribute('data-followup-opening-frames'))!
          );
          await writeFile(
            testInfo.outputPath(`cached-followup-first-reveal-${visit}.json`),
            JSON.stringify(frames, null, 2)
          );
          const visible = frames.filter((frame) => frame.visible);
          expect(visible.length).toBeGreaterThan(5);
          expect(visible.every((frame) => frame.answerTop !== null)).toBe(true);
          if (cacheHit) {
            expect(visible.every((frame) => frame.card)).toBe(true);
            expect(Math.max(...visible.map((frame) => frame.bottomGap))).toBeLessThanOrEqual(1);
            const tops = visible.map((frame) => frame.answerTop!);
            expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
          } else {
            expect(visible[0]!.card).toBe(false);
            const arriving = visible.filter((frame) => frame.card);
            // A miss must reveal history before inference completes, then follow its growth smoothly.
            expect(arriving.some((frame) => frame.bottomGap > 2)).toBe(true);
            expect(
              arriving.some(
                (frame, index) => index > 0 && frame.bottomGap < arriving[index - 1]!.bottomGap - 1
              )
            ).toBe(true);
            expect(arriving.at(-1)!.bottomGap).toBeLessThanOrEqual(1);
          }
          if (cacheDelayMs)
            expect(frames.some((frame) => !frame.visible && !frame.card)).toBe(true);
        }
      });
    }
  }
}

for (const source of ['follow-up', 'typed prompt'] as const) {
  test(`keeps Worked still when a ${source} moves it into the answer row`, async ({ page }) => {
    await page.setViewportSize({ width: 486, height: 850 });
    const messages = history();
    messages.at(-1)!.info = assistant('answer', 'prompt');
    // Fractional line heights give the answer row a whole-pixel correction spacer.
    await page.addInitScript(() => {
      // SAFETY: Only the isolated harness reads these initial state overrides.
      (window as Window & { varroInitialStateOverrides?: unknown }).varroInitialStateOverrides = {
        chatFontSize: 13.5,
      };
    });
    await installPlaybackCapture(page, {
      session: {
        id: sessionId,
        projectID: 'test',
        directory: '/workspace',
        title: 'Follow-ups',
        version: '1',
        time: { created, updated: created },
      },
      initialMessages: messages,
      followups:
        source === 'follow-up' ? { cached: openingSuggestions, cacheDelayMs: 0 } : undefined,
    });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const action = page.getByRole('button', { name: 'Inspect parser failures', exact: true });
    const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
    if (source === 'follow-up') await expect(action).toBeVisible();
    else await composer.fill('Add focused coverage');
    await expect(page.locator('.trailing-assistant-summary-row')).toBeVisible();
    const correction = await page
      .locator('[data-msg-id="answer"]')
      .evaluate((row) => parseFloat(getComputedStyle(row, '::after').flexBasis));
    expect(correction).toBeGreaterThan(0.1);
    await page.evaluate(() => {
      const samples: { owner: string; offset: number; count: number }[] = [];
      const root = document.documentElement;
      const sample = () => {
        const summaries = document.querySelectorAll(
          '.assistant-dialog-summary[data-prompt-msg-id="prompt"]'
        );
        const summary = summaries[0];
        const text = document.querySelector('[data-msg-id="answer"] .rendered-markdown');
        samples.push({
          owner: summary?.closest('.trailing-assistant-summary-row') ? 'trailing' : 'row',
          // The answer may scroll. Worked must keep its distance from it.
          offset:
            summary && text
              ? summary.getBoundingClientRect().top - text.getBoundingClientRect().bottom
              : NaN,
          count: summaries.length,
        });
        if (samples.filter((frame) => frame.owner === 'row').length < 20)
          requestAnimationFrame(sample);
        else root.dataset.workedSamples = JSON.stringify(samples);
        if (samples.length === 3) root.dataset.workedBaseline = 'true';
      };
      requestAnimationFrame(sample);
    });
    // A typed prompt publishes synchronously, so sample the settled layout before sending.
    await expect(page.locator('html')).toHaveAttribute('data-worked-baseline', 'true');
    if (source === 'follow-up') {
      await action.click();
      await expect(page.locator('.followup-action')).toBeVisible();
    } else {
      await composer.press('Enter');
      await expect(
        page.locator('.user-message-text').getByText('Add focused coverage', { exact: true })
      ).toBeVisible();
    }
    await expect(page.locator('html')).toHaveAttribute('data-worked-samples', /./);
    const samples: { owner: string; offset: number | null; count: number }[] = JSON.parse(
      (await page.locator('html').getAttribute('data-worked-samples'))!
    );
    expect(new Set(samples.map((sample) => sample.owner))).toEqual(new Set(['trailing', 'row']));
    expect(samples.every((sample) => sample.count === 1 && sample.offset !== null)).toBe(true);
    const offsets = samples.map((sample) => sample.offset!);
    expect(Math.max(...offsets) - Math.min(...offsets)).toBeLessThanOrEqual(0.02);
  });
}

for (const width of [480, 1280]) {
  for (const position of ['followed', 'detached', 'near-bottom']) {
    const detached = position !== 'followed';
    test(`follow-ups preserve ${position} geometry at ${width}px and send or dismiss directly`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 850 });
      await installPlaybackCapture(page, {
        session: {
          id: sessionId,
          projectID: 'test',
          directory: '/workspace',
          title: 'Follow-ups fixture',
          version: '1',
          time: { created, updated: created },
        },
        initialMessages: history(),
      });
      await page.goto('/e2e/harness/index.html?scenario=session-playback');
      const composer = page.getByRole('textbox', { name: 'Message composer' }).first();
      await expect(composer).toBeVisible();
      await page.evaluate(() => {
        // SAFETY: These hooks belong only to the fake extension transport and replay fixture.
        const harness = window as {
          __sendToExtension?: (message: WebviewMessage) => void;
        };
        const send = harness.__sendToExtension;
        harness.__sendToExtension = (message) => {
          if (
            message.type === 'api/request' &&
            /\/prompt_async(?:\?|$)/.test(message.payload.path)
          ) {
            document.documentElement.dataset.followupSentBody = JSON.stringify(
              message.payload.body
            );
            // Keep admission slow enough to paint the optimistic-to-canonical handoff.
            window.setTimeout(() => send?.(message), 120);
            return;
          }
          if (
            message.type === 'api/request' &&
            /\/followups\/dismiss(?:\?|$)/.test(message.payload.path)
          ) {
            document.documentElement.dataset.followupDismissed = 'true';
            window.dispatchEvent(
              new MessageEvent('message', {
                data: { type: 'api/response', payload: { id: message.payload.id, data: true } },
              })
            );
            return;
          }
          if (message.type === 'api/request' && /\/followups(?:\?|$)/.test(message.payload.path)) {
            // SAFETY: This intercepted request is emitted only by the typed follow-ups client.
            const allowGenerate = (message.payload.body as { allowGenerate?: boolean })
              .allowGenerate;
            const cached = document.documentElement.dataset.followupCachedSuggestions;
            if (cached && !allowGenerate) {
              window.dispatchEvent(
                new MessageEvent('message', {
                  data: {
                    type: 'api/response',
                    payload: { id: message.payload.id, data: JSON.parse(cached) },
                  },
                })
              );
              return;
            }
            document.documentElement.dataset.followupRequestId = String(message.payload.id);
            document.documentElement.dataset.followupGenerate = String(allowGenerate);
            return;
          }
          send?.(message);
        };
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'server/status',
              payload: { state: 'running', url: 'mock://opencode', apiVersion: 2 },
            },
          })
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'config/update',
              payload: {
                followupModel: 'test/small',
                desktopSessionPaneSide: 'right',
                defaultPermissionMode: 'default',
                chatFontSize: 13,
                chatEditorFontSize: 12,
                chatFontFamily: 'default',
              },
            },
          })
        );
      });
      await expect(page.locator('[data-msg-id="answer"]')).toBeVisible();
      await expect(page.locator('html')).not.toHaveAttribute('data-followup-request-id');
      await composer.fill('Keep this unrelated draft');
      await page.evaluate(() => {
        // SAFETY: Replay status events update only the generated fixture.
        const harness = (
          window as typeof window & { __varroE2E: { replayServerEvent(event: ServerEvent): void } }
        ).__varroE2E;
        harness.replayServerEvent({
          type: 'session.status',
          properties: { sessionID: 'followups-fixture', status: { type: 'busy' } },
        });
      });
      await expect(
        page.locator('[data-msg-id="answer"] .assistant-message-flow-item-final')
      ).toHaveCount(0);
      await page.evaluate(
        (info) => {
          // SAFETY: Settle the observed live turn in the fake backend, without running any model.
          const harness = (
            window as typeof window & {
              __varroE2E: { replayServerEvent(event: ServerEvent): void };
            }
          ).__varroE2E;
          harness.replayServerEvent({ type: 'message.updated', properties: { info } });
          harness.replayServerEvent({
            type: 'session.status',
            properties: { sessionID: 'followups-fixture', status: { type: 'idle' } },
          });
        },
        assistant('answer', 'prompt')
      );
      await expect(page.locator('html')).toHaveAttribute('data-followup-request-id', /\d+/);
      await expect(page.locator('html')).toHaveAttribute('data-followup-generate', 'true');
      const list = page.locator('.interactive-list');
      if (detached) {
        await list.hover();
        await page.mouse.wheel(0, -600);
        await expect(page.getByRole('button', { name: 'Scroll to latest message' })).toBeVisible();
        await page.waitForTimeout(300);
      }
      const before = await list.evaluate((element) => {
        const row = Array.from(element.querySelectorAll<HTMLElement>('[data-msg-id]')).find(
          (candidate) =>
            candidate.getBoundingClientRect().top >= element.getBoundingClientRect().top
        );
        return { id: row?.dataset.msgId, top: row?.getBoundingClientRect().top };
      });
      const arrivalFrames = await page.evaluate(async () => {
        const suggestions = {
          summary:
            'The empty-token parser issue is still unresolved, and focused regression coverage is missing. Investigating the failure and adding a test would address the reported gaps.',
          actions: [
            {
              title: 'Inspect parser failures',
              prompt:
                'Investigate the reported empty-token parser issue without unrelated changes.',
            },
            {
              title: 'Add regression coverage',
              prompt: 'Add focused regression tests for empty tokens.',
            },
            {
              title: 'Explain the blocker',
              prompt: 'Explain the remaining parser blocker without editing.',
            },
          ],
        };
        // Send validation reads the same result without admitting another generation.
        document.documentElement.dataset.followupCachedSuggestions = JSON.stringify(suggestions);
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'api/response',
              payload: {
                id: Number(document.documentElement.dataset.followupRequestId),
                data: suggestions,
              },
            },
          })
        );
        const transcript = document.querySelector<HTMLElement>('.interactive-list');
        if (!transcript) throw new Error('Missing transcript before live follow-up arrival');
        const frames: Array<{ visible: boolean; card: boolean; bottomGap: number }> = [];
        for (let frame = 0; frame < 30; frame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          frames.push({
            visible: getComputedStyle(transcript).visibility !== 'hidden',
            card: !!transcript.querySelector('.followup-suggestions'),
            bottomGap: transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight,
          });
        }
        return frames;
      });
      await writeFile(
        testInfo.outputPath('live-followup-arrival.json'),
        JSON.stringify(arrivalFrames, null, 2)
      );
      expect(arrivalFrames.every((frame) => frame.visible)).toBe(true);
      if (!detached) {
        const arriving = arrivalFrames.filter((frame) => frame.card);
        expect(arriving.some((frame) => frame.bottomGap > 2)).toBe(true);
        expect(
          arriving.some(
            (frame, index) => index > 0 && frame.bottomGap < arriving[index - 1]!.bottomGap - 1
          )
        ).toBe(true);
      }
      const suggestions = page.getByRole('group', { name: 'Suggested next actions' });
      await expect(suggestions).toBeVisible();
      await expect(suggestions.locator('.followup-suggestions-actions button')).toHaveCount(3);
      await expect(suggestions.locator('.followup-suggestions-summary')).toContainText(
        'The empty-token parser issue is still unresolved'
      );
      const close = suggestions.getByRole('button', { name: 'Dismiss follow-ups' });
      await expect(close.locator('.ui-icon')).toHaveCount(1);
      await expect(close).toHaveText('');
      const closeOffsets = await suggestions.evaluate((card) => {
        const cardBox = card.getBoundingClientRect();
        const closeBox = card.querySelector('.followup-dismiss')!.getBoundingClientRect();
        return { top: closeBox.y - cardBox.y, right: cardBox.right - closeBox.right };
      });
      expect(Math.abs(closeOffsets.top - 5)).toBeLessThanOrEqual(1);
      expect(Math.abs(closeOffsets.right - 5)).toBeLessThanOrEqual(1);
      const firstAction = suggestions.getByRole('button', {
        name: 'Inspect parser failures',
        exact: true,
      });
      await expect(firstAction).not.toHaveAttribute('title');
      await expect(composer).toHaveText('Keep this unrelated draft');
      if (detached && before.id) {
        const after = await list
          .locator(`[data-msg-id="${before.id}"]`)
          .evaluate((element) => element.getBoundingClientRect().top);
        expect(Math.abs(after - before.top!)).toBeLessThanOrEqual(1);
      } else {
        await expect
          .poll(() =>
            list.evaluate(
              (element) => element.scrollHeight - element.scrollTop - element.clientHeight
            )
          )
          .toBeLessThanOrEqual(1);
      }
      await firstAction.hover();
      await expect(page.getByRole('tooltip')).toContainText(
        'Investigate the reported empty-token parser issue'
      );
      await composer.hover();
      await expect(page.getByRole('tooltip')).not.toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('followup-summary.png') });
      if (position === 'followed') {
        for (const [index, title] of [
          'Inspect parser failures',
          'Add regression coverage',
        ].entries()) {
          await suggestions
            .getByRole('button', { name: title, exact: true })
            .click({ button: 'right' });
          const menu = page.getByRole('menu', { name: 'Follow-up actions' });
          await expect(menu.getByRole('menuitem', { name: 'Copy description' })).toBeVisible();
          await expect(menu.getByRole('menuitem', { name: 'Copy description' })).toBeFocused();
          const bounds = await menu.boundingBox();
          expect(bounds).not.toBeNull();
          expect(bounds!.x).toBeGreaterThanOrEqual(8);
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width - 8);
          expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(850 - 8);
          const queueAction = menu.getByRole('menuitem', {
            name: 'Add to queue (paused)',
            exact: true,
          });
          const queueBounds = await queueAction.boundingBox();
          expect(queueBounds).not.toBeNull();
          await page.mouse.move(
            queueBounds!.x + queueBounds!.width / 2,
            queueBounds!.y + queueBounds!.height / 2
          );
          await page.mouse.down();
          await expect(menu).toBeVisible();
          await expect(queueAction).toBeFocused();
          await expect(page.locator('html')).not.toHaveAttribute('data-followup-sent-body');
          await page.mouse.up();
          await expect(menu).toHaveCount(0);
          const queue = page.getByRole('list', { name: 'Queued messages', exact: true });
          await expect(queue.locator('.chat-queue-item.is-paused')).toHaveCount(index + 1);
          await expect(
            queue.getByRole('button', { name: 'Play queued message', exact: true })
          ).toHaveCount(index + 1);
          await expect(suggestions).toBeVisible();
          await expect(composer).toHaveText('Keep this unrelated draft');
          await expect(page.locator('html')).not.toHaveAttribute('data-followup-sent-body');
          await expect(page.locator('html')).not.toHaveAttribute('data-followup-dismissed');
        }
        await page.screenshot({ path: testInfo.outputPath('followup-paused-queue.png') });
      }
      if (position === 'near-bottom') {
        await list.hover();
        await page.mouse.wheel(0, 1600);
        await expect
          .poll(() =>
            list.evaluate(
              (element) => element.scrollHeight - element.clientHeight - element.scrollTop
            )
          )
          .toBeLessThanOrEqual(1);
        await page.waitForTimeout(250);
        await list.hover({ position: { x: 16, y: 60 } });
        await page.mouse.wheel(0, -32);
        await expect
          .poll(() =>
            list.evaluate(
              (element) => element.scrollHeight - element.clientHeight - element.scrollTop
            )
          )
          .toBeGreaterThan(16);
        const marker = page.getByText('The empty-token parser issue remains unresolved.', {
          exact: true,
        });
        await expect(marker).toBeVisible();
        const beforeTop = await marker.evaluate((element) => element.getBoundingClientRect().top);
        const closeBox = await close.boundingBox();
        expect(closeBox).not.toBeNull();
        // Locator clicks may scroll a detached transcript before pointer input. Exercise the
        // already-painted close control without Playwright changing the reading position.
        await page.mouse.click(
          closeBox!.x + closeBox!.width / 2,
          closeBox!.y + closeBox!.height / 2
        );
        await expect(suggestions).not.toBeVisible();
        const tops = await marker.evaluate(
          (element) =>
            new Promise<number[]>((resolve) => {
              const values: number[] = [];
              const sample = () => {
                values.push(element.getBoundingClientRect().top);
                if (values.length === 20) resolve(values);
                else requestAnimationFrame(sample);
              };
              requestAnimationFrame(sample);
            })
        );
        await writeFile(
          testInfo.outputPath('near-bottom-dismissal.json'),
          JSON.stringify({ beforeTop, tops }, null, 2)
        );
        expect(Math.max(...tops.map((top) => Math.abs(top - beforeTop)))).toBeLessThanOrEqual(1);
        await list.hover({ position: { x: 16, y: 60 } });
        await page.mouse.wheel(0, -96);
        await expect
          .poll(() => marker.evaluate((element) => element.getBoundingClientRect().top))
          .toBeGreaterThan(beforeTop + 80);
        const detachedTop = await marker.evaluate((element) => element.getBoundingClientRect().top);
        await page.waitForTimeout(250);
        expect(
          Math.abs(
            (await marker.evaluate((element) => element.getBoundingClientRect().top)) - detachedTop
          )
        ).toBeLessThanOrEqual(1);
        return;
      }
      await page.evaluate(() => {
        const frames: Array<{ card: boolean; action: number; rawPrompt: boolean }> = [];
        const nodes = new Map<Element, number>();
        const start = performance.now();
        const sample = () => {
          const action = document.querySelector('.followup-action');
          if (action && !nodes.has(action)) nodes.set(action, nodes.size + 1);
          frames.push({
            card: !!document.querySelector('.followup-suggestions'),
            action: action ? nodes.get(action)! : 0,
            rawPrompt: Array.from(document.querySelectorAll('.user-message-text')).some((element) =>
              element.textContent?.includes('Investigate the reported empty-token parser issue')
            ),
          });
          if (performance.now() - start < 650) requestAnimationFrame(sample);
          else document.documentElement.dataset.followupSendFrames = JSON.stringify(frames);
        };
        requestAnimationFrame(sample);
      });
      await page.getByRole('button', { name: 'Inspect parser failures', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.locator('html')).toHaveAttribute(
        'data-followup-sent-body',
        /Investigate the reported empty-token parser issue without unrelated changes\./
      );
      await expect(composer).toHaveText('Keep this unrelated draft');
      await expect(suggestions).not.toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-followup-dismissed', 'true');
      const action = page.locator('.followup-action');
      await expect(action).toBeVisible();
      await expect(action).toHaveText('Inspect parser failures');
      await expect(action).toHaveClass(/user-message-card-wrapperless/);
      await expect(action).not.toHaveClass(/user-message-card-editable/);
      await expect(action).toHaveCSS('border-top-width', '0px');
      await expect(action.locator('.user-message-text-scroll, .prompt-number-badge')).toHaveCount(
        0
      );
      await page.screenshot({ path: testInfo.outputPath('followup-action.png') });
      await expect(page.locator('html')).toHaveAttribute('data-followup-send-frames', /./);
      const frames: Array<{ card: boolean; action: number; rawPrompt: boolean }> = JSON.parse(
        (await page.locator('html').getAttribute('data-followup-send-frames'))!
      );
      await testInfo.attach('followup-send-frames', {
        body: JSON.stringify(frames),
        contentType: 'application/json',
      });
      await writeFile(
        testInfo.outputPath('followup-send-frames.json'),
        JSON.stringify(frames, null, 2)
      );
      expect(frames.some((frame) => frame.action > 0 && frame.card)).toBe(false);
      expect(frames.some((frame) => frame.rawPrompt)).toBe(false);
      const firstActionFrame = frames.findIndex((frame) => frame.action > 0);
      expect(firstActionFrame).toBeGreaterThanOrEqual(0);
      expect(new Set(frames.slice(firstActionFrame).map((frame) => frame.action)).size).toBe(1);
      const toggle = action.getByRole('button', { name: 'Inspect parser failures' });
      await toggle.click();
      await expect(action.locator('.followup-action-prompt')).toHaveText(
        'Investigate the reported empty-token parser issue without unrelated changes.'
      );
      await expect(composer).toHaveText('Keep this unrelated draft');
      await toggle.click();
      await expect(action).toHaveText('Inspect parser failures');
    });
  }
}
