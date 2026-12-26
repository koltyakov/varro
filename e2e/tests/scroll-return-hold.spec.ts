import { expect, test, type Page } from '@playwright/test';
import type { InitialWebviewState, ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry, Part, SessionStatus } from '../../src/webview/types';
import {
  getListDistanceFromBottom,
  installPlaybackCapture,
  waitForAnimationFrames,
} from './helpers';

const SESSION = 'session-rapid-streaming-jitter';
const MESSAGE = 'message-rapid-assistant-streaming';
const TEXT = `${MESSAGE}-text-1`;
const START = 'Starting...';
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
type Frame = { text: number | null; gap: number; missed: boolean; button: string | null };

declare global {
  interface Window {
    returnHold: {
      harness: Harness;
      setHidden(hidden: boolean): void;
      wait(ms: number): Promise<void>;
      /** Holds transcript replies until the returned callback delivers or loses them. */
      gate(): { deliver(): void; lose(): void };
      /** Samples the text that is at the top of the screen now after every painted frame. */
      watch(): { frames: Frame[]; stop(): Frame[] };
      say(text: string): void;
      stream(delta: string): void;
      finish(): void;
      deliver?: () => void;
    };
  }
}

async function open(page: Page, holdsTextOnReturn = true, url = 'rapid-streaming-jitter') {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.addInitScript((holds) => {
    // SAFETY: The isolated harness reads these overrides before it mounts the webview.
    const host = window as Window & {
      varroInitialStateOverrides?: Partial<InitialWebviewState>;
    };
    host.varroInitialStateOverrides = { hostCapabilities: { holdsTextOnReturn: holds } };
  }, holdsTextOnReturn);
  await page.goto(`/e2e/harness/index.html?scenario=${url}`);
  await expect(page.locator(`[data-msg-id="${MESSAGE}"] .rendered-markdown`)).toHaveText(START);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
  await waitForAnimationFrames(page, 20);
  await page.evaluate(
    ({ sessionID, messageID, partID }) => {
      // SAFETY: This isolated fixture exposes its typed event transport.
      const harness = (window as typeof window & { __varroE2E: Harness }).__varroE2E;
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      window.returnHold = {
        harness,
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        setHidden(hidden) {
          Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: hidden ? 'hidden' : 'visible',
          });
          document.dispatchEvent(new Event('visibilitychange'));
        },
        gate() {
          let settle: (lost: boolean) => void = () => {};
          const reply = new Promise<void>((resolve, reject) => {
            settle = (lost) => {
              harness.transcriptReplyGate = undefined;
              if (lost) reject(new Error('Connection lost'));
              else resolve();
            };
          });
          reply.catch(() => {});
          harness.transcriptReplyGate = reply;
          return { deliver: () => settle(false), lose: () => settle(true) };
        },
        watch() {
          const blocks = () =>
            [
              ...list.querySelectorAll<HTMLElement>('.rendered-markdown p, .user-message-card'),
            ].filter((element) => element.getClientRects().length > 0);
          const top = list.getBoundingClientRect().top;
          const watched = blocks().find(
            (element) => element.getBoundingClientRect().top >= top + 8
          )!;
          const text = watched.textContent!;
          const frames: Frame[] = [];
          let sampling = true;
          const record = () => {
            const element = blocks().find((block) => block.textContent === text);
            frames.push({
              text: element ? element.getBoundingClientRect().top : null,
              gap: list.scrollHeight - list.clientHeight - list.scrollTop,
              missed: !!list.textContent?.includes('Missed 1.'),
              button: document.querySelector('.jump-to-latest-button')?.textContent ?? null,
            });
            if (sampling) sample();
          };
          // A task after the frame sees what that frame painted.
          const sample = () => requestAnimationFrame(() => setTimeout(record, 0));
          record();
          return {
            frames,
            stop() {
              sampling = false;
              return frames;
            },
          };
        },
        say(text) {
          harness.updateMessagePart({ id: partID, sessionID, messageID, type: 'text', text });
        },
        stream(delta) {
          harness.replayServerEvent({
            type: 'message.part.delta',
            properties: { sessionID, messageID, partID, field: 'text', delta },
          });
        },
        finish() {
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
        },
      };
    },
    { sessionID: SESSION, messageID: MESSAGE, partID: TEXT }
  );
}

/** A settled chat whose IDs look like the server's, in the pages that the extension reads. */
async function openPagedChat(page: Page) {
  const created = 1_780_000_000_000;
  const text = (id: string, content: string): Part => ({
    id: id === MESSAGE ? TEXT : `text-of-${id}`,
    messageID: id,
    sessionID: SESSION,
    type: 'text',
    text: content,
  });
  const initialMessages = Array.from({ length: 30 }, (_, index): MessageEntry[] => {
    const time = created + index * 10;
    const user = `message-prompt-${String(index).padStart(2, '0')}`;
    const answer = index === 29 ? MESSAGE : `message-answer-${String(index).padStart(2, '0')}`;
    return [
      {
        info: {
          id: user,
          sessionID: SESSION,
          role: 'user',
          agent: 'build',
          model: { providerID: 'test', modelID: 'test' },
          time: { created: time },
        },
        parts: [text(user, `Prompt ${index}`)],
      },
      {
        info: {
          id: answer,
          parentID: user,
          sessionID: SESSION,
          role: 'assistant',
          mode: 'build',
          agent: 'build',
          providerID: 'test',
          modelID: 'test',
          time: { created: time + 1, completed: time + 2 },
          finish: 'stop',
          path: { cwd: '/workspace', root: '/workspace' },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [text(answer, index === 29 ? START : `Response ${index}`)],
      },
    ];
  }).flat();
  await installPlaybackCapture(page, {
    session: {
      id: SESSION,
      projectID: 'test',
      directory: '/workspace',
      title: 'Paged chat',
      version: '1',
      time: { created, updated: created },
    },
    initialMessages,
  });
  await open(page, true, 'session-playback&windowed=1');
}

const button = (page: Page) => page.locator('.jump-to-latest-button');

function expectStill(frames: Frame[]) {
  const evidence = JSON.stringify(
    frames.filter((frame, index) => frame.text !== frames[index - 1]?.text)
  );
  const start = frames[0]!.text!;
  expect(
    frames.every((frame) => frame.text !== null && Math.abs(frame.text - start) <= 1),
    evidence
  ).toBe(true);
}

for (const connection of ['kept', 'restored'] as const) {
  for (const running of [true, false]) {
    test(`keeps the text in place when a long reply arrives after the return, connection=${connection}, running=${running}`, async ({
      page,
    }) => {
      await open(page);
      const frames = await page.evaluate(
        async ({ reconnects, finishes, text }) => {
          const { harness, setHidden, gate, watch, wait, say, finish } = window.returnHold;
          const watched = watch();
          setHidden(true);
          await wait(100);
          say(text);
          if (finishes) finish();
          let reply = gate();
          setHidden(false);
          await wait(400);
          if (reconnects) {
            reply.lose();
            await wait(200);
            reply = gate();
            harness.replayServerEvent({ type: 'server.connected', properties: {} });
            await wait(400);
          }
          reply.deliver();
          await wait(1_500);
          return watched.stop();
        },
        {
          reconnects: connection === 'restored',
          finishes: !running,
          text: `${START}\n\n${paragraphs('Missed', 12)}`,
        }
      );
      expectStill(frames);
      const last = frames.at(-1)!;
      expect(last.missed).toBe(true);
      expect(last.gap).toBeGreaterThan(500);
      await expect(button(page)).toContainText('New replies');

      await button(page).click();
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
      await expect(button(page)).toHaveCount(0);
      if (!running) return;
      await page.evaluate((text) => window.returnHold.stream(text), `\n\n${paragraphs('Live', 4)}`);
      await expect(page.locator(`[data-msg-id="${MESSAGE}"]`)).toContainText('Live 4.');
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    });
  }
}

test('keeps the text in place when the reply grew in the hidden page', async ({ page }) => {
  await open(page);
  const frames = await page.evaluate(
    async (text) => {
      const { setHidden, watch, wait, stream } = window.returnHold;
      const watched = watch();
      setHidden(true);
      await wait(50);
      stream(`\n\n${text}`);
      await wait(500);
      watched.frames.splice(1);
      setHidden(false);
      await wait(1_500);
      return watched.stop();
    },
    paragraphs('Missed', 12)
  );
  expectStill(frames);
  expect(frames.at(-1)!.missed).toBe(true);
  expect(frames.at(-1)!.gap).toBeGreaterThan(500);
  await expect(button(page)).toContainText('New replies');
});

test('stays with the reply when nothing was missed', async ({ page }) => {
  await open(page);
  const frames = await page.evaluate(async () => {
    const { setHidden, watch, wait } = window.returnHold;
    const watched = watch();
    for (let visit = 0; visit < 3; visit += 1) {
      setHidden(true);
      await wait(60);
      setHidden(false);
      await wait(400);
    }
    return watched.stop();
  });
  expectStill(frames);
  expect(frames.every((frame) => frame.button === null)).toBe(true);
  await page.evaluate((text) => window.returnHold.stream(text), `\n\n${paragraphs('Live', 8)}`);
  await expect(page.locator(`[data-msg-id="${MESSAGE}"]`)).toContainText('Live 8.');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
});

test('glides to the end of a reply that grew by a few lines', async ({ page }) => {
  await open(page);
  const frames = await page.evaluate(
    async (text) => {
      const { setHidden, gate, watch, wait, say } = window.returnHold;
      const watched = watch();
      setHidden(true);
      await wait(100);
      say(text);
      const reply = gate();
      setHidden(false);
      await wait(300);
      reply.deliver();
      await wait(1_500);
      return watched.stop();
    },
    `${START}\n\nMissed 1. ${'A few more words. '.repeat(8)}`
  );
  const start = frames[0]!.text!;
  const end = frames.at(-1)!;
  expect(end.missed).toBe(true);
  expect(end.gap).toBeLessThanOrEqual(1);
  expect(end.button).toBeNull();
  expect(start - end.text!).toBeGreaterThan(30);
  const between = new Set(
    frames
      .filter(({ text }) => text !== null && text < start - 1 && text > end.text! + 1)
      .map(({ text }) => Math.round(text!))
  );
  expect(between.size, JSON.stringify(frames.map(({ text }) => text))).toBeGreaterThan(3);
});

test('keeps the text in place after a long disconnection that the reader watched', async ({
  page,
}) => {
  await open(page);
  const frames = await page.evaluate(
    async (text) => {
      const { harness, gate, watch, wait, say } = window.returnHold;
      const watched = watch();
      say(text);
      const reply = gate();
      harness.replayServerEvent({ type: 'server.connected', properties: {} });
      await wait(400);
      reply.deliver();
      await wait(1_500);
      return watched.stop();
    },
    `${START}\n\n${paragraphs('Missed', 12)}`
  );
  expectStill(frames);
  expect(frames.at(-1)!.gap).toBeGreaterThan(500);
  await expect(button(page)).toContainText('New replies');
});

test('keeps following live text through a short disconnection', async ({ page }) => {
  await open(page);
  const frames = await page.evaluate(
    async (text) => {
      const { harness, gate, watch, wait, stream } = window.returnHold;
      const watched = watch();
      const reply = gate();
      harness.replayServerEvent({ type: 'server.connected', properties: {} });
      for (const paragraph of text.split('\n\n')) {
        stream(`\n\n${paragraph}`);
        await wait(150);
      }
      reply.deliver();
      for (let index = 0; index < 8; index += 1) {
        stream(` More words that arrive with the reply. `);
        await wait(100);
      }
      await wait(1_500);
      return watched.stop();
    },
    paragraphs('Live', 6)
  );
  expect(frames.at(-1)!.gap).toBeLessThanOrEqual(1);
  expect(frames.at(-1)!.button).toBeNull();
});

test('shows the end when it is asked for before the missed reply arrives', async ({ page }) => {
  await open(page);
  await page.evaluate(
    async ({ text, sessionId }) => {
      const { setHidden, gate, wait, say } = window.returnHold;
      setHidden(true);
      await wait(100);
      say(text);
      const reply = gate();
      setHidden(false);
      await wait(200);
      window.postMessage({ type: 'command/open-session', payload: { sessionId } }, '*');
      await wait(200);
      reply.deliver();
      await wait(1_000);
    },
    { text: `${START}\n\n${paragraphs('Missed', 12)}`, sessionId: SESSION }
  );
  await expect(page.locator(`[data-msg-id="${MESSAGE}"]`)).toContainText('Missed 12.');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
  await expect(button(page)).toHaveCount(0);
});

test('leaves the list to a reader who scrolls before the missed reply arrives', async ({
  page,
}) => {
  await open(page);
  await page.evaluate(
    async (text) => {
      const { setHidden, gate, wait, say } = window.returnHold;
      setHidden(true);
      await wait(100);
      say(text);
      const reply = gate();
      setHidden(false);
      window.returnHold.deliver = () => reply.deliver();
    },
    `${START}\n\n${paragraphs('Missed', 12)}`
  );
  await page.locator('.interactive-list').hover();
  await page.mouse.wheel(0, -300);
  await waitForAnimationFrames(page, 20);
  const frames = await page.evaluate(async () => {
    const { watch, wait } = window.returnHold;
    const watched = watch();
    window.returnHold.deliver!();
    await wait(1_000);
    return watched.stop();
  });
  expectStill(frames);
  await expect(button(page)).toContainText('New replies');
});

test('keeps the text in place while the tools it left running finish and collapse', async ({
  page,
}) => {
  await open(page);
  const frames = await page.evaluate(
    async ({ text, sessionID, messageID }) => {
      const { harness, setHidden, gate, watch, wait, finish } = window.returnHold;
      const start = Date.now();
      const tool = (index: number, done: boolean): Part => ({
        id: `tool-${index}`,
        callID: `tool-${index}-call`,
        sessionID,
        messageID,
        type: 'tool',
        tool: 'grep',
        state: done
          ? {
              status: 'completed',
              input: { pattern: `p${index}` },
              output: 'Found matches',
              title: `p${index}`,
              metadata: {},
              time: { start, end: start + 100 },
            }
          : { status: 'running', input: { pattern: `p${index}` }, time: { start } },
      });
      for (let index = 0; index < 3; index += 1) {
        const part = tool(index, false);
        harness.updateMessagePart(part);
        harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
      }
      await wait(1_000);
      const watched = watch();
      setHidden(true);
      await wait(100);
      for (let index = 0; index < 8; index += 1) harness.updateMessagePart(tool(index, true));
      harness.updateMessagePart({ id: 'tool-z-ending', sessionID, messageID, type: 'text', text });
      finish();
      const reply = gate();
      setHidden(false);
      await wait(400);
      reply.deliver();
      await wait(1_500);
      return watched.stop();
    },
    { text: paragraphs('Missed', 12), sessionID: SESSION, messageID: MESSAGE }
  );
  expectStill(frames);
  expect(frames.at(-1)!.gap).toBeGreaterThan(500);
});

test('keeps the text in place when the keyboard has closed meanwhile', async ({ page }) => {
  await open(page);
  await page.setViewportSize({ width: 390, height: 380 });
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
  await waitForAnimationFrames(page, 20);
  await page.evaluate(
    async (text) => {
      const { setHidden, gate, wait, say } = window.returnHold;
      setHidden(true);
      await wait(100);
      say(text);
      const reply = gate();
      setHidden(false);
      window.returnHold.deliver = () => reply.deliver();
    },
    `${START}\n\n${paragraphs('Missed', 12)}`
  );
  await page.setViewportSize({ width: 390, height: 640 });
  await waitForAnimationFrames(page, 20);
  const frames = await page.evaluate(async () => {
    const { watch, wait } = window.returnHold;
    const watched = watch();
    window.returnHold.deliver!();
    await wait(1_000);
    return watched.stop();
  });
  expectStill(frames);
  expect(frames.at(-1)!.gap).toBeGreaterThan(500);
});

for (const count of [70, 260]) {
  test(`${count > 200 ? 'opens at the end when the text is no longer loaded' : 'keeps the text in place above many new messages'}, count=${count}`, async ({
    page,
  }) => {
    await openPagedChat(page);
    const frames = await page.evaluate(
      async ({ sessionID, messageID, count: added }) => {
        const { harness, setHidden, gate, watch, wait, finish } = window.returnHold;
        const watched = watch();
        setHidden(true);
        await wait(100);
        finish();
        const { info } = harness
          .getSessionMessages(sessionID)
          .find((entry) => entry.info.id === messageID)!;
        if (info.role !== 'assistant') throw new Error('Missing streaming reply');
        for (let index = 1; index <= added; index += 1) {
          const id = `message-zz-${String(index).padStart(4, '0')}`;
          harness.updateMessageInfo({
            ...info,
            id,
            time: { created: Date.now() + index, completed: Date.now() + index },
          });
          harness.updateMessagePart({
            id: `${id}-text`,
            sessionID,
            messageID: id,
            type: 'text',
            text: `Missed ${index}. ${'Another step of the same work. '.repeat(1 + (index % 7))}`,
          });
        }
        const reply = gate();
        setHidden(false);
        await wait(300);
        reply.deliver();
        await wait(2_000);
        return watched.stop();
      },
      { sessionID: SESSION, messageID: MESSAGE, count }
    );
    if (count < 200) {
      expectStill(frames);
      expect(frames.at(-1)!.gap).toBeGreaterThan(500);
      await expect(button(page)).toContainText('New replies');
      await button(page).click();
    } else {
      // Each painted frame shows the old text in its place or the end, never somewhere else.
      const start = frames[0]!.text!;
      expect(
        frames.every(({ text, gap }) => gap <= 1 || (text !== null && Math.abs(text - start) <= 1)),
        JSON.stringify(frames)
      ).toBe(true);
    }
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    await expect(page.getByText(`Missed ${count}.`)).toBeInViewport();
    await expect(button(page)).toHaveCount(0);
  });
}

test('names the question that waits below the text', async ({ page }) => {
  await open(page);
  const frames = await page.evaluate(
    async ({ text, sessionID }) => {
      const { harness, setHidden, gate, watch, wait, say } = window.returnHold;
      const watched = watch();
      setHidden(true);
      await wait(100);
      say(text);
      const reply = gate();
      setHidden(false);
      harness.replayServerEvent({
        type: 'question.asked',
        properties: {
          id: 'question-while-away',
          sessionID,
          questions: [
            {
              header: 'Scope',
              question: 'Which part comes first?',
              options: [
                { label: 'Client', description: 'Start with the client' },
                { label: 'Server', description: 'Start with the server' },
              ],
            },
          ],
        },
      });
      await wait(300);
      reply.deliver();
      await wait(1_500);
      return watched.stop();
    },
    { text: `${START}\n\n${paragraphs('Missed', 12)}`, sessionID: SESSION }
  );
  expectStill(frames);
  await expect(button(page)).toContainText('Answer question');
  await button(page).click();
  await expect(page.getByText('Which part comes first?')).toBeInViewport();
  await expect(button(page)).toHaveCount(0);
});

test('moves to the end as before in a host that did not ask for this', async ({ page }) => {
  await open(page, false);
  await page.evaluate(
    async (text) => {
      const { setHidden, wait, say } = window.returnHold;
      setHidden(true);
      await wait(100);
      say(text);
      setHidden(false);
    },
    `${START}\n\n${paragraphs('Missed', 12)}`
  );
  await expect(page.locator(`[data-msg-id="${MESSAGE}"]`)).toContainText('Missed 12.');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
  await expect(button(page)).toHaveCount(0);
});
