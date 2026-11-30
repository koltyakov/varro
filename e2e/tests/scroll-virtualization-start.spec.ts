import { expect, test } from '@playwright/test';
import type { AssistantMessage, MessageEntry } from '../../src/webview/types';
import type { ServerEvent } from '../../src/shared/protocol';
import {
  getListDistanceFromBottom,
  installPlaybackCapture,
  waitForAnimationFrames,
} from './helpers';

const sessionID = 'threshold-stream';
const created = 1_780_000_000_000;
const model = { providerID: 'test', modelID: 'test' };
const reply: AssistantMessage = {
  ...model,
  role: 'assistant',
  sessionID,
  id: 'reply',
  parentID: 'prompt-24',
  agent: 'build',
  mode: 'build',
  time: { created: created + 49 },
  path: { cwd: '/workspace', root: '/workspace' },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};

function history(): MessageEntry[] {
  const messages: MessageEntry[] = [];
  for (let turn = 0; turn <= 24; turn++) {
    const id = `prompt-${turn}`;
    const time = created + 2 * turn;
    messages.push({
      info: { id, sessionID, role: 'user', agent: 'build', model, time: { created: time } },
      parts: [
        { id: `text-${id}`, sessionID, messageID: id, type: 'text', text: `Prompt ${turn}.` },
      ],
    });
    if (turn === 24) break;
    const messageID = `answer-${turn}`;
    messages.push({
      info: {
        ...reply,
        id: messageID,
        parentID: id,
        time: { created: time + 1, completed: time + 1 },
        finish: 'stop',
      },
      parts: [
        {
          id: `text-${messageID}`,
          sessionID,
          messageID,
          type: 'text',
          text: Array.from(
            { length: 18 },
            (_, i) => `Paragraph ${i} of response ${turn}. This is an ordinary line of chat text.`
          ).join('\n\n'),
        },
      ],
    });
  }
  return messages;
}

for (const width of [315, 486]) {
  test(`keeps the visible prompt when streaming message 50 at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: 486, height: 900 });
    await installPlaybackCapture(page, {
      session: {
        id: sessionID,
        projectID: 'test',
        directory: '/workspace',
        title: 'Threshold',
        version: '1',
        time: { created, updated: created },
      },
      initialMessages: history(),
    });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const list = page.locator('.interactive-list');
    const track = list.locator('.interactive-list-track');
    await expect(list.locator('[data-msg-id]')).toHaveCount(49);
    await expect(list).not.toHaveClass(/is-session-hydrating/);
    if (width !== 486) {
      const firstAnswer = list.locator('[data-msg-id="answer-0"]');
      const before = await firstAnswer.evaluate((row) => row.clientHeight);
      await page.setViewportSize({ width, height: 900 });
      await expect
        .poll(() => firstAnswer.evaluate((row) => row.clientHeight))
        .toBeGreaterThan(before);
    }
    await expect(track).not.toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await waitForAnimationFrames(page, 16);

    const result = await list.evaluate(async (element, info) => {
      // SAFETY: The session-playback fixture installs this transport in its isolated webview.
      const { replayServerEvent } = (
        window as typeof window & { __varroE2E: { replayServerEvent(event: ServerEvent): void } }
      ).__varroE2E;
      const nextFrame = () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const promptTop = () =>
        element
          .querySelector('[data-msg-id="prompt-24"] .user-message-card')
          ?.getBoundingClientRect().top;
      const reserve = () =>
        element.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect().height ?? 0;
      replayServerEvent({
        type: 'session.status',
        properties: { sessionID: info.sessionID, status: { type: 'busy' } },
      });
      for (let i = 0; i < 25; i++) await nextFrame();
      const top = promptTop();
      const viewport = element.getBoundingClientRect();
      if (top === undefined || top < viewport.top || top >= viewport.bottom)
        throw new Error('Latest prompt is not in view before the append');
      const historyHeight = element.scrollTop + top - viewport.top;

      replayServerEvent({ type: 'message.updated', properties: { info } });
      let maxDrift = 0;
      let maxReserve = 0;
      for (let frame = 0; frame < 90; frame++) {
        await nextFrame();
        if (frame < 20) maxDrift = Math.max(maxDrift, Math.abs((promptTop() ?? -Infinity) - top));
        if (frame === 20)
          replayServerEvent({
            type: 'message.part.updated',
            properties: {
              part: {
                id: 'stream-text',
                messageID: info.id,
                sessionID: info.sessionID,
                type: 'text',
                text: 'Reply marker.',
              },
            },
          });
        if (frame === 40)
          replayServerEvent({
            type: 'message.part.delta',
            properties: {
              sessionID: info.sessionID,
              messageID: info.id,
              partID: 'stream-text',
              field: 'text',
              delta: ' Still streaming.',
            },
          });
        maxReserve = Math.max(maxReserve, reserve());
      }
      const answer = element.querySelector('[data-msg-id="reply"] .rendered-markdown');
      const bounds = answer?.getBoundingClientRect();
      return {
        historyHeightChange:
          element.scrollTop + (promptTop() ?? Infinity) - viewport.top - historyHeight,
        maxDrift,
        maxReserve,
        text: answer?.textContent,
        replyVisible:
          !!bounds &&
          bounds.height > 0 &&
          bounds.top >= viewport.top &&
          bounds.bottom <= viewport.bottom,
      };
    }, reply);

    await expect(track).toHaveClass(/virtualized/);
    expect(result.text).toContain('Still streaming.');
    expect(result.maxReserve).toBeLessThanOrEqual(1);
    expect(result.maxDrift).toBeLessThanOrEqual(2);
    expect(result.replyVisible).toBe(true);
    // The virtual prefix can round each of the 48 preceding row heights by less than one pixel.
    expect(Math.abs(result.historyHeightChange)).toBeLessThanOrEqual(48);
  });
}
