import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Message, Part, SessionStatus, ToolPart } from '../../src/shared/opencode-types';
import { getListDistanceFromBottom, postWebviewMessage, waitForAnimationFrames } from './helpers';

const SESSION_ID = 'session-cold-large-history';
const SESSION_TITLE = 'Cold large paginated history';
const AWAY_ID = 'session-cold-large-switch-target';
const AWAY_TITLE = 'History switch target';
const EDIT_MESSAGE_ID = 'message-session-return-edit';
const RUNNING_MESSAGE_ID = 'message-session-return-running';

type Frame = { gap: number; row: number; files: number };

type ServerEventProperties = {
  info?: Message;
  part?: ToolPart;
  sessionID?: string;
  status?: SessionStatus;
};

type SessionReturnWindow = typeof window & {
  __varroE2E: {
    transcriptReplyGate?: Promise<void>;
    getSessionMessages: (sessionId: string) => Array<{ info: Message }>;
    updateMessageInfo: (info: Message) => void;
    updateMessagePart: (part: Part) => void;
    updateSessionStatus: (sessionId: string, status: SessionStatus) => void;
  };
  sessionReturnPaint?: { frames: Frame[]; stop: () => void };
};

function setChatConfig(page: Page, showFileDiffs: boolean, chatFontSize = 13) {
  return postWebviewMessage(page, {
    type: 'config/update',
    payload: {
      desktopSessionPaneSide: 'left',
      defaultPermissionMode: 'default',
      chatFontSize,
      chatEditorFontSize: 12,
      chatFontFamily: 'default',
      showFileDiffs,
    },
  });
}

/**
 * Streams a completed OpenCode v2 `patch` step at the bottom. Live events carry the whole file
 * patch, so the diff renders at once. Reopened history goes through the extension projection,
 * which bounds `metadata.files[].patch` and defers the part, leaving only a file summary until the
 * deferred detail request returns.
 */
async function streamCompletedPatch(page: Page, busy: boolean) {
  await page.evaluate(
    ({ sessionID, messageId, busy: sessionBusy }) => {
      // SAFETY: The cold-large-history harness installs these test hooks before the page settles.
      const host = window as SessionReturnWindow;
      const source = host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info;
      const event = (type: string, properties: ServerEventProperties) =>
        window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
      if (sessionBusy) {
        const status: SessionStatus = { type: 'busy' };
        host.__varroE2E.updateSessionStatus(sessionID, status);
        event('session.status', { sessionID, status });
      }
      const file = 'packages/util/src/binary.test.ts';
      const added = Array.from(
        { length: 26 },
        (_, line) =>
          `+  test('finds sorted value ${line}', () => expect(find(${line})).toBe(${line}))`
      );
      const patch = [
        `Index: ${file}`,
        '===================================================================',
        `--- ${file}`,
        `+++ ${file}`,
        '@@ -1,8 +1,34 @@',
        ' import { describe, expect, test } from "bun:test"',
        ...added,
      ].join('\n');
      const info: Message = { ...source, id: messageId, time: { created: Date.now() } };
      host.__varroE2E.updateMessageInfo(info);
      event('message.updated', { info });
      const part: ToolPart = {
        id: `${messageId}-patch`,
        callID: `${messageId}-patch`,
        sessionID,
        messageID: messageId,
        type: 'tool',
        tool: 'patch',
        state: {
          status: 'completed',
          input: {
            patchText: ['*** Begin Patch', `*** Update File: ${file}`, '@@', ...added].join('\n'),
          },
          metadata: {
            files: [{ file, patch, status: 'modified', additions: added.length, deletions: 0 }],
            truncated: false,
          },
          output: `Success. Updated the following files:\nM ${file}`,
          // OpenCode v2 patch steps report no title.
          title: '',
          time: { start: 1, end: 2 },
        },
      };
      host.__varroE2E.updateMessagePart(part);
      event('message.part.updated', { part });
    },
    { sessionID: SESSION_ID, messageId: EDIT_MESSAGE_ID, busy }
  );
}

/** Records the transcript in every painted frame until stopped, including the route change. */
async function startPaintSampler(page: Page) {
  await page.evaluate((id) => {
    // SAFETY: The sampler stores its frames on this window until stopPaintSampler reads them.
    const host = window as SessionReturnWindow;
    const frames: Frame[] = [];
    const read = (): Frame | null => {
      const list = document.querySelector<HTMLElement>('.interactive-list');
      const row = list?.querySelector(`[data-msg-id="${id}"]`);
      if (!list || !row) return null;
      return {
        gap: list.scrollHeight - list.clientHeight - list.scrollTop,
        row: row.getBoundingClientRect().height,
        files: row.querySelectorAll('.diff-view-file').length,
      };
    };
    // A late ResizeObserver reads each frame after its animation callbacks, just before paint.
    const probe = document.body.appendChild(document.createElement('div'));
    probe.style.cssText = 'position: fixed; width: 1px; height: 1px; visibility: hidden';
    let active = true;
    const observer = new ResizeObserver(() => {
      const frame = active ? read() : null;
      if (frame) frames.push(frame);
    });
    observer.observe(probe);
    const tick = () => {
      if (!active) return;
      probe.style.width = probe.style.width === '1px' ? '2px' : '1px';
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    host.sessionReturnPaint = {
      frames,
      stop: () => {
        active = false;
        observer.disconnect();
        probe.remove();
      },
    };
  }, EDIT_MESSAGE_ID);
}

function stopPaintSampler(page: Page) {
  return page.evaluate(() => {
    // SAFETY: startPaintSampler installed the sampler on this window.
    const host = window as SessionReturnWindow;
    host.sessionReturnPaint!.stop();
    return host.sessionReturnPaint!.frames;
  });
}

type RunningToolFrame = {
  gap: number;
  thinking: boolean;
  tool: boolean;
  toolTop: number | null;
};

type RunningToolWindow = SessionReturnWindow & {
  runningToolPaint?: { frames: RunningToolFrame[]; stop: () => void };
};

/** Leaves the last assistant step of a busy session on a command that is still running. */
async function streamRunningCommand(page: Page, sessionId = SESSION_ID, id = RUNNING_MESSAGE_ID) {
  await page.evaluate(
    ({ sessionID, messageId }) => {
      // SAFETY: The cold-large-history harness installs these test hooks before the page settles.
      const host = window as SessionReturnWindow;
      const source = host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info;
      const event = (type: string, properties: ServerEventProperties) =>
        window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
      const status: SessionStatus = { type: 'busy' };
      host.__varroE2E.updateSessionStatus(sessionID, status);
      event('session.status', { sessionID, status });
      const info: Message = { ...source, id: messageId, time: { created: Date.now() } };
      host.__varroE2E.updateMessageInfo(info);
      event('message.updated', { info });
      const part: ToolPart = {
        id: `${messageId}-command`,
        callID: `${messageId}-command`,
        sessionID,
        messageID: messageId,
        type: 'tool',
        tool: 'bash',
        state: {
          status: 'running',
          input: { command: 'npm run test:e2e' },
          time: { start: Date.now() - 70_000 },
        },
      };
      host.__varroE2E.updateMessagePart(part);
      event('message.part.updated', { part });
    },
    { sessionID: sessionId, messageId: id }
  );
}

/** Records every painted frame of the reopened transcript once its loading cover is gone. */
async function startRunningToolSampler(page: Page) {
  await page.evaluate((id) => {
    // SAFETY: The sampler stores its frames on this window until stopRunningToolSampler reads them.
    const host = window as RunningToolWindow;
    const frames: RunningToolFrame[] = [];
    const probe = document.body.appendChild(document.createElement('div'));
    probe.style.cssText = 'position: fixed; width: 1px; height: 1px; visibility: hidden';
    let active = true;
    // A late ResizeObserver reads each frame after its animation callbacks, just before paint.
    const observer = new ResizeObserver(() => {
      const list = document.querySelector<HTMLElement>('.interactive-list');
      if (!active || !list || list.classList.contains('is-session-hydrating')) return;
      if (!list.querySelector(`[data-msg-id="${id}"]`)) return;
      const tool = list.querySelector('.assistant-active-activity-item');
      frames.push({
        gap: list.scrollHeight - list.clientHeight - list.scrollTop,
        thinking: !!list.querySelector('.interactive-loading-row:not(.is-reserved)'),
        tool: !!tool,
        toolTop: tool?.getBoundingClientRect().top ?? null,
      });
    });
    observer.observe(probe);
    const tick = () => {
      if (!active) return;
      probe.style.width = probe.style.width === '1px' ? '2px' : '1px';
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    host.runningToolPaint = {
      frames,
      stop: () => {
        active = false;
        observer.disconnect();
        probe.remove();
      },
    };
  }, RUNNING_MESSAGE_ID);
}

function stopRunningToolSampler(page: Page) {
  return page.evaluate(() => {
    // SAFETY: startRunningToolSampler installed the sampler on this window.
    const host = window as RunningToolWindow;
    host.runningToolPaint!.stop();
    return host.runningToolPaint!.frames;
  });
}

function expectStableRunningTool(frames: RunningToolFrame[]) {
  expect(frames.filter((frame) => frame.thinking || !frame.tool)).toEqual([]);
  const tops = frames.map((frame) => frame.toolTop!);
  expect(Math.max(...tops) - Math.min(...tops), JSON.stringify(tops)).toBeLessThanOrEqual(1);
  expect(frames.filter((frame) => frame.gap > 1)).toEqual([]);
}

test.describe('session return', () => {
  test('keeps the command in place when switching between busy chats with delayed history', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 461, height: 984 });
    await page.goto('/e2e/harness/index.html?scenario=cold-large-history');
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await setChatConfig(page, false, 13.5);
    await streamRunningCommand(page, SESSION_ID, 'first-command');
    await expect(list.locator('.assistant-active-activity-item')).toBeVisible();

    // Short steps put many fractional row heights in the opening virtual range.
    await page.evaluate((sessionID) => {
      // SAFETY: The harness keeps a separate transcript for the other running chat.
      const { __varroE2E: harness } = window as SessionReturnWindow;
      const source = harness.getSessionMessages(sessionID).at(-1)!.info;
      if (source.role !== 'assistant') throw new Error('Missing assistant step');
      const start = source.time.created + 2;
      for (let i = 0; i < 65; i++) {
        const id = `step-${i}`;
        const created = start + 2 * i;
        harness.updateMessageInfo({
          ...source,
          id,
          time: { created, completed: created + 1 },
          finish: 'tool-calls',
        });
        harness.updateMessagePart({
          id: `${id}-text`,
          sessionID,
          messageID: id,
          type: 'text',
          text: `Step ${i}: Checked the latest test results and reviewed the logs.`,
        });
      }
    }, AWAY_ID);
    await streamRunningCommand(page, AWAY_ID);

    // Hold the reply while the previous chat's busy indicator clears and the empty list settles.
    const gate = await page.evaluateHandle(() => {
      // SAFETY: The isolated harness awaits this gate before delivering message pages.
      const host = window as SessionReturnWindow;
      let release!: () => void;
      host.__varroE2E.transcriptReplyGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    });
    await startRunningToolSampler(page);
    await page.getByRole('button', { name: '1 running session' }).click();
    await expect(page.getByRole('status', { name: 'Loading messages' })).toBeVisible();
    await waitForAnimationFrames(page, 5);
    await gate.evaluate((release) => release());
    await expect(list.locator(`[data-msg-id="${RUNNING_MESSAGE_ID}"]`)).toBeVisible();
    await waitForAnimationFrames(page, 24);
    const frames = await stopRunningToolSampler(page);
    expect(frames.length).toBeGreaterThan(20);
    expectStableRunningTool(frames);
  });

  // AI-08 R1 step 1: the reloaded detail arrived in the frame after the reopened transcript
  // painted at the bottom. It pushed the last step 136px offscreen and follow eased for 680ms.
  for (const { busy, detailDelayMs } of [
    { busy: true, detailDelayMs: 40 },
    { busy: false, detailDelayMs: 40 },
    { busy: true, detailDelayMs: 400 },
  ]) {
    test(`lands a reloaded edit detail at the bottom of ${busy ? 'a busy' : 'an idle'} session ${detailDelayMs}ms after returning`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 486, height: 799 });
      await page.goto(
        `/e2e/harness/index.html?scenario=cold-large-history&deferParts=${detailDelayMs}`
      );
      const list = page.locator('.interactive-list');
      await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await setChatConfig(page, true);
      await streamCompletedPatch(page, busy);

      const row = page.locator(`[data-msg-id="${EDIT_MESSAGE_ID}"]`);
      await expect(row.locator('.diff-view-file')).toHaveCount(1);
      // A busy turn can still ease in its delayed working row. Start from a settled bottom.
      await page.waitForTimeout(1_000);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await waitForAnimationFrames(page, 4);
      const loadedHeight = await row.evaluate((element) => element.getBoundingClientRect().height);

      await page.getByLabel('Back to sessions').click();
      await page.locator('.session-item').filter({ hasText: AWAY_TITLE }).click();
      await expect(
        page.getByText('The history switch target is ready.', { exact: true })
      ).toBeVisible();
      await page.getByLabel('Back to sessions').click();
      await startPaintSampler(page);
      await page.locator('.session-item').filter({ hasText: SESSION_TITLE }).click();
      await expect(row.locator('.diff-view-file')).toHaveCount(1);
      await waitForAnimationFrames(page, 60);
      const frames = await stopPaintSampler(page);
      const evidence = { busy, detailDelayMs, loadedHeight, frames };
      await testInfo.attach('session-return-frames', {
        body: JSON.stringify(evidence),
        contentType: 'application/json',
      });

      // The reopened history shows only the file summary until the deferred detail returns.
      expect(frames[0], JSON.stringify(evidence)).toMatchObject({ files: 0 });
      expect(frames[0]!.row).toBeLessThan(loadedHeight - 20);
      expect(frames.at(-1)).toMatchObject({ files: 1, row: loadedHeight });
      // DIF-01/05: the reloaded diff lands at the physical bottom in its first painted frame.
      // It must not push the following rows offscreen and leave bottom follow to ease back.
      expect(
        frames.every((frame) => frame.gap <= 1),
        JSON.stringify(evidence)
      ).toBe(true);
    });
  }

  // The reopened tool used to wait 500ms for its preview slot. Thinking filled in below the last
  // reply meanwhile, then the tool replaced it and scrolled into view.
  test('shows a running tool in the first painted frame after returning', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 486, height: 799 });
    await page.goto('/e2e/harness/index.html?scenario=cold-large-history');
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await streamRunningCommand(page);
    const tool = list.locator('.assistant-active-activity-item');
    await expect(tool).toBeVisible();

    await page.getByLabel('Back to sessions').click();
    await page.locator('.session-item').filter({ hasText: AWAY_TITLE }).click();
    await expect(
      page.getByText('The history switch target is ready.', { exact: true })
    ).toBeVisible();
    await page.getByLabel('Back to sessions').click();
    await startRunningToolSampler(page);
    await page.locator('.session-item').filter({ hasText: SESSION_TITLE }).click();
    await expect(tool).toBeVisible();
    await waitForAnimationFrames(page, 60);
    const frames = await stopRunningToolSampler(page);
    await testInfo.attach('running-tool-return-frames', {
      body: JSON.stringify(frames),
      contentType: 'application/json',
    });

    expect(frames.length).toBeGreaterThan(30);
    expectStableRunningTool(frames);
  });
});
