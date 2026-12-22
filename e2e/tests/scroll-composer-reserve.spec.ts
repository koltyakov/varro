import { writeFile } from 'node:fs/promises';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type {
  AssistantMessage,
  MessageEntry,
  Session,
  SessionStatus,
} from '../../src/webview/types';
import type { ServerEvent } from '../../src/shared/protocol';
import {
  getListDistanceFromBottom,
  installPlaybackCapture,
  waitForAnimationFrames,
} from './helpers';

const sessionID = 'composer-reserve';
const finishedChild = 'composer-reserve-child-finished';
const runningChild = 'composer-reserve-child-running';
const created = 1_780_000_000_000;
const model = { providerID: 'test', modelID: 'test' };

type FrameSample = {
  frame: number;
  top: number;
  scrollTop: number;
  clientHeight: number;
  reserve: number;
  gap: number;
};
type SamplerWindow = Window &
  typeof globalThis & {
    __varroE2E: { replayServerEvent(event: ServerEvent): void };
    composerReserveSamples?: FrameSample[];
    stopComposerReserveSampling?: () => void;
  };

function session(id: string, title: string, parentID?: string): Session {
  const info: Session = {
    id,
    projectID: 'test',
    directory: '/workspace',
    title,
    version: '1',
    time: { created, updated: created },
  };
  if (parentID) info.parentID = parentID;
  return info;
}

function assistant(id: string, completed: boolean): AssistantMessage {
  const info: AssistantMessage = {
    ...model,
    role: 'assistant',
    sessionID,
    id,
    parentID: 'prompt',
    agent: 'build',
    mode: 'build',
    time: { created: created + 1 },
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  if (completed) {
    info.time.completed = created + 2;
    info.finish = 'stop';
  }
  return info;
}

/** Opens a parent that finished its turn while one of its two subagents still runs. */
async function openWaitingParent(page: Page, width: number) {
  const initialMessages: MessageEntry[] = [
    {
      info: { id: 'prompt', sessionID, role: 'user', agent: 'build', model, time: { created } },
      parts: [
        { id: 'prompt-text', sessionID, messageID: 'prompt', type: 'text', text: 'Compare both.' },
      ],
    },
    {
      info: assistant('answer', true),
      parts: [
        {
          id: 'answer-text',
          sessionID,
          messageID: 'answer',
          type: 'text',
          text: Array.from(
            { length: 30 },
            (_, index) => `Paragraph ${index}. The two investigations continue in the background.`
          ).join('\n\n'),
        },
      ],
    },
  ];
  await page.setViewportSize({ width, height: 800 });
  await installPlaybackCapture(page, {
    session: session(sessionID, 'Composer reserve'),
    initialMessages,
    childSessions: [
      { session: session(finishedChild, 'First check', sessionID), status: { type: 'idle' } },
      { session: session(runningChild, 'Second check', sessionID), status: { type: 'busy' } },
    ],
  });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await expect(page.locator('.interactive-list')).not.toHaveClass(/is-session-hydrating/);
  await expect(page.locator('.chat-subagent-waiting')).toContainText('Waiting for 1 subagent');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 20);
}

/**
 * Records a painted paragraph on every frame. The sentinel is observed after the list's own
 * ResizeObserver, so each sample includes that frame's corrections and is what gets painted.
 */
async function startSampling(page: Page) {
  await page.evaluate(() => {
    // SAFETY: These properties are private to this spec's isolated page.
    const state = window as SamplerWindow;
    const list = document.querySelector<HTMLElement>('.interactive-list')!;
    const bounds = list.getBoundingClientRect();
    const marker = [
      ...list.querySelectorAll<HTMLElement>('[data-msg-id="answer"] .rendered-markdown p'),
    ].findLast((element) => {
      const rect = element.getBoundingClientRect();
      return rect.top >= bounds.top + 40 && rect.bottom <= bounds.bottom - 40;
    });
    if (!marker) throw new Error('No answer paragraph is fully visible in the transcript');
    const sentinel = document.createElement('div');
    sentinel.style.cssText = 'position:fixed;left:0;top:0;height:1px;visibility:hidden';
    document.body.append(sentinel);
    const samples: FrameSample[] = [];
    let frame = 0;
    let running = true;
    const observer = new ResizeObserver(() => {
      samples.push({
        frame,
        top: marker.isConnected ? marker.getBoundingClientRect().top : Number.NaN,
        scrollTop: list.scrollTop,
        clientHeight: list.clientHeight,
        reserve:
          list.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect().height ?? 0,
        gap: list.scrollHeight - list.clientHeight - list.scrollTop,
      });
    });
    observer.observe(sentinel);
    const tick = () => {
      if (!running) return;
      frame += 1;
      sentinel.style.width = `${10 + (frame % 2)}px`;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    state.composerReserveSamples = samples;
    state.stopComposerReserveSampling = () => {
      running = false;
      observer.disconnect();
      sentinel.remove();
    };
  });
  await waitForAnimationFrames(page, 3);
}

async function stopSampling(page: Page, testInfo: TestInfo) {
  await waitForAnimationFrames(page, 30);
  const samples = await page.evaluate(() => {
    // SAFETY: startSampling installed these properties in this isolated page.
    const state = window as SamplerWindow;
    state.stopComposerReserveSampling?.();
    return state.composerReserveSamples ?? [];
  });
  await writeFile(testInfo.outputPath('frames.json'), JSON.stringify(samples));
  expect(samples.length).toBeGreaterThan(25);
  const frames = samples.map((sample) => sample.frame);
  expect(Math.max(...frames.slice(1).map((frame, index) => frame - frames[index]!))).toBe(1);
  return samples;
}

/** The largest single-frame move of the painted paragraph back down the screen. */
function largestBackwardStep(samples: readonly FrameSample[]) {
  return Math.max(0, ...samples.slice(1).map((sample, index) => sample.top - samples[index]!.top));
}

async function replay(page: Page, events: ServerEvent[]) {
  await page.evaluate((values) => {
    // SAFETY: The session-playback fixture installs this transport in its isolated webview.
    const { replayServerEvent } = (window as SamplerWindow).__varroE2E;
    for (const value of values) replayServerEvent(value);
  }, events);
}

const parentStatus = (status: SessionStatus): ServerEvent => ({
  type: 'session.status',
  properties: { sessionID, status },
});

/** The first subagent's result, which resumes the parent while the second still runs. */
function subagentResult(id: string): ServerEvent[] {
  return [
    {
      type: 'message.updated',
      properties: {
        info: {
          id,
          sessionID,
          role: 'user',
          agent: 'build',
          model,
          time: { created: created + 3 },
        },
      },
    },
    {
      type: 'message.part.updated',
      properties: {
        part: {
          id: `${id}-text`,
          sessionID,
          messageID: id,
          type: 'text',
          synthetic: true,
          text: 'The first check finished.',
          subagentResult: {
            sessionID: finishedChild,
            state: 'completed',
            description: 'First check',
          },
        },
      },
    },
  ];
}

const resumeParent = (id: string) => [parentStatus({ type: 'busy' }), ...subagentResult(id)];

for (const width of [486, 900]) {
  test(`keeps the followed answer still when the waiting block leaves at ${width}px`, async ({
    page,
  }, testInfo) => {
    await openWaitingParent(page, width);
    await startSampling(page);
    await replay(page, resumeParent('first-result'));
    await expect(page.locator('.chat-subagent-waiting')).toHaveCount(0);
    const samples = await stopSampling(page, testInfo);

    // The composer really gave its height back in this run.
    expect(samples.at(-1)!.clientHeight - samples[0]!.clientHeight).toBeGreaterThan(40);
    expect(largestBackwardStep(samples)).toBeLessThanOrEqual(1);
    expect(samples.at(-1)!.gap).toBeLessThanOrEqual(1);
    expect(samples.at(-1)!.reserve).toBeGreaterThan(0);

    // The resumed reply grows into the reserved space, then follows normally.
    await startSampling(page);
    await replay(page, [
      { type: 'message.updated', properties: { info: assistant('resumed', false) } },
      {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'resumed-text',
            sessionID,
            messageID: 'resumed',
            type: 'text',
            text: Array.from({ length: 6 }, (_, index) => `Resumed line ${index}.`).join('\n\n'),
          },
        },
      },
    ]);
    await expect(page.locator('[data-msg-id="resumed"]')).toContainText('Resumed line 5.');
    await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    const growth = await stopSampling(page, testInfo);
    expect(largestBackwardStep(growth)).toBeLessThanOrEqual(1);
  });

  test(`counts composer growth once against the bottom reserve at ${width}px`, async ({
    page,
  }, testInfo) => {
    await openWaitingParent(page, width);
    await replay(page, resumeParent('first-result'));
    await expect(page.locator('.chat-subagent-waiting')).toHaveCount(0);

    // Clearing a tall draft leaves more reserve than the returning waiting block needs.
    const composer = page.getByRole('textbox').first();
    await composer.fill(Array.from({ length: 7 }, (_, index) => `Draft line ${index}`).join('\n'));
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await waitForAnimationFrames(page, 10);
    await composer.fill('');
    await waitForAnimationFrames(page, 20);

    await startSampling(page);
    await replay(page, [
      {
        type: 'message.updated',
        properties: { info: { ...assistant('settled', true), parentID: 'first-result' } },
      },
      parentStatus({ type: 'idle' }),
    ]);
    await expect(page.locator('.chat-subagent-waiting')).toBeVisible();
    const samples = await stopSampling(page, testInfo);

    const growth = samples[0]!.clientHeight - samples.at(-1)!.clientHeight;
    expect(growth).toBeGreaterThan(40);
    // Counting the growth twice would need more than the reserve holds.
    expect(samples[0]!.reserve).toBeGreaterThan(growth);
    expect(samples[0]!.reserve).toBeLessThan(growth * 3);
    expect(largestBackwardStep(samples)).toBeLessThanOrEqual(1);
    expect(samples.at(-1)!.gap).toBeLessThanOrEqual(1);
  });
}

test('leaves a detached reader in place when the waiting block leaves', async ({
  page,
}, testInfo) => {
  await openWaitingParent(page, 486);
  await page.locator('.interactive-list').hover();
  await page.mouse.wheel(0, -300);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(200);
  await waitForAnimationFrames(page, 20);
  await startSampling(page);
  await replay(page, resumeParent('first-result'));
  await expect(page.locator('.chat-subagent-waiting')).toHaveCount(0);
  const samples = await stopSampling(page, testInfo);

  const tops = samples.map((sample) => sample.top);
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
  expect(samples.at(-1)!.gap).toBeGreaterThan(100);
  expect(samples.at(-1)!.reserve).toBe(0);
});
