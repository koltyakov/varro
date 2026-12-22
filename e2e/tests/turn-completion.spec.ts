import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createBurstCapture } from '../../scripts/ai-streaming-burst-fixture.mjs';
import type { ExtensionMessage, ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry, SessionStatus } from '../../src/webview/types';
import {
  getListDistanceFromBottom,
  installPlaybackCapture,
  postWebviewMessage,
  waitForAnimationFrames,
} from './helpers';
import { appendDeltaToLastLargeAssistant, appendDeltaToRapidStreaming } from './scroll-helpers';

type CompletionHarness = Window & {
  __varroE2E?: {
    getSessionMessages(sessionId: string): MessageEntry[];
    replayServerEvent(event: ServerEvent): void;
  };
};

function prepareReadPermissions(
  page: Page,
  read: MessageEntry,
  inputs: { path: string; limit?: number }[]
) {
  if (read.info.role !== 'assistant') throw new Error('Missing read fixture');
  delete read.info.finish;
  delete read.info.time.completed;
  const {
    sessionID,
    id: messageID,
    time: { created: start },
  } = read.info;
  const parts = inputs.map((input, i) => ({
    id: `read-${i}`,
    callID: `call-${i}`,
    sessionID,
    messageID,
    type: 'tool' as const,
    tool: 'read',
    state: { status: 'running' as const, input, time: { start } },
  }));
  read.parts = parts;
  const ask = (part: (typeof parts)[number]) => ({
    id: `permission-${part.id}`,
    sessionID,
    permission: 'read',
    metadata: {},
    title: 'Read file',
    patterns: [part.state.input.path],
    tool: { messageID, callID: part.callID },
    time: { created: start },
  });
  const reply = (part: (typeof parts)[number]) =>
    postWebviewMessage(page, {
      type: 'server/event',
      payload: {
        type: 'permission.replied',
        properties: { sessionID, requestID: `permission-${part.id}`, reply: 'reject' },
      },
    });
  return { parts, ask, reply, messageID, start };
}

// A scroll clamp can last just one frame before the final prompt removal restores the range.
function observeReadLayout(owner: Element, reordered: boolean) {
  const originals = [...owner.querySelectorAll('[data-assistant-render-key^="part:read-"]')];
  // Individual reads intentionally reorder as peers resolve. The transcript must stay put.
  const anchor = reordered ? owner : originals[0]!;
  const top = anchor.getBoundingClientRect().top;
  const heights = new Set<number>();
  let maxShift = 0;
  let inline = true;
  let frame = 0;
  function sample() {
    maxShift = Math.max(maxShift, Math.abs(anchor.getBoundingClientRect().top - top));
    if (reordered) {
      for (const header of owner.querySelectorAll('.file-read-card-header')) {
        heights.add(header.getBoundingClientRect().height);
      }
    }
    inline &&=
      originals.every((card) => card.isConnected) &&
      !owner.querySelector('.assistant-active-activity-tray');
    frame = requestAnimationFrame(sample);
  }
  sample();
  return () => {
    cancelAnimationFrame(frame);
    return { maxShift, inline, heights: [...heights] };
  };
}

// Reproduce the interleaved leader and peer replies from the ten-read replay.
const tenReadOrder = [9, 2, 5, 0, 3, 7, 8, 4, 1, 6];
for (const { decision, grouped, feedback, detached, reload, order, chatFontSize } of [
  { decision: 'Reject' },
  { decision: 'remote rejection' },
  { decision: 'Allow once' },
  { decision: 'Reject', grouped: true },
  { decision: 'remote rejection', grouped: true },
  { decision: 'ten staggered rejections', grouped: true, order: tenReadOrder },
  {
    decision: 'ten staggered rejections at 17px',
    grouped: true,
    order: tenReadOrder,
    chatFontSize: 17,
  },
  { decision: 'reload between rejection and tool results', grouped: true, reload: true },
  { decision: 'Reject with instructions', grouped: true, feedback: { width: 410, pairs: 5 } },
  { decision: 'Reject & send', grouped: true, feedback: { width: 320, pairs: 32 } },
  {
    decision: 'Reject with instructions after scrolling up',
    grouped: true,
    feedback: { width: 410, pairs: 5 },
    detached: true,
  },
]) {
  const scenario = grouped
    ? 'grouped reads stay inline without moving the transcript'
    : 'a pending read stays inline until rejection settles or approval resumes it';
  test(`${scenario}: ${decision}`, async ({ page }) => {
    const pairs = order ? 24 : reload ? 25 : (feedback?.pairs ?? (grouped ? 3 : 2));
    const { session, initialMessages: history } = createBurstCapture('tool-handoffs', pairs);
    const initialMessages = grouped ? history : history.slice(0, 4);
    const input = { path: 'record.ts', limit: 3 };
    const count = order?.length ?? (reload ? 4 : grouped ? 2 : 1);
    const { parts, ask, reply, messageID, start } = prepareReadPermissions(
      page,
      initialMessages.at(-1)!,
      Array.from({ length: count }, () => input)
    );
    const viewport =
      reload || order
        ? { width: reload ? 358 : 407, height: 799 }
        : grouped
          ? { width: 522, height: 640 }
          : { width: 486, height: 799 };
    await page.setViewportSize(feedback ? { width: feedback.width, height: 736 } : viewport);
    const replyOrder = order ? order.map((index) => parts[index]!) : parts;
    const pending = reload ? parts.slice(1, 3) : replyOrder;
    const playback = { session, initialMessages, status: { type: 'busy' } };
    const initialCapture = await installPlaybackCapture(page, playback);
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const row = page.locator(`[data-msg-id="${messageID}"]`);
    await expect(row).toBeAttached();
    if (chatFontSize) {
      await postWebviewMessage(page, {
        type: 'config/update',
        payload: {
          desktopSessionPaneSide: 'left',
          defaultPermissionMode: 'default',
          chatFontSize,
          chatEditorFontSize: 12,
          chatFontFamily: 'default',
        },
      });
      await expect(page.locator('.interactive-session')).toHaveCSS(
        'font-size',
        `${chatFontSize}px`
      );
    }
    for (const part of parts) {
      await postWebviewMessage(page, {
        type: 'server/event',
        payload: { type: 'permission.asked', properties: ask(part) },
      });
    }
    const note = row.locator('.permission-prompt-group-note');
    const cards = row.locator('[data-assistant-render-key^="part:read-"]');
    await expect(row.locator('.permission-prompt')).toBeVisible();
    await expect(cards).toContainText(parts.map(() => 'record.ts'));
    if (reload) {
      await expect(note).toContainText('4 times');
      await reply(parts[0]!);
      await reply(parts[3]!);
      await expect(note).toContainText('2 times');
      // On reload only the middle two requests are still pending. All four tools still run.
      await initialCapture.dispose();
      await installPlaybackCapture(page, { ...playback, pendingPermissions: pending.map(ask) });
      await page.reload();
      await expect(note).toContainText('2 times');
      await expect(cards).toHaveCount(4);
      await expect(row.locator('.assistant-active-activity-tray')).toHaveCount(0);
    }
    if (decision === 'Allow once') {
      await page.getByRole('button', { name: decision }).click();
      await expect(row.locator('.assistant-active-activity-tray')).toContainText('record.ts');
      await page.reload();
      await expect(row.locator('.assistant-active-activity-tray')).toContainText('record.ts');
      return;
    }
    const instructions = row.getByRole('textbox', { name: 'Instructions for the agent' });
    if (feedback) {
      await page.getByRole('button', { name: 'Reject with instructions' }).click();
      await instructions.fill('Skip both reads and use the prior summary.');
    }
    if (grouped) {
      await expect(note).toContainText(`${pending.length} times`);
      // The prompt can start expanding while the list is still at its previous bottom.
      // Measure rejection only after follow has caught up to the expanded row.
      const list = page.locator('.interactive-list');
      let previousBottom = 0;
      await expect
        .poll(async () => {
          const bottom = await list.evaluate((element) =>
            Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 1
              ? element.scrollTop
              : 0
          );
          const settled = bottom > 24 && bottom === previousBottom;
          previousBottom = bottom;
          return settled;
        })
        .toBe(true);
    }
    if (detached) {
      await cards.first().hover();
      await page.mouse.wheel(0, -110);
      await page.waitForFunction(() => {
        const list = document.querySelector('.interactive-list')!;
        return list.scrollHeight - list.clientHeight - list.scrollTop >= 100;
      });
    }
    const capture = await row.evaluateHandle(observeReadLayout, !!order);
    const reject = page.getByRole('button', { name: 'Reject', exact: true });
    if (decision === 'Reject & send') {
      await row.getByRole('button', { name: decision }).click();
    } else if (feedback) {
      await instructions.press('Enter');
    } else if (decision === 'Reject') {
      await reject.click();
    } else {
      for (const part of pending) {
        await reply(part);
        const lastPeer = grouped && part === pending.at(-2);
        if (lastPeer) {
          await expect(note).toHaveCount(0);
          await expect(reject).toBeEnabled();
        }
        if (order || lastPeer) await waitForAnimationFrames(page, 6);
      }
    }
    await expect(row.locator('.permission-prompt')).toHaveCount(0);
    await waitForAnimationFrames(page, 4);
    for (const part of replyOrder.toReversed()) {
      await postWebviewMessage(page, {
        type: 'server/event',
        payload: {
          type: 'message.part.updated',
          properties: {
            part: {
              ...part,
              state: {
                status: 'error',
                error: 'The user declined this tool call',
                input,
                time: { start, end: start + 1 },
              },
            },
          },
        },
      });
      await waitForAnimationFrames(page, 4);
    }
    await expect(cards).toContainText(parts.map(() => 'rejected'));
    await expect(row.locator('.assistant-active-activity-tray')).toHaveCount(0);
    const result = await capture.evaluate((finish) => finish());
    expect(result.inline).toBe(true);
    if (order) expect(result.heights).toHaveLength(1);
    expect(result.maxShift).toBeLessThanOrEqual(1);
  });
}

for (const { name, width, scale, order, reloadAfter } of [
  { name: 'two reads', width: 409, scale: 1, order: [1, 0] },
  {
    name: 'ten reads at fractional scale',
    width: 327,
    scale: 1.25,
    order: [8, 3, 0, 5, 6, 9, 4, 7, 1, 2],
  },
  {
    name: 'ten reads after reload',
    width: 409,
    scale: 1,
    order: [8, 3, 0, 5, 6, 9, 4, 7, 2, 1],
    reloadAfter: 6,
  },
]) {
  test.describe(name, () => {
    test.use({ viewport: { width, height: 799 }, deviceScaleFactor: scale });

    test('resolving the queued group first keeps the permission header and transcript stable', async ({
      page,
    }) => {
      const { session, initialMessages } = createBurstCapture('tool-handoffs', 24);
      // Alternating paths produce two groups. After reload the first surviving request is a directory.
      const { parts, ask, reply, messageID } = prepareReadPermissions(
        page,
        initialMessages.at(-1)!,
        order.map((_, i) => ({ path: i % 2 ? '.' : 'record.ts' }))
      );
      const requests = parts.map(ask);
      const playback = { session, initialMessages, status: { type: 'busy' } };
      const initial = await installPlaybackCapture(page, {
        ...playback,
        pendingPermissions: requests,
      });
      await page.goto('/e2e/harness/index.html?scenario=session-playback');
      const row = page.locator(`[data-msg-id="${messageID}"]`);
      const header = row.locator('.permission-prompt-header');
      const step = header.locator('.permission-prompt-step');
      const waiting = row.locator('.tool-call-wait-icon');
      await expect(waiting).toHaveCount(order.length);
      for (const [i, index] of order.slice(0, -2).entries()) {
        await reply(parts[index]!);
        await expect(waiting).toHaveCount(order.length - i - 1);
        if (i + 1 === reloadAfter) {
          await initial.dispose();
          const remaining = order.slice(reloadAfter);
          const pendingPermissions = requests.filter((_, id) => remaining.includes(id));
          await installPlaybackCapture(page, { ...playback, pendingPermissions });
          await page.reload();
          await expect(waiting).toHaveCount(pendingPermissions.length);
          await expect(row.locator('.file-read-card')).toHaveCount(parts.length);
        }
      }
      await expect(step).toHaveText('1 / 2');
      await expect(header.locator('.permission-prompt-count')).toHaveCount(0);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await waitForAnimationFrames(page, 6);
      const height = await header.evaluate((el) => el.getBoundingClientRect().height);
      const capture = await row.evaluateHandle(observeReadLayout, true);
      await reply(parts[order.at(-2)!]!);
      await expect(step).toHaveCount(0);
      await expect(waiting).toHaveCount(1);
      await expect(row.getByRole('button', { name: 'Reject', exact: true })).toBeEnabled();
      await waitForAnimationFrames(page, 6);
      const result = await capture.evaluate((finish) => finish());
      expect(result.maxShift).toBeLessThanOrEqual(1);
      expect(result.inline).toBe(true);
      expect(await header.evaluate((el) => el.getBoundingClientRect().height)).toBe(height);
    });
  });
}

test('an empty abort after a rejected read keeps the normal turn summary gap', async ({ page }) => {
  const { session, initialMessages } = createBurstCapture('tool-handoffs', 2);
  const read = initialMessages[3]!;
  if (read.info.role !== 'assistant') throw new Error('Missing read fixture');
  const { created } = read.info.time;
  read.info.finish = 'error';
  read.parts = [
    {
      id: 'rejected',
      callID: 'rejected',
      messageID: read.info.id,
      sessionID: session.id,
      type: 'tool',
      tool: 'read',
      state: {
        status: 'error',
        input: { path: 'retry.ts' },
        error: 'The user declined this tool call',
        time: { start: created, end: created + 1 },
      },
    },
  ];
  // V2 can finish the turn with a separate, empty assistant message.
  initialMessages.splice(4, 0, {
    info: {
      ...read.info,
      id: 'aborted',
      finish: undefined,
      time: { created: created + 2, completed: created + 2 },
      error: { name: 'MessageAbortedError', data: {} },
    },
    parts: [],
  });
  await page.setViewportSize({ width: 486, height: 900 });
  await installPlaybackCapture(page, { session, initialMessages });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  const interrupted = page.locator('[data-msg-id="aborted"] .assistant-dialog-summary');
  await expect(interrupted).toContainText('Interrupted');
  const card = page.locator('.file-read-card');
  await expect(card).toContainText('rejected');
  const first = page.locator('[data-msg-id="burst-history-assistant-0"]');
  const gap = await first.evaluate(
    (row) =>
      row.querySelector('.assistant-dialog-summary')!.getBoundingClientRect().top -
      row.querySelector('.chat-turn')!.getBoundingClientRect().bottom
  );
  const box = (await card.boundingBox())!;
  const separation = (await interrupted.boundingBox())!.y - box.y - box.height;
  expect(gap).toBe(6);
  // The preceding measured row rounds its height up to the next CSS pixel.
  expect(separation).toBeGreaterThanOrEqual(gap);
  expect(separation).toBeLessThan(gap + 1);
});

for (const scenario of ['rapid-streaming-jitter', 'large-transcript']) {
  test(`Worked waits for idle and disappears on resumed execution in ${scenario}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 494, height: 800 });
    await page.goto(`/e2e/harness/index.html?scenario=${scenario}`);
    await expect(page.locator('[data-msg-id]').last()).toBeVisible();
    const sessionId = `session-${scenario}`;
    const responseId = await page.evaluate((sessionID) => {
      // SAFETY: The isolated E2E page installs the production-event replay transport.
      const harness = (window as CompletionHarness).__varroE2E;
      const info = harness?.getSessionMessages(sessionID).at(-1)?.info;
      if (!harness || info?.role !== 'assistant')
        throw new Error('Missing assistant completion fixture');
      harness.replayServerEvent({
        type: 'session.status',
        properties: { sessionID, status: { type: 'busy' } },
      });
      harness.replayServerEvent({
        type: 'message.updated',
        properties: {
          info: {
            ...info,
            finish: 'stop',
            time: { ...info.time, completed: Date.now() },
          },
        },
      });
      return info.id;
    }, sessionId);

    const sampleWorkingFrames = (workingStatus: SessionStatus) =>
      page.evaluate(
        async ({ sessionID, responseID, status }) => {
          // SAFETY: The isolated E2E page installs the production-event replay transport.
          const harness = (window as CompletionHarness).__varroE2E;
          if (!harness) throw new Error('Missing completion replay transport');
          // The replay transport posts a message task, and a frame callback can
          // run before that task. Wait for delivery so samples cover only paints
          // after the runtime's (earlier-registered) bridge listener applied it.
          const delivered = new Promise<void>((resolve) => {
            const onDelivered = (event: MessageEvent<ExtensionMessage>) => {
              const message = event.data;
              if (
                message?.type !== 'server/event' ||
                message.payload.type !== 'session.status' ||
                message.payload.properties?.sessionID !== sessionID
              )
                return;
              window.removeEventListener('message', onDelivered);
              resolve();
            };
            window.addEventListener('message', onDelivered);
          });
          harness.replayServerEvent({
            type: 'session.status',
            properties: { sessionID, status },
          });
          await delivered;
          const sample = () => ({
            worked: !!document.querySelector('.trailing-assistant-summary-row'),
            rowSummary: !!document.querySelector(
              `[data-msg-id="${responseID}"] .assistant-dialog-summary`
            ),
            final: !!document.querySelector(
              `[data-msg-id="${responseID}"] .assistant-message-flow-item-final`
            ),
            slotHeight: document.querySelector('.interactive-loading-row')?.getBoundingClientRect()
              .height,
          });
          const samples: ReturnType<typeof sample>[] = [];
          const deadline = performance.now() + 800;
          while (performance.now() < deadline) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            samples.push(sample());
          }
          return samples;
        },
        { sessionID: sessionId, responseID: responseId, status: workingStatus }
      );

    for (const status of [
      { type: 'busy' },
      { type: 'retry', attempt: 1, next: Date.now() + 20_000, message: 'Retrying' },
      { type: 'busy' },
    ] satisfies SessionStatus[]) {
      const samples = await sampleWorkingFrames(status);
      await test.info().attach(`${status.type}-completion-frames`, {
        body: JSON.stringify(samples),
        contentType: 'application/json',
      });
      expect(samples.length).toBeGreaterThan(2);
      expect(
        samples.every((sample) => !sample.worked && !sample.rowSummary && !sample.final),
        JSON.stringify({ status, samples })
      ).toBe(true);
      expect(
        samples.every((sample) => sample.slotHeight === 24),
        JSON.stringify(samples)
      ).toBe(true);
      await expect(page.locator('.interactive-loading-row .loading-indicator')).toBeVisible();

      await page.evaluate((sessionID) => {
        // SAFETY: The isolated E2E page installs the production-event replay transport.
        const harness = (window as CompletionHarness).__varroE2E;
        if (!harness) throw new Error('Missing completion replay transport');
        harness.replayServerEvent({
          type: 'session.status',
          properties: { sessionID, status: { type: 'idle' } },
        });
      }, sessionId);
      await expect(page.locator('.trailing-assistant-summary-row')).toBeVisible();
      await expect(
        page.locator(`[data-msg-id="${responseId}"] .assistant-message-flow-item-final`)
      ).toBeVisible();
      await expect(page.locator('.interactive-loading-row .loading-indicator')).toHaveCount(0);
    }

    // A late fragment has no subsequent idle event to close another stream.
    const append =
      scenario === 'large-transcript'
        ? appendDeltaToLastLargeAssistant
        : appendDeltaToRapidStreaming;
    await append(page, '\n\nLast fragment after idle.');
    await expect(
      page.locator(`[data-msg-id="${responseId}"] .assistant-message-flow-item-final`)
    ).toContainText('Last fragment after idle.');
    await expect(page.locator('.trailing-assistant-summary-row')).toBeVisible();
  });
}
