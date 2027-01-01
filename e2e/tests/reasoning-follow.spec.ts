import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { ExtensionMessage, ServerEvent } from '../../src/shared/protocol';
import type {
  AssistantMessage,
  Message,
  MessageEntry,
  Part,
  Session,
} from '../../src/webview/types';
import { installPlaybackCapture, waitForAnimationFrames } from './helpers';

const SESSION_ID = 'session-tool-cards';
const PART_ID = 'reasoning-follow';

const paragraphs = (count: number) =>
  Array.from(
    { length: count },
    (_, index) => `Reasoning paragraph ${index + 1} explains the next implementation step.`
  ).join('\n\n');

async function updateReasoning(page: Page, count: number, completed = false) {
  await page.evaluate(
    ({ sessionID, partID, text, done }) => {
      // SAFETY: The isolated harness installs these mock message accessors.
      const harness = (
        window as typeof window & {
          __varroE2E: {
            getSessionMessages: (id: string) => Array<{ info: Message; parts: Part[] }>;
            updateMessageInfo: (info: Message) => void;
            updateMessagePart: (part: Part) => void;
            updateSessionStatus: (id: string, status: { type: 'busy' }) => void;
          };
        }
      ).__varroE2E;
      const info = harness
        .getSessionMessages(sessionID)
        .map((message) => message.info)
        .find((message) => message.role === 'assistant');
      if (info?.role !== 'assistant') throw new Error('Assistant fixture is missing');
      const post = (payload: ServerEvent) =>
        window.postMessage({ type: 'server/event', payload }, '*');
      const part: Part = {
        id: partID,
        sessionID,
        messageID: info.id,
        type: 'reasoning',
        text,
        time: done ? { start: 1_000, end: 4_000 } : { start: 1_000 },
      };
      // History refreshes must return the same live message as the events.
      harness.updateMessagePart(part);
      if (info.time.completed !== undefined) {
        const live: Message = { ...info, time: { created: info.time.created } };
        harness.updateSessionStatus(sessionID, { type: 'busy' });
        harness.updateMessageInfo(live);
        post({ type: 'message.updated', properties: { info: live } });
        post({ type: 'session.status', properties: { sessionID, status: { type: 'busy' } } });
      }
      post({ type: 'message.part.updated', properties: { part } });
    },
    { sessionID: SESSION_ID, partID: PART_ID, text: paragraphs(count), done: completed }
  );
}

test('follows expanded live reasoning like the transcript', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  await expect(page.locator('.assistant-activity-summary')).toHaveCount(1);
  await updateReasoning(page, 20);

  const box = page.locator('.assistant-active-activity-item .chat-thinking-box');
  const header = box.locator('.thinking-header');
  const viewport = box.locator('.thinking-content');
  const distance = () =>
    viewport.evaluate((element) =>
      Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop)
    );
  const top = () => viewport.evaluate((element) => element.scrollTop);
  await expect(header).toBeVisible();

  // The first painted frame already shows the latest line.
  const opening = await header.evaluate(async (element) => {
    // SAFETY: The reasoning header is a native button.
    (element as HTMLButtonElement).click();
    const samples: number[] = [];
    for (let frame = 0; frame < 6; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const content = element.parentElement!.querySelector<HTMLElement>('.thinking-content')!;
      samples.push(content.scrollHeight - content.clientHeight - content.scrollTop);
    }
    return samples;
  });
  expect(
    opening.every((value) => Math.abs(value) <= 1),
    JSON.stringify(opening)
  ).toBe(true);

  const mounted = await viewport.elementHandle();
  await viewport.evaluate((element) => {
    const samples: number[] = [element.scrollTop];
    // SAFETY: The test owns this sample list in its isolated page.
    (window as typeof window & { reasoningTops: number[] }).reasoningTops = samples;
    const sample = () => {
      samples.push(element.scrollTop);
      if (samples.length < 90) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await updateReasoning(page, 22);
  await expect(viewport).toContainText('Reasoning paragraph 22');
  await expect.poll(distance).toBeLessThanOrEqual(1);
  expect(await mounted!.evaluate((element) => element.isConnected)).toBe(true);
  const tops = await page.evaluate(
    () =>
      // SAFETY: The preceding evaluation installed this sample list.
      (window as typeof window & { reasoningTops: number[] }).reasoningTops
  );
  expect(
    tops.every((value, index) => index === 0 || value >= tops[index - 1]!),
    JSON.stringify(tops)
  ).toBe(true);
  expect(new Set(tops).size, JSON.stringify(tops)).toBeGreaterThan(4);

  await viewport.hover();
  await page.mouse.wheel(0, -60);
  await expect.poll(distance).toBeGreaterThan(30);
  await waitForAnimationFrames(page, 10);
  const reading = await top();
  await updateReasoning(page, 26);
  await expect(viewport).toContainText('Reasoning paragraph 26');
  await waitForAnimationFrames(page, 20);
  expect(await top()).toBe(reading);

  await page.mouse.wheel(0, 5_000);
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await updateReasoning(page, 30);
  await expect(viewport).toContainText('Reasoning paragraph 30');
  await expect.poll(distance).toBeLessThanOrEqual(1);

  // Reopening follows again; a narrower view stays at the latest line.
  await header.click();
  await expect(viewport).toHaveCount(0);
  await header.click();
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 340, height: 800 });
  await waitForAnimationFrames(page, 4);
  expect(await distance()).toBeLessThanOrEqual(1);
});

test('opens completed reasoning at its first line', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards');
  await expect(page.locator('.assistant-activity-summary')).toHaveCount(1);
  await updateReasoning(page, 20, true);
  const box = page.locator('.chat-thinking-box').filter({ hasText: 'Reasoning paragraph 1' });
  if (!(await box.isVisible())) await page.locator('.assistant-activity-summary').last().click();
  await box.locator('.thinking-header').click();
  const viewport = page.locator('.thinking-content').filter({ hasText: 'Reasoning paragraph 20' });
  await expect(viewport).toBeVisible();
  await waitForAnimationFrames(page, 10);
  expect(
    await viewport.evaluate((element) => ({
      top: element.scrollTop,
      overflows: element.scrollHeight > element.clientHeight,
    }))
  ).toEqual({ top: 0, overflows: true });
});

async function startLiveReasoning(page: Page, history = 0, width = 500) {
  await page.setViewportSize({ width, height: 700 });
  const created = Date.now() - 60_000;
  const session: Session = {
    id: 'session-reasoning-refresh',
    projectID: 'project-test',
    directory: '/workspace',
    title: 'Reasoning refresh',
    version: '1.0.0',
    time: { created, updated: created },
  };
  const assistant = (step: number): AssistantMessage => ({
    id: `assistant-${step}`,
    sessionID: session.id,
    role: 'assistant',
    parentID: 'user',
    time: { created: created + step * 1000 },
    providerID: 'openai',
    modelID: 'gpt-5',
    mode: 'build',
    agent: 'build',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  const initialMessages: MessageEntry[] = [
    ...Array.from({ length: history }, (_, index): MessageEntry => {
      const id = `history-${String(index).padStart(3, '0')}`;
      return {
        info: {
          id,
          sessionID: session.id,
          role: 'user',
          time: { created: created - 60_000 + index },
          agent: 'build',
          model: { providerID: 'openai', modelID: 'gpt-5' },
        },
        parts: [
          {
            id: `${id}-prompt`,
            sessionID: session.id,
            messageID: id,
            type: 'text',
            text: `Earlier prompt ${index}.`,
          },
        ],
      };
    }),
    {
      info: {
        id: 'user',
        sessionID: session.id,
        role: 'user',
        time: { created },
        agent: 'build',
        model: { providerID: 'openai', modelID: 'gpt-5' },
      },
      parts: [
        {
          id: 'prompt',
          sessionID: session.id,
          messageID: 'user',
          type: 'text',
          text: 'Inspect the source.',
        },
      ],
    },
    {
      info: { ...assistant(1), time: { created: created + 1000, completed: created + 2000 } },
      parts: [
        {
          id: 'answer',
          sessionID: session.id,
          messageID: 'assistant-1',
          type: 'text',
          text: Array.from({ length: 14 }, (_, index) => `Earlier answer ${index}.`).join('\n\n'),
        },
      ],
    },
  ];
  await installPlaybackCapture(page, { session, initialMessages });
  await page.goto('/e2e/harness/index.html?scenario=session-playback&deferParts=150');
  await expect(page.getByText('Earlier answer 13.')).toBeVisible();
  const replay = (event: ServerEvent, projected?: MessageEntry) =>
    page.evaluate(
      ([payload, message]) =>
        // SAFETY: This controlled page exposes only the mock replay transport.
        (
          window as typeof window & {
            __varroE2E: {
              replayServerEvent: (event: ServerEvent, message?: MessageEntry) => void;
            };
          }
        ).__varroE2E.replayServerEvent(payload, message),
      [event, projected] as const
    );
  const reasoning: Extract<Part, { type: 'reasoning' }> = {
    id: 'thought',
    sessionID: session.id,
    messageID: 'assistant-1',
    type: 'reasoning',
    text: paragraphs(20),
    time: { start: Date.now() },
  };
  await replay({ type: 'message.updated', properties: { info: assistant(1) } });
  await replay({
    type: 'session.status',
    properties: { sessionID: session.id, status: { type: 'busy' } },
  });
  await replay({ type: 'message.part.updated', properties: { part: reasoning } });
  return { session, assistant, replay, reasoning };
}

async function enableThinkingExpansion(page: Page) {
  await page.evaluate((message) => window.postMessage(message, '*'), {
    type: 'config/update',
    payload: {
      expandThinking: true,
      desktopSessionPaneSide: 'right',
      defaultPermissionMode: 'default',
      chatFontSize: 13,
      chatEditorFontSize: 13,
      chatFontFamily: '',
    },
  } satisfies ExtensionMessage);
}

// Records the reasoning block's header position and the transcript position in every frame.
async function sampleTranscript(page: Page) {
  await page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('.interactive-list')!;
    const box = document.querySelector<HTMLElement>('.chat-thinking-box')!;
    const samples: string[] = [];
    // SAFETY: The test owns this sample list in its isolated page.
    (window as typeof window & { transcriptSamples: string[] }).transcriptSamples = samples;
    const sample = () => {
      const content = box.querySelector<HTMLElement>('.thinking-content');
      samples.push(
        JSON.stringify({
          connected: box.isConnected,
          top: Math.round(box.getBoundingClientRect().top),
          scrollTop: Math.round(list.scrollTop),
          content: content && [content.offsetHeight, content.scrollTop],
        })
      );
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  return () =>
    page.evaluate(
      () =>
        // SAFETY: The preceding evaluation installed this sample list.
        (window as typeof window & { transcriptSamples: string[] }).transcriptSamples
    );
}

test('keeps the transcript still when the next step refreshes open completed reasoning', async ({
  page,
}) => {
  const { session, assistant, replay, reasoning } = await startLiveReasoning(page);
  const box = page.locator('[data-activity-part-id="thought"] .chat-thinking-box');
  await box.locator('.thinking-header').click();
  await expect(box.locator('.thinking-content')).toBeVisible();
  await page.mouse.move(250, 200);
  await page.mouse.wheel(0, 2_000);
  await replay({
    type: 'message.part.updated',
    properties: { part: { ...reasoning, time: { ...reasoning.time, end: Date.now() } } },
  });
  await expect(box.locator('.thinking-duration, .thinking-chevron.expanded').first()).toBeVisible();
  await waitForAnimationFrames(page, 60);
  await box.locator('.thinking-content').evaluate((element) => {
    element.scrollTop = 60;
  });

  const readSamples = await sampleTranscript(page);
  for (const step of [2, 3]) {
    const detail = page.waitForFunction(
      (id) => !!document.querySelector(`[data-msg-id="${id}"]`),
      `assistant-${step}`,
      { polling: 'raf' }
    );
    await replay(
      {
        type: 'session.next.step.started',
        properties: {
          sessionID: session.id,
          assistantMessageID: `assistant-${step}`,
          executionContinues: true,
        },
      },
      { info: assistant(step), parts: [] }
    );
    await detail;
    await waitForAnimationFrames(page, 40);
  }
  const samples = await readSamples();
  expect(samples.length).toBeGreaterThan(60);
  expect([...new Set(samples)]).toHaveLength(1);
  expect(samples[0]).toContain('"connected":true');
  // Constant samples prove nothing unless the refresh deferred the text and reloaded its details.
  const detailRequests = await page.evaluate(() =>
    // SAFETY: The isolated harness exposes its recorded API requests.
    (
      window as typeof window & { __varroE2E: { requests: Array<{ path: string }> } }
    ).__varroE2E.requests.filter((request) => request.path.includes('/part/thought'))
  );
  expect(detailRequests.length).toBeGreaterThan(0);
});

for (const detached of [false, true]) {
  test(`keeps auto-expanded reasoning open and the transcript still when it finishes${detached ? ' below a detached reader' : ''}`, async ({
    page,
  }) => {
    const { replay, reasoning } = await startLiveReasoning(page);
    await enableThinkingExpansion(page);
    const box = page.locator('.chat-thinking-box');
    await expect(box.locator('.thinking-content')).toBeVisible();
    const list = page.locator('.interactive-list');
    await expect
      .poll(() =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
      )
      .toBeLessThanOrEqual(1);
    if (detached) {
      await page.mouse.move(250, 200);
      await page.mouse.wheel(0, -80);
    }
    await waitForAnimationFrames(page, 40);
    const readSamples = await sampleTranscript(page);
    await waitForAnimationFrames(page, 3);
    await replay({
      type: 'message.part.updated',
      properties: { part: { ...reasoning, time: { ...reasoning.time, end: Date.now() } } },
    });
    await waitForAnimationFrames(page, 60);
    await expect(box.locator('.thinking-content')).toBeVisible();
    await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
    const positions = (await readSamples()).map((sample) => {
      // SAFETY: sampleTranscript serialized this shape.
      const { top, scrollTop } = JSON.parse(sample) as { top: number; scrollTop: number };
      return `${top},${scrollTop}`;
    });
    expect(positions.length).toBeGreaterThan(60);
    expect([...new Set(positions)]).toHaveLength(1);
  });
}

for (const { name, autoExpand, wheel } of [
  { name: 'just above the bottom', autoExpand: false, wheel: -3 },
  { name: 'within the collapsing height', autoExpand: false, wheel: -10 },
  { name: 'below open automatic reasoning', autoExpand: true, wheel: -80 },
]) {
  test(`keeps a detached reader still while tool cards finish ${name}`, async ({ page }) => {
    test.setTimeout(90_000);
    const { session, replay, reasoning } = await startLiveReasoning(page);
    const completed: Part = { ...reasoning, time: { ...reasoning.time, end: Date.now() } };
    const tool = (id: string, done: boolean): Part => {
      const input = { command: `npm run ${id}` };
      return {
        id,
        sessionID: session.id,
        messageID: reasoning.messageID,
        type: 'tool',
        callID: `${id}-call`,
        tool: 'bash',
        state: done
          ? {
              status: 'completed',
              input,
              output: 'ok',
              title: id,
              metadata: {},
              time: { start: Date.now() - 1_500, end: Date.now() },
            }
          : { status: 'running', input, title: id, time: { start: Date.now() } },
      };
    };
    const summary = page.locator('.assistant-activity-summary').last();
    await page.mouse.move(250, 200);
    if (autoExpand) {
      await enableThinkingExpansion(page);
      await expect(page.locator('.thinking-content')).toBeVisible();
      await waitForAnimationFrames(page, 60);
      await page.mouse.wheel(0, wheel);
      await waitForAnimationFrames(page, 40);
      await replay({ type: 'message.part.updated', properties: { part: completed } });
      await expect(page.locator('.thinking-content')).toBeVisible();
    } else {
      await replay({ type: 'message.part.updated', properties: { part: completed } });
      await expect(summary).toContainText('1 thought');
    }
    await waitForAnimationFrames(page, 60);

    const marker = page.getByText('Earlier answer 13.', { exact: true });
    for (const [index, id] of ['lint', 'test', 'build'].entries()) {
      await replay({ type: 'message.part.updated', properties: { part: tool(id, false) } });
      await expect(page.locator(`[data-activity-part-id="${id}"]`)).toBeVisible();
      await waitForAnimationFrames(page, 30);
      if (index === 0 && !autoExpand) {
        await page.mouse.wheel(0, wheel);
        await waitForAnimationFrames(page, 30);
      }
      const tops = marker.evaluate(async (element) => {
        const samples: number[] = [];
        for (let frame = 0; frame < 130; frame += 1) {
          samples.push(Math.round(element.getBoundingClientRect().top));
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        return samples;
      });
      await replay({ type: 'message.part.updated', properties: { part: tool(id, true) } });
      await expect(summary).toContainText(index === 0 ? '1 command' : `${index + 1} commands`);
      expect([...new Set(await tops)], id).toHaveLength(1);
    }

    // Reserved space must not outlive an explicit return to the latest output.
    await page.mouse.wheel(0, 2_000);
    await waitForAnimationFrames(page, 20);
    await replay({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'answer-2',
          sessionID: session.id,
          messageID: reasoning.messageID,
          type: 'text',
          text: paragraphs(12),
        },
      },
    });
    await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
  });
}

for (const flow of ['native', 'parts', 'deltas'] as const) {
  for (const autoExpand of [false, true]) {
    test(`shows a live thought in a new step from ${flow} events${autoExpand ? ' and expands it' : ''}`, async ({
      page,
    }) => {
      const { session, assistant, replay, reasoning } = await startLiveReasoning(page);
      if (autoExpand) await enableThinkingExpansion(page);
      await replay({
        type: 'message.part.updated',
        properties: { part: { ...reasoning, time: { ...reasoning.time, end: Date.now() } } },
      });
      const info = assistant(2);
      const owner = { sessionID: session.id, assistantMessageID: info.id };
      await replay(
        {
          type: 'session.next.step.started',
          properties: { ...owner, executionContinues: true },
        },
        { info, parts: [] }
      );
      const row = page.locator(`[data-msg-id="${info.id}"]`);
      await expect(row).toHaveCount(1);
      await waitForAnimationFrames(page, 30);

      const full = `**Planning the change**\n\n${paragraphs(16)}`;
      let text = '';
      const part = (): Part => ({
        id: 'thought-2',
        sessionID: session.id,
        messageID: info.id,
        type: 'reasoning',
        text,
        time: { start: info.time.created },
      });
      const native = { ...owner, reasoningID: 'thought-2' };
      if (flow === 'native') {
        await replay(
          { type: 'session.next.reasoning.started', properties: native },
          { info, parts: [part()] }
        );
      } else {
        await replay({ type: 'message.part.updated', properties: { part: part() } });
      }
      const stream = async (from: number, to: number) => {
        for (let offset = from; offset < to; offset += 12) {
          const delta = full.slice(offset, Math.min(to, offset + 12));
          text += delta;
          if (flow === 'native') {
            await replay(
              { type: 'session.next.reasoning.delta', properties: { ...native, delta } },
              { info, parts: [part()] }
            );
          } else if (flow === 'deltas') {
            await replay({
              type: 'message.part.delta',
              properties: {
                sessionID: session.id,
                messageID: info.id,
                partID: 'thought-2',
                field: 'text',
                delta,
              },
            });
          } else {
            await replay({ type: 'message.part.updated', properties: { part: part() } });
          }
        }
      };
      const box = row.locator('.chat-thinking-box');
      await stream(0, 120);
      // A periodic history sync eventually reveals a hidden thought. It must not need one.
      await expect(box).toBeVisible({ timeout: 1_500 });
      await expect(box.locator('.thinking-label-text')).toHaveText('Planning the change');
      await stream(120, 600);
      if (!autoExpand) {
        await box.locator('.thinking-header').click();
      }
      await expect(box.locator('.thinking-content')).toContainText('Reasoning paragraph 6');
      await stream(600, full.length);
      await expect(box.locator('.thinking-content')).toContainText('Reasoning paragraph 16');
      await expect
        .poll(() =>
          box
            .locator('.thinking-content')
            .evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
        )
        .toBeLessThanOrEqual(1);
    });
  }
}

function sampleTops(locator: Locator, frames = 150) {
  return locator.evaluate(async (element, count) => {
    const samples: number[] = [];
    for (let frame = 0; frame < count; frame += 1) {
      samples.push(Math.round(element.getBoundingClientRect().top));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    return samples;
  }, frames);
}

async function startAnswerBeforeReasoningEnds(page: Page, text: string, width = 500) {
  const { session, assistant, replay, reasoning } = await startLiveReasoning(page, 120, width);
  const info = assistant(2);
  const owner = { sessionID: session.id, assistantMessageID: info.id };
  const thought = { ...reasoning, id: 'second-thought', messageID: info.id };
  const previous = assistant(1);
  // The short tool row owns the next thought's group. Its measured height is smaller
  // than the provisional height used when the group changes outside the mounted range.
  await replay({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'answer',
        sessionID: session.id,
        messageID: previous.id,
        type: 'text',
        text: 'Checking.',
      },
    },
  });
  const tool: Part = {
    id: 'read-source',
    sessionID: session.id,
    messageID: previous.id,
    type: 'tool',
    callID: 'read-source',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'pwd' },
      output: '/workspace',
      title: 'Check directory',
      metadata: {},
      time: { start: Date.now() - 500, end: Date.now() },
    },
  };
  const answer = {
    id: 'long-answer',
    sessionID: session.id,
    messageID: info.id,
    type: 'text' as const,
    text,
  };
  await replay({
    type: 'message.part.updated',
    properties: { part: { ...reasoning, time: { ...reasoning.time, end: Date.now() } } },
  });
  await replay({ type: 'message.part.updated', properties: { part: tool } });
  await replay({
    type: 'message.updated',
    properties: { info: { ...previous, time: { ...previous.time, completed: Date.now() } } },
  });
  await replay(
    { type: 'session.next.step.started', properties: { ...owner, executionContinues: true } },
    { info, parts: [] }
  );
  const native = { ...owner, reasoningID: thought.id };
  await replay({ type: 'session.next.reasoning.started', properties: native }, { info, parts: [] });
  await replay(
    { type: 'session.next.reasoning.delta', properties: { ...native, delta: thought.text } },
    { info, parts: [thought] }
  );
  await waitForAnimationFrames(page, 45);
  await expect(
    page.locator('[data-activity-part-id="second-thought"] .chat-thinking-box')
  ).toBeVisible();
  await replay({ type: 'message.part.updated', properties: { part: answer } });
  return async () => {
    const delta = ' Final check.';
    const updated = { ...thought, text: thought.text + delta };
    await replay(
      { type: 'session.next.reasoning.delta', properties: { ...native, delta } },
      { info, parts: [updated, answer] }
    );
    await waitForAnimationFrames(page, 3);
    await replay(
      { type: 'session.next.reasoning.ended', properties: { ...native, text: updated.text } },
      { info, parts: [{ ...updated, time: { ...updated.time, end: Date.now() } }, answer] }
    );
  };
}

test('finishing a thought above a long streaming answer keeps its painted position', async ({
  page,
}) => {
  const finishReasoning = await startAnswerBeforeReasoningEnds(page, paragraphs(75));
  const marker = page.getByText('Reasoning paragraph 74 explains the next implementation step.', {
    exact: true,
  });
  await expect(marker).toBeInViewport();
  const gap = () =>
    page
      .locator('.interactive-list')
      .evaluate((l) => l.scrollHeight - l.clientHeight - l.scrollTop);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(page.locator('[data-msg-id="assistant-1"]')).toHaveCount(0);
  const samples = sampleTops(marker, 50);
  await waitForAnimationFrames(page, 3);
  await finishReasoning();
  const tops = await samples;
  expect(
    tops.every((top, index) => !index || Math.abs(top - tops[index - 1]!) <= 2),
    JSON.stringify([...new Set(tops)])
  ).toBe(true);
  await expect(marker).toBeInViewport();
  await expect.poll(gap).toBeLessThanOrEqual(1);
});

test('late reasoning completion keeps the answer at the wheel destination', async ({ page }) => {
  const text =
    'Diff reviewed.' + ' The focused checks cover the boundary cases in this change.'.repeat(5);
  const finishReasoning = await startAnswerBeforeReasoningEnds(page, text, 430);
  const list = page.locator('.interactive-list');
  const previous = list.getByText('Checking.', { exact: true });
  const marker = list.locator('[data-msg-id="assistant-2"] .rendered-markdown p').filter({
    hasText: 'Diff reviewed.',
  });
  // The answer is revealed gradually. Lines added after the wheel would leave it below the fold.
  await expect(marker).toHaveText(text);
  await expect(marker).toBeInViewport();
  const gap = () => list.evaluate((l) => l.scrollHeight - l.clientHeight - l.scrollTop);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await list.hover({ position: { x: 15, y: 150 } });
  await page.mouse.wheel(0, -96);
  await expect.poll(gap).toBeGreaterThan(90);
  await expect(marker).toBeInViewport();
  await expect(previous).toBeInViewport();
  // Compensating with scrollTop would move the previous paragraph instead.
  const samples = Promise.all([sampleTops(previous, 50), sampleTops(marker, 50)]);
  await waitForAnimationFrames(page, 3);
  await finishReasoning();
  for (const tops of await samples) {
    expect(
      Math.max(...tops) - Math.min(...tops),
      JSON.stringify([...new Set(tops)])
    ).toBeLessThanOrEqual(2);
  }
  await expect(marker).toBeInViewport();
  await expect(
    list.locator('[data-activity-part-id="second-thought"] .chat-thinking-box')
  ).toHaveCount(0);
});

// Fragments arrive in separate frames, so each prefix is painted.
const LIVE_THOUGHTS = [
  { name: 'a title then a body', fragments: ['**Planning**', '\n\nBody text.', ' More.'], row: 1 },
  { name: 'a split title', fragments: ['**Plan', 'ning**', '\n\nBody text.'], row: 1 },
  { name: 'only a title', fragments: ['**Plan', 'ning**'], row: 1 },
  { name: 'only a split comment', fragments: ['<', '!-- invi', 'sible --', '>'], row: 0 },
];
for (const { name, fragments, row: finalRows } of LIVE_THOUGHTS) {
  for (const detached of [false, true]) {
    test(`keeps the transcript still while a live thought streams ${name}${detached ? ' below a detached reader' : ''}`, async ({
      page,
    }) => {
      const { session, assistant, replay, reasoning } = await startLiveReasoning(page);
      await enableThinkingExpansion(page);
      await replay({
        type: 'message.part.updated',
        properties: { part: { ...reasoning, time: { ...reasoning.time, end: Date.now() } } },
      });
      const info = assistant(2);
      const owner = { sessionID: session.id, assistantMessageID: info.id };
      await replay(
        { type: 'session.next.step.started', properties: { ...owner, executionContinues: true } },
        { info, parts: [] }
      );
      const row = page.locator(`[data-msg-id="${info.id}"]`);
      await expect(row).toHaveCount(1);
      await waitForAnimationFrames(page, 60);
      if (detached) {
        await page.mouse.move(250, 200);
        await page.mouse.wheel(0, -10);
        await waitForAnimationFrames(page, 30);
      }

      const marker = page.getByText('Earlier answer 13.', { exact: true });
      await marker.evaluate((element) => {
        const samples: Array<{ top: number; boxes: number; tray: boolean; text: string }> = [];
        // SAFETY: The test owns this sample list in its isolated page.
        (window as typeof window & { liveSamples: typeof samples }).liveSamples = samples;
        const sample = () => {
          const live = document.querySelector('[data-msg-id="assistant-2"]');
          samples.push({
            top: Math.round(element.getBoundingClientRect().top),
            boxes: live?.querySelectorAll('.chat-thinking-box').length ?? 0,
            tray: !!live?.querySelector('.assistant-active-activity-tray'),
            text: live?.textContent ?? '',
          });
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      const native = { ...owner, reasoningID: 'thought-2' };
      let text = '';
      const projected = (end?: number): MessageEntry => ({
        info,
        parts: [
          {
            id: 'thought-2',
            sessionID: session.id,
            messageID: info.id,
            type: 'reasoning',
            text,
            time: { start: info.time.created, end },
          },
        ],
      });
      await replay({ type: 'session.next.reasoning.started', properties: native }, projected());
      for (const delta of fragments) {
        text += delta;
        await replay(
          { type: 'session.next.reasoning.delta', properties: { ...native, delta } },
          projected()
        );
        await waitForAnimationFrames(page, 20);
      }
      await replay(
        { type: 'session.next.reasoning.ended', properties: { ...native, text } },
        projected(Date.now())
      );
      await waitForAnimationFrames(page, 130);
      await expect(row.locator('.chat-thinking-box')).toHaveCount(finalRows);

      const samples = await page.evaluate(
        () =>
          // SAFETY: The preceding evaluation installed this sample list.
          (
            window as typeof window & {
              liveSamples: Array<{ top: number; boxes: number; tray: boolean; text: string }>;
            }
          ).liveSamples
      );
      // Following may reveal new rows by moving content up. Nothing may push it back down.
      const tops = samples.map((sample) => sample.top);
      expect(
        tops.every((top, index) => index === 0 || top <= tops[index - 1]!),
        JSON.stringify([...new Set(tops)])
      ).toBe(true);
      if (detached) expect([...new Set(tops)]).toHaveLength(1);
      expect(samples.some((sample) => sample.tray)).toBe(false);
      expect(samples.some((sample) => sample.text.includes('<'))).toBe(false);
      const painted = samples.findIndex((sample) => sample.boxes > 0);
      if (fragments[0] === '<') expect(painted).toBe(-1);
      else expect(samples.some((sample) => sample.text.includes('Planning'))).toBe(true);
      if (finalRows > 0)
        expect(samples.slice(painted).every((sample) => sample.boxes === 1)).toBe(true);
    });
  }
}

for (const virtualized of [false, true]) {
  test(`keeps open automatic reasoning stable through scrolling and the next prompt${virtualized ? ' with virtualization' : ''}`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const { session, assistant, replay, reasoning } = await startLiveReasoning(
      page,
      virtualized ? 60 : 0
    );
    await enableThinkingExpansion(page);
    await expect(page.locator('.thinking-content')).toHaveCount(1);
    await replay({
      type: 'message.part.updated',
      properties: { part: { ...reasoning, time: { ...reasoning.time, end: Date.now() } } },
    });
    for (const step of [2, 3, 4]) {
      const info = assistant(step);
      const part = (end?: number): Part => ({
        id: `thought-${step}`,
        sessionID: session.id,
        messageID: info.id,
        type: 'reasoning',
        text: paragraphs(20),
        time: { start: info.time.created, end },
      });
      await replay(
        {
          type: 'session.next.step.started',
          properties: {
            sessionID: session.id,
            assistantMessageID: info.id,
            executionContinues: true,
          },
        },
        { info, parts: [] }
      );
      await expect(page.locator(`[data-msg-id="${info.id}"]`)).toHaveCount(1);
      await replay({ type: 'message.part.updated', properties: { part: part() } });
      await expect(page.locator(`[data-msg-id="${info.id}"] .thinking-content`)).toBeVisible();
      await replay({ type: 'message.part.updated', properties: { part: part(Date.now()) } });
      await waitForAnimationFrames(page, 30);
    }
    const answer: Part = {
      id: 'final',
      sessionID: session.id,
      messageID: 'assistant-4',
      type: 'text',
      text: Array.from({ length: 160 }, (_, index) => `Final answer ${index}.`).join('\n\n'),
    };
    await replay({ type: 'message.part.updated', properties: { part: answer } });
    await expect(page.getByText('Final answer 159.', { exact: true })).toBeVisible();
    const list = page.locator('.interactive-list');
    const distance = () =>
      list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
    await expect.poll(distance).toBeLessThanOrEqual(1);

    // Open thoughts that unmount offscreen must keep their height while their text reloads.
    // The last thought shares the answer's mounted row.
    if (virtualized) await expect(page.locator('.thinking-content')).toHaveCount(1);
    // Wheel beside the blocks: an open one under the pointer would scroll itself instead.
    await page.mouse.move(5, 300);
    const seen = new Set<string>();
    for (let index = 0; index < 26; index += 1) {
      await page.mouse.wheel(0, -300);
      await waitForAnimationFrames(page, 4);
      const heights = await page.locator('.thinking-content').evaluateAll(async (elements) => {
        const samples: number[][] = [];
        for (let frame = 0; frame < 14; frame += 1) {
          // SAFETY: The selector matches only native block elements.
          samples.push(elements.map((element) => (element as HTMLElement).offsetHeight));
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        return samples.flat().filter((height) => height > 0);
      });
      expect(
        heights.every((height) => height === 180),
        JSON.stringify(heights)
      ).toBe(true);
      const ids = await page
        .locator('[data-msg-id]:has(.thinking-content)')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-msg-id')!));
      for (const id of ids) seen.add(id);
    }
    expect([...seen].toSorted()).toEqual([
      'assistant-1',
      'assistant-2',
      'assistant-3',
      'assistant-4',
    ]);

    await list.click({ position: { x: 8, y: 8 } });
    await page.keyboard.press('End');
    await expect.poll(distance).toBeLessThanOrEqual(1);
    const done = { ...assistant(4), finish: 'stop' };
    await replay({
      type: 'message.updated',
      properties: { info: { ...done, time: { ...done.time, completed: Date.now() } } },
    });
    await replay({
      type: 'session.status',
      properties: { sessionID: session.id, status: { type: 'idle' } },
    });
    await waitForAnimationFrames(page, 60);
    // Old thoughts stay in place, so a prompt changes nothing above it: neither for a reader at the
    // bottom nor for one still reading an old thought while the next turn runs.
    const opened = await page.locator('.thinking-content').count();
    const prompt = async (index: number) => {
      const id = `user-${index}`;
      await replay({
        type: 'message.updated',
        properties: {
          info: {
            id,
            sessionID: session.id,
            role: 'user',
            time: { created: Date.now() },
            agent: 'build',
            model: { providerID: 'openai', modelID: 'gpt-5' },
          },
        },
      });
      await replay({
        type: 'message.part.updated',
        properties: {
          part: {
            id: `prompt-${index}`,
            sessionID: session.id,
            messageID: id,
            type: 'text',
            text: `Continue ${index}.`,
          },
        },
      });
      return id;
    };
    const following = sampleTops(page.getByText('Final answer 159.', { exact: true }));
    await prompt(2);
    await expect(page.getByText('Continue 2.', { exact: true })).toBeVisible();
    const tops = await following;
    expect(
      tops.every((top, index) => index === 0 || top <= tops[index - 1]!),
      JSON.stringify([...new Set(tops)])
    ).toBe(true);
    await expect(page.locator('.thinking-content')).toHaveCount(opened);
    await expect.poll(distance).toBeLessThanOrEqual(1);

    const oldThought = page.locator('[data-msg-id="assistant-3"] .chat-thinking-box');
    await page.mouse.move(5, 300);
    const oldThoughtTop = async () =>
      (await oldThought.count()) === 0
        ? Number.NEGATIVE_INFINITY
        : oldThought.evaluate((element) => element.getBoundingClientRect().top);
    for (let index = 0; index < 120 && (await oldThoughtTop()) < 150; index += 1) {
      await page.mouse.wheel(0, -120);
      await waitForAnimationFrames(page, 3);
    }
    expect(await oldThoughtTop()).toBeGreaterThanOrEqual(150);
    await waitForAnimationFrames(page, 40);
    const reading = sampleTops(oldThought);
    const parentID = await prompt(3);
    const next = { ...assistant(60), parentID };
    await replay({
      type: 'session.status',
      properties: { sessionID: session.id, status: { type: 'busy' } },
    });
    await replay({ type: 'message.updated', properties: { info: next } });
    await replay({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'next-thought',
          sessionID: session.id,
          messageID: next.id,
          type: 'reasoning',
          text: paragraphs(20),
          time: { start: Date.now() },
        },
      },
    });
    expect([...new Set(await reading)]).toHaveLength(1);
    await expect(oldThought.locator('.thinking-content')).toBeVisible();
  });
}
