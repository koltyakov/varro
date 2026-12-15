/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- Playwright serializes these browser callbacks, which inject partial harness and server-event payloads across the page boundary. */
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { WebviewMessage } from '../../src/shared/protocol';
import { getListDistanceFromBottom, postWebviewMessage, waitForAnimationFrames } from './helpers';

// Real-editor DIF-02 (mac/dif1, evidence in artifacts/ai-fuzzy/f9039f75/triage): showing file diffs
// while detached must keep the reader's painted prose fixed through deferred hydration above it.
// History edits carry deferred file summaries, so their details publish from an animation frame.

type DetachedDiffProbe = {
  gate: boolean;
  pending: Map<string, () => void>;
  release: (key: string) => void;
  addLiveEdit: (step: number) => void;
};
type ProbeWindow = typeof window & { detachedDiffProbe: DetachedDiffProbe };
type ReaderSample = { frame: number; top: number | null; previews: number };

const STEPS = 8;
const FILES = 3;
// The step whose edit cards sit just below the sticky prompt, above the reader's paragraph.
const ABOVE = 3;

async function installDeferredEditTail(page: Page) {
  await page.evaluate(
    ({ steps, files }) => {
      const sessionID = 'session-diff-preview-large-transcript';
      const host = window as ProbeWindow & {
        __sendToExtension: (message: WebviewMessage) => void;
        __varroE2E: {
          getSessionMessages: (id: string) => Array<{ info: Record<string, unknown> }>;
          updateMessageInfo: (info: Record<string, unknown>) => void;
          updateMessagePart: (part: unknown) => void;
        };
      };
      const details = new Map<string, { key: string; part: unknown }>();
      const emit = (type: string, properties: Record<string, unknown>) =>
        window.postMessage({ type: 'server/event', payload: { type, properties } }, '*');
      const editPart = (step: number, file: number) => {
        const messageID = `message-detached-diff-${step}`;
        const filePath = `src/detached-${step}-${file}.ts`;
        const lines = 6;
        const part = {
          id: `${messageID}-edit-${file}`,
          messageID,
          sessionID,
          type: 'tool',
          tool: 'edit',
          callID: `${messageID}-call-${file}`,
          state: {
            status: 'completed',
            input: {
              filePath,
              oldString: Array.from({ length: lines }, (_, i) => `export const v${i} = 0;`).join(
                '\n'
              ),
              newString: Array.from({ length: lines }, (_, i) => `export const v${i} = 1;`).join(
                '\n'
              ),
            },
            output: 'Done',
            metadata: {},
            time: { start: 1, end: 2 },
          },
        };
        const deferred = `/detached-diff/${step}/${file}`;
        details.set(deferred, { key: `${step}/${file}`, part });
        // The extension's history projection: a summary with file identities, details deferred.
        return {
          ...part,
          deferred,
          state: {
            ...part.state,
            input: {},
            deferredFiles: [
              {
                path: filePath,
                kind: 'edited',
                dedupeKey: `edited:${filePath}`,
                additions: lines,
                deletions: lines,
              },
            ],
            metadata: { files: [{ filePath, type: 'update', additions: lines, deletions: lines }] },
          },
        };
      };
      const probe: DetachedDiffProbe = {
        gate: false,
        pending: new Map(),
        release(key) {
          const respond = this.pending.get(key);
          if (!respond) throw new Error(`Missing pending detail ${key}`);
          this.pending.delete(key);
          respond();
        },
        addLiveEdit(step) {
          // A later edit in the same busy turn completes below the reader.
          const part = editPart(step, files);
          host.__varroE2E.updateMessagePart(part);
          emit('message.part.updated', { part });
        },
      };
      host.detachedDiffProbe = probe;
      const originalSend = host.__sendToExtension;
      host.__sendToExtension = (rawMessage: unknown) => {
        const message = rawMessage as WebviewMessage;
        if (message.type !== 'api/request') return originalSend(message);
        const detail = details.get(message.payload.path);
        if (!detail) return originalSend(message);
        const respond = () =>
          window.postMessage(
            { type: 'api/response', payload: { id: message.payload.id, data: detail.part } },
            '*'
          );
        if (probe.gate) probe.pending.set(detail.key, respond);
        else respond();
      };
      const template = host.__varroE2E.getSessionMessages(sessionID).at(-1)!.info;
      for (let step = 0; step < steps; step++) {
        const messageID = `message-detached-diff-${step}`;
        const info = { ...template, id: messageID, time: { created: Date.now() + step } };
        host.__varroE2E.updateMessageInfo(info);
        emit('message.updated', { info });
        const parts: unknown[] = [
          {
            id: `${messageID}-text`,
            messageID,
            sessionID,
            type: 'text',
            text: `Detached reader step ${step}. ${'The generated paragraph wraps across the sidebar. '.repeat(2)}`,
          },
        ];
        for (let file = 0; file < files; file++) parts.push(editPart(step, file));
        for (const part of parts) {
          host.__varroE2E.updateMessagePart(part);
          emit('message.part.updated', { part });
        }
      }
    },
    { steps: STEPS, files: FILES }
  );
}

function setShowFileDiffs(page: Page, showFileDiffs: boolean) {
  return postWebviewMessage(page, {
    type: 'config/update',
    payload: {
      desktopSessionPaneSide: 'left',
      defaultPermissionMode: 'default',
      chatFontSize: 13,
      chatEditorFontSize: 12,
      chatFontFamily: 'default',
      showFileDiffs,
    },
  });
}

/** Detaches with native wheel input and puts row `ABOVE`'s edit cards just below the sticky gap. */
async function placeEditCardsBelowSticky(page: Page, list: Locator) {
  const box = await list.boundingBox();
  if (!box) throw new Error('Missing transcript');
  await page.mouse.move(box.x + 6, box.y + box.height / 2);
  await page.mouse.wheel(0, -120);
  await waitForAnimationFrames(page, 20);
  for (let attempt = 0; attempt < 3; attempt++) {
    const offset = await list.evaluate((element, row) => {
      const view = element.getBoundingClientRect();
      const solid = element.querySelector(
        '.latest-user-message-sticky-overlay .latest-user-message-sticky-bottom-solid'
      );
      const visibleTop = Math.max(view.top + 8, solid?.getBoundingClientRect().bottom ?? view.top);
      const stack = element.querySelector(
        `[data-msg-id="message-detached-diff-${row}"] .assistant-file-edit-stack`
      );
      return stack ? stack.getBoundingClientRect().top - (visibleTop + 4) : null;
    }, ABOVE);
    if (offset === null) throw new Error(`Edit cards of step ${ABOVE} are not mounted`);
    if (Math.abs(offset) <= 2) break;
    await page.mouse.wheel(0, offset);
    await waitForAnimationFrames(page, 20);
  }
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(60);
  // The documented diff-toggle anchor: the topmost fully painted prose below the sticky gap.
  return list.evaluate((element, row) => {
    const view = element.getBoundingClientRect();
    const solid = element.querySelector(
      '.latest-user-message-sticky-overlay .latest-user-message-sticky-bottom-solid'
    );
    const visibleTop = Math.max(view.top + 8, solid?.getBoundingClientRect().bottom ?? view.top);
    let reader: HTMLElement | null = null;
    for (const block of element.querySelectorAll<HTMLElement>(
      '[data-assistant-render-key] :is(p, h1, h2, h3, h4, h5, h6, pre, table, li), .user-message-card'
    )) {
      const rect = block.getBoundingClientRect();
      if (
        rect.top >= visibleTop &&
        rect.bottom <= view.bottom - 8 &&
        rect.height > 8 &&
        (!reader || rect.top < reader.getBoundingClientRect().top)
      )
        reader = block;
    }
    if (!reader) throw new Error('No painted reading block');
    reader.setAttribute('data-detached-reader', '');
    const stack = element.querySelector(
      `[data-msg-id="message-detached-diff-${row}"] .assistant-file-edit-stack`
    )!;
    return {
      readerRow: reader.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId,
      readerTop: reader.getBoundingClientRect().top - view.top,
      cardsTop: stack.getBoundingClientRect().top - view.top,
      cardsVisible: stack.getBoundingClientRect().bottom > visibleTop,
    };
  }, ABOVE);
}

async function prepareDetachedReader(page: Page) {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto(
    '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
  );
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await installDeferredEditTail(page);
  const tailPreviews = list.locator('[data-msg-id^="message-detached-diff-"] .diff-view-file');
  await expect(tailPreviews.first()).toBeVisible();
  await waitForAnimationFrames(page, 20);
  await setShowFileDiffs(page, false);
  await expect(tailPreviews).toHaveCount(0);
  await waitForAnimationFrames(page, 30);
  const placement = await placeEditCardsBelowSticky(page, list);
  // The reader is the next step's paragraph; the cards above it are painted and will hydrate.
  expect(placement.readerRow, JSON.stringify(placement)).toBe(`message-detached-diff-${ABOVE + 1}`);
  expect(placement.cardsVisible, JSON.stringify(placement)).toBe(true);
  expect(placement.cardsTop).toBeLessThan(placement.readerTop);
  return list;
}

/**
 * Shows diffs with gated details and samples the reader after each painted frame. `actions` run
 * after the listed frame's paint, as separate tasks, so replies land between frames like the
 * extension host's.
 */
function showAndSample(
  page: Page,
  actions: Record<number, string[]>,
  frames: number,
  previewRow = ABOVE
) {
  return page.evaluate(
    async ({ plan, frameCount, above }) => {
      const probe = (window as ProbeWindow).detachedDiffProbe;
      const list = document.querySelector<HTMLElement>('.interactive-list')!;
      // A task posted from a frame callback runs after that frame's rendering: sample painted geometry.
      const afterPaint = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            const channel = new MessageChannel();
            channel.port1.addEventListener(
              'message',
              () => {
                channel.port1.close();
                resolve();
              },
              { once: true }
            );
            channel.port1.start();
            channel.port2.postMessage(null);
          })
        );
      const read = (frame: number) => {
        const reader = list.querySelector('[data-detached-reader]');
        return {
          frame,
          top: reader?.isConnected
            ? reader.getBoundingClientRect().top - list.getBoundingClientRect().top
            : null,
          previews: list.querySelectorAll(
            `[data-msg-id="message-detached-diff-${above}"] .file-change-inline-diffs`
          ).length,
        };
      };
      await afterPaint();
      const before = read(-1);
      probe.gate = true;
      window.postMessage(
        {
          type: 'config/update',
          payload: {
            desktopSessionPaneSide: 'left',
            defaultPermissionMode: 'default',
            chatFontSize: 13,
            chatEditorFontSize: 12,
            chatFontFamily: 'default',
            showFileDiffs: true,
          },
        },
        '*'
      );
      const samples: ReaderSample[] = [];
      const missing: string[] = [];
      for (let frame = 0; frame < frameCount; frame++) {
        await afterPaint();
        samples.push(read(frame));
        for (const action of plan[frame] ?? []) {
          if (action.startsWith('live:')) probe.addLiveEdit(Number(action.slice(5)));
          else if (action === 'rest') {
            for (const key of probe.pending.keys()) probe.release(key);
          } else if (probe.pending.has(action)) probe.release(action);
          else missing.push(`${frame}:${action}`);
        }
      }
      probe.gate = false;
      for (const key of probe.pending.keys()) probe.release(key);
      return { before, samples, missing };
    },
    { plan: actions, frameCount: frames, above: previewRow }
  );
}

function expectReaderFixed(result: Awaited<ReturnType<typeof showAndSample>>) {
  const moved = result.samples.filter(
    (sample) => sample.top === null || Math.abs(sample.top - result.before.top!) > 2
  );
  expect(moved, JSON.stringify({ before: result.before, moved })).toEqual([]);
}

test.describe('detached diff hydration anchoring', () => {
  test('keeps the reader fixed when a partial preview crosses the overscan boundary', async ({
    page,
  }) => {
    const list = await prepareDetachedReader(page);
    // Put the first deferred row just inside the 1440px overscan band. Its first
    // preview grows by more than the remaining space while two siblings still load.
    await list.evaluate((element) => {
      const row = element.querySelector<HTMLElement>('[data-msg-id="message-detached-diff-1"]')!;
      const distance = element.getBoundingClientRect().top - row.getBoundingClientRect().top;
      row.querySelector('p')!.style.paddingBottom = `${1400 - distance}px`;
    });
    await waitForAnimationFrames(page, 20);
    const placement = await placeEditCardsBelowSticky(page, list);
    expect(placement.readerRow).toBe(`message-detached-diff-${ABOVE + 1}`);
    const result = await showAndSample(page, { 4: ['0/0'], 20: ['rest'] }, 50, 0);
    expect(result.missing).toEqual([]);
    expect(result.samples.some((sample) => sample.previews === 1)).toBe(true);
    expectReaderFixed(result);
  });

  test('keeps the reader fixed when a partial row hydrates in the frame after the settle pass', async ({
    page,
  }) => {
    // dif1 detached-1-on: one of a row's two edits published from the preview frame, after that
    // frame's anchor settle, and painted 98 px of uncompensated growth for one frame.
    await prepareDetachedReader(page);
    const result = await showAndSample(
      page,
      { 3: [`${ABOVE}/0`], 30: [`${ABOVE}/1`], 50: ['rest'] },
      80
    );
    expect(result.missing).toEqual([]);
    // The first reply hydrates only part of the row above the reader.
    expect(result.samples.some((sample) => sample.previews === 1)).toBe(true);
    expect(result.samples.at(-1)?.previews).toBe(FILES);
    expectReaderFixed(result);
  });

  test('keeps the reader anchor when a live edit below it lands while details are pending', async ({
    page,
  }) => {
    // dif1 streaming-B: a live edit completed below the reader while details were pending. Its
    // layout pass replaced the reader with the first visible row, so hydration above moved it 286 px.
    await prepareDetachedReader(page);
    const result = await showAndSample(
      page,
      {
        16: [`live:${STEPS - 1}`],
        19: [`${ABOVE}/0`, `${ABOVE}/1`, `${ABOVE}/2`],
        50: ['rest'],
      },
      90
    );
    expect(result.missing).toEqual([]);
    const liveRowParts = await page.evaluate(
      (messageID) =>
        (
          window as typeof window & {
            __varroE2E: {
              getSessionMessages: (
                id: string
              ) => Array<{ info: { id: string }; parts: Array<{ type: string }> }>;
            };
          }
        ).__varroE2E
          .getSessionMessages('session-diff-preview-large-transcript')
          .find((message) => message.info.id === messageID)
          ?.parts.filter((part) => part.type === 'tool').length,
      `message-detached-diff-${STEPS - 1}`
    );
    expect(liveRowParts).toBe(FILES + 1);
    expect(result.samples.some((sample) => sample.previews === FILES)).toBe(true);
    expectReaderFixed(result);
  });
});
