import { expect, test, type Page } from '@playwright/test';
import type { ToolState } from '../../src/shared/opencode-types';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import { getListDistanceFromBottom, waitForAnimationFrames } from './helpers';

// Completion refetches the session. Apply each event to the harness's canonical copy as well,
// so that refetch returns what the webview was told instead of the original running question.
async function replay(page: Page, event: ServerEvent) {
  await page.evaluate((serverEvent) => {
    // SAFETY: The isolated E2E page installs this fixture-only transport.
    const harness = (
      window as Window & { __varroE2E?: { replayServerEvent(event: ServerEvent): void } }
    ).__varroE2E!;
    harness.replayServerEvent(serverEvent);
  }, event);
}

test('keeps a child question still while a parent command appears and finishes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 498, height: 1100 });
  await page.goto('/e2e/harness/index.html?scenario=subagent-sessions&childTaskState=running');
  const list = page.locator('.interactive-list');
  const sessionID = 'session-parent';
  const messageID = 'child-controls-assistant';
  await expect(list.locator(`[data-msg-id="${messageID}"]`)).toBeVisible();
  await replay(page, {
    type: 'message.part.updated',
    properties: {
      part: {
        sessionID,
        messageID,
        id: 'parent-report',
        type: 'text',
        text: Array.from(
          { length: 30 },
          (_, i) => `Check ${i + 1} passed. The next command is still pending.`
        ).join('\n\n'),
      },
    },
  });
  await expect(list.getByText(/Check 30 passed/)).toBeVisible();
  const child = 'session-child-a';
  await replay(page, {
    type: 'question.asked',
    properties: {
      id: 'child-choice',
      sessionID: child,
      kind: 'native-form',
      questions: [],
      form: {
        id: 'child-choice',
        sessionID: child,
        title: 'Questions',
        metadata: { kind: 'question' },
        fields: [
          {
            key: 'scope',
            type: 'string',
            title: 'Which checks should I run?',
            custom: true,
            options: [
              { value: 'focused', label: 'Focused checks' },
              { value: 'all', label: 'All checks' },
            ],
          },
        ],
      },
    },
  });
  const form = list.getByRole('form', { name: 'Which checks should I run?' });
  const submit = form.getByRole('button', { name: 'Submit' });
  await expect(submit).toBeInViewport();
  const choice = form.getByRole('radio').first();
  await choice.click();
  await waitForAnimationFrames(page, 24);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const probe = await submit.evaluateHandle((button) => {
    const state = { running: true, tops: [button.getBoundingClientRect().top] };
    // A late ResizeObserver reads each frame after the list's resize corrections, just before
    // paint. A task-based sampler can instead run after the batched part update mutates the DOM
    // and before the next frame corrects it, recording a layout that is never painted.
    const pinger = document.body.appendChild(document.createElement('div'));
    pinger.style.cssText = 'position: fixed; width: 1px; height: 1px; visibility: hidden';
    const observer = new ResizeObserver(() => {
      if (!state.running) {
        observer.disconnect();
        pinger.remove();
        return;
      }
      state.tops.push(button.getBoundingClientRect().top);
      requestAnimationFrame(() => {
        pinger.style.width = pinger.style.width === '1px' ? '2px' : '1px';
      });
    });
    observer.observe(pinger);
    return state;
  });
  const tool = {
    sessionID,
    messageID,
    id: 'parent-command',
    callID: 'parent-check',
    type: 'tool' as const,
    tool: 'bash',
  };
  const start = Date.now();
  const command = { input: { command: 'npm test' }, metadata: {}, title: 'Run parent checks' };
  const update = (state: ToolState) =>
    replay(page, {
      type: 'message.part.updated',
      properties: { part: { ...tool, state } },
    });
  await update({ ...command, status: 'running', time: { start } });
  const row = list.locator('[data-activity-part-id="parent-command"]');
  await expect(row).toBeInViewport();
  await waitForAnimationFrames(page, 40);
  await update({
    ...command,
    status: 'completed',
    time: { start, end: Date.now() },
    output: 'All checks passed.',
  });
  await expect(row).toHaveCount(0);
  await waitForAnimationFrames(page, 25);
  const tops = await probe.evaluate((state) => {
    state.running = false;
    return state.tops;
  });
  await expect(choice).toBeChecked();
  await expect(submit).toBeInViewport();
  expect(tops.length).toBeGreaterThan(20);
  expect(
    Math.max(...tops) - Math.min(...tops),
    JSON.stringify([...new Set(tops)])
  ).toBeLessThanOrEqual(1);
});

// Skip uses the backend's dismissal error, which Varro recognizes as a skipped question.
// Any other tool error after Skip takes the ordinary failed-tool path.
const questionOutcomes = [
  { name: 'Submit', button: 'Submit' },
  { name: 'Skip', button: 'Skip', error: 'The user dismissed this question' },
  { name: 'Skip with an ordinary tool error', button: 'Skip', error: 'Question skipped' },
  { name: 'reply while reading' },
] as const;

for (const outcome of questionOutcomes) {
  const action = outcome.name;
  test(`keeps the preceding answer in place through question ${action}`, async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 740 });
    await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
    const list = page.locator('.interactive-list');
    const prompt = list.locator('.question-prompt');
    const marker = list.locator('[data-msg-id="question-history-response"] li').last();
    await expect(prompt).toBeInViewport();
    const sessionID = 'session-linked-question';
    const { info, parts } = await page.evaluate((id) => {
      // SAFETY: The loaded E2E harness exposes the current session's typed messages.
      const host = window as typeof window & {
        __varroE2E: { getSessionMessages(sessionId: string): MessageEntry[] };
      };
      return host.__varroE2E.getSessionMessages(id).at(-1)!;
    }, sessionID);
    const tool = parts[0];
    if (info.role !== 'assistant' || tool?.type !== 'tool' || tool.state.status !== 'running')
      throw new Error('Missing running question tool');
    await replay(page, {
      type: 'message.updated',
      properties: { info: { ...info, finish: undefined, time: { created: info.time.created } } },
    });
    // The server reports the session busy while the question and its continuation run. An idle
    // status read here makes Varro settle the unfinished reply locally, which a real turn never does.
    await replay(page, {
      type: 'session.status',
      properties: { sessionID, status: { type: 'busy' } },
    });
    await waitForAnimationFrames(page, 32);
    if (action === 'reply while reading') {
      await marker.hover();
      await page.mouse.wheel(0, -96);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(64);
      await waitForAnimationFrames(page, 8);
    }
    await expect(marker).toBeInViewport();
    const samples = await marker.evaluateHandle((element) => {
      const state = { active: true, tops: [element.getBoundingClientRect().top] };
      function sample() {
        state.tops.push(element.getBoundingClientRect().top);
        if (state.active) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
      return state;
    });
    if (!('button' in outcome)) {
      await replay(page, {
        type: 'question.replied',
        properties: { sessionID, requestID: 'linked-tool-question-1' },
      });
    } else {
      if (outcome.button === 'Submit') await page.getByRole('radio', { name: /Staging/ }).click();
      await prompt.getByRole('button', { name: outcome.button }).click();
    }
    await expect(prompt).toHaveCount(0);
    await waitForAnimationFrames(page, 12);
    const { input, title, metadata, time: started } = tool.state;
    const time = { start: started.start, end: Date.now() };
    const toolState: ToolState =
      'error' in outcome
        ? { status: 'error', input, error: outcome.error, metadata, time }
        : {
            status: 'completed',
            input,
            title: title ?? 'Question',
            output: 'Staging',
            metadata: metadata ?? {},
            time,
          };
    await replay(page, {
      type: 'message.part.updated',
      properties: { part: { ...tool, state: toolState } },
    });
    await waitForAnimationFrames(page, 12);
    const requestCount = (method: string, path: string) =>
      page.evaluate(
        ({ method: expectedMethod, path: prefix }) =>
          // SAFETY: The loaded E2E harness records the webview's mock API requests.
          (
            window as Window & {
              __varroE2E?: { requests: Array<{ method: string; path: string }> };
            }
          ).__varroE2E!.requests.filter(
            (request) => request.method === expectedMethod && request.path.startsWith(prefix)
          ).length,
        { method, path }
      );
    const statusReads = () => requestCount('GET', '/session/status');
    const statusReadsBeforeText = await statusReads();
    await replay(page, {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'after-question',
          messageID: info.id,
          sessionID,
          type: 'text',
          text: 'Continuing after the question.',
        },
      },
    });
    await expect(list.getByText('Continuing after the question.')).toBeVisible();
    // A quiet streamed answer makes Varro recheck the server's status. Stream the rest only after
    // that read, so this ordering is exercised on every run rather than only under load.
    await expect.poll(statusReads).toBeGreaterThan(statusReadsBeforeText);
    for (const delta of ['\n\nThe next paragraph', ' arrives in pieces.', '\n\nOne more line.']) {
      await replay(page, {
        type: 'message.part.delta',
        properties: {
          sessionID,
          messageID: info.id,
          partID: 'after-question',
          field: 'text',
          delta,
        },
      });
      await waitForAnimationFrames(page, 5);
    }
    const lastLine = list.getByText('One more line.');
    await expect(lastLine).toBeInViewport();
    const remaining = await lastLine.evaluate((element) => {
      const viewport = element.closest('.interactive-list')!;
      return viewport.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom;
    });
    expect(remaining).toBeGreaterThan(40);
    const messageFetches = () => requestCount('GET', `/session/${sessionID}/message?`);
    const fetchesBeforeCompletion = await messageFetches();
    await replay(page, {
      type: 'message.updated',
      properties: { info: { ...info, time: { ...info.time, completed: Date.now() } } },
    });
    await replay(page, {
      type: 'session.status',
      properties: { sessionID, status: { type: 'idle' } },
    });
    await waitForAnimationFrames(page, 45);
    // The completed turn's refetch and its Thinking-to-summary swap must not replace streamed
    // content or move the reader.
    await expect.poll(messageFetches).toBeGreaterThan(fetchesBeforeCompletion);
    await expect(list.locator('.trailing-assistant-summary-row')).toBeVisible();
    const tops = await samples.evaluate((state) => {
      state.active = false;
      return state.tops;
    });
    expect(Math.max(...tops) - Math.min(...tops), JSON.stringify(tops)).toBeLessThan(0.5);
    await expect(lastLine).toBeVisible();
  });
}

test('reduced motion hides hydrating history without a visibility transition', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await waitForAnimationFrames(page, 30);
  const hydration = await list.evaluate((element) => {
    element.classList.add('is-session-hydrating');
    return {
      visibility: getComputedStyle(element).visibility,
      transitions: element.getAnimations().length,
    };
  });
  expect(hydration.visibility).toBe('hidden');
  expect(hydration.transitions).toBe(0);
});

test('reduced motion applies row-height corrections in the same layout', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
  const row = page.locator('[data-msg-id="question-history-response"]');
  await expect(row).toBeVisible();
  await waitForAnimationFrames(page, 30);
  const geometry = await row.evaluate((element) => {
    const before = element.getBoundingClientRect().height;
    const correction =
      Number.parseFloat(
        getComputedStyle(element).getPropertyValue('--interactive-item-block-correction')
      ) || 0;
    element.style.setProperty('--interactive-item-block-correction', `${correction + 8}px`);
    return { before, after: element.getBoundingClientRect().height };
  });
  expect(geometry.after - geometry.before).toBe(8);
});

for (const fontSize of [13, 13.5, 14]) {
  test(`opened question history remains stable at ${fontSize}px with reduced motion`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 500, height: 1182 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await page.addStyleTag({ content: `:root { --varro-chat-font-size: ${fontSize}px; }` });
    await waitForAnimationFrames(page, 30);
    const samples = await list.evaluate(async (element) => {
      const rows = () => [...element.querySelectorAll<HTMLElement>('[data-msg-id]')];
      const result = [];
      for (let frame = 0; frame < 120; frame++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        result.push({
          scrollTop: element.scrollTop,
          height: element.scrollHeight,
          rows: rows().map((row) => ({
            id: row.dataset.msgId,
            height: row.getBoundingClientRect().height,
            top: row.getBoundingClientRect().top,
            correction: row.style.getPropertyValue('--interactive-item-block-correction'),
          })),
        });
      }
      return result;
    });
    await test.info().attach('stationary-frames', {
      body: JSON.stringify(samples),
      contentType: 'application/json',
    });
    expect(new Set(samples.map((sample) => sample.height)).size).toBe(1);
    expect(new Set(samples.map((sample) => sample.scrollTop)).size).toBe(1);
    const responses = samples.map((sample) =>
      sample.rows.find((row) => row.id === 'question-history-response')
    );
    expect(responses.every((row) => row !== undefined && row.height > 0)).toBe(true);
    const responseHeights = responses.map((row) => row!.height);
    expect(new Set(responseHeights).size).toBe(1);
    expect(new Set(responses.map((row) => row!.top)).size).toBe(1);
    await expect(page.getByRole('status', { name: 'Loading messages', exact: true })).toHaveCount(
      0
    );
    await expect(list).toContainText('Two facts shape the resume:');
    await expect(list.locator('.question-prompt')).toBeVisible();
  });
}
