import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import { getListDistanceFromBottom, waitForAnimationFrames } from './helpers';

function replayEvents(page: Page, ...events: ServerEvent[]) {
  return page.evaluate((updates) => {
    // SAFETY: The isolated E2E page installs the typed fixture event transport.
    const harness = (
      window as typeof window & {
        __varroE2E: { replayServerEvent(event: ServerEvent): void };
      }
    ).__varroE2E;
    for (const event of updates) harness.replayServerEvent(event);
  }, events);
}

function replayRunningTool(
  page: Page,
  tool: {
    id?: string;
    name: string;
    deferred?: string;
    input: { command: string } | { code: string } | { prompt: string; subagent_type: string };
    title: string;
    metadata: {
      output?: string;
      toolCalls?: { tool: string; status: string; input: { index: number } }[];
    };
  }
) {
  return replayEvents(
    page,
    {
      type: 'session.status',
      properties: { sessionID: 'session-large-transcript', status: { type: 'busy' } },
    },
    {
      type: 'message.part.updated',
      properties: {
        part: {
          id: tool.id ?? 'waiting-command',
          callID: tool.id ?? 'waiting-command',
          sessionID: 'session-large-transcript',
          messageID: 'message-large-assistant-239',
          type: 'tool',
          tool: tool.name,
          deferred: tool.deferred,
          state: {
            status: 'running',
            input: tool.input,
            title: tool.title,
            metadata: tool.metadata,
            time: { start: Date.now() },
          },
        },
      },
    }
  );
}

function replayRunningCommand(page: Page, output?: string) {
  const command = 'sleep 30 && echo done';
  return replayRunningTool(page, {
    name: 'bash',
    title: command,
    input: { command },
    metadata: output === undefined ? {} : { output },
  });
}

function replayCodeMode(page: Page, count: number, deferred?: string) {
  return replayRunningTool(page, {
    name: 'execute',
    title: 'execute',
    deferred,
    input: {
      code: Array.from(
        { length: 16 },
        (_, i) => `const entry${i} = records.slice(${i}, ${i + 4});`
      ).join('\n'),
    },
    metadata: {
      toolCalls: Array.from({ length: count }, (_, index) => ({
        tool: 'control.control_call',
        status: 'running',
        input: { index },
      })),
    },
  });
}

async function replayNextAnswer(page: Page) {
  await replayEvents(page, {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'later-answer',
        sessionID: 'session-large-transcript',
        messageID: 'message-large-assistant-239',
        type: 'text',
        text: Array.from({ length: 24 }, (_, i) => `Answer paragraph ${i + 1}.`).join('\n\n'),
      },
    },
  });
  await expect(page.getByText('Answer paragraph 24.')).toBeAttached();
}

async function expectNextAnswerFollowed(page: Page) {
  await replayNextAnswer(page);
  await expect(page.getByText('Answer paragraph 24.')).toBeInViewport();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
}

async function trackToolPosition(header: Locator) {
  await expect.poll(() => getListDistanceFromBottom(header.page())).toBeLessThanOrEqual(1);
  const samples = await header.evaluateHandle((element) => {
    const prose = element
      .closest('[data-msg-id]')!
      .querySelector('.rendered-markdown p:last-of-type')!;
    const read = () => ({
      top: element.getBoundingClientRect().top,
      prose: prose.getBoundingClientRect().top,
    });
    const state = { running: true, frames: [read()] };
    const tick = () => {
      state.frames.push(read());
      if (state.running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return state;
  });
  return async () => {
    const frames = await samples.evaluate((state) => {
      state.running = false;
      return state.frames;
    });
    const first = frames[0]!;
    for (const frame of frames) {
      expect(Math.abs(frame.top - first.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(frame.prose - first.prose)).toBeLessThanOrEqual(1);
      expect(Math.abs(frame.top - frame.prose - (first.top - first.prose))).toBeLessThanOrEqual(1);
    }
  };
}

async function wheelToBottom(page: Page) {
  const box = (await page.locator('.interactive-list').boundingBox())!;
  await page.mouse.move(box.x + 5, box.y + box.height / 2);
  await page.mouse.wheel(0, 1000);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
});

test('expands a running command in the active tray before output arrives', async ({ page }) => {
  await replayRunningCommand(page);
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  await expect(item).toBeVisible();
  await item.locator('.tool-invocation-header').click();

  const waiting = item.locator('.terminal-command-output-waiting');
  await expect(waiting).toHaveText('Waiting for output…');
  await expect(waiting).toBeVisible();
  const box = await waiting.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThan(8);

  await replayRunningCommand(page, 'first line');
  await expect(waiting).toHaveCount(0);
  await expect(item.locator('.terminal-command-output-viewport')).toContainText('first line');
});

test('opening a running command stays in place until the reader scrolls to its output', async ({
  page,
}) => {
  await replayRunningCommand(page, ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n'));
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  const header = item.locator('.tool-invocation-header');
  await expect(item).toBeVisible();
  const expectStable = await trackToolPosition(header);

  await header.click();
  const output = item.locator('.terminal-command-output-viewport');
  await expect(output).toBeVisible();
  await waitForAnimationFrames(page, 15);
  await expectStable();
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(1);

  await wheelToBottom(page);
  const outputBottom = (await output.boundingBox())!;
  const listBox = (await page.locator('.interactive-list').boundingBox())!;
  expect(outputBottom.y + outputBottom.height).toBeLessThanOrEqual(listBox.y + listBox.height);

  // Returning to the bottom resumes follow for later output.
  await replayRunningCommand(
    page,
    Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n')
  );
  await expect(output).toContainText('line 12');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
});

test('collapsing a running command at the bottom keeps its header in place', async ({ page }) => {
  await replayRunningCommand(page, ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n'));
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  const header = item.locator('.tool-invocation-header');
  await expect(item).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await expect(item.locator('.terminal-command-output-viewport')).toBeVisible();
  await wheelToBottom(page);
  await waitForAnimationFrames(page, 30);

  const expectStable = await trackToolPosition(header);
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  await waitForAnimationFrames(page, 60);
  await expectStable();
});

for (const gesture of ['click', 'tap'] as const) {
  test.describe(`tool ${gesture}`, () => {
    test.use({ hasTouch: gesture === 'tap' });

    test('closing a running command without scrolling resumes follow for the next answer', async ({
      page,
    }) => {
      await replayRunningCommand(page);
      const header = page.locator(
        '[data-activity-part-id="waiting-command"] .tool-invocation-header'
      );
      await expect(header).toBeVisible();
      const expectStable = await trackToolPosition(header);
      await header[gesture]();
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(1);
      await header[gesture]();
      await expect(header).toHaveAttribute('aria-expanded', 'false');
      await waitForAnimationFrames(page, 5);
      await expectStable();
      expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await expectNextAnswerFollowed(page);
    });
  });
}

test('closing a subagent and command without scrolling resumes follow', async ({ page }) => {
  await replayRunningTool(page, {
    id: 'subagent',
    name: 'task',
    title: 'Check the workspace',
    input: { prompt: 'Check the workspace', subagent_type: 'explore' },
    metadata: {},
  });
  await replayRunningCommand(page);
  const headers = page.locator(
    '[data-msg-id="message-large-assistant-239"] .tool-invocation-header'
  );
  await expect(headers).toHaveCount(2);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await headers.last().click();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(1);
  await headers.first().click();
  await expect(headers.first()).toHaveAttribute('aria-expanded', 'true');
  await expect(headers.last()).toHaveAttribute('aria-expanded', 'true');
  await headers.first().click();
  await headers.last().click();
  await waitForAnimationFrames(page, 5);
  expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await expectNextAnswerFollowed(page);
});

test('opening and updating a tall Code Mode card keeps its header and preceding prose in place', async ({
  page,
}) => {
  await replayCodeMode(page, 5);
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  const header = item.locator('.tool-invocation-header');
  await expect(header).toContainText('Code Mode: control.control_call');
  const expectStable = await trackToolPosition(header);
  await header.click();
  await expect(item.locator('.code-mode-tool-call')).toHaveCount(5);
  await waitForAnimationFrames(page, 12);
  const code = item.locator('.structured-tool-value-code').first();
  const originalCode = await code.elementHandle();
  await replayCodeMode(page, 7);
  await expect(item.locator('.code-mode-tool-call')).toHaveCount(7);
  await waitForAnimationFrames(page, 12);
  expect(await originalCode!.evaluate((element) => element.isConnected)).toBe(true);
  await expectStable();
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(300);
});

const detailPath =
  '/session/session-large-transcript/message/message-large-assistant-239/part/waiting-command';

test('scrolling partway through a loading tool cancels follow even after closing it', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript&deferParts=700');
  await replayCodeMode(page, 5, detailPath);
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  const header = item.locator('.tool-invocation-header');
  await expect(header).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await header.click();
  const loading = item.getByText('Loading tool details…');
  await expect(loading).toBeVisible();
  const list = page.locator('.interactive-list');
  const box = (await list.boundingBox())!;
  const top = await list.evaluate((element) => element.scrollTop);
  await page.mouse.move(box.x + 5, box.y + box.height / 2);
  await page.mouse.wheel(0, 15);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(top);
  await expect(loading).toBeVisible();
  await expect(item.locator('.code-mode-tool-call')).toHaveCount(5);
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  await waitForAnimationFrames(page, 5);
  // The collapse reserve puts the reader at the bottom without a return gesture.
  expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const expectStable = await trackToolPosition(header);
  await replayNextAnswer(page);
  await waitForAnimationFrames(page, 15);
  await expectStable();
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(300);
});

test('keeps expanded Code Mode details painted across deferred progress refreshes', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript&deferParts=350');
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  await replayCodeMode(page, 5, detailPath);
  const header = item.locator('.tool-invocation-header');
  await expect(header).toBeVisible();
  const expectStable = await trackToolPosition(header);
  await header.click();
  const calls = item.locator('.code-mode-tool-call');
  await expect(calls).toHaveCount(5);
  const top = await item.evaluate((element) => element.getBoundingClientRect().top);
  // A history projection and a live update can use different paths for the same part.
  await replayCodeMode(page, 7, `${detailPath}?directory=%2Fworkspace%2Fvarro`);
  await waitForAnimationFrames(page, 5);
  expect(await calls.count()).toBeGreaterThanOrEqual(5);
  expect(await item.evaluate((element) => element.getBoundingClientRect().top)).toBeLessThanOrEqual(
    top + 1
  );
  await expect(calls).toHaveCount(7);
  await waitForAnimationFrames(page, 12);
  await expectStable();
});

for (const grew of [true, false]) {
  test(`reopening Code Mode stays in place when delayed details ${grew ? 'outgrow' : 'fit'} the collapse reserve`, async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript&deferParts=350');
    await replayCodeMode(page, 5, detailPath);
    const item = page.locator('[data-activity-part-id="waiting-command"]');
    const header = item.locator('.tool-invocation-header');
    const calls = item.locator('.code-mode-tool-call');
    await header.click();
    await expect(calls).toHaveCount(5);
    await wheelToBottom(page);
    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'false');
    if (grew) await replayCodeMode(page, 11, detailPath);
    await waitForAnimationFrames(page, 5);

    const expectStable = await trackToolPosition(header);
    await header.click();
    await expect(item.getByText('Loading tool details…')).toBeVisible();
    await expect(calls).toHaveCount(grew ? 11 : 5);
    await waitForAnimationFrames(page, 15);
    await expectStable();
    if (grew) expect(await getListDistanceFromBottom(page)).toBeGreaterThan(1);
    else await expectNextAnswerFollowed(page);
  });
}
