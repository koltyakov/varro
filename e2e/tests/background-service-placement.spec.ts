import { expect, test, type Page } from '@playwright/test';
import type { BackgroundProcess } from '../../src/shared/background-process';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry, Session } from '../../src/webview/types';
import {
  getListDistanceFromBottom,
  waitForAnimationFrames,
  waitForHarnessStartup,
} from './helpers';

const SESSION_ID = 'ses_service_placement';
const CALL_ID = 'call_service';
const COMMAND = 'npm run watch -- --project web';
const PARAGRAPH = 'The watcher keeps running while the next steps continue in this chat. ';

type HarnessWindow = Window & {
  varroPlaybackCapture?: { session: Session; initialMessages: MessageEntry[]; status: object };
  varroBackgroundProcessFixture?: {
    sessionID: string;
    processes: BackgroundProcess[];
    output: Record<string, string>;
  };
  __varroE2E?: { replayServerEvent(event: ServerEvent): void };
  composerRowFrames?: number;
};

function user(id: string, created: number, text: string): MessageEntry {
  return {
    info: {
      id,
      sessionID: SESSION_ID,
      role: 'user',
      time: { created },
      agent: 'build',
      model: { providerID: 'openai', modelID: 'gpt-5' },
    },
    parts: [{ id: `${id}-text`, messageID: id, sessionID: SESSION_ID, type: 'text', text }],
  };
}

function assistant(id: string, parentID: string, created: number, text?: string): MessageEntry {
  return {
    info: {
      id,
      sessionID: SESSION_ID,
      role: 'assistant',
      parentID,
      time: text ? { created, completed: created + 1 } : { created },
      providerID: 'openai',
      modelID: 'gpt-5',
      agent: 'build',
      mode: 'build',
      path: { cwd: '/workspace', root: '/workspace' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: text
      ? [{ id: `${id}-text`, messageID: id, sessionID: SESSION_ID, type: 'text', text }]
      : [],
  };
}

function runningCall(messageID: string, started: number): MessageEntry['parts'][number] {
  return {
    id: CALL_ID,
    callID: CALL_ID,
    messageID,
    sessionID: SESSION_ID,
    type: 'tool',
    tool: 'bash',
    state: {
      status: 'running',
      input: { command: COMMAND },
      title: COMMAND,
      metadata: {},
      time: { start: started },
    },
  };
}

async function openChat(page: Page, options: { turns: number; callID?: string }) {
  await page.setViewportSize({ width: 477, height: 720 });
  const created = Date.now() - 60_000;
  const session: Session = {
    id: SESSION_ID,
    projectID: 'project-test',
    directory: '/workspace',
    title: 'Service placement',
    version: '1.0.0',
    time: { created, updated: created },
  };
  const messages: MessageEntry[] = [];
  for (let turn = 0; turn < options.turns; turn += 1) {
    const id = String(turn).padStart(3, '0');
    messages.push(
      user(`msg_${id}_a`, created + turn * 10, `Question ${turn}`),
      assistant(`msg_${id}_b`, `msg_${id}_a`, created + turn * 10 + 1, PARAGRAPH.repeat(3))
    );
  }
  messages.push(user('msg_900_user', created + 30_000, 'Watch the project.'));
  const running = assistant('msg_901_call', 'msg_900_user', created + 30_001);
  running.parts.push(runningCall('msg_901_call', created + 30_001));
  messages.push(running);
  await page.addInitScript(
    ({ session: playbackSession, messages: initialMessages, process }) => {
      // SAFETY: The isolated harness reads these fixtures before it mounts the webview.
      const host = window as HarnessWindow;
      host.varroPlaybackCapture = {
        session: playbackSession,
        initialMessages,
        status: { type: 'busy' },
      };
      host.varroBackgroundProcessFixture = {
        sessionID: playbackSession.id,
        processes: [process],
        output: { [process.id]: 'Watching for changes\n' },
      };
      // Counts the frames that paint a row above the composer.
      host.composerRowFrames = 0;
      const sample = () => {
        if (document.querySelector('.chat-background-service')) host.composerRowFrames! += 1;
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    },
    {
      session,
      messages,
      process: {
        id: 'shell-watch',
        status: 'running',
        service: true,
        command: COMMAND,
        cwd: '/workspace',
        pid: 4100,
        callID: options.callID ?? CALL_ID,
        time: { started: created + 30_001 },
      } satisfies BackgroundProcess,
    }
  );
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await waitForHarnessStartup(page);
  await expect(card(page)).toBeVisible();
}

const card = (page: Page) => page.locator('.tool-invocation-header', { hasText: COMMAND });
const row = (page: Page) => page.locator('.chat-background-service');

/** Appends a finished answer below the running call. */
async function appendAnswer(page: Page, index: number, paragraphs: number) {
  const id = `msg_91${index}_answer`;
  const entry = assistant(
    id,
    'msg_900_user',
    Date.now(),
    Array.from({ length: paragraphs }, (_, at) => `${index}.${at} ${PARAGRAPH}`).join('\n\n')
  );
  await page.evaluate(({ info, parts }) => {
    // SAFETY: This isolated page installs the production-event replay transport.
    const harness = (window as HarnessWindow).__varroE2E!;
    harness.replayServerEvent({ type: 'message.updated', properties: { info } });
    for (const part of parts)
      harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
  }, entry);
  await expect(page.locator(`[data-msg-id="${id}"]`)).toBeAttached();
  await waitForAnimationFrames(page, 4);
}

async function scrollList(page: Page, delta: number) {
  await page.locator('.interactive-list').hover();
  await page.mouse.wheel(0, delta);
  await waitForAnimationFrames(page, 12);
}

for (const turns of [2, 40]) {
  test(`a service row waits until its call is a screen above the end after ${turns} turns`, async ({
    page,
  }) => {
    await openChat(page, { turns });
    await expect(card(page).locator('.chat-background-service-status')).toHaveText('Running');
    await waitForAnimationFrames(page, 12);
    await expect(row(page)).toHaveCount(0);
    // The row must not flash while its placement is still unknown.
    // SAFETY: openChat installs this counter before the page loads.
    expect(await page.evaluate(() => (window as HarnessWindow).composerRowFrames)).toBe(0);

    // A short answer keeps the call within one screen of the end.
    await appendAnswer(page, 0, 2);
    await expect(row(page)).toHaveCount(0);

    // Scrolling the call out of view changes nothing: only the distance from the end counts.
    await scrollList(page, -3_000);
    await expect(row(page)).toHaveCount(0);
    await scrollList(page, 6_000);

    await appendAnswer(page, 1, 24);
    await expect(row(page)).toHaveCount(1);
    await expect(row(page)).toContainText(COMMAND);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);

    // Returning to the call keeps the row, so it does not flicker while reading.
    for (let step = 0; step < 12 && !(await card(page).isVisible()); step += 1)
      await scrollList(page, -300);
    await expect(card(page)).toBeVisible();
    await expect(row(page)).toHaveCount(1);
  });
}

test('a running service call opens the same details as its composer row', async ({ page }) => {
  await openChat(page, { turns: 2 });
  await expect(card(page)).toHaveAttribute('aria-haspopup', 'dialog');
  await card(page).click();
  const dialog = page.getByRole('dialog', { name: 'Background process' });
  await expect(dialog.getByLabel('Process output')).toHaveText('Watching for changes');
  await expect(page.locator('.tool-invocation-detail')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
});

test('a service without a call in this chat keeps its row', async ({ page }) => {
  await openChat(page, { turns: 2, callID: 'call_elsewhere' });
  await expect(row(page)).toHaveCount(1);
  await expect(card(page).locator('.chat-background-service-status')).toHaveCount(0);
  await card(page).click();
  await expect(page.locator('.tool-invocation-detail')).toBeVisible();
});

test('a finished launch folded into an activity group gives its service a row', async ({
  page,
}) => {
  await openChat(page, { turns: 2 });
  await expect(row(page)).toHaveCount(0);
  await page.evaluate(
    ({ part }) => {
      // SAFETY: This isolated page installs the production-event replay transport.
      (window as HarnessWindow).__varroE2E!.replayServerEvent({
        type: 'message.part.updated',
        properties: { part },
      });
    },
    {
      part: {
        ...runningCall('msg_901_call', Date.now() - 1_000),
        state: {
          status: 'completed' as const,
          input: { command: COMMAND },
          title: COMMAND,
          output: 'Command moved to the background (shell ID: shell-watch).',
          metadata: { status: 'running', shellID: 'shell-watch' },
          time: { start: Date.now() - 1_000, end: Date.now() },
        },
      },
    }
  );
  await appendAnswer(page, 0, 1);
  await expect(card(page)).toHaveCount(0);
  await expect(row(page)).toHaveCount(1);
});
