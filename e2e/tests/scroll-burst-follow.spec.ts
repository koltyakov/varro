import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import { waitForAnimationFrames } from './helpers';

/** `at` is the frame's timestamp; `sampledAt` is when its callback ran, so their difference shows
 * how late the main thread reached the frame. */
type BurstFrame = { at: number; sampledAt: number; top: number; gap: number };
/** One scroll position requested by the app, with the timestamp of the frame that wrote it. */
type AppWrite = { frameAt: number; writtenAt: number; top: number };
type LongTask = { startedAt: number; duration: number };

// Pre-paint samples include the movement made by this frame's animation callbacks.
function findExcessiveSteps(followed: Pick<BurstFrame, 'at' | 'top'>[]) {
  return followed.slice(1).flatMap((frame, index) => {
    const previous = followed[index]!;
    const elapsed = frame.at - previous.at;
    const step = frame.top - previous.top;
    const limit = 2.2 * Math.min(32, elapsed) + 2;
    return step > limit ? [{ at: frame.at, step, limit }] : [];
  });
}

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
    // Diagnostics only: read the app's own frame clock from its scroll writes, and long tasks.
    const appWrites: AppWrite[] = [];
    const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
    Object.defineProperty(element, 'scrollTop', {
      configurable: true,
      get: () => scrollTop.get!.call(element),
      set: (top: number) => {
        appWrites.push({
          frameAt: Number(document.timeline.currentTime),
          writtenAt: performance.now(),
          top,
        });
        scrollTop.set!.call(element, top);
      },
    });
    const longTasks: LongTask[] = [];
    const recordLongTasks = (entries: PerformanceEntryList) => {
      for (const { startTime, duration } of entries)
        longTasks.push({ startedAt: startTime, duration });
    };
    const longTaskObserver = new PerformanceObserver((list) => recordLongTasks(list.getEntries()));
    longTaskObserver.observe({ type: 'longtask' });
    // The follower can restart between updates, changing its order relative to a sampling rAF.
    // Read once after all animation callbacks, before paint, even on a dropped frame.
    const probe = document.body.appendChild(document.createElement('div'));
    probe.style.cssText = 'position: fixed; width: 1px; height: 1px; visibility: hidden';
    let at = 0;
    const observer = new ResizeObserver(() => {
      if (!at || frames.at(-1)?.at === at) return;
      frames.push({
        at,
        sampledAt: performance.now(),
        top: element.scrollTop,
        gap: element.scrollHeight - element.clientHeight - element.scrollTop,
      });
    });
    observer.observe(probe);
    const sample = (timestamp: number) => {
      at = timestamp;
      probe.style.width = probe.style.width === '1px' ? '2px' : '1px';
      sampling = requestAnimationFrame(sample);
    };
    let sampling = requestAnimationFrame(sample);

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
    cancelAnimationFrame(sampling);
    observer.disconnect();
    probe.remove();
    recordLongTasks(longTaskObserver.takeRecords());
    longTaskObserver.disconnect();
    Reflect.deleteProperty(element, 'scrollTop');
    return { frames, updates, initialTop, appWrites, longTasks };
  }, startWithPreview);
}

// Each frame lists the time since the previous frame and how far the follower then moves.
for (const { name, moves, excessive } of [
  {
    name: 'accepts a bounded catch-up step after a dropped frame',
    moves: [
      [16.7, 36],
      [33.3, 70],
      [16.7, 36],
      [16.7, 0],
    ],
    excessive: [],
  },
  {
    name: 'rejects a step past the dropped-frame bound',
    moves: [
      [16.7, 36],
      [33.3, 80],
      [16.7, 36],
      [16.7, 0],
    ],
    excessive: [80],
  },
  {
    name: 'rejects a dropped-frame step taken in the normal frame that follows',
    moves: [
      [16.7, 36],
      [33.3, 70],
      [16.7, 70],
      [16.7, 0],
    ],
    excessive: [70],
  },
  {
    name: 'rejects an excessive step first observed after a dropped frame',
    moves: [
      [16.7, 36],
      [16.7, 70],
      [33.3, 36],
      [16.7, 0],
    ],
    excessive: [70],
  },
] satisfies { name: string; moves: [number, number][]; excessive: number[] }[]) {
  test(`bottom follow step bound ${name}`, () => {
    const frames = [{ at: 0, top: 0 }];
    for (const [elapsed, move] of moves) {
      const previous = frames.at(-1)!;
      frames.push({ at: previous.at + elapsed, top: previous.top + move });
    }
    expect(findExcessiveSteps(frames).map(({ step }) => step)).toEqual(excessive);
  });
}

for (const previewFirst of [false, true]) {
  test(`bottom follow keeps its momentum and drains a dense inline diff burst (${previewFirst ? 'preview' : 'prose'} first)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 794 });
    await page.goto('/e2e/harness/index.html?scenario=diff-preview-large-transcript');
    await expect(page.locator('.interactive-list')).toBeVisible();
    await waitForAnimationFrames(page, 12);
    const { frames, updates, initialTop, appWrites, longTasks } = await runFollowedEditBurst(
      page,
      previewFirst
    );
    await test.info().attach('burst-follow-frames', {
      body: JSON.stringify({ frames, updates, appWrites, longTasks }),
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
      // Never reverse, and never snap past the bounded catch-up speed.
      expect(frame.top, JSON.stringify(summary)).toBeGreaterThanOrEqual(
        followed[index - 1]!.top - 1
      );
    }
    expect(findExcessiveSteps(followed), JSON.stringify(summary)).toEqual([]);
    // Ordinary easing stays at 1,100 px/s after paced text, which needed over a second here.
    expect(summary.landedAfterMs, JSON.stringify(summary)).toBeLessThan(700);
  });
}
