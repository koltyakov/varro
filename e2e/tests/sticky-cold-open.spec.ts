import { expect, test } from '@playwright/test';
import type { MessageEntry } from '../../src/webview/types';
import { installPlaybackCapture, waitForAnimationFrames } from './helpers';

const sessionId = 'sticky-cold-open';
const created = 1_780_000_000_000;
const originalPrompt = 'Review the test results and fix verified issues.';

function history(compactTurn = false): MessageEntry[] {
  let parentID = 'prompt-0';
  return Array.from({ length: 451 }, (_, index): MessageEntry => {
    const id = `message-${index}`;
    const time = created + index * 10;
    if (index === 0 || (!compactTurn && (index === 193 || index === 255))) {
      parentID = id;
      return {
        info: {
          id,
          sessionID: sessionId,
          role: 'user',
          agent: 'build',
          model: { providerID: 'test', modelID: 'test' },
          time: { created: time },
          followupTitle:
            index === 0
              ? undefined
              : index === 193
                ? 'Investigate the stall'
                : 'Optimize cold load',
        },
        parts: [
          {
            id: `text-${id}`,
            messageID: id,
            sessionID: sessionId,
            type: 'text',
            text: index === 0 ? originalPrompt : `Follow-up instruction ${index}`,
          },
        ],
      };
    }
    return {
      info: {
        id,
        parentID,
        sessionID: sessionId,
        role: 'assistant',
        mode: 'build',
        agent: 'build',
        providerID: 'test',
        modelID: 'test',
        time: { created: time, completed: time + 1 },
        finish:
          !compactTurn && (index === 192 || index === 254 || index === 450) ? 'stop' : 'tool-calls',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts:
        compactTurn && index > 50 && index !== 450 && index !== 190
          ? [
              {
                type: 'tool',
                id: `read-${id}`,
                callID: `call-${id}`,
                messageID: id,
                sessionID: sessionId,
                tool: 'read',
                state: {
                  status: 'completed',
                  input: { filePath: `/workspace/file-${index}` },
                  output: 'OK',
                  title: 'Read file',
                  metadata: {},
                  time: { start: time, end: time + 1 },
                },
              },
            ]
          : [
              {
                id: `text-${id}`,
                messageID: id,
                sessionID: sessionId,
                type: 'text',
                text: `Completed verification step ${index}. The result remains visible in this long response.`,
              },
            ],
    };
  });
}

test('opens a compact active turn at the latest reply without replaying older pages', async ({
  page,
}) => {
  await page.setViewportSize({ width: 496, height: 900 });
  await installPlaybackCapture(page, {
    session: {
      id: sessionId,
      projectID: 'test',
      directory: '/workspace',
      title: 'Active turn',
      version: '1',
      time: { created, updated: created },
    },
    status: { type: 'busy' },
    initialMessages: history(true),
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback&windowed=1&deferHistory=1');
  const list = page.locator('.interactive-list');
  await expect(list.locator('.message-history-banner')).toHaveClass(/is-loading/);
  await waitForAnimationFrames(page, 4);
  await expect(list).toHaveClass(/is-session-hydrating/);
  const frames = await list.evaluate(async (element) => {
    // SAFETY: The session-playback harness holds each older page until this test releases it.
    const harness = (
      window as typeof window & {
        __varroE2E: { releaseNextHistoryRequest(): boolean };
      }
    ).__varroE2E;
    // The newest two 200-message pages each collapse to just one reply and read summaries.
    if (!harness.releaseNextHistoryRequest()) throw new Error('Missing initial history page');
    let releasedLastPage = false;
    const samples: { gap: number; bottom: number; range: number }[] = [];
    for (let i = 0; i < 90 && samples.length < 40; i++) {
      await new Promise(requestAnimationFrame);
      if (i >= 8 && !releasedLastPage) releasedLastPage = harness.releaseNextHistoryRequest();
      if (element.classList.contains('is-session-hydrating')) continue;
      if (!releasedLastPage) throw new Error('Revealed an intermediate history page');
      const range = element.scrollHeight - element.clientHeight;
      const reply = element.querySelector('[data-msg-id="message-450"]');
      if (!reply) throw new Error('Latest reply missing on reveal');
      samples.push({
        gap: range - element.scrollTop,
        bottom: element.getBoundingClientRect().bottom - reply.getBoundingClientRect().bottom,
        range,
      });
    }
    return samples;
  });
  expect(frames).toHaveLength(40);
  expect(frames[0]!.range).toBeGreaterThan(0);
  expect(Math.max(...frames.map((frame) => frame.gap))).toBeLessThanOrEqual(1);
  const bottoms = frames.map((frame) => frame.bottom);
  expect(Math.min(...bottoms)).toBeGreaterThanOrEqual(0);
  expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(1);
});

for (const width of [480, 1280]) {
  test(`cold open finds the sticky prompt across follow-up pages without scrolling at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    await installPlaybackCapture(page, {
      session: {
        id: sessionId,
        projectID: 'test',
        directory: '/workspace',
        title: 'Cold-open sticky prompt',
        version: '1',
        time: { created, updated: created },
      },
      initialMessages: history(),
    });
    await page.goto('/e2e/harness/index.html?scenario=session-playback&windowed=1');
    await expect(page.locator('[data-msg-id="message-450"]')).toBeVisible();
    const sticky = page.locator('[data-sticky-msg-id="message-0"]');
    await expect(sticky).toBeVisible();
    await expect(sticky).toContainText(originalPrompt);
    await expect(page.locator('[data-msg-id="message-0"]')).toHaveCount(0);
    await expect(page.locator('.message-history-banner')).toBeVisible();

    const messageRequests = await page.evaluate((id) => {
      // SAFETY: The isolated harness exposes its request log for pagination assertions.
      const harness = (
        window as typeof window & {
          __varroE2E: { requests: Array<{ method: string; path: string }> };
        }
      ).__varroE2E;
      return harness.requests.filter((request) => {
        const url = new URL(request.path, 'http://localhost');
        return request.method === 'GET' && url.pathname === `/session/${id}/message`;
      });
    }, sessionId);
    expect(messageRequests).toHaveLength(3);
    expect(messageRequests.filter((request) => request.path.includes('before='))).toHaveLength(2);
  });
}

test.describe('a finger that is already down', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('scrolls a running chat that opens under it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installPlaybackCapture(page, {
      session: {
        id: sessionId,
        projectID: 'test',
        directory: '/workspace',
        title: 'Active turn',
        version: '1',
        time: { created, updated: created },
      },
      status: { type: 'busy' },
      initialMessages: history(true),
    });
    await page.goto('/e2e/harness/index.html?scenario=session-playback&windowed=1&deferHistory=1');
    const list = page.locator('.interactive-list');
    await expect(list.locator('.message-history-banner')).toHaveClass(/is-loading/);
    await waitForAnimationFrames(page, 4);
    await expect(list).toHaveClass(/is-session-hydrating/);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove', y: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x: 185, y }] });
    await touch('touchStart', 200);
    const release = () =>
      page.evaluate(() =>
        // SAFETY: The session-playback harness holds each older page until this test releases it.
        (
          window as typeof window & { __varroE2E: { releaseNextHistoryRequest(): boolean } }
        ).__varroE2E.releaseNextHistoryRequest()
      );
    await expect
      .poll(async () => {
        await release();
        return list.evaluate((element) => element.classList.contains('is-session-hydrating'));
      })
      .toBe(false);
    const gaps: number[] = [];
    for (let step = 1; step <= 12; step++) {
      await touch('touchMove', 200 + step * 20);
      await waitForAnimationFrames(page, 3);
      gaps.push(
        await list.evaluate(
          (element) => element.scrollHeight - element.clientHeight - element.scrollTop
        )
      );
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitForAnimationFrames(page, 30);
    const left = await list.evaluate(
      (element) => element.scrollHeight - element.clientHeight - element.scrollTop
    );
    expect(left, JSON.stringify(gaps)).toBeGreaterThan(150);
    await cdp.detach();
  });
});
