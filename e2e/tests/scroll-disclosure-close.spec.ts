import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { AssistantMessage, MessageEntry, UserMessage } from '../../src/webview/types';
import {
  getListDistanceFromBottom,
  installPlaybackCapture,
  waitForAnimationFrames,
} from './helpers';

const sessionID = 'disclosure-close';
const created = 1_780_000_000_000;
// Titles stop at 40 characters, so this one wraps only in a narrow sidebar.
const wrappedTitle = 'VALIDATE RETRY IN THE EDITOR AFTER LOGIN';

type Disclosure = 'follow-up' | 'wrapped follow-up' | 'long prompt';

/** Runs finished commands in their own messages, so one activity group spans all of them. */
function splitAnswer(entries: MessageEntry[], commands: number): MessageEntry[] {
  const first = entries.at(-1)!;
  // SAFETY: history() always ends with an assistant message.
  const info = first.info as AssistantMessage;
  const finished = Array.from({ length: commands }, (_command, index): MessageEntry => {
    const id = index ? `command-${index}` : info.id;
    const start = created + 1_000 + index * 10;
    return {
      info: { ...info, id, time: { created: start, completed: start + 9 }, finish: 'tool-calls' },
      parts: [
        ...(index ? [] : first.parts),
        {
          id: `inspect-${index}`,
          callID: `inspect-${index}`,
          sessionID,
          messageID: id,
          type: 'tool',
          tool: 'bash',
          state: {
            status: 'completed',
            input: { command: 'npm run inspect' },
            title: 'Inspect',
            output: 'Inspected',
            metadata: {},
            time: { start, end: start + 9 },
          },
        },
      ],
    };
  });
  const last = { ...info, id: 'answer-2', time: { created: created + 1_000 + commands * 10 } };
  return [...entries.slice(0, -1), ...finished, { info: last, parts: [] }];
}

function history(turns: number, disclosure: Disclosure, promptLines = 10): MessageEntry[] {
  return Array.from({ length: turns }, (_, turn): MessageEntry[] => {
    const last = turn === turns - 1;
    const promptId = last ? 'prompt' : `user-${turn}`;
    const answerId = last ? 'answer' : turn === turns - 2 ? 'previous' : `assistant-${turn}`;
    const detail = 'Rebuild the extension and validate the fix in the editor.';
    const answer: AssistantMessage = {
      id: answerId,
      parentID: promptId,
      sessionID,
      role: 'assistant',
      mode: 'build',
      agent: 'build',
      providerID: 'test',
      modelID: 'test',
      time: last ? { created: created + 1_000 } : { created, completed: created + 1 },
      finish: last ? undefined : 'stop',
      path: { cwd: '/workspace', root: '/workspace' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const text = (messageID: string, value: string) => [
      { id: `text-${messageID}`, messageID, sessionID, type: 'text' as const, text: value },
    ];
    const prompt = !last
      ? 'Fix the parser and report any unresolved issues.'
      : disclosure === 'long prompt'
        ? Array.from(
            { length: promptLines },
            (_line, line) => `Step ${line + 1}. Check the build.`
          ).join('\n')
        : `${detail} `.repeat(5);
    const promptInfo: UserMessage = {
      id: promptId,
      sessionID,
      role: 'user',
      agent: 'build',
      model: { providerID: 'test', modelID: 'test' },
      time: { created: created + turn * 10 },
    };
    if (last && disclosure !== 'long prompt')
      promptInfo.followupTitle = disclosure === 'follow-up' ? 'Validate the fix' : wrappedTitle;
    return [
      { info: promptInfo, parts: text(promptId, prompt) },
      {
        info: answer,
        parts: text(
          answerId,
          last
            ? 'The parser issue remains unresolved.'
            : `Completed task ${turn}.\n\n${'Verified the focused behavior and kept unrelated code unchanged. '.repeat(6)}`
        ),
      },
    ];
  }).flat();
}

function replay(page: Page, ...events: ServerEvent[]) {
  return page.evaluate((updates) => {
    // SAFETY: Replay events update only the generated fixture.
    const harness = (
      window as typeof window & { __varroE2E: { replayServerEvent(event: ServerEvent): void } }
    ).__varroE2E;
    for (const event of updates) harness.replayServerEvent(event);
  }, events);
}

/**
 * Opens a busy turn whose finished tool left reserved space below the reply. The painted position
 * then depends on that space, so closing a disclosure with too little of it moves the whole list.
 */
async function openReservedTurn(
  page: Page,
  disclosure: Disclosure,
  {
    turns = 8,
    width = 472,
    split = 0,
    query = '',
  }: { turns?: number; width?: number; split?: number; query?: string } = {}
) {
  await page.setViewportSize({ width, height: 1000 });
  await installPlaybackCapture(page, {
    session: {
      id: sessionID,
      projectID: 'test',
      directory: '/workspace',
      title: 'Disclosure close',
      version: '1',
      time: { created, updated: created },
    },
    initialMessages: split
      ? splitAnswer(history(turns, disclosure), split)
      : history(turns, disclosure),
  });
  await page.goto(`/e2e/harness/index.html?scenario=session-playback${query}`);
  const toggle = page
    .locator('[data-msg-id="prompt"]')
    .locator(disclosure === 'long prompt' ? '.prompt-toggle' : '.followup-action-label');
  await expect(toggle).toBeVisible();

  const start = Date.now();
  const command = { input: { command: 'npm run build' }, title: 'Build', metadata: {} };
  const tool = {
    id: 'build',
    callID: 'build',
    sessionID,
    messageID: split ? 'answer-2' : 'answer',
    type: 'tool' as const,
    tool: 'bash',
  };
  await replay(
    page,
    { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
    {
      type: 'message.part.updated',
      properties: {
        part: { ...tool, state: { ...command, status: 'running' as const, time: { start } } },
      },
    }
  );
  const activeTool = page.locator('.assistant-active-activity-item');
  await expect(activeTool).toHaveCount(1);
  await replay(page, {
    type: 'message.part.updated',
    properties: {
      part: {
        ...tool,
        state: {
          ...command,
          status: 'completed' as const,
          output: 'Built',
          time: { start, end: start + 900 },
        },
      },
    },
  });
  await expect(activeTool).toHaveCount(0);
  const reserve = page.locator('.append-scroll-bottom-reserve');
  await expect(reserve).toBeAttached();
  await waitForAnimationFrames(page, 20);
  const reserved = await reserve.evaluate((element) => element.getBoundingClientRect().height);
  // A smaller reserve could hide part of the 4px lost with the gap above a reply.
  expect(reserved).toBeGreaterThan(4);
  expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  // Playwright scrolls to reach an offscreen control, which would take over the position.
  await expect(toggle).toBeInViewport({ ratio: 1 });
  return { toggle, reserved };
}

type Frame = {
  id: number;
  phase: 'after layout' | 'after paint';
  open: boolean;
  answer: number;
  row: number;
  scrollTop: number;
  reserve: number;
};

/** Runs an action and reads positions around every paint until the layout settles. */
async function recordFrames(toggle: Locator, act: () => Promise<void>): Promise<Frame[]> {
  const recording = await toggle.evaluateHandle((control) => {
    const list = control.closest('.interactive-list')!;
    const answer = list.querySelector('[data-msg-id="previous"] .rendered-markdown p')!;
    const row = control.closest('[data-msg-id]')!;
    const read = (id: number, phase: Frame['phase']): Frame => ({
      id,
      phase,
      // Prompt toggles are recreated with their state, so look the control up again.
      open: !!row.querySelector('[aria-expanded="true"]'),
      answer: answer.getBoundingClientRect().top,
      row: row.getBoundingClientRect().top,
      scrollTop: list.scrollTop,
      reserve:
        list.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect().height ?? 0,
    });
    const state = { running: true, ticks: 0, frames: [read(0, 'after paint')] };
    const painted = new MessageChannel();
    painted.port1.addEventListener('message', (event: MessageEvent<number>) =>
      state.frames.push(read(event.data, 'after paint'))
    );
    painted.port1.start();
    const tick = () => {
      if (!state.running) return;
      requestAnimationFrame(tick);
      const id = (state.ticks += 1);
      // A new observer runs in this frame, after layout and the list's own observers. The message
      // alone could arrive after the next frame has already corrected the position.
      const layout = new ResizeObserver(() => {
        layout.disconnect();
        state.frames.push(read(id, 'after layout'));
      });
      layout.observe(list);
      painted.port2.postMessage(id);
    };
    requestAnimationFrame(tick);
    return state;
  });
  await act();
  await waitForAnimationFrames(toggle.page(), 15);
  const { frames, ticks } = await recording.evaluate((state) => {
    state.running = false;
    return { frames: state.frames, ticks: state.ticks };
  });
  // No frame may be missing, or the one that moved could go unseen.
  const read = frames.filter((frame) => frame.phase === 'after layout').map((frame) => frame.id);
  expect(ticks).toBeGreaterThan(0);
  expect(read).toEqual(Array.from({ length: ticks }, (_frame, index) => index + 1));
  return frames;
}

function expectStill(frames: Frame[], opened: boolean) {
  const first = frames[0]!;
  expect(first.open).toBe(!opened);
  expect(frames.at(-1)!.open).toBe(opened);
  // Both states must come from the layout reads, which cover every frame.
  const layouts = frames.filter((frame) => frame.phase === 'after layout');
  expect(new Set(layouts.map((frame) => frame.open))).toEqual(new Set([true, false]));
  const moved = frames.filter(
    (frame) =>
      Math.abs(frame.answer - first.answer) > 0.5 ||
      Math.abs(frame.row - first.row) > 0.5 ||
      Math.abs(frame.scrollTop - first.scrollTop) > 0.5
  );
  expect
    .soft(
      new Set(moved.map((frame) => JSON.stringify(frame))),
      `moved from ${JSON.stringify(first)}`
    )
    .toEqual(new Set());
}

async function replayOutput(page: Page, messageID = 'answer') {
  await replay(page, {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'later-text',
        sessionID,
        messageID,
        type: 'text',
        text: Array.from({ length: 12 }, (_, line) => `Later line ${line + 1}.`).join('\n\n'),
      },
    },
  });
  await expect(page.getByText('Later line 12.')).toBeAttached();
  await waitForAnimationFrames(page, 60);
}

async function expectOutputFollowed(page: Page, messageID?: string) {
  await replayOutput(page, messageID);
  await expect(page.getByText('Later line 12.')).toBeInViewport();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
}

for (const { disclosure, turns, width } of [
  { disclosure: 'follow-up', turns: 8, width: 472 },
  { disclosure: 'follow-up', turns: 31, width: 472 },
  { disclosure: 'wrapped follow-up', turns: 8, width: 260 },
  { disclosure: 'long prompt', turns: 8, width: 472 },
  { disclosure: 'long prompt', turns: 31, width: 472 },
] as const) {
  test(`toggling a ${disclosure} above reserved space never moves the chat, ${turns} turns`, async ({
    page,
  }) => {
    const { toggle, reserved } = await openReservedTurn(page, disclosure, { turns, width });
    if (disclosure === 'wrapped follow-up')
      expect((await toggle.boundingBox())!.height).toBeGreaterThan(30);
    for (let round = 0; round < 3; round += 1) {
      expectStill(await recordFrames(toggle, () => toggle.click()), true);
      await expect(toggle).toBeInViewport({ ratio: 1 });
      const closing = await recordFrames(toggle, () => toggle.click());
      expectStill(closing, false);
      // Reserving more than the panel frees would briefly leave blank space to scroll into.
      // The reserve and the row round to whole pixels separately, so allow both.
      const closed = closing.filter((frame) => !frame.open).map((frame) => frame.reserve);
      expect.soft(Math.max(...closed)).toBeLessThanOrEqual(reserved + 2);
      // The reserve settles on whole pixels, so a fractional one can round.
      expect(Math.abs(closing.at(-1)!.reserve - reserved)).toBeLessThanOrEqual(1);
      expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    }
  });
}

for (const disclosure of ['follow-up', 'long prompt'] as const) {
  for (const input of ['click', 'Enter', 'Space'] as const) {
    test(`closing a ${disclosure} with ${input} resumes follow for later output`, async ({
      page,
    }) => {
      const { toggle } = await openReservedTurn(page, disclosure);
      const activate = () => (input === 'click' ? toggle.click() : toggle.press(input));
      await activate();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(1);
      await activate();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await waitForAnimationFrames(page, 5);
      expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await expectOutputFollowed(page);
    });
  }

  test(`scrolling while a ${disclosure} is open cancels follow even after closing it`, async ({
    page,
  }) => {
    const { toggle } = await openReservedTurn(page, disclosure);
    const list = page.locator('.interactive-list');
    await toggle.click();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(30);
    const top = await list.evaluate((element) => element.scrollTop);
    const box = (await list.boundingBox())!;
    await page.mouse.move(box.x + 5, box.y + box.height / 2);
    await page.mouse.wheel(0, 15);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(top);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await waitForAnimationFrames(page, 10);
    const answer = page.locator('[data-msg-id="previous"] .rendered-markdown p').first();
    const before = (await answer.boundingBox())!.y;
    await replayOutput(page);
    expect(Math.abs((await answer.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
    expect(await getListDistanceFromBottom(page)).toBeGreaterThan(100);
  });

  test(`a reader who scrolled away keeps their place through a ${disclosure} and later output`, async ({
    page,
  }) => {
    const { toggle } = await openReservedTurn(page, disclosure);
    await page.locator('.interactive-list').hover({ position: { x: 5, y: 300 } });
    // A short move keeps both ends of an open prompt on screen.
    await page.mouse.wheel(0, -30);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(5);
    await waitForAnimationFrames(page, 20);
    expectStill(await recordFrames(toggle, () => toggle.click()), true);
    await expect(toggle).toBeInViewport({ ratio: 1 });
    expectStill(await recordFrames(toggle, () => toggle.click()), false);
    const answer = page.locator('[data-msg-id="previous"] .rendered-markdown p').first();
    const before = (await answer.boundingBox())!.y;
    await replayOutput(page);
    expect(Math.abs((await answer.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
  });
}

for (const disclosure of ['follow-up', 'long prompt'] as const) {
  test(`closing a ${disclosure} after a resize keeps the chat still and following`, async ({
    page,
  }) => {
    const { toggle } = await openReservedTurn(page, disclosure);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // The closed height was measured at the old width, so it no longer applies. Widening keeps
    // the control of a long prompt on screen.
    await page.setViewportSize({ width: 520, height: 1000 });
    await waitForAnimationFrames(page, 30);
    await expect(toggle).toBeInViewport({ ratio: 1 });
    expectStill(await recordFrames(toggle, () => toggle.click()), false);
    await expectOutputFollowed(page);
  });

  for (const last of [disclosure, 'Explored'] as const) {
    test(`follow resumes once Explored and a ${disclosure} are both closed, ${last} last`, async ({
      page,
    }) => {
      const { toggle } = await openReservedTurn(page, disclosure);
      const explored = page.locator('.assistant-activity-summary').last();
      const press = async (control: Locator, expanded: boolean) => {
        // Clicks must not scroll, or the reader rather than the disclosure would own the position.
        await control.evaluate((element: HTMLElement) => element.click());
        await expect(control).toHaveAttribute('aria-expanded', String(expanded));
        await waitForAnimationFrames(page, 20);
      };
      await press(toggle, true);
      await press(explored, true);
      for (const control of last === 'Explored' ? [toggle, explored] : [explored, toggle])
        await press(control, false);
      expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await expectOutputFollowed(page);
    });
  }
}

test('closing Explored resumes follow for later output', async ({ page }) => {
  await openReservedTurn(page, 'follow-up');
  const explored = page.locator('.assistant-activity-summary').last();
  await explored.click();
  await expect(explored).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(1);
  await expect(explored).toBeInViewport({ ratio: 1 });
  await explored.click();
  await expect(explored).toHaveAttribute('aria-expanded', 'false');
  await waitForAnimationFrames(page, 5);
  expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await expectOutputFollowed(page);
});

test('scrolling while Explored is open cancels follow even after closing it', async ({ page }) => {
  await openReservedTurn(page, 'follow-up');
  const list = page.locator('.interactive-list');
  const explored = page.locator('.assistant-activity-summary').last();
  await explored.click();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(1);
  const top = await list.evaluate((element) => element.scrollTop);
  const box = (await list.boundingBox())!;
  await page.mouse.move(box.x + 5, box.y + box.height / 2);
  // Closing then ends exactly at the bottom, which alone must not resume follow.
  await page.mouse.wheel(0, -10);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeLessThan(top);
  await explored.click();
  await expect(explored).toHaveAttribute('aria-expanded', 'false');
  await waitForAnimationFrames(page, 10);
  await replayOutput(page);
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(100);
});

test('closing Explored with a tool open inside it resumes follow', async ({ page }) => {
  await openReservedTurn(page, 'follow-up');
  const explored = page.locator('.assistant-activity-summary').last();
  await explored.click();
  const tool = page.locator('.assistant-activity-details .tool-invocation-header').first();
  await tool.click();
  await expect(tool).toHaveAttribute('aria-expanded', 'true');
  await waitForAnimationFrames(page, 20);
  await explored.evaluate((element: HTMLElement) => element.click());
  await expect(explored).toHaveAttribute('aria-expanded', 'false');
  await waitForAnimationFrames(page, 5);
  expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await expectOutputFollowed(page);
});

for (const first of ['follow-up', 'tool'] as const) {
  test(`follow resumes once a follow-up and a tool are both closed, ${first} first`, async ({
    page,
  }) => {
    const { toggle } = await openReservedTurn(page, 'follow-up');
    const start = Date.now();
    await replay(page, {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'check',
          callID: 'check',
          sessionID,
          messageID: 'answer',
          type: 'tool',
          tool: 'bash',
          state: {
            status: 'running',
            input: { command: 'npm run check' },
            title: 'Check',
            metadata: { output: Array.from({ length: 6 }, (_, i) => `line ${i}`).join('\n') },
            time: { start },
          },
        },
      },
    });
    const tool = page.locator('[data-activity-part-id="check"] .tool-invocation-header');
    await expect(tool).toBeVisible();
    await waitForAnimationFrames(page, 20);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await tool.click();
    await toggle.click();
    await expect(tool).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // Clicks must not scroll, or the reader rather than the disclosure would own the position.
    const controls = first === 'tool' ? [tool, toggle] : [toggle, tool];
    for (const control of controls) {
      await control.evaluate((element: HTMLElement) => element.click());
      await expect(control).toHaveAttribute('aria-expanded', 'false');
      await waitForAnimationFrames(page, 5);
    }
    expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await expectOutputFollowed(page);
  });
}

for (const { split, mounted } of [
  { split: 1, mounted: true },
  { split: 60, mounted: false },
]) {
  test(`closing Explored that spans ${split + 1} messages keeps the chat still and following`, async ({
    page,
  }) => {
    const { reserved } = await openReservedTurn(page, 'follow-up', { split });
    const explored = page.locator('.assistant-activity-summary').last();
    const end = page.locator('[data-msg-id="answer-2"] .assistant-activity-details');
    await expect(explored).toHaveCount(1);
    for (let round = 0; round < 2; round += 1) {
      expectStill(await recordFrames(explored, () => explored.click()), true);
      // A long group ends below the rows that the list keeps mounted.
      await expect(end).toHaveCount(mounted ? 1 : 0);
      await expect(explored).toBeInViewport({ ratio: 1 });
      const closing = await recordFrames(explored, () => explored.click());
      expectStill(closing, false);
      const closed = closing.filter((frame) => !frame.open).map((frame) => frame.reserve);
      expect.soft(Math.max(...closed)).toBeLessThanOrEqual(reserved + 2);
      await expect(page.locator('.assistant-activity-details')).toHaveCount(0);
    }
    expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await expectOutputFollowed(page, 'answer-2');
  });
}

for (const inside of ['first', 'last'] as const) {
  test(`closing Explored with a tool open in its ${inside} message resumes follow`, async ({
    page,
  }) => {
    await openReservedTurn(page, 'follow-up', { split: 1 });
    const explored = page.locator('.assistant-activity-summary').last();
    await explored.click();
    const tools = page.locator('.assistant-activity-details .tool-invocation-header');
    await expect(tools).toHaveCount(2);
    const tool = tools[inside]();
    // Clicks must not scroll, or the reader rather than the disclosure would own the position.
    await tool.evaluate((element: HTMLElement) => element.click());
    await expect(tool).toHaveAttribute('aria-expanded', 'true');
    await waitForAnimationFrames(page, 20);
    await explored.evaluate((element: HTMLElement) => element.click());
    await expect(explored).toHaveAttribute('aria-expanded', 'false');
    await waitForAnimationFrames(page, 5);
    expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await expectOutputFollowed(page, 'answer-2');
  });
}

for (const closed of ['Explored', 'the tool, then Explored'] as const) {
  test(`closing ${closed} resumes follow after an open tool finished and moved there`, async ({
    page,
  }) => {
    await openReservedTurn(page, 'follow-up');
    const start = Date.now();
    const part = {
      id: 'check',
      callID: 'check',
      sessionID,
      messageID: 'answer',
      type: 'tool' as const,
      tool: 'bash',
    };
    const state = {
      input: { command: 'npm run check' },
      title: 'Check',
      metadata: { output: 'line 1\nline 2' },
    };
    await replay(page, {
      type: 'message.part.updated',
      properties: {
        part: { ...part, state: { ...state, status: 'running' as const, time: { start } } },
      },
    });
    const running = page.locator('[data-activity-part-id="check"] .tool-invocation-header');
    const explored = page.locator('.assistant-activity-summary').last();
    await expect(running).toBeVisible();
    await waitForAnimationFrames(page, 20);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    const press = async (control: Locator, expanded: boolean) => {
      await control.evaluate((element: HTMLElement) => element.click());
      await expect(control).toHaveAttribute('aria-expanded', String(expanded));
      await waitForAnimationFrames(page, 20);
    };
    await press(running, true);
    await press(explored, true);
    await replay(page, {
      type: 'message.part.updated',
      properties: {
        part: {
          ...part,
          state: {
            ...state,
            status: 'completed' as const,
            output: 'Checked',
            time: { start, end: start + 900 },
          },
        },
      },
    });
    await expect(running).toHaveCount(0);
    const moved = page.locator('.assistant-activity-details .tool-invocation-header').last();
    await expect(moved).toHaveAttribute('aria-expanded', 'true');
    await waitForAnimationFrames(page, 20);
    if (closed !== 'Explored') await press(moved, false);
    await press(explored, false);
    expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await expectOutputFollowed(page);
  });
}

/** Starts a tool whose details never arrive, as with a slow server, and opens it. */
async function openLoadingTool(page: Page) {
  const start = Date.now();
  await replay(page, {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'check',
        callID: 'check',
        sessionID,
        messageID: 'answer',
        type: 'tool',
        tool: 'bash',
        deferred: `/session/${sessionID}/message/answer/part/check`,
        state: {
          status: 'running',
          input: { command: 'npm run check' },
          title: 'Check',
          metadata: {},
          time: { start },
        },
      },
    },
  });
  const tool = page.locator('[data-activity-part-id="check"] .tool-invocation-header');
  await expect(tool).toBeVisible();
  await waitForAnimationFrames(page, 20);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await tool.click();
  await expect(page.locator('.tool-invocation-detail[aria-busy="true"]')).toHaveCount(1);
  await waitForAnimationFrames(page, 20);
  const remove = async () => {
    await replay(page, {
      type: 'message.part.removed',
      properties: { sessionID, messageID: 'answer', partID: 'check' },
    });
    await expect(tool).toHaveCount(0);
    await waitForAnimationFrames(page, 30);
  };
  return { tool, remove };
}

for (const { between, name } of [
  { between: true, name: 'a tool opened before a follow-up' },
  { between: false, name: 'the only open tool' },
]) {
  test(`removing ${name} while its details load leaves the chat following`, async ({ page }) => {
    const { toggle } = await openReservedTurn(page, 'follow-up', { query: '&deferParts=60000' });
    const { remove } = await openLoadingTool(page);
    if (between) {
      // Reaching the bottom again resumes follow, with the tool still loading.
      const box = (await page.locator('.interactive-list').boundingBox())!;
      await page.mouse.move(box.x + 5, box.y + box.height / 2);
      for (let step = 0; step < 2; step += 1) {
        await page.mouse.wheel(0, 155);
        await waitForAnimationFrames(page, 20);
      }
      expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      for (const expanded of ['true', 'false']) {
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', expanded);
        await waitForAnimationFrames(page, 20);
      }
    }
    await remove();
    await expectOutputFollowed(page);
  });
}

test('removing an open tool leaves a reader with unseen output in place', async ({ page }) => {
  await openReservedTurn(page, 'follow-up', { query: '&deferParts=60000' });
  const { remove } = await openLoadingTool(page);
  await replayOutput(page);
  const unseen = await getListDistanceFromBottom(page);
  expect(unseen).toBeGreaterThan(150);
  const answer = page.locator('[data-msg-id="previous"] .rendered-markdown p').first();
  const before = (await answer.boundingBox())!.y;
  await remove();
  expect(Math.abs((await answer.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
});

for (const { lines, follows, turns } of [
  { lines: 2, follows: true, turns: 8 },
  { lines: 3, follows: false, turns: 8 },
  // Long enough to virtualize, which adds spacers and unmounts distant rows.
  { lines: 2, follows: true, turns: 60 },
  { lines: 3, follows: false, turns: 60 },
]) {
  test(`removing an open tool above ${lines} new lines ${follows ? 'resumes follow once the last is in view' : 'keeps follow paused with the last cut off'}, ${turns} turns`, async ({
    page,
  }) => {
    await openReservedTurn(page, 'follow-up', { turns, query: '&deferParts=60000' });
    await expect(page.locator('.interactive-list-track.virtualized')).toHaveCount(
      turns === 60 ? 1 : 0
    );
    const { remove } = await openLoadingTool(page);
    await replay(page, {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'note',
          sessionID,
          messageID: 'answer',
          type: 'text',
          // Hard breaks give the same number of lines in every font.
          text: Array.from({ length: lines }, (_, line) => `Note line ${line + 1}.`).join('  \n'),
        },
      },
    });
    const note = page.locator('.rendered-markdown p', { hasText: 'Note line 1.' });
    await expect(note.locator('br')).toHaveCount(lines - 1);
    await waitForAnimationFrames(page, 60);
    const read = () =>
      note.evaluate((element) => {
        const list = element.closest('.interactive-list')!;
        const bottom = element.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom;
        return { bottom, scrollTop: list.scrollTop };
      });
    const before = await read();
    expect(before.bottom).toBeGreaterThan(0);
    await remove();
    const after = await read();
    // Where the removal alone put the last line. Within 20px of the edge, the space below it is
    // taller than the status row.
    const end = after.bottom + after.scrollTop - before.scrollTop;
    if (follows) {
      expect(end).toBeGreaterThan(-20);
      expect(end).toBeLessThanOrEqual(0);
      await expectOutputFollowed(page);
      return;
    }
    expect(end).toBeGreaterThan(1);
    expect(end).toBeLessThan(20);
    expect(after.scrollTop).toBe(before.scrollTop);
    await replayOutput(page);
    expect((await read()).scrollTop).toBe(before.scrollTop);
    expect(await getListDistanceFromBottom(page)).toBeGreaterThan(150);
  });
}

for (const { arrives, follows } of [
  { arrives: 'nothing', follows: true },
  { arrives: 'only a step record', follows: true },
  { arrives: 'the end of the tool', follows: true },
  { arrives: 'new text', follows: false },
  { arrives: 'more of the same text', follows: false },
] as const) {
  test(`closing a tool opened while the chat still scrolled to it ${follows ? 'resumes follow' : 'leaves later output unseen'} after ${arrives} arrived`, async ({
    page,
  }) => {
    await openReservedTurn(page, 'follow-up');
    const list = page.locator('.interactive-list');
    const tool = page.locator('[data-activity-part-id="check"] .tool-invocation-header');
    // Opens the tool in the frame that first shows it above the bottom, as a quick reader can.
    const opened = list.evaluate(
      (element) =>
        new Promise<number>((resolve) => {
          const tick = () => {
            const header = element.querySelector<HTMLElement>(
              '[data-activity-part-id="check"] .tool-invocation-header'
            );
            const trailing = element.scrollHeight - element.clientHeight - element.scrollTop;
            if (!header || trailing <= 2) {
              requestAnimationFrame(tick);
              return;
            }
            header.click();
            resolve(trailing);
          };
          requestAnimationFrame(tick);
        })
    );
    const start = Date.now();
    await replay(
      page,
      {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'plan',
            sessionID,
            messageID: 'answer',
            type: 'text',
            text: 'Checking the build.\n\nThis runs the whole suite.',
          },
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'check',
            callID: 'check',
            sessionID,
            messageID: 'answer',
            type: 'tool',
            tool: 'bash',
            state: {
              status: 'running',
              input: { command: 'npm run check' },
              title: 'Check',
              metadata: {},
              time: { start },
            },
          },
        },
      }
    );
    expect(await opened).toBeGreaterThan(2);
    await expect(tool).toHaveAttribute('aria-expanded', 'true');
    await waitForAnimationFrames(page, 30);
    if (arrives === 'new text') await replayOutput(page);
    if (arrives === 'more of the same text') {
      await replay(page, {
        type: 'message.part.delta',
        properties: {
          sessionID,
          messageID: 'answer',
          partID: 'plan',
          field: 'text',
          delta: Array.from({ length: 12 }, (_, line) => `\n\nLater line ${line + 1}.`).join(''),
        },
      });
      await expect(page.getByText('Later line 12.')).toBeAttached();
      await waitForAnimationFrames(page, 60);
    }
    if (arrives === 'only a step record') {
      await replay(page, {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'step',
            sessionID,
            messageID: 'answer',
            type: 'step-finish',
            reason: 'tool-calls',
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      });
    }
    if (arrives === 'the end of the tool') {
      await replay(page, {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'check',
            callID: 'check',
            sessionID,
            messageID: 'answer',
            type: 'tool',
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: 'npm run check' },
              title: 'Check',
              output: 'Checked',
              metadata: {},
              time: { start, end: start + 900 },
            },
          },
        },
      });
      // Past the time that a finished tool stays before it joins Explored.
      await page.waitForTimeout(3_000);
      await expect(tool).toHaveAttribute('aria-expanded', 'true');
    }
    const before = await list.evaluate((element) => element.scrollTop);
    // Playwright would first scroll the header fully into view.
    await tool.evaluate((element: HTMLElement) => element.click());
    // A finished tool joins Explored as soon as it is closed.
    if (arrives === 'the end of the tool') await expect(tool).toHaveCount(0);
    else await expect(tool).toHaveAttribute('aria-expanded', 'false');
    await waitForAnimationFrames(page, 30);
    if (follows) {
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await expectOutputFollowed(page);
      return;
    }
    expect(await getListDistanceFromBottom(page)).toBeGreaterThan(150);
    expect(await list.evaluate((element) => element.scrollTop)).toBe(before);
  });
}

test('closing a follow-up opened while text streams leaves later text unseen', async ({ page }) => {
  const { toggle } = await openReservedTurn(page, 'follow-up');
  const list = page.locator('.interactive-list');
  const stream = (from: number, count: number) =>
    replay(page, {
      type: 'message.part.delta',
      properties: {
        sessionID,
        messageID: 'answer',
        partID: 'plan',
        field: 'text',
        delta: Array.from({ length: count }, (_, line) => `\n\nLine ${from + line}.`).join(''),
      },
    });
  await replay(page, {
    type: 'message.part.updated',
    properties: {
      part: { id: 'plan', sessionID, messageID: 'answer', type: 'text', text: 'Checking.' },
    },
  });
  await stream(1, 1);
  await waitForAnimationFrames(page, 60);
  // Opens the follow-up in the frame that first shows the next line below the chat.
  const opened = toggle.evaluate(
    (control: HTMLElement) =>
      new Promise<number>((resolve) => {
        const element = control.closest('.interactive-list')!;
        const tick = () => {
          const trailing = element.scrollHeight - element.clientHeight - element.scrollTop;
          if (trailing <= 2) {
            requestAnimationFrame(tick);
            return;
          }
          control.click();
          resolve(trailing);
        };
        requestAnimationFrame(tick);
      })
  );
  await stream(2, 3);
  expect(await opened).toBeGreaterThan(2);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await stream(5, 12);
  await expect(page.getByText('Line 16.')).toBeAttached();
  await waitForAnimationFrames(page, 60);
  const before = await list.evaluate((element) => element.scrollTop);
  await toggle.evaluate((element: HTMLElement) => element.click());
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await waitForAnimationFrames(page, 30);
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(150);
  expect(await list.evaluate((element) => element.scrollTop)).toBe(before);
});

test('a tool arriving while Explored is open leaves the reader in place', async ({ page }) => {
  await openReservedTurn(page, 'follow-up', { split: 60 });
  const explored = page.locator('.assistant-activity-summary').last();
  await explored.click();
  await expect(explored).toHaveAttribute('aria-expanded', 'true');
  await waitForAnimationFrames(page, 20);
  const before = (await explored.boundingBox())!.y;
  const start = Date.now();
  await replay(page, {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'next',
        callID: 'next',
        sessionID,
        messageID: 'answer-2',
        type: 'tool',
        tool: 'bash',
        state: {
          status: 'running',
          input: { command: 'npm run next' },
          title: 'Next',
          metadata: {},
          time: { start },
        },
      },
    },
  });
  await waitForAnimationFrames(page, 60);
  expect(Math.abs((await explored.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(100);
});

for (const turns of [1, 3, 12]) {
  test(`closing a prompt taller than the chat brings it back into view, ${turns} turns`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 800 });
    await installPlaybackCapture(page, {
      session: {
        id: sessionID,
        projectID: 'test',
        directory: '/workspace',
        title: 'Disclosure close',
        version: '1',
        time: { created, updated: created },
      },
      initialMessages: history(turns, 'long prompt', 40),
    });
    await page.goto('/e2e/harness/index.html?scenario=session-playback');
    const row = page.locator('[data-msg-id="prompt"]');
    const toggle = row.locator('.prompt-toggle');
    const list = page.locator('.interactive-list');
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await waitForAnimationFrames(page, 20);
    // The button is at the end of the prompt, whose start is then far above the chat.
    await list.hover({ position: { x: 5, y: 300 } });
    await expect(async () => {
      await page.mouse.wheel(0, 120);
      await waitForAnimationFrames(page, 4);
      await expect(toggle).toBeInViewport({ ratio: 1, timeout: 1 });
    }).toPass();
    await waitForAnimationFrames(page, 20);
    const offset = () =>
      row.evaluate((element) => {
        const card = element.querySelector('.user-message-card, .user-message-image-text-bubble')!;
        const bounds = card.closest('.interactive-list')!.getBoundingClientRect();
        return card.getBoundingClientRect().top - bounds.top;
      });
    expect(await offset()).toBeLessThan(-100);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await waitForAnimationFrames(page, 20);
    await expect(toggle).toBeInViewport({ ratio: 1 });
    expect(Math.abs((await offset()) - 8)).toBeLessThanOrEqual(1);
  });
}

for (const input of ['click', 'Enter'] as const) {
  test(`closing a long Explored group with ${input} while scrolled up never paints extra height`, async ({
    page,
  }) => {
    await openReservedTurn(page, 'follow-up', { split: 60 });
    const explored = page.locator('.assistant-activity-summary').last();
    await page.locator('.interactive-list').hover({ position: { x: 5, y: 300 } });
    await page.mouse.wheel(0, -200);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(100);
    await waitForAnimationFrames(page, 20);
    await explored.click();
    await expect(explored).toHaveAttribute('aria-expanded', 'true');
    await waitForAnimationFrames(page, 20);
    await explored.evaluate((element: HTMLElement) => element.focus({ preventScroll: true }));
    const closing = await recordFrames(explored, async () => {
      // A key can arrive before the first recorded frame, which must still show the open group.
      await waitForAnimationFrames(page, 2);
      await (input === 'click' ? explored.click() : page.keyboard.press(input));
    });
    expectStill(closing, false);
    // Space released a frame late makes the scrollbar thumb jump.
    const painted = closing.filter((frame) => !frame.open && frame.phase === 'after paint');
    const settled = painted.at(-1)!.reserve;
    expect(Math.max(...painted.map((frame) => frame.reserve)) - settled).toBeLessThanOrEqual(2);
  });
}
