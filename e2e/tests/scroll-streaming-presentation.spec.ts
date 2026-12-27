import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry, ToolPart } from '../../src/webview/types';

const SESSION = 'session-rapid-streaming-jitter';
const MESSAGE = 'message-rapid-assistant-streaming';
const ROW = `[data-msg-id="${MESSAGE}"]`;

test('a tool arriving mid-append does not inherit the elapsed reveal progress', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
  const list = page.locator('.interactive-list');
  // Initial positioning can reach the bottom before it hands off to animated follow.
  await expect(list).toBeVisible();
  await expect
    .poll(() =>
      list.evaluate(async (el) => {
        const top = el.scrollTop;
        for (let i = 0; i < 2; i++) {
          await new Promise(requestAnimationFrame);
          if (el.scrollTop !== top || el.scrollHeight - el.clientHeight - top > 1) return false;
        }
        return true;
      })
    )
    .toBe(true);
  const frames = await list.evaluate(async (element, sessionID) => {
    // SAFETY: The isolated browser fixture installs the production-event replay transport.
    const harness = (
      window as typeof window & {
        __varroE2E: {
          replayServerEvent(event: ServerEvent): void;
          getSessionMessages(id: string): MessageEntry[];
        };
      }
    ).__varroE2E;
    const previous = harness.getSessionMessages(sessionID).at(-1)!;
    const marker = element.querySelector(
      `[data-msg-id="${previous.info.id}"] .rendered-markdown p`
    )!;
    const messageID = 'next-append-step';
    const info = { ...previous.info, id: messageID, time: { created: Date.now() } };
    harness.replayServerEvent({ type: 'message.updated', properties: { info } });
    harness.replayServerEvent({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'next-append-text',
          messageID,
          sessionID,
          type: 'text',
          text: 'I will inspect the files and check how the new configuration is loaded before making changes.',
        },
      },
    });
    harness.replayServerEvent({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'next-append-tool',
          messageID,
          sessionID,
          type: 'tool',
          tool: 'bash',
          callID: 'append-call',
          state: { status: 'running', input: { command: 'pwd' }, time: { start: Date.now() } },
        },
      },
    });
    const samples = [];
    for (let i = 0; i < 80; i++) {
      const at = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      samples.push({
        at,
        top: marker.getBoundingClientRect().top,
        preview: !!element.querySelector('[data-activity-part-id="next-append-tool"]'),
        gap: element.scrollHeight - element.clientHeight - element.scrollTop,
      });
    }
    return samples;
  }, SESSION);
  const arrival = frames.findIndex((frame) => frame.preview);
  expect(arrival).toBeGreaterThan(0);
  expect(frames[0]!.top - frames.at(-1)!.top).toBeGreaterThan(40);
  for (const [index, frame] of frames.entries()) {
    if (!index) continue;
    const previous = frames[index - 1]!;
    const elapsed = Math.max(
      frame.at - previous.at,
      previous.at - (frames[index - 2]?.at ?? previous.at)
    );
    expect(
      previous.top - frame.top,
      JSON.stringify(frames.slice(index - 1, index + 1))
    ).toBeLessThanOrEqual(1.1 * elapsed + 2);
  }
  expect(frames.at(-1)!.gap).toBeLessThanOrEqual(1);
});

// Live previews share a 1,200 ms deadline. Exercise both sides of it even on slow frames.
const previewDeadlineMs = 1_200;
for (const { width, toolCount, afterDeadline = false } of [
  { width: 390, toolCount: 3 },
  { width: 1280, toolCount: 3 },
  { width: 390, toolCount: 32 },
  { width: 1280, toolCount: 32 },
  { width: 390, toolCount: 128 },
  { width: 1280, toolCount: 128 },
  { width: 1280, toolCount: 3, afterDeadline: true },
]) {
  test(`queues ${toolCount} tools, then streams and follows smoothly at ${width}px${afterDeadline ? ' after the preview deadline' : ''}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
    await page.waitForTimeout(300);
    const recording = page.evaluate(
      async ({ sessionID, messageID, count, delayMs }) => {
        // SAFETY: The isolated browser fixture installs this event transport and canonical mock store.
        const harness = (
          window as typeof window & {
            __varroE2E: {
              replayServerEvent: (event: ServerEvent) => void;
              getSessionMessages: (id: string) => MessageEntry[];
            };
          }
        ).__varroE2E;
        const list = document.querySelector<HTMLElement>('.interactive-list')!;
        const marker = document.querySelector<HTMLElement>(
          `[data-msg-id="${messageID}"] .rendered-markdown p`
        )!;
        const tools: ToolPart[] = Array.from({ length: count }, (_, index) => ({
          id: `preview-tool-${index}`,
          messageID,
          sessionID,
          type: 'tool',
          tool: 'read',
          callID: `preview-call-${index}`,
          state: {
            status: 'running',
            input: { filePath: `/workspace/file-${index}.ts` },
            time: { start: Date.now() },
          },
        }));
        const finalText = Array.from(
          { length: 20 },
          (_, index) =>
            `Readable paragraph ${index}. This answer arrives in one burst and should grow in paced chunks while the viewport follows.`
        ).join('\n\n');
        const started = performance.now();
        let firstPreviewAt: number | undefined;
        let contentAt = 0;
        const result = [];
        // A speed-limited follow can take longer than the text queue. Record its full
        // settling path, including every frame after the answer stops growing.
        for (let frame = 0; frame < 360; frame += 1) {
          if (frame === 0) {
            for (const part of tools)
              harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
          }
          if (frame === 2) {
            for (const part of tools) {
              harness.replayServerEvent({
                type: 'message.part.updated',
                properties: {
                  part: {
                    ...part,
                    state: {
                      status: 'completed' as const,
                      input: part.state.input,
                      title: 'Read source',
                      output: 'contents',
                      metadata: {},
                      time: { start: Date.now() - 30, end: Date.now() },
                    },
                  },
                },
              });
            }
          }
          if (
            !contentAt &&
            firstPreviewAt !== undefined &&
            performance.now() - started >= firstPreviewAt + delayMs
          ) {
            contentAt = performance.now() - started;
            harness.replayServerEvent({
              type: 'message.part.updated',
              properties: {
                part: {
                  id: 'preview-answer',
                  messageID,
                  sessionID,
                  type: 'text',
                  text: finalText,
                },
              },
            });
            const info = harness
              .getSessionMessages(sessionID)
              .find((entry) => entry.info.id === messageID)!.info;
            if (info.role !== 'assistant') throw new Error('Expected assistant fixture');
            harness.replayServerEvent({
              type: 'message.updated',
              properties: {
                info: { ...info, finish: 'stop', time: { ...info.time, completed: Date.now() } },
              },
            });
            harness.replayServerEvent({
              type: 'session.status',
              properties: { sessionID, status: { type: 'idle' } },
            });
          }
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const items = [
            ...document.querySelectorAll<HTMLElement>('[data-activity-part-id^="preview-tool-"]'),
          ];
          const answer = document.querySelector(
            `[data-assistant-render-key="part:preview-answer"] .rendered-markdown`
          );
          const at = performance.now() - started;
          if (firstPreviewAt === undefined && items[0]?.getBoundingClientRect().height) {
            firstPreviewAt = at;
          }
          result.push({
            at,
            firstPreviewAt,
            top: list.scrollTop,
            height: list.scrollHeight,
            mountedRows: list.querySelectorAll('[data-msg-id]').length,
            anchorTop: marker.getBoundingClientRect().top,
            connected: marker.isConnected,
            preview: items.length,
            previewIds: items.map((item) => item.dataset.activityPartId!),
            innerTop: items[0]?.closest('.assistant-active-activity-items')?.scrollTop ?? null,
            exiting: items.some((item) => item.classList.contains('is-exiting')),
            textLength: answer?.textContent?.length ?? 0,
            contentAt,
            distance: list.scrollHeight - list.clientHeight - list.scrollTop,
          });
          if (
            frame >= 190 &&
            answer?.textContent?.includes('Readable paragraph 19.') &&
            result.slice(-3).every((sample) => sample.distance <= 2)
          )
            break;
        }
        return result;
      },
      {
        sessionID: SESSION,
        messageID: MESSAGE,
        count: toolCount,
        // Leave room for 20+ preview samples on slower hosts before the early answer.
        delayMs: afterDeadline ? 1_500 : 1_050,
      }
    );
    await expect(page.locator('[data-activity-part-id^="preview-tool-"]').first()).toBeVisible();
    await page
      .locator('[data-activity-part-id^="preview-tool-"]')
      .first()
      .evaluate(async (element) => {
        await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
      });
    await page.screenshot({ path: testInfo.outputPath('preview.png') });
    const samples = await recording;
    await writeFile(
      testInfo.outputPath('presentation-frames.json'),
      JSON.stringify(samples, null, 2)
    );
    await testInfo.attach('presentation-frames.json', {
      body: JSON.stringify(samples, null, 2),
      contentType: 'application/json',
    });
    await page.screenshot({ path: testInfo.outputPath('completed.png') });

    const preview = samples.filter((sample) => sample.preview > 0 && !sample.exiting);
    expect(preview.length).toBeGreaterThan(20);
    expect(preview.at(-1)!.at - preview[0]!.at).toBeGreaterThan(400);
    expect(samples.every((sample) => sample.preview <= 1)).toBe(true);
    const seen = new Map<string, number>();
    for (const sample of samples) {
      const entering = sample.previewIds.filter((id) => !seen.has(id));
      expect(entering.length, `Admission at ${sample.at} ms`).toBeLessThanOrEqual(1);
      for (const id of entering) seen.set(id, sample.at);
    }
    const admissions = [...seen.values()];
    const { contentAt, firstPreviewAt } = samples.at(-1)!;
    expect(firstPreviewAt).toBeDefined();
    expect(contentAt).toBeGreaterThan(0);
    const elapsed = contentAt - firstPreviewAt!;
    if (afterDeadline) {
      expect(elapsed).toBeGreaterThan(previewDeadlineMs);
      expect(admissions).toHaveLength(2);
      expect(admissions[1]!).toBeLessThan(contentAt);
    } else {
      expect(elapsed).toBeLessThan(previewDeadlineMs);
      expect(admissions).toHaveLength(1);
    }
    expect(
      admissions.every((at, index) => index === 0 || at - admissions[index - 1]! >= 90),
      JSON.stringify(admissions)
    ).toBe(true);
    const innerJumps = samples.flatMap((sample, index) => {
      const previous = samples[index - 1];
      if (
        !previous ||
        sample.exiting ||
        previous.exiting ||
        sample.innerTop === null ||
        previous.innerTop === null
      )
        return [];
      return sample.innerTop - previous.innerTop > 32 ? [{ previous, sample }] : [];
    });
    expect(innerJumps).toEqual([]);
    expect(samples.some((sample) => sample.preview > 0 && sample.textLength > 0)).toBe(false);
    const firstText = samples.find((sample) => sample.textLength > 0)!;
    expect(firstText.at - firstText.contentAt).toBeLessThan(300);
    expect(
      new Set(samples.filter((sample) => sample.textLength > 0).map((sample) => sample.textLength))
        .size
    ).toBeGreaterThan(3);
    expect(samples.every((sample) => sample.connected)).toBe(true);
    expect(Math.max(...samples.map((sample) => sample.mountedRows))).toBeLessThan(40);
    const reversals = samples.flatMap((sample, index) =>
      index > 0 && sample.top < samples[index - 1]!.top - 2
        ? [{ previous: samples[index - 1], sample }]
        : []
    );
    expect(reversals).toEqual([]);
    // After content stops growing, easing still advances toward the measured bottom over several frames.
    const settling = samples.filter(
      (sample, index) =>
        index > 1 &&
        sample.textLength > 0 &&
        sample.height === samples[index - 1]!.height &&
        sample.height === samples[index - 2]!.height &&
        sample.top > samples[index - 1]!.top + 0.5
    );
    expect(settling.length).toBeGreaterThan(2);
    expect(samples.at(-1)!.distance).toBeLessThanOrEqual(2);
    await expect(page.locator(`${ROW} .rendered-markdown`).last()).toContainText(
      'Readable paragraph 19.'
    );
    await expect(page.locator('.streaming-markdown-pending')).toHaveCount(0);
    await page.locator(`${ROW} .assistant-activity-summary`).click();
    await expect(page.locator(`${ROW} .assistant-activity-detail`)).toHaveCount(toolCount);
  });
}

test('alternates a long-running tool with queued tools in one-second previews', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
  const samples = await page.evaluate(
    async ({ sessionID, messageID }) => {
      // SAFETY: This isolated fixture exposes its event transport and canonical session snapshots.
      const harness = (
        window as typeof window & {
          __varroE2E: {
            replayServerEvent: (event: ServerEvent) => void;
            getSessionMessages: (id: string) => MessageEntry[];
          };
        }
      ).__varroE2E;
      const startedAt = Date.now();
      for (const id of ['long', 'two', 'three']) {
        const part: ToolPart = {
          id: `rotation-${id}`,
          callID: `rotation-${id}-call`,
          type: 'tool',
          tool: 'grep',
          messageID,
          sessionID,
          state: { status: 'running', input: { pattern: id }, time: { start: startedAt } },
        };
        harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
      }
      const started = performance.now();
      const frames = [];
      while (performance.now() - started < 6_600) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const items = [
          ...document.querySelectorAll<HTMLElement>('[data-activity-part-id^="rotation-"]'),
        ];
        frames.push({
          at: performance.now() - started,
          ids: items.map((item) => item.dataset.activityPartId!),
          exiting: items.some((item) => item.classList.contains('is-exiting')),
          verb: document.querySelector('.interactive-loading-row .loading-verb')?.textContent,
          statusReserved: document
            .querySelector('.interactive-loading-row')
            ?.classList.contains('is-reserved'),
        });
      }
      const tools = harness
        .getSessionMessages(sessionID)
        .flatMap((message) => message.parts)
        .filter(
          (part): part is ToolPart => part.type === 'tool' && part.id.startsWith('rotation-')
        );
      return { frames, statuses: tools.map((part) => part.state.status) };
    },
    { sessionID: SESSION, messageID: MESSAGE }
  );
  expect(samples.frames.every((sample) => sample.ids.length <= 1 && !sample.exiting)).toBe(true);
  expect(
    samples.frames
      .filter((sample) => sample.ids.length === 1)
      .every((sample) => sample.verb !== 'Waiting' && sample.statusReserved)
  ).toBe(true);
  const changes = samples.frames.filter(
    (sample, index) =>
      sample.ids.length === 1 && sample.ids[0] !== samples.frames[index - 1]?.ids[0]
  );
  expect(changes.map((sample) => sample.ids[0])).toEqual([
    'rotation-long',
    'rotation-two',
    'rotation-long',
    'rotation-three',
    'rotation-long',
  ]);
  expect(changes[1]!.at).toBeGreaterThanOrEqual(2_950);
  for (let index = 2; index < changes.length; index += 1) {
    const elapsed = changes[index]!.at - changes[index - 1]!.at;
    expect(elapsed).toBeGreaterThanOrEqual(950);
    expect(elapsed).toBeLessThan(1_250);
  }
  expect(samples.statuses).toEqual(['running', 'running', 'running']);
});

test('keeps running tools on both sides of text in place', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
  const frames = await page.evaluate(
    async ({ sessionID, messageID }) => {
      // SAFETY: This isolated fixture exposes its typed event transport.
      const harness = (
        window as typeof window & {
          __varroE2E: { replayServerEvent: (event: ServerEvent) => void };
        }
      ).__varroE2E;
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      const startedAt = Date.now();
      const send = (part: MessageEntry['parts'][number]) =>
        harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
      const running = (id: string): ToolPart => ({
        id: `split-${id}`,
        callID: `split-${id}-call`,
        type: 'tool',
        tool: 'bash',
        messageID,
        sessionID,
        state: { status: 'running', input: { command: id }, time: { start: startedAt } },
      });
      const above = running('above');
      const below = running('below');
      send(above);
      send({
        id: 'split-text',
        messageID,
        sessionID,
        type: 'text',
        text: 'The first run never came back, so both are checked together.',
      });
      send(below);
      const started = performance.now();
      const samples = [];
      let completed = false;
      while (performance.now() - started < 8_000) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const at = performance.now() - started;
        samples.push({
          at,
          completed,
          scrollTop: list.scrollTop,
          textTop: document
            .querySelector('[data-assistant-render-key="part:split-text"]')
            ?.getBoundingClientRect().top,
          ids: [...document.querySelectorAll<HTMLElement>('[data-activity-part-id^="split-"]')].map(
            (item) => item.dataset.activityPartId
          ),
        });
        if (!completed && at > 7_000) {
          completed = true;
          send({
            ...above,
            state: {
              status: 'completed',
              input: above.state.input,
              output: 'done',
              title: 'above',
              metadata: {},
              time: { start: startedAt, end: Date.now() },
            },
          });
        }
      }
      return samples;
    },
    { sessionID: SESSION, messageID: MESSAGE }
  );
  await writeFile(testInfo.outputPath('split-frames.json'), JSON.stringify(frames, null, 2));
  // Rotation would begin after the first tool has run for three seconds.
  const settled = frames.filter((frame) => frame.at > 2_500 && !frame.completed);
  expect(settled.length).toBeGreaterThan(20);
  expect(new Set(settled.map((frame) => frame.ids.join()))).toEqual(
    new Set(['split-above,split-below'])
  );
  expect(new Set(settled.map((frame) => frame.textTop)).size).toBe(1);
  expect(new Set(settled.map((frame) => frame.scrollTop)).size).toBe(1);
  const completed = frames.filter((frame) => frame.completed);
  expect(completed.at(-1)!.ids).toEqual(['split-below']);
  expect(Math.min(...completed.map((frame) => frame.scrollTop))).toBeGreaterThanOrEqual(
    settled[0]!.scrollTop - 1
  );
});

test('keeps running tools in place after the view is hidden and restored', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
  const frames = await page.evaluate(
    async ({ sessionID, messageID }) => {
      // SAFETY: This isolated fixture exposes its typed event transport.
      const harness = (
        window as typeof window & {
          __varroE2E: { replayServerEvent: (event: ServerEvent) => void };
        }
      ).__varroE2E;
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      const send = (part: MessageEntry['parts'][number]) =>
        harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
      const running = (id: string): ToolPart => ({
        id: `hide-${id}`,
        callID: `hide-${id}-call`,
        type: 'tool',
        tool: 'bash',
        messageID,
        sessionID,
        state: { status: 'running', input: { command: id }, time: { start: Date.now() } },
      });
      const setHidden = (value: boolean) => {
        Object.defineProperty(document, 'hidden', { configurable: true, value });
        document.dispatchEvent(new Event('visibilitychange'));
      };
      send(running('above'));
      send({
        id: 'hide-text',
        messageID,
        sessionID,
        type: 'text',
        text: 'Both runs are checked together.',
      });
      send(running('below'));
      const started = performance.now();
      const samples = [];
      let phase: 'before' | 'hidden' | 'after' = 'before';
      while (performance.now() - started < 6_000) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const at = performance.now() - started;
        samples.push({
          at,
          phase,
          scrollTop: list.scrollTop,
          textTop: document
            .querySelector('[data-assistant-render-key="part:hide-text"]')
            ?.getBoundingClientRect().top,
          ids: [...document.querySelectorAll<HTMLElement>('[data-activity-part-id^="hide-"]')]
            .map((item) => item.dataset.activityPartId)
            .join(),
        });
        if (phase === 'before' && at > 2_500) {
          phase = 'hidden';
          setHidden(true);
        } else if (phase === 'hidden' && at > 3_500) {
          phase = 'after';
          setHidden(false);
        }
      }
      Reflect.deleteProperty(document, 'hidden');
      return samples;
    },
    { sessionID: SESSION, messageID: MESSAGE }
  );
  const settled = frames.filter((frame) => frame.at > 2_000);
  expect(new Set(settled.map((frame) => frame.phase))).toEqual(
    new Set(['before', 'hidden', 'after'])
  );
  expect(new Set(settled.map((frame) => frame.ids))).toEqual(new Set(['hide-above,hide-below']));
  expect(new Set(settled.map((frame) => frame.textTop)).size).toBe(1);
  expect(new Set(settled.map((frame) => frame.scrollTop)).size).toBe(1);
});

for (const count of [1, 3]) {
  test(`bottom follow finishes across preview slots with ${count} running ${count === 1 ? 'tool' : 'tools'}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 504, height: 800 });
    await page.clock.install();
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
    await page.evaluate(
      ({ sessionID, messageID, toolCount }) => {
        // SAFETY: The isolated fixture exposes the server event replay transport.
        const harness = (
          window as typeof window & {
            __varroE2E: { replayServerEvent: (event: ServerEvent) => void };
          }
        ).__varroE2E;
        const start = Date.now();
        for (let index = 0; index <= toolCount; index++) {
          const id = `follow-${index}`;
          const part: ToolPart = {
            id,
            callID: id,
            type: 'tool',
            tool: 'grep',
            messageID,
            sessionID,
            state:
              index === 0
                ? {
                    status: 'completed',
                    input: { pattern: id },
                    output: 'match',
                    title: id,
                    metadata: {},
                    time: { start: start - 100, end: start },
                  }
                : { status: 'running', input: { pattern: id }, time: { start } },
          };
          harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
        }
      },
      { sessionID: SESSION, messageID: MESSAGE, toolCount: count }
    );
    await page.clock.runFor(2999);
    const row = list.locator(ROW);
    await expect(row.locator('.assistant-activity-summary')).toContainText('Explored');
    const sample = () =>
      list.evaluate((element) => ({
        gap: element.scrollHeight - element.clientHeight - element.scrollTop,
        id: element.querySelector<HTMLElement>('[data-activity-part-id^="follow-"]')?.dataset
          .activityPartId,
      }));
    expect(await sample()).toEqual({ gap: 0, id: 'follow-1' });
    // Grow the answer just before the first swap, while follow is eight pixels behind.
    await row.locator('.rendered-markdown').evaluate(async (el) => {
      el.style.paddingBottom = '8px';
      await new Promise<void>((resolve) => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve();
        });
        observer.observe(el);
      });
    });
    expect((await sample()).gap).toBe(8);
    await page.clock.runFor(1);
    // Deliver fewer than 30 animation frames per slot. A collapse hold renewed by
    // each swap would freeze the gap until the running tools finish.
    const frames = [];
    for (let i = 0; i < 40; i++) {
      await page.clock.fastForward(100);
      frames.push(await sample());
    }
    const slots = frames.filter((frame, i, all) => frame.id !== all[i - 1]?.id);
    expect(slots.map((frame) => frame.id)).toEqual(
      count === 1 ? ['follow-1'] : ['follow-2', 'follow-1', 'follow-3', 'follow-1']
    );
    expect(
      Math.max(...frames.slice(20).map((frame) => frame.gap)),
      JSON.stringify(frames.map(({ gap }) => gap))
    ).toBeLessThanOrEqual(1);
  });
}

test('keeps a single Explored summary across hidden tools, rotation, and completion', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
  const result = await page.evaluate(
    async ({ sessionID, messageID }) => {
      // SAFETY: This isolated fixture exposes its typed event transport.
      const harness = (
        window as typeof window & {
          __varroE2E: { replayServerEvent: (event: ServerEvent) => void };
        }
      ).__varroE2E;
      const startedAt = Date.now();
      const tools = ['before', 'long', 'next', 'after'].map((id): ToolPart => ({
        id: `single-group-${id}`,
        callID: `single-group-${id}-call`,
        type: 'tool',
        tool: 'grep',
        messageID,
        sessionID,
        state:
          id === 'before' || id === 'after'
            ? {
                status: 'completed',
                input: { pattern: id },
                output: 'Found matches',
                title: id,
                metadata: {},
                time: { start: startedAt - 100, end: startedAt },
              }
            : { status: 'running', input: { pattern: id }, time: { start: startedAt } },
      }));
      for (const part of tools) {
        harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
      }
      const row = document.querySelector(`[data-msg-id="${messageID}"]`)!;
      const frames = [];
      const started = performance.now();
      let tray: Element | null = null;
      while (performance.now() - started < 6_600) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const currentTray = row.querySelector('.assistant-active-activity-tray');
        tray ??= currentTray;
        const activeItem = currentTray?.querySelector<HTMLElement>(
          '.assistant-active-activity-item'
        );
        frames.push({
          at: performance.now() - started,
          sameTray: currentTray === tray,
          opacity: activeItem ? getComputedStyle(activeItem).opacity : null,
          height: activeItem?.getBoundingClientRect().height ?? 0,
          summaries: [...row.querySelectorAll('.assistant-activity-summary')].map(
            (summary) => summary.textContent
          ),
          ids: [...row.querySelectorAll<HTMLElement>('.assistant-active-activity-item')].map(
            (item) => item.dataset.activityPartId
          ),
        });
      }
      for (const part of tools) {
        if (part.state.status !== 'running') continue;
        const completed: ToolPart = {
          ...part,
          state: {
            status: 'completed',
            input: part.state.input,
            output: 'Found matches',
            title: part.id,
            metadata: {},
            time: { start: startedAt, end: Date.now() },
          },
        };
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: { part: completed },
        });
      }
      return frames;
    },
    { sessionID: SESSION, messageID: MESSAGE }
  );
  expect(result.every((frame) => frame.summaries.length <= 1 && frame.ids.length <= 1)).toBe(true);
  expect(
    result.every((frame) => frame.summaries.every((summary) => !summary?.includes('Exploring')))
  ).toBe(true);
  expect(result.some((frame) => frame.ids.includes('single-group-long'))).toBe(true);
  expect(result.some((frame) => frame.ids.includes('single-group-next'))).toBe(true);
  const rotating = result.filter((frame) => frame.at > 2_900);
  expect(rotating.every((frame) => frame.sameTray && frame.opacity === '1')).toBe(true);
  expect(Math.min(...rotating.map((frame) => frame.height))).toBeGreaterThan(0);
  expect(new Set(rotating.map((frame) => frame.height)).size).toBe(1);
  await expect(page.locator(`${ROW} .assistant-active-activity-item`)).toHaveCount(0);
  await expect(page.locator(`${ROW} .assistant-activity-summary`)).toHaveCount(1);
  await expect(page.locator(`${ROW} .assistant-activity-summary`)).toContainText(
    'Explored: 4 searches'
  );
});

for (const status of ['running', 'completed'] as const) {
  test(`replaces a completed preview with a ${status} tool without blinking`, async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
    const frames = await page.evaluate(
      async ({ sessionID, messageID, replacementStatus }) => {
        // SAFETY: The isolated fixture exposes its typed event transport.
        const harness = (
          window as typeof window & {
            __varroE2E: { replayServerEvent: (event: ServerEvent) => void };
          }
        ).__varroE2E;
        const now = Date.now();
        for (const id of ['first', 'next']) {
          const part: ToolPart = {
            id: `replacement-${id}`,
            callID: `replacement-${id}-call`,
            type: 'tool',
            tool: 'grep',
            messageID,
            sessionID,
            state:
              id === 'next' && replacementStatus === 'running'
                ? { status: 'running', input: { pattern: id }, time: { start: now } }
                : {
                    status: 'completed',
                    input: { pattern: id },
                    title: id,
                    output: 'Found matches',
                    metadata: {},
                    time: { start: now - 1_000, end: now },
                  },
          };
          harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
        }
        const row = document.querySelector(`[data-msg-id="${messageID}"]`)!;
        const started = performance.now();
        let tray: Element | null = null;
        let replacedAt: number | undefined;
        const samples = [];
        while (performance.now() - started < 2_500) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const currentTray = row.querySelector('.assistant-active-activity-tray');
          tray ??= currentTray;
          const item = currentTray?.querySelector<HTMLElement>('.assistant-active-activity-item');
          const id = item?.dataset.activityPartId;
          const at = performance.now() - started;
          if (id === 'replacement-next') replacedAt ??= at;
          if (at > 500) {
            samples.push({
              id,
              sameTray: currentTray === tray,
              height: item?.getBoundingClientRect().height ?? 0,
              opacity: item ? getComputedStyle(item).opacity : null,
              animating: !!item?.matches('.is-entering, .is-exiting'),
            });
          }
          if (replacedAt !== undefined && at - replacedAt > 300) break;
        }
        return samples;
      },
      { sessionID: SESSION, messageID: MESSAGE, replacementStatus: status }
    );
    expect([...new Set(frames.map((frame) => frame.id))]).toEqual([
      'replacement-first',
      'replacement-next',
    ]);
    expect(frames.every((frame) => frame.sameTray && !frame.animating)).toBe(true);
    expect(Math.min(...frames.map((frame) => frame.height))).toBeGreaterThan(0);
    expect(new Set(frames.map((frame) => frame.height)).size).toBe(1);
    for (const frame of frames) {
      expect(frame.opacity).toBe(
        frame.id === 'replacement-next' && status === 'running' ? '1' : '0.82'
      );
    }
  });
}

test('reduced motion keeps one running tool per block in place without rotating', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
  const frames = await page.evaluate(
    async ({ sessionID, messageID }) => {
      // SAFETY: This isolated fixture exposes its typed event transport.
      const harness = (
        window as typeof window & {
          __varroE2E: { replayServerEvent: (event: ServerEvent) => void };
        }
      ).__varroE2E;
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      const startedAt = Date.now();
      const send = (part: MessageEntry['parts'][number]) =>
        harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
      const running = (id: string): ToolPart => ({
        id: `reduced-${id}`,
        callID: `reduced-${id}-call`,
        type: 'tool',
        tool: 'bash',
        messageID,
        sessionID,
        state: { status: 'running', input: { command: id }, time: { start: startedAt } },
      });
      const below = running('below');
      send(running('above'));
      send({
        id: 'reduced-text',
        messageID,
        sessionID,
        type: 'text',
        text: 'Both runs are checked together.',
      });
      send(below);
      send(running('next'));
      const started = performance.now();
      const samples = [];
      let completed = false;
      while (performance.now() - started < 6_500) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const at = performance.now() - started;
        samples.push({
          at,
          completed,
          scrollTop: list.scrollTop,
          textTop: document
            .querySelector('[data-assistant-render-key="part:reduced-text"]')
            ?.getBoundingClientRect().top,
          ids: [...document.querySelectorAll<HTMLElement>('[data-activity-part-id^="reduced-"]')]
            .map((item) => item.dataset.activityPartId)
            .join(),
        });
        if (!completed && at > 5_500) {
          completed = true;
          send({
            ...below,
            state: {
              status: 'completed',
              input: below.state.input,
              output: 'done',
              title: 'below',
              metadata: {},
              time: { start: startedAt, end: Date.now() },
            },
          });
        }
      }
      return samples;
    },
    { sessionID: SESSION, messageID: MESSAGE }
  );
  // Rotation would begin after three seconds.
  const settled = frames.filter((frame) => frame.at > 1_000 && !frame.completed);
  expect(new Set(settled.map((frame) => frame.ids))).toEqual(
    new Set(['reduced-above,reduced-below'])
  );
  expect(new Set(settled.map((frame) => frame.textTop)).size).toBe(1);
  expect(new Set(settled.map((frame) => frame.scrollTop)).size).toBe(1);
  expect(frames.at(-1)!.ids).toBe('reduced-above,reduced-next');
  expect(frames.at(-1)!.textTop).toBe(settled[0]!.textTop);
});

for (const destination of ['same message', 'next message'] as const) {
  test(`reduced motion holds painted content when text in the ${destination} replaces a tool`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
    await page.waitForTimeout(300);
    const frames = await page.evaluate(
      async ({ sessionID, messageID, nextMessage }) => {
        // SAFETY: This isolated fixture exposes its event transport and canonical session snapshots.
        const harness = (
          window as typeof window & {
            __varroE2E: {
              replayServerEvent: (event: ServerEvent) => void;
              getSessionMessages: (id: string) => MessageEntry[];
            };
          }
        ).__varroE2E;
        const list = document.querySelector<HTMLElement>('.interactive-list')!;
        const marker = document.querySelector<HTMLElement>(
          `[data-msg-id="${messageID}"] .rendered-markdown p`
        )!;
        const send = (part: MessageEntry['parts'][number]) =>
          harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
        const start = Date.now();
        const tool: ToolPart = {
          id: 'handoff-tool',
          callID: 'handoff-call',
          type: 'tool',
          tool: 'bash',
          messageID,
          sessionID,
          state: { status: 'running', input: { command: 'npm test' }, time: { start } },
        };
        send(tool);
        const started = performance.now();
        const samples = [];
        let step = 0;
        while (performance.now() - started < 3_000) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const at = performance.now() - started;
          samples.push({
            at,
            step,
            top: list.scrollTop,
            distance: list.scrollHeight - list.clientHeight - list.scrollTop,
            markerTop: marker.getBoundingClientRect().top,
            cards: document.querySelectorAll('.assistant-active-activity-item').length,
          });
          if (step === 0 && at > 1_000) {
            step = 1;
            send({
              ...tool,
              state: {
                status: 'completed',
                input: tool.state.input,
                output: 'ok',
                title: 'npm test',
                metadata: {},
                time: { start, end: Date.now() },
              },
            });
          } else if (step === 1 && at > 1_100) {
            step = 2;
            let textMessageID = messageID;
            if (nextMessage) {
              const info = harness
                .getSessionMessages(sessionID)
                .find((entry) => entry.info.id === messageID)!.info;
              if (info.role !== 'assistant') throw new Error('Expected assistant fixture');
              textMessageID = 'message-reduced-handoff-next';
              harness.replayServerEvent({
                type: 'message.updated',
                properties: {
                  info: {
                    ...info,
                    finish: 'tool-calls',
                    time: { ...info.time, completed: Date.now() },
                  },
                },
              });
              harness.replayServerEvent({
                type: 'message.updated',
                properties: {
                  info: { ...info, id: textMessageID, time: { created: Date.now() } },
                },
              });
            }
            send({
              id: 'handoff-text',
              messageID: textMessageID,
              sessionID,
              type: 'text',
              text: 'The run is accounted for.',
            });
          }
        }
        return samples;
      },
      { sessionID: SESSION, messageID: MESSAGE, nextMessage: destination === 'next message' }
    );
    const running = frames.filter((frame) => frame.at > 700 && frame.step === 0);
    expect(running.every((frame) => frame.cards === 1)).toBe(true);
    expect(frames.at(-1)!.cards).toBe(0);
    const after = frames.filter((frame) => frame.at > 700);
    const reversals = after.filter(
      (frame, index) => index > 0 && frame.top < after[index - 1]!.top - 0.5
    );
    expect(reversals).toEqual([]);
    // The text is shorter than the card it replaces, so only the returning status row adds height.
    expect(running[0]!.markerTop - frames.at(-1)!.markerTop).toBeLessThanOrEqual(16);
    expect(frames.at(-1)!.distance).toBeLessThanOrEqual(1);
  });
}

test('reduced motion publishes available text without a paced reveal', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  await expect(page.locator(`${ROW} .rendered-markdown`)).toHaveText('Starting...');
  await page.evaluate(
    ({ sessionID, messageID }) => {
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'message.part.delta',
            properties: {
              sessionID,
              messageID,
              partID: `${messageID}-text-1`,
              field: 'text',
              delta: '\n\nReduced motion content is ready.',
            },
          },
        },
        '*'
      );
    },
    { sessionID: SESSION, messageID: MESSAGE }
  );
  await expect(page.locator(`${ROW} .rendered-markdown`)).toContainText(
    'Reduced motion content is ready.'
  );
});
