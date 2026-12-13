import { expect, test } from '@playwright/test';
import type { MessageEntry } from '../../src/webview/types';
import { getListDistanceFromBottom, postWebviewMessage, waitForAnimationFrames } from './helpers';
import { appendStreamingDelta } from './scroll-helpers';

for (const action of ['Submit', 'Skip', 'reply while reading'] as const) {
  test(`keeps the preceding answer in place through question ${action}`, async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 740 });
    await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
    const list = page.locator('.interactive-list');
    const prompt = list.locator('.question-prompt');
    const marker = list.locator('[data-msg-id="question-history-response"] li').last();
    await expect(prompt).toBeInViewport();
    const sessionID = 'session-linked-question';
    const { info, parts } = await page.evaluate((id) => {
      // SAFETY: The loaded E2E harness exposes the current session's typed messages.
      const host = window as typeof window & {
        __varroE2E: { getSessionMessages(sessionId: string): MessageEntry[] };
      };
      return host.__varroE2E.getSessionMessages(id).at(-1)!;
    }, sessionID);
    const tool = parts[0];
    if (info.role !== 'assistant' || tool?.type !== 'tool') throw new Error('Missing survey tool');
    await postWebviewMessage(page, {
      type: 'server/event',
      payload: {
        type: 'message.updated',
        properties: { info: { ...info, finish: undefined, time: { created: info.time.created } } },
      },
    });
    await waitForAnimationFrames(page, 32);
    if (action === 'reply while reading') {
      await marker.hover();
      await page.mouse.wheel(0, -96);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(64);
      await waitForAnimationFrames(page, 8);
    }
    await expect(marker).toBeInViewport();
    const samples = await marker.evaluateHandle((element) => {
      const state = { active: true, tops: [element.getBoundingClientRect().top] };
      function sample() {
        state.tops.push(element.getBoundingClientRect().top);
        if (state.active) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
      return state;
    });
    if (action === 'reply while reading') {
      await postWebviewMessage(page, {
        type: 'server/event',
        payload: {
          type: 'question.replied',
          properties: { sessionID, requestID: 'linked-tool-question-1', answers: [['Staging']] },
        },
      });
    } else {
      if (action === 'Submit') await page.getByRole('radio', { name: /Staging/ }).click();
      await prompt.getByRole('button', { name: action }).click();
    }
    await expect(prompt).toHaveCount(0);
    await waitForAnimationFrames(page, 12);
    const time = { start: info.time.created, end: Date.now() };
    await postWebviewMessage(page, {
      type: 'server/event',
      payload: {
        type: 'message.part.updated',
        properties: {
          part: {
            ...tool,
            state:
              action === 'Skip'
                ? { ...tool.state, status: 'error', error: 'Question skipped', time }
                : { ...tool.state, status: 'completed', output: 'Staging', time },
          },
        },
      },
    });
    await waitForAnimationFrames(page, 12);
    await postWebviewMessage(page, {
      type: 'server/event',
      payload: {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'after-question',
            messageID: info.id,
            sessionID,
            type: 'text',
            text: 'Continuing after the question.',
          },
        },
      },
    });
    await expect(list.getByText('Continuing after the question.')).toBeVisible();
    const target = { sessionID, messageID: info.id, partID: 'after-question' };
    for (const delta of ['\n\nThe next paragraph', ' arrives in pieces.', '\n\nOne more line.']) {
      await appendStreamingDelta(page, target, delta);
      await waitForAnimationFrames(page, 5);
    }
    const lastLine = list.getByText('One more line.');
    await expect(lastLine).toBeInViewport();
    const remaining = await lastLine.evaluate((element) => {
      const viewport = element.closest('.interactive-list')!;
      return viewport.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom;
    });
    expect(remaining).toBeGreaterThan(40);
    await postWebviewMessage(page, {
      type: 'server/event',
      payload: {
        type: 'message.updated',
        properties: { info: { ...info, time: { ...info.time, completed: Date.now() } } },
      },
    });
    await waitForAnimationFrames(page, 45);
    const tops = await samples.evaluate((state) => {
      state.active = false;
      return state.tops;
    });
    expect(Math.max(...tops) - Math.min(...tops), JSON.stringify(tops)).toBeLessThan(0.5);
  });
}

test('reduced motion hides hydrating history without a visibility transition', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await waitForAnimationFrames(page, 30);
  const hydration = await list.evaluate((element) => {
    element.classList.add('is-session-hydrating');
    return {
      visibility: getComputedStyle(element).visibility,
      transitions: element.getAnimations().length,
    };
  });
  expect(hydration.visibility).toBe('hidden');
  expect(hydration.transitions).toBe(0);
});

test('reduced motion applies row-height corrections in the same layout', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
  const row = page.locator('[data-msg-id="question-history-response"]');
  await expect(row).toBeVisible();
  await waitForAnimationFrames(page, 30);
  const geometry = await row.evaluate((element) => {
    const before = element.getBoundingClientRect().height;
    const correction =
      Number.parseFloat(
        getComputedStyle(element).getPropertyValue('--interactive-item-block-correction')
      ) || 0;
    element.style.setProperty('--interactive-item-block-correction', `${correction + 8}px`);
    return { before, after: element.getBoundingClientRect().height };
  });
  expect(geometry.after - geometry.before).toBe(8);
});

for (const fontSize of [13, 13.5, 14]) {
  test(`opened question history remains stable at ${fontSize}px with reduced motion`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 500, height: 1182 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await page.addStyleTag({ content: `:root { --varro-chat-font-size: ${fontSize}px; }` });
    await waitForAnimationFrames(page, 30);
    const samples = await list.evaluate(async (element) => {
      const rows = () => [...element.querySelectorAll<HTMLElement>('[data-msg-id]')];
      const result = [];
      for (let frame = 0; frame < 120; frame++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        result.push({
          scrollTop: element.scrollTop,
          height: element.scrollHeight,
          rows: rows().map((row) => ({
            id: row.dataset.msgId,
            height: row.getBoundingClientRect().height,
            top: row.getBoundingClientRect().top,
            correction: row.style.getPropertyValue('--interactive-item-block-correction'),
          })),
        });
      }
      return result;
    });
    await test.info().attach('stationary-frames', {
      body: JSON.stringify(samples),
      contentType: 'application/json',
    });
    expect(new Set(samples.map((sample) => sample.height)).size).toBe(1);
    expect(new Set(samples.map((sample) => sample.scrollTop)).size).toBe(1);
    const responses = samples.map((sample) =>
      sample.rows.find((row) => row.id === 'question-history-response')
    );
    expect(responses.every((row) => row !== undefined && row.height > 0)).toBe(true);
    const responseHeights = responses.map((row) => row!.height);
    expect(new Set(responseHeights).size).toBe(1);
    expect(new Set(responses.map((row) => row!.top)).size).toBe(1);
    await expect(page.getByRole('status', { name: 'Loading messages', exact: true })).toHaveCount(
      0
    );
    await expect(list).toContainText('Two facts shape the resume:');
    await expect(list.locator('.question-prompt')).toBeVisible();
  });
}
