import { expect, test } from '@playwright/test';
import type { MessageEntry } from '../../src/webview/types';
import { installPlaybackCapture, postWebviewMessage } from './helpers';

const sessionId = 'notification-open';
const created = 1_780_000_000_000;
const lastMessageId = 'message-119';

function history(): MessageEntry[] {
  return Array.from({ length: 120 }, (_, index): MessageEntry => {
    const id = `message-${index}`;
    const time = created + index * 10;
    const part = (text: string) => ({
      id: `text-${id}`,
      messageID: id,
      sessionID: sessionId,
      type: 'text' as const,
      text,
    });
    if (index % 2 === 0) {
      return {
        info: {
          id,
          sessionID: sessionId,
          role: 'user',
          agent: 'build',
          model: { providerID: 'test', modelID: 'test' },
          time: { created: time },
        },
        parts: [part(`Prompt ${index}`)],
      };
    }
    return {
      info: {
        id,
        parentID: `message-${index - 1}`,
        sessionID: sessionId,
        role: 'assistant',
        mode: 'build',
        agent: 'build',
        providerID: 'test',
        modelID: 'test',
        time: { created: time, completed: time + 1 },
        finish: 'stop',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [part(`Response ${index}.\n\n${'A longer response paragraph. '.repeat(24)}`)],
    };
  });
}

test('opening the active chat from a notification lands at its bottom without scrolling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 480, height: 850 });
  await installPlaybackCapture(page, {
    session: {
      id: sessionId,
      projectID: 'test',
      directory: '/workspace',
      title: 'Notification open',
      version: '1',
      time: { created, updated: created },
    },
    initialMessages: history(),
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback&windowed=1');
  await expect(page.locator(`[data-msg-id="${lastMessageId}"]`)).toBeVisible();
  const list = page.locator('.interactive-list');
  // Read older output so the reopened chat must move to its latest content.
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop = Math.max(0, element.scrollTop - 3000);
    element.dispatchEvent(new Event('scroll'));
  });
  await expect(page.locator(`[data-msg-id="${lastMessageId}"]`)).toHaveCount(0);
  const messageRequests = () =>
    page.evaluate((id) => {
      // SAFETY: The isolated harness exposes its request log for transcript reload assertions.
      const harness = (
        window as typeof window & {
          __varroE2E: { requests: Array<{ method: string; path: string }> };
        }
      ).__varroE2E;
      return harness.requests.filter(
        (request) =>
          request.method === 'GET' &&
          new URL(request.path, 'http://localhost').pathname === `/session/${id}/message`
      ).length;
    }, sessionId);
  const requestsBefore = await messageRequests();

  const distances = list.evaluate(
    (element) =>
      new Promise<number[]>((resolve) => {
        const samples: number[] = [];
        const sample = () => {
          samples.push(element.scrollHeight - element.clientHeight - element.scrollTop);
          if (samples.length < 40) requestAnimationFrame(sample);
          else resolve(samples);
        };
        requestAnimationFrame(sample);
      })
  );
  await postWebviewMessage(page, { type: 'command/open-session', payload: { sessionId } });
  const samples = await distances;

  // The first frame after the request may precede delivery; every painted frame after the jump
  // is at the bottom, with no eased approach.
  const landed = samples.findIndex((distance) => distance <= 1);
  expect(landed, samples.join(', ')).toBeGreaterThanOrEqual(0);
  expect(landed, samples.join(', ')).toBeLessThanOrEqual(2);
  expect(
    samples.slice(landed).every((distance) => distance <= 1),
    samples.join(', ')
  ).toBe(true);
  await expect(page.locator(`[data-msg-id="${lastMessageId}"]`)).toBeVisible();
  expect(await messageRequests()).toBe(requestsBefore);
});
