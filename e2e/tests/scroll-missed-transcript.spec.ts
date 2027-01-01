import { expect, test, type Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry, Part, SessionStatus } from '../../src/webview/types';
import { getListDistanceFromBottom, waitForAnimationFrames } from './helpers';

const SESSION = 'session-rapid-streaming-jitter';
const MESSAGE = 'message-rapid-assistant-streaming';
const TEXT = `${MESSAGE}-text-1`;
const paragraphs = (label: string, count: number) =>
  Array.from(
    { length: count },
    (_, index) =>
      `${label} ${index + 1}. ${'The reply kept growing while nobody was looking at it. '.repeat(3)}`
  ).join('\n\n');

type Harness = {
  transcriptReplyGate?: Promise<void>;
  updateMessagePart(part: Part): void;
  updateMessageInfo(info: MessageEntry['info']): void;
  updateSessionStatus(sessionId: string, status: SessionStatus): void;
  getSessionMessages(sessionId: string): MessageEntry[];
  replayServerEvent(event: ServerEvent): void;
};
type Frame = { top: number; gap: number; missed: boolean };

declare global {
  interface Window {
    missedTranscript: {
      harness: Harness;
      setHidden(hidden: boolean): void;
      /** Holds transcript replies until the returned callback delivers or loses them. */
      hold(): { deliver(): void; lose(): void };
    };
  }
}

async function open(page: Page) {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await expect(page.locator(`[data-msg-id="${MESSAGE}"] .rendered-markdown`)).toHaveText(
    'Starting...'
  );
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
  await waitForAnimationFrames(page, 20);
  await page.evaluate(() => {
    // SAFETY: This isolated fixture exposes its typed event transport.
    const harness = (window as typeof window & { __varroE2E: Harness }).__varroE2E;
    window.missedTranscript = {
      harness,
      setHidden(hidden) {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: hidden ? 'hidden' : 'visible',
        });
        document.dispatchEvent(new Event('visibilitychange'));
      },
      hold() {
        let settle: (lost: boolean) => void = () => {};
        const gate = new Promise<void>((resolve, reject) => {
          settle = (lost) => {
            harness.transcriptReplyGate = undefined;
            if (lost) reject(new Error('Connection lost'));
            else resolve();
          };
        });
        gate.catch(() => {});
        harness.transcriptReplyGate = gate;
        return { deliver: () => settle(false), lose: () => settle(true) };
      },
    };
  });
}

for (const connection of ['kept', 'restored'] as const) {
  for (const running of [true, false]) {
    for (const detached of [false, true]) {
      test(`shows a reply that arrives after the view returns without scrolling through it, connection=${connection}, running=${running}, detached=${detached}`, async ({
        page,
      }) => {
        await open(page);
        if (detached) {
          await page.locator('.interactive-list').hover();
          await page.mouse.wheel(0, -500);
          await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(100);
          await waitForAnimationFrames(page, 20);
        }
        const { frames, partialWrites: incompleteReplyTargets } = await page.evaluate(
          async ({ sessionID, messageID, partID, reconnects, finishes, text }) => {
            const { harness, setHidden, hold } = window.missedTranscript;
            const samples: Frame[] = [];
            const list = document.querySelector<HTMLElement>('.interactive-list')!;
            const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
            setHidden(true);
            await wait(100);
            // The server moves on, but none of its events reach the hidden view.
            harness.updateMessagePart({ id: partID, sessionID, messageID, type: 'text', text });
            harness.updateMessagePart({
              id: 'missed-tool',
              callID: 'missed-tool-call',
              sessionID,
              messageID,
              type: 'tool',
              tool: 'grep',
              state: {
                status: 'completed',
                input: { pattern: 'missed' },
                output: 'Found matches',
                title: 'missed',
                metadata: {},
                time: { start: Date.now() - 900, end: Date.now() - 100 },
              },
            });
            harness.updateMessagePart({
              id: 'missed-ending',
              sessionID,
              messageID,
              type: 'text',
              text: `The missed ending. ${text}`,
            });
            if (finishes) {
              const { info } = harness
                .getSessionMessages(sessionID)
                .find((entry) => entry.info.id === messageID)!;
              if (info.role === 'assistant') {
                harness.updateMessageInfo({
                  ...info,
                  time: { ...info.time, completed: Date.now() },
                  finish: 'stop',
                });
              }
              harness.updateSessionStatus(sessionID, { type: 'idle' });
            }

            let sampling = true;
            const record = () => {
              samples.push({
                top: list.scrollTop,
                gap: list.scrollHeight - list.clientHeight - list.scrollTop,
                missed: !!list.textContent?.includes('The missed ending.'),
              });
              if (sampling) sample();
            };
            // A task after the frame sees what that frame painted.
            const sample = () => requestAnimationFrame(() => setTimeout(record, 0));
            let reply = hold();
            setHidden(false);
            sample();
            await wait(400);
            if (reconnects) {
              reply.lose();
              await wait(200);
              reply = hold();
              harness.replayServerEvent({ type: 'server.connected', properties: {} });
              await wait(400);
            }
            // Frame sampling can miss two writes in a single frame. The follower must
            // never target the new ending while the mounted first part is still stale.
            const partialWrites: number[] = [];
            const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
            Object.defineProperty(list, 'scrollTop', {
              configurable: true,
              get: () => scrollTop.get!.call(list),
              set: (top: number) => {
                scrollTop.set!.call(list, top);
                const body = list.querySelector(`[data-msg-id="${messageID}"]`)?.textContent;
                if (body?.includes('Starting...') && body.includes('The missed ending.'))
                  partialWrites.push(top);
              },
            });
            reply.deliver();
            await wait(1_500);
            Reflect.deleteProperty(list, 'scrollTop');
            sampling = false;
            return { frames: samples, partialWrites };
          },
          {
            sessionID: SESSION,
            messageID: MESSAGE,
            partID: TEXT,
            reconnects: connection === 'restored',
            finishes: !running,
            text: paragraphs('Missed', 12),
          }
        );

        const evidence = JSON.stringify(
          frames.filter((frame, index) => frame.top !== frames[index - 1]?.top)
        );
        const start = frames[0]!.top;
        const last = frames.at(-1)!;
        expect(frames[0]!.missed).toBe(false);
        if (detached) {
          expect(
            frames.every((frame) => frame.top === start),
            evidence
          ).toBe(true);
          return;
        }
        expect(last.missed, evidence).toBe(true);
        expect(last.top - start, evidence).toBeGreaterThan(1_000);
        expect(last.gap, evidence).toBeLessThanOrEqual(1);
        // Every painted frame is either where the reader left off or at the end of the reply.
        const between = frames.filter(
          (frame) => Math.abs(frame.top - start) > 1 && Math.abs(frame.top - last.top) > 1
        );
        expect(between.length, evidence).toBe(0);
        expect(incompleteReplyTargets, evidence).toEqual([]);
      });
    }
  }
}

test('restores text missed while VS Code hid the view without a visibility event', async ({
  page,
}) => {
  await open(page);
  const { before, after } = await page.evaluate(
    async ({ sessionID, messageID, partID, missed }) => {
      const { harness } = window.missedTranscript;
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const reply = () =>
        document.querySelector(`[data-msg-id="${messageID}"] .rendered-markdown`)?.textContent ??
        '';
      // The host drops live text for a hidden view. The next delta is sent once the view is back.
      harness.updateMessagePart({ id: partID, sessionID, messageID, type: 'text', text: missed });
      harness.replayServerEvent({
        type: 'message.part.delta',
        properties: { sessionID, messageID, partID, field: 'text', delta: ' Live again.' },
      });
      await wait(500);
      const gap = reply();
      window.postMessage({ type: 'view/shown' }, '*');
      await wait(1_000);
      return { before: gap, after: reply() };
    },
    {
      sessionID: SESSION,
      messageID: MESSAGE,
      partID: TEXT,
      missed: `Starting... ${paragraphs('Missed', 3)}`,
    }
  );
  expect(before).not.toContain('Missed 1.');
  expect(after).toContain('Missed 1.');
  expect(after).toContain('Missed 3.');
  expect(after.match(/Live again\./g)).toHaveLength(1);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
});

test('eases live text again after showing what arrived while the view was hidden', async ({
  page,
}) => {
  await open(page);
  const { caughtUp, frames } = await page.evaluate(
    async ({ sessionID, messageID, partID, missed, live }) => {
      const { harness, setHidden, hold } = window.missedTranscript;
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      setHidden(true);
      await wait(100);
      harness.updateMessagePart({ id: partID, sessionID, messageID, type: 'text', text: missed });
      const reply = hold();
      setHidden(false);
      await wait(300);
      reply.deliver();
      await wait(500);
      const afterReply = list.scrollTop;
      harness.replayServerEvent({
        type: 'message.part.delta',
        properties: { sessionID, messageID, partID, field: 'text', delta: `\n\n${live}` },
      });
      const samples: number[] = [];
      const started = performance.now();
      while (performance.now() - started < 1_500) {
        await new Promise(requestAnimationFrame);
        samples.push(list.scrollTop);
      }
      return { caughtUp: afterReply, frames: samples };
    },
    {
      sessionID: SESSION,
      messageID: MESSAGE,
      partID: TEXT,
      missed: paragraphs('Missed', 12),
      live: paragraphs('Live', 4),
    }
  );
  const end = frames.at(-1)!;
  expect(end - caughtUp).toBeGreaterThan(200);
  const eased = new Set(
    frames.filter((top) => top > caughtUp + 1 && top < end - 1).map(Math.round)
  );
  expect(eased.size, JSON.stringify(frames)).toBeGreaterThan(5);
});

for (const interruption of ['lost reply', 'new step'] as const) {
  test(`recovers missed output and eases live text after a ${interruption} without reconnecting`, async ({
    page,
  }) => {
    await open(page);
    // The recovery must not depend on degraded-stream polling.
    await page.evaluate(() =>
      window.postMessage(
        {
          type: 'server/status',
          payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
        },
        '*'
      )
    );
    await waitForAnimationFrames(page, 5);
    const live = await page.evaluate(
      async ({ sessionID, messageID, partID, missed, addsStep }) => {
        const { harness, setHidden, hold } = window.missedTranscript;
        const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        setHidden(true);
        await wait(100);
        harness.updateMessagePart({ id: partID, sessionID, messageID, type: 'text', text: missed });
        const reply = hold();
        setHidden(false);
        await wait(300);
        if (!addsStep) {
          reply.lose();
          return { messageID, partID };
        }
        const { info } = harness
          .getSessionMessages(sessionID)
          .find((entry) => entry.info.id === messageID)!;
        if (info.role !== 'assistant') throw new Error('Missing streaming reply');
        const nextInfo = {
          ...info,
          id: 'message-zz-next-step',
          time: { created: Date.now() + 1_000 },
        };
        const part: Part = {
          id: 'next-step-text',
          sessionID,
          messageID: nextInfo.id,
          type: 'text',
          text: 'Next step.',
        };
        harness.updateMessageInfo(nextInfo);
        harness.updateMessagePart(part);
        harness.replayServerEvent({ type: 'message.updated', properties: { info: nextInfo } });
        harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
        await wait(100);
        reply.deliver();
        return { messageID: nextInfo.id, partID: part.id };
      },
      {
        sessionID: SESSION,
        messageID: MESSAGE,
        partID: TEXT,
        missed: paragraphs('Missed', 12),
        addsStep: interruption === 'new step',
      }
    );
    // Sooner than the first 4-second status poll, which would also fetch the transcript.
    await expect(page.locator(`[data-msg-id="${MESSAGE}"]`)).toContainText('Missed 12.', {
      timeout: 2_500,
    });
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    await waitForAnimationFrames(page, 10);

    const frames = await page.evaluate(
      async ({ sessionID, messageID, partID, text }) => {
        const list = document.querySelector<HTMLElement>('.interactive-list')!;
        const samples = [list.scrollTop];
        window.missedTranscript.harness.replayServerEvent({
          type: 'message.part.delta',
          properties: { sessionID, messageID, partID, field: 'text', delta: `\n\n${text}` },
        });
        const started = performance.now();
        while (performance.now() - started < 1_500) {
          await new Promise(requestAnimationFrame);
          samples.push(list.scrollTop);
        }
        return samples;
      },
      { sessionID: SESSION, ...live, text: paragraphs('Live', 4) }
    );
    const start = frames[0]!;
    const end = frames.at(-1)!;
    expect(end - start).toBeGreaterThan(200);
    const eased = new Set(frames.filter((top) => top > start + 1 && top < end - 1).map(Math.round));
    expect(eased.size, JSON.stringify(frames)).toBeGreaterThan(5);
  });
}
