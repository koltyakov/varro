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

function history(turns: number, disclosure: Disclosure): MessageEntry[] {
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
        ? Array.from({ length: 10 }, (_line, line) => `Step ${line + 1}. Check the build.`).join(
            '\n'
          )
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
  { turns = 8, width = 472 }: { turns?: number; width?: number } = {}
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
    initialMessages: history(turns, disclosure),
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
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
    messageID: 'answer',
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
  phase: 'painting' | 'after paint';
  open: boolean;
  answer: number;
  row: number;
  scrollTop: number;
  reserve: number;
};

/** Runs an action and reads positions during and after every paint until the layout settles. */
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
    const state = { running: true, frames: [read(0, 'after paint')] };
    const painted = new MessageChannel();
    painted.port1.addEventListener('message', (event: MessageEvent<number>) =>
      state.frames.push(read(event.data, 'after paint'))
    );
    painted.port1.start();
    let last = 0;
    const tick = () => {
      if (state.running) requestAnimationFrame(tick);
      const id = (last += 1);
      // A new observer runs in this frame, after layout and the list's own observers. The message
      // alone could arrive after the next frame has already corrected the position.
      const painting = new ResizeObserver(() => {
        painting.disconnect();
        state.frames.push(read(id, 'painting'));
      });
      painting.observe(list);
      painted.port2.postMessage(id);
    };
    requestAnimationFrame(tick);
    return state;
  });
  await act();
  await waitForAnimationFrames(toggle.page(), 15);
  return recording.evaluate((state) => {
    state.running = false;
    return state.frames;
  });
}

function expectStill(frames: Frame[], opened: boolean) {
  const first = frames[0]!;
  expect(first.open).toBe(!opened);
  expect(frames.at(-1)!.open).toBe(opened);
  // No frame may be missing, or the one that moved could go unseen.
  const painted = frames.filter((frame) => frame.phase === 'painting').map((frame) => frame.id);
  expect(painted).toEqual(painted.map((_id, index) => index + 1));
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

async function replayOutput(page: Page) {
  await replay(page, {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'later-text',
        sessionID,
        messageID: 'answer',
        type: 'text',
        text: Array.from({ length: 12 }, (_, line) => `Later line ${line + 1}.`).join('\n\n'),
      },
    },
  });
  await expect(page.getByText('Later line 12.')).toBeAttached();
  await waitForAnimationFrames(page, 60);
}

async function expectOutputFollowed(page: Page) {
  await replayOutput(page);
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
