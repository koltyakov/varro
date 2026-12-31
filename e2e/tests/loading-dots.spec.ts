import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ExtensionMessage, ServerStatus } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import { installPlaybackCapture, postWebviewMessage } from './helpers';

async function dotsCenter(page: Page) {
  const dots = page.getByRole('status').locator('[class$="loading-dot"]');
  await expect(dots).toHaveCount(3);
  // The pulse scales each dot around its center, so compare centers rather than edges.
  return dots.evaluateAll((elements) => {
    const boxes = elements.map((element) => element.getBoundingClientRect());
    const center = (box: DOMRect) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    return {
      left: center(boxes[0]!).x,
      x: center(boxes[1]!).x,
      right: center(boxes[2]!).x,
      y: center(boxes[1]!).y,
    };
  });
}

type DotsFrame = { stage: string; x: number; y: number; transcriptBottom: number | null };
type DotsWindow = typeof window & {
  __varroE2E: { transcriptReplyGate?: Promise<void> };
  dotsFrames: DotsFrame[];
  releaseTranscript: () => void;
};

function chat(id: string, title: string) {
  const messages: MessageEntry[] = [
    {
      info: {
        id: `${id}-prompt`,
        sessionID: id,
        role: 'user',
        time: { created: 1 },
        agent: 'build',
        model: { providerID: 'openai', modelID: 'gpt-4.1' },
      },
      parts: [
        {
          id: `${id}-text`,
          sessionID: id,
          messageID: `${id}-prompt`,
          type: 'text',
          text: `Prompt in ${title}`,
        },
      ],
    },
  ];
  return {
    session: {
      id,
      projectID: 'test',
      directory: '/workspace',
      title,
      version: '1',
      time: { created: 1, updated: 1 },
    },
    messages,
  };
}

/** Starts Varro in a restored chat, with another to switch to, and records the dots every frame. */
async function startInChat(page: Page) {
  const first = chat('dots-first', 'First chat');
  await installPlaybackCapture(page, {
    session: first.session,
    initialMessages: first.messages,
    childSessions: [{ ...chat('dots-second', 'Second chat'), status: { type: 'idle' } }],
  });
  await page.addInitScript(() => {
    // SAFETY: Only this isolated page carries the recorded frames.
    const host = window as DotsWindow;
    host.dotsFrames = [];
    const record = () => {
      requestAnimationFrame(record);
      const dot = document.querySelectorAll('[class$="loading-dot"]')[1];
      if (!dot) return;
      const box = dot.getBoundingClientRect();
      const transcript = document.querySelector('.interactive-list-shell');
      host.dotsFrames.push({
        stage: dot.closest('[role="status"]')?.getAttribute('aria-label') ?? '',
        x: box.x + box.width / 2,
        y: box.y + box.height / 2,
        transcriptBottom: transcript?.getBoundingClientRect().bottom ?? null,
      });
    };
    requestAnimationFrame(record);
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await expect(page.locator('[data-msg-id="dots-first-prompt"]')).toBeVisible();
  // SAFETY: The init script above installed the recorded frames.
  const frames = await page.evaluate(() => (window as DotsWindow).dotsFrames);
  // Positioning the opened chat always takes a frame. Earlier stages can pass between paints.
  expect(frames.map(({ stage }) => stage)).toContain('Loading messages');
  return frames;
}

function holdTranscript(page: Page) {
  return page.evaluate(() => {
    // SAFETY: The isolated harness awaits this gate before delivering message pages.
    const host = window as DotsWindow;
    host.__varroE2E.transcriptReplyGate = new Promise((resolve) => {
      host.releaseTranscript = resolve;
    });
  });
}

function releaseTranscript(page: Page) {
  // SAFETY: holdTranscript installed the release on this isolated page.
  return page.evaluate(() => (window as DotsWindow).releaseTranscript());
}

const wholeViewSizes = [
  { width: 300, height: 620 },
  { width: 478, height: 1306 },
  { width: 1000, height: 700 },
  // Wide enough for the session pane beside the chat.
  { width: 1500, height: 900 },
];

async function expectWholeViewCenter(page: Page, name: string) {
  for (const { width, height } of wholeViewSizes) {
    await page.setViewportSize({ width, height });
    const center = await dotsCenter(page);
    const label = `${name} at ${width}x${height}`;
    expect(Math.abs(center.x - width / 2), label).toBeLessThanOrEqual(0.5);
    expect(Math.abs(center.y - height / 2), label).toBeLessThanOrEqual(0.5);
    expect(center.x - center.left, label).toBeCloseTo(16, 1);
    expect(center.right - center.x, label).toBeCloseTo(16, 1);
  }
}

/** The dots stay inside the transcript, which ends where the composer begins. */
async function expectClearOfComposer(page: Page) {
  const { y } = await dotsCenter(page);
  const transcript = (await page.locator('.interactive-list-shell').boundingBox())!;
  const composer = (await page
    .locator('.composer-bottom-slot .interactive-input-part')
    .boundingBox())!;
  expect(y - 4).toBeGreaterThanOrEqual(transcript.y - 0.5);
  expect(y + 4).toBeLessThanOrEqual(composer.y + 0.5);
}

test('keeps the dots in the middle of the view through the startup screens', async ({ page }) => {
  await page.addInitScript(() => {
    window.addEventListener('message', (event: MessageEvent<ExtensionMessage>) => {
      // Hold the workspace stage until the test releases it.
      if (event.data?.type === 'api/response' && !document.body.dataset.releaseApi) {
        event.stopImmediatePropagation();
      }
    });
  });
  const status = (payload: ServerStatus) =>
    postWebviewMessage(page, { type: 'server/status', payload });

  await page.goto('/e2e/harness/index.html?scenario=blank');
  await expect(page.getByRole('status', { name: 'Loading workspace' })).toBeVisible();
  await expectWholeViewCenter(page, 'Loading workspace');
  await status({ state: 'stopped' });
  await expect(page.getByText('Looking for OpenCode')).toBeVisible();
  await expectWholeViewCenter(page, 'Detecting OpenCode server');
  await status({ state: 'starting' });
  await expect(page.getByText('Connecting to OpenCode...')).toBeVisible();
  await expectWholeViewCenter(page, 'Connecting to OpenCode');
});

for (const { width, height } of wholeViewSizes) {
  test(`keeps the dots still while the first chat opens at ${width}x${height}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    for (const { stage, x, y } of await startInChat(page)) {
      expect(Math.abs(x - width / 2), stage).toBeLessThanOrEqual(0.5);
      expect(Math.abs(y - height / 2), stage).toBeLessThanOrEqual(0.5);
    }
  });
}

test('stops the startup dots above the composer when the view is short', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 210 });
  const opening = (await startInChat(page)).filter(({ stage }) => stage === 'Loading messages');
  for (const { y, transcriptBottom } of opening) {
    expect(y).toBeLessThan(105);
    expect(y + 4).toBeLessThanOrEqual(transcriptBottom! + 0.5);
  }
});

for (const { layout, width, height } of [
  { layout: 'normal', width: 486, height: 800 },
  { layout: 'wide', width: 1500, height: 900 },
]) {
  test(`centers the dots in the transcript when switching chats in the ${layout} view`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await startInChat(page);
    const pane = page.locator('.chat-session-sidebar');

    for (const [title, id] of [
      ['Second chat', 'dots-second'],
      ['First chat', 'dots-first'],
    ] as const) {
      await holdTranscript(page);
      if (layout === 'wide') await expect(pane).toBeVisible();
      else await page.getByLabel('Back to sessions').click();
      await page.locator('.session-item').filter({ hasText: title, visible: true }).click();
      await expect(page.getByRole('status', { name: 'Loading messages' })).toBeVisible();

      const dots = await dotsCenter(page);
      const transcript = (await page.locator('.interactive-list-shell').boundingBox())!;
      expect(dots.x).toBeCloseTo(transcript.x + transcript.width / 2, 0);
      expect(dots.y).toBeCloseTo(transcript.y + transcript.height / 2, 0);
      expect(dots.x - dots.left).toBeCloseTo(16, 1);
      expect(dots.right - dots.x).toBeCloseTo(16, 1);
      // The composer, and the open session list, move the transcript's middle off the view's.
      expect(dots.y).toBeLessThan(height / 2 - 20);
      if (layout === 'wide') expect(Math.abs(dots.x - width / 2)).toBeGreaterThan(100);

      await page.setViewportSize({ width, height: 210 });
      await expectClearOfComposer(page);
      await page.setViewportSize({ width, height });
      await releaseTranscript(page);
      await expect(page.locator(`[data-msg-id="${id}-prompt"]`)).toBeVisible();
    }
  });
}

for (const phase of ['connecting', 'workspace'] as const) {
  test(`keeps ${phase} loading dots square at different font and window sizes`, async ({
    page,
  }) => {
    await page.addInitScript((loadingPhase) => {
      window.addEventListener('message', (event: MessageEvent<ExtensionMessage>) => {
        // Hold only the isolated harness's startup phase for geometry checks.
        if (
          (loadingPhase === 'connecting' &&
            event.data?.type === 'server/status' &&
            event.data.payload.state === 'running') ||
          (loadingPhase === 'workspace' && event.data?.type === 'api/response')
        ) {
          event.stopImmediatePropagation();
        }
      });
    }, phase);
    await page.goto(
      `/e2e/harness/index.html?scenario=${phase === 'connecting' ? 'dispose-during-start' : 'blank'}`
    );
    const surface = page.locator('.server-status-surface');
    const dots = page.locator('.server-status-surface .loading-dot');
    await expect(dots).toHaveCount(3);
    for (const theme of ['vscode-dark', 'vscode-light']) {
      // An unusual color catches fixed surfaces that happen to match the harness theme.
      await page.evaluate((name) => {
        document.body.classList.remove('vscode-dark', 'vscode-light');
        document.body.classList.add(name);
        document.documentElement.style.setProperty('--vscode-sideBar-background', '#123456');
        document.body.style.setProperty('--vscode-sideBar-background', '#123456');
      }, theme);
      await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(18, 52, 86)');
      await expect(surface).toHaveCSS('background-color', 'rgb(18, 52, 86)');
    }
    for (const fontSize of [10, 13, 16]) {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = `${size}px`;
      }, fontSize);
      for (const viewport of [
        { width: 320, height: 120 },
        { width: 1280, height: 900 },
      ]) {
        await page.setViewportSize(viewport);
        for (const dot of await dots.all()) {
          await expect(dot).toHaveCSS('width', '8px');
          await expect(dot).toHaveCSS('height', '8px');
          await expect(dot).toHaveCSS('flex-shrink', '0');
          await expect(dot).toHaveCSS('animation-name', 'pulse-soft');
          const bounds = await dot.boundingBox();
          expect(bounds?.width).toBe(8);
          expect(bounds?.height).toBe(8);
        }
      }
    }
  });
}
