import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import { waitForAnimationFrames } from './helpers';

type BurstFrame = { at: number; top: number; gap: number };

/** Mirrors the Mac DIF-06 D1 burst: a short lead paragraph, nine completed patches 70 ms apart,
 * then three patches that paint as running and complete 35 ms later, all with inline previews. */
function runFollowedEditBurst(page: Page, startWithPreview: boolean) {
  return page.locator('.interactive-list').evaluate(async (element, previewFirst) => {
    const sessionID = 'session-diff-preview-large-transcript';
    const messageID = 'message-diff-preview-follow-burst';
    // SAFETY: The large-transcript fixture installs these store updates before the test runs.
    const { __varroE2E: harness } = window as typeof window & {
      __varroE2E: {
        getSessionMessages(id: string): MessageEntry[];
        updateMessageInfo(info: MessageEntry['info']): void;
        updateMessagePart(part: MessageEntry['parts'][number]): void;
        updateSessionStatus(id: string, status: { type: 'busy' }): void;
      };
    };
    const emit = (payload: ServerEvent) =>
      window.postMessage({ type: 'server/event', payload }, '*');
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const frames: BurstFrame[] = [];
    const updates: number[] = [];
    let sampling = true;
    const sample = (at: number) => {
      frames.push({
        at,
        top: element.scrollTop,
        gap: element.scrollHeight - element.clientHeight - element.scrollTop,
      });
      if (sampling) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);

    const info = {
      ...harness.getSessionMessages(sessionID).at(-1)!.info,
      id: messageID,
      finish: undefined,
      time: { created: Date.now() },
    };
    harness.updateMessageInfo(info);
    harness.updateSessionStatus(sessionID, { type: 'busy' });
    emit({ type: 'message.updated', properties: { info } });
    emit({ type: 'session.status', properties: { sessionID, status: { type: 'busy' } } });
    const text = {
      id: `${messageID}-text`,
      sessionID,
      messageID,
      type: 'text' as const,
      text: 'Burst lead paragraph that wraps across the narrow sidebar before the edits arrive.',
    };
    const sendText = () => {
      harness.updateMessagePart(text);
      emit({ type: 'message.part.updated', properties: { part: text } });
    };
    if (!previewFirst) {
      sendText();
      await wait(40);
    }
    const initialTop = element.scrollTop;

    // Previews vary from two changed lines to a tall rewrite, as in the reported burst.
    const lineCounts = [previewFirst ? 2 : 8, 2, 6, 12, 4, 16, 2, 6, 3, 10, 4, 40];
    for (const [index, lines] of lineCounts.entries()) {
      const id = `${messageID}-edit-${index}`;
      const patchText = [
        '*** Begin Patch',
        `*** Update File: src/follow-burst-${index % 4}.ts`,
        '@@',
        ...Array.from({ length: lines }, (_, line) => `-export const v${line} = ${index - 1};`),
        ...Array.from({ length: lines }, (_, line) => `+export const v${line} = ${index};`),
        '*** End Patch',
      ].join('\n');
      for (const running of index >= 9 ? [true, false] : [false]) {
        const start = index * 2 + 1;
        const part: MessageEntry['parts'][number] = {
          id,
          sessionID,
          messageID,
          type: 'tool',
          callID: `${id}-call`,
          tool: 'apply_patch',
          state: running
            ? { status: 'running', input: { patchText }, time: { start } }
            : {
                status: 'completed',
                input: { patchText },
                output: 'Done',
                title: 'apply_patch',
                metadata: {},
                time: { start, end: start + 1 },
              },
        };
        harness.updateMessagePart(part);
        updates.push(performance.now());
        emit({ type: 'message.part.updated', properties: { part } });
        if (previewFirst && index === 0) {
          await wait(40);
          sendText();
          await wait(30);
        } else await wait(index >= 9 ? 35 : 70);
      }
    }
    const last = performance.now();
    while (performance.now() - last < 3_000) {
      await wait(50);
      const tail = frames.slice(-6);
      if (tail.length === 6 && tail.every((frame) => frame.gap <= 1)) break;
    }
    sampling = false;
    return { frames, updates, initialTop };
  }, startWithPreview);
}

for (const previewFirst of [false, true]) {
  test(`bottom follow keeps its momentum and drains a dense inline diff burst (${previewFirst ? 'preview' : 'prose'} first)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto('/e2e/harness/index.html?scenario=diff-preview-large-transcript');
    await expect(page.locator('.interactive-list')).toBeVisible();
    await waitForAnimationFrames(page, 12);
    const { frames, updates, initialTop } = await runFollowedEditBurst(page, previewFirst);
    await test.info().attach('burst-follow-frames', {
      body: JSON.stringify({ frames, updates }),
      contentType: 'application/json',
    });
    const first = updates[0]!;
    const last = updates.at(-1)!;
    const landed = frames.find((frame) => frame.at > last && frame.gap <= 1);
    const followed = frames.filter(
      (frame) => frame.at >= first && (!landed || frame.at <= landed.at)
    );
    const summary = {
      landedAfterMs: landed ? Math.round(landed.at - last) : null,
      peakGap: Math.max(...followed.map((frame) => frame.gap)),
      stalls: followed
        .filter(
          (frame, index) => index > 0 && frame.gap > 64 && frame.top <= followed[index - 1]!.top
        )
        .map((frame) => ({ at: Math.round(frame.at - first), gap: frame.gap })),
    };
    expect(landed, JSON.stringify(summary)).toBeTruthy();
    if (previewFirst) {
      const firstPreview = frames.find((frame) => frame.gap > 64);
      expect(firstPreview?.at).toBeLessThan(updates[1]!);
      expect(firstPreview?.top).toBeGreaterThan(initialTop);
    }
    // A completed tool far below the trailing viewport must not freeze the follower and restart it.
    expect(summary.stalls, JSON.stringify(summary)).toEqual([]);
    for (const [index, frame] of followed.entries()) {
      if (!index) continue;
      const previous = followed[index - 1]!;
      const elapsed = frame.at - previous.at;
      // Never reverse, and never snap past the bounded catch-up speed.
      expect(frame.top, JSON.stringify(summary)).toBeGreaterThanOrEqual(previous.top - 1);
      expect(frame.top - previous.top, JSON.stringify(summary)).toBeLessThanOrEqual(
        2.2 * Math.min(32, elapsed) + 2
      );
    }
    // Ordinary easing stays at 1,100 px/s after paced text, which needed over a second here.
    expect(summary.landedAfterMs, JSON.stringify(summary)).toBeLessThan(700);
  });
}
