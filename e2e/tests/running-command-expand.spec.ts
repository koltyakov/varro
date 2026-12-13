import { expect, test, type Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import { getListDistanceFromBottom, waitForAnimationFrames } from './helpers';

function replayRunningTool(
  page: Page,
  tool: {
    name: string;
    deferred?: string;
    input: { command: string } | { code: string };
    title: string;
    metadata: {
      output?: string;
      toolCalls?: { tool: string; status: string; input: { index: number } }[];
    };
  }
) {
  return page.evaluate((running) => {
    // SAFETY: The isolated E2E page installs the typed fixture event transport.
    const harness = (
      window as typeof window & {
        __varroE2E: { replayServerEvent(event: ServerEvent): void };
      }
    ).__varroE2E;
    harness.replayServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-large-transcript', status: { type: 'busy' } },
    });
    harness.replayServerEvent({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'waiting-command',
          callID: 'waiting-command',
          sessionID: 'session-large-transcript',
          messageID: 'message-large-assistant-239',
          type: 'tool',
          tool: running.name,
          deferred: running.deferred,
          state: {
            status: 'running',
            input: running.input,
            title: running.title,
            metadata: running.metadata,
            time: { start: Date.now() },
          },
        },
      },
    });
  }, tool);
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

test('expanding a running command at the followed bottom reveals its details', async ({ page }) => {
  await replayRunningCommand(page, ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n'));
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  await expect(item).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);

  await item.locator('.tool-invocation-header').click();
  const output = item.locator('.terminal-command-output-viewport');
  await expect(output).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const outputBottom = (await output.boundingBox())!;
  const listBox = (await page.locator('.interactive-list').boundingBox())!;
  expect(outputBottom.y + outputBottom.height).toBeLessThanOrEqual(listBox.y + listBox.height);

  // Later output keeps following while the details stay open.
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
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await expect(item.locator('.terminal-command-output-viewport')).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 30);

  const samples = await header.evaluateHandle((element) => {
    const list = document.querySelector('.interactive-list')!;
    const state = {
      running: true,
      tops: [element.getBoundingClientRect().top],
      scrollTops: [list.scrollTop],
    };
    const sample = () => {
      state.tops.push(element.getBoundingClientRect().top);
      state.scrollTops.push(list.scrollTop);
      if (state.running) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    return state;
  });
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  await waitForAnimationFrames(page, 60);
  const result = await samples.evaluate((state) => {
    state.running = false;
    return { tops: state.tops, scrollTops: state.scrollTops };
  });
  expect(
    result.tops.every((top) => Math.abs(top - result.tops[0]!) <= 1),
    JSON.stringify(result)
  ).toBe(true);
});

test('reveals a tall running Code Mode card without jumping or separating it from the prose', async ({
  page,
}) => {
  const updateCalls = (count: number) =>
    replayRunningTool(page, {
      name: 'execute',
      title: 'execute',
      input: {
        code: Array.from({ length: 16 }, (_, i) => `const entry${i} = records[${i}];`).join('\n'),
      },
      metadata: {
        toolCalls: Array.from({ length: count }, (_, index) => ({
          tool: 'control.control_call',
          status: 'running',
          input: { index },
        })),
      },
    });
  await updateCalls(5);
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  const header = item.locator('.tool-invocation-header');
  await expect(header).toContainText('Code Mode: control.control_call');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const samples = await header.evaluateHandle((element) => {
    const list = element.closest('.interactive-list')!;
    const prose = element
      .closest('[data-msg-id]')!
      .querySelector('.rendered-markdown p:last-of-type')!;
    const read = (at: number) => ({
      at,
      top: element.getBoundingClientRect().top,
      prose: prose.getBoundingClientRect().top,
      gap: list.scrollHeight - list.clientHeight - list.scrollTop,
    });
    const state = { running: true, frames: [read(performance.now())] };
    const tick = (at: number) => {
      state.frames.push(read(at));
      if (state.running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return state;
  });
  await header.click();
  await expect(item.locator('.code-mode-tool-call')).toHaveCount(5);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const code = item.locator('.structured-tool-value-code').first();
  const originalCode = await code.elementHandle();
  await updateCalls(7);
  await expect(item.locator('.code-mode-tool-call')).toHaveCount(7);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  expect(await originalCode!.evaluate((element) => element.isConnected)).toBe(true);
  const frames = await samples.evaluate((state) => {
    state.running = false;
    return state.frames;
  });
  const first = frames[0]!;
  expect(first.top - frames.at(-1)!.top).toBeGreaterThan(300);
  expect(frames.filter((frame) => frame.gap > 10).length).toBeGreaterThan(8);
  for (const [i, frame] of frames.entries()) {
    if (!i) continue;
    const previous = frames[i - 1]!;
    const elapsed = Math.max(
      frame.at - previous.at,
      previous.at - (frames[i - 2]?.at ?? previous.at)
    );
    const movement = previous.top - frame.top;
    expect(movement).toBeGreaterThanOrEqual(-1);
    expect(movement).toBeLessThanOrEqual(1.1 * elapsed + 2);
    expect(Math.abs(frame.top - frame.prose - (first.top - first.prose))).toBeLessThanOrEqual(1);
  }
});

test('keeps expanded Code Mode details painted across deferred progress refreshes', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript&deferParts=350');
  const item = page.locator('[data-activity-part-id="waiting-command"]');
  const path =
    '/session/session-large-transcript/message/message-large-assistant-239/part/waiting-command';
  const update = (count: number, deferred: string) =>
    replayRunningTool(page, {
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
  await update(5, path);
  await item.locator('.tool-invocation-header').click();
  const calls = item.locator('.code-mode-tool-call');
  await expect(calls).toHaveCount(5);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const top = await item.evaluate((element) => element.getBoundingClientRect().top);
  // A history projection and a live update can use different paths for the same part.
  await update(7, `${path}?directory=%2Fworkspace%2Fvarro`);
  await waitForAnimationFrames(page, 5);
  expect(await calls.count()).toBeGreaterThanOrEqual(5);
  expect(await item.evaluate((element) => element.getBoundingClientRect().top)).toBeLessThanOrEqual(
    top + 1
  );
  await expect(calls).toHaveCount(7);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
});
