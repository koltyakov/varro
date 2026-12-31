import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import {
  getListDistanceFromBottom,
  getScrollMetrics,
  getVisibleMessageAnchor,
  postWebviewMessage,
  sampleMessageTopAcrossFrames,
  scrollToBottom,
  setAutoHideScrollbar,
  waitForAnimationFrames,
} from './helpers';
import { appendDeltaToRapidStreaming, runDiffEditBurst } from './scroll-helpers';

type ScrollSample = { top: number; height: number };

test('cold virtual measurements yield scroll writes to the held native thumb', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto(
    '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewTurns=110&diffPreviewCompleted=1'
  );
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 12);
  const initialIds = await list
    .locator('[data-msg-id]')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-msg-id')));
  const writes: Array<{ top: number; held: boolean }> = [];
  await page.exposeFunction('recordThumbScrollWrite', (top: number, held: boolean) =>
    writes.push({ top, held })
  );
  await list.evaluate((element) => {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
    Object.defineProperty(element, 'scrollTop', {
      configurable: true,
      get() {
        return descriptor.get!.call(this);
      },
      set(value: number) {
        // SAFETY: exposeFunction installed this test-owned binding before this setter.
        const host = window as typeof window & {
          recordThumbScrollWrite: (top: number, held: boolean) => Promise<void>;
        };
        void host.recordThumbScrollWrite(value, element.hasAttribute('data-pointer-scroll-owned'));
        descriptor.set!.call(this, value);
      },
    });
  });
  const thumb = await getThumb(list);
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
  try {
    await page.waitForTimeout(400);
    await page.mouse.move(thumb.x, thumb.y - 160, { steps: 16 });
    await page.waitForTimeout(1_050);
    const destination = await getScrollMetrics(page, '.interactive-list');
    expect(destination.scrollTop).toBeLessThan(thumb.top - 1_000);
    const currentIds = await list
      .locator('[data-msg-id]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-msg-id')));
    expect(currentIds.some((id) => !initialIds.includes(id))).toBe(true);
    const anchor = await getVisibleMessageAnchor(list);
    const heldSamples = await sampleMessageTopAcrossFrames(list, anchor.id, 12);
    expect(heldSamples.every((top) => top !== null && Math.abs(top - anchor.top) <= 1)).toBe(true);
    await testInfo.attach('native-thumb-writes', {
      body: JSON.stringify({ initialIds, currentIds, writes, anchor, heldSamples }),
      contentType: 'application/json',
    });
    expect(writes.filter((write) => write.held)).toEqual([]);
  } finally {
    await page.mouse.up();
  }
  const released = await getVisibleMessageAnchor(list);
  const releasedSamples = await sampleMessageTopAcrossFrames(list, released.id, 12);
  expect(releasedSamples.every((top) => top !== null && Math.abs(top - released.top) <= 1)).toBe(
    true
  );
});

test('fast cold thumb jumps bound off-core mounts and keep the painted anchor on release', async ({
  page,
}) => {
  await page.setViewportSize({ width: 430, height: 794 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  await expect(list.locator('[data-msg-id="message-large-assistant-239"]')).toBeInViewport();
  await waitForAnimationFrames(page, 6);
  const thumb = await getThumb(list);
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
  const sample = await list.evaluateHandle((element) => {
    const offCore = new Set<Node>();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && node.classList.contains('interactive-item-off-core'))
            offCore.add(node);
        }
      }
    });
    observer.observe(element, { childList: true, subtree: true });
    const gaps: number[] = [];
    const check = () => {
      if (!element.hasAttribute('data-pointer-scroll-owned')) return;
      const { top, bottom } = element.getBoundingClientRect();
      let edge = top;
      for (const row of element.querySelectorAll('[data-msg-id]')) {
        const box = row.getBoundingClientRect();
        if (box.top <= edge + 1) edge = Math.max(edge, box.bottom);
      }
      if (edge < bottom - 1) gaps.push(bottom - edge);
      requestAnimationFrame(check);
    };
    element.addEventListener('scroll', () => requestAnimationFrame(check), { once: true });
    return { observer, offCore, gaps };
  });
  let previous = thumb.top;
  for (const fraction of [0.75, 0.5, 0.25]) {
    await page.mouse.move(thumb.x, thumb.y - (1 - fraction) * thumb.travel);
    await waitForAnimationFrames(page, 6);
    const { top } = await getThumb(list);
    expect(top).toBeLessThan(previous - 3_000);
    previous = top;
  }
  const anchor = await getVisibleMessageAnchor(list);
  const result = await sample.evaluate(({ observer, offCore, gaps }) => {
    observer.disconnect();
    return { mounts: offCore.size, gaps };
  });
  await page.mouse.up();
  const released = await sampleMessageTopAcrossFrames(list, anchor.id, 12);
  expect(released.every((top) => top !== null && Math.abs(top - anchor.top) <= 1)).toBe(true);
  expect(result.gaps).toEqual([]);
  expect(result.mounts).toBeLessThanOrEqual(30);
});

for (const tall of [true, false]) {
  test(`a cold thumb jump measures long text before mounting later rows, tall=${tall}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 430, height: 794 });
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list.locator('[data-msg-id="message-large-assistant-239"]')).toBeInViewport();
    const id = 'message-large-assistant-119';
    await page.evaluate(
      ({ messageId, wrap }) => {
        // SAFETY: The isolated harness exposes this history and event transport.
        const { __varroE2E: harness } = window as typeof window & {
          __varroE2E: {
            getSessionMessages(id: string): MessageEntry[];
            replayServerEvent(event: ServerEvent): void;
          };
        };
        const row = harness
          .getSessionMessages('session-large-transcript')
          .find((m) => m.info.id === messageId)!;
        const part = row.parts.find((p) => p.type === 'text')!;
        // Source length alone cannot establish height: Markdown can collapse most of it.
        const text = wrap
          ? 'A long answer that wraps in a narrow sidebar. '.repeat(720)
          : `Short${' '.repeat(32000)}answer`;
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: { part: { ...part, text } },
        });
      },
      { messageId: id, wrap: tall }
    );
    await waitForAnimationFrames(page, 6);
    await expect(list.locator(`[data-msg-id="${id}"]`)).toHaveCount(0);
    const thumb = await getThumb(list);
    // Start one fast step below the long answer. The two overscan windows overlap,
    // but the answer itself is still cold when we drag up through it.
    const at = (top: number) => thumb.y - (1 - top / thumb.top) * thumb.travel;
    const destination = 239 * 160 + 950;
    let anchor: Awaited<ReturnType<typeof getVisibleMessageAnchor>>;
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    try {
      await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
      await waitForAnimationFrames(page, 4);
      await page.mouse.move(thumb.x, at(destination + 1560));
      await waitForAnimationFrames(page, 6);
      await expect(list.locator(`[data-msg-id="${id}"]`)).toHaveCount(0);
      const observation = await list.evaluateHandle((element) => {
        const previous = [...element.querySelectorAll('[data-msg-id]')];
        const mounted = new Set<string>();
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node instanceof HTMLElement && node.dataset.msgId)
                mounted.add(node.dataset.msgId);
            }
          }
        });
        observer.observe(element, { childList: true, subtree: true });
        const covered: boolean[] = [];
        const sample = () => {
          if (!element.hasAttribute('data-pointer-scroll-owned')) return;
          const { top, bottom } = element.getBoundingClientRect();
          const boxes = [...element.querySelectorAll('[data-msg-id]')].map((row) =>
            row.getBoundingClientRect()
          );
          covered.push(
            boxes.some((box) => box.top <= top && box.bottom >= top) &&
              boxes.some((box) => box.top <= bottom && box.bottom >= bottom)
          );
          requestAnimationFrame(sample);
        };
        element.addEventListener('scroll', () => requestAnimationFrame(sample), { once: true });
        return { mounted, observer, covered, previous };
      });
      await waitForAnimationFrames(page, 3);
      await page.mouse.move(thumb.x, at(destination));
      await waitForAnimationFrames(page, 8);
      const result = await observation.evaluate(({ observer, mounted, covered, previous }) => {
        observer.disconnect();
        return {
          mounted: [...mounted],
          covered,
          retained: previous.some((row) => row.isConnected),
          first: previous[0]?.getAttribute('data-msg-id'),
        };
      });
      expect(result.first).toMatch(/^message-large-(user|assistant)-12[0-8]$/);
      expect(result.mounted).toContain(id);
      expect(result.covered.length).toBeGreaterThan(3);
      expect(result.covered).not.toContain(false);
      if (tall) {
        await expect(list.locator(`[data-msg-id="${id}"]`)).toBeInViewport();
        expect(result.mounted).not.toContain('message-large-user-120');
      } else {
        expect(result.mounted).toContain('message-large-user-120');
        await expect(list.locator(`[data-msg-id="${id}"]`)).not.toBeInViewport();
        expect(result.retained, JSON.stringify(result)).toBe(true);
      }
      anchor = await getVisibleMessageAnchor(list);
      const held = await sampleMessageTopAcrossFrames(list, anchor.id);
      expect(held.every((top) => top !== null && Math.abs(top - anchor.top) <= 1)).toBe(true);
    } finally {
      await page.mouse.up();
    }
    const released = await sampleMessageTopAcrossFrames(list, anchor.id);
    expect(released.every((top) => top !== null && Math.abs(top - anchor.top) <= 1)).toBe(true);
  });
}

test('fast thumb jumps through measured history limit mounts and restore overscan without drift', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  // The track can already be at the bottom while hydration still hides the scrollbar.
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const thumb = await getThumb(list);
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
  // Measure the route in small steps, then cross several viewports in one native move.
  await page.mouse.move(thumb.x, thumb.y - 160, { steps: 40 });
  await waitForAnimationFrames(page, 4);
  const start = await getThumb(list);
  await page.mouse.move(thumb.x, thumb.y - 80);
  await waitForAnimationFrames(page, 4);
  const held = await getThumb(list);
  expect(held.top).toBeGreaterThan(start.top + 3000);
  const rows = list.locator('[data-msg-id]');
  const mounted = await rows.count();
  const anchor = await getVisibleMessageAnchor(list);
  await page.mouse.up();
  const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 12);
  expect(samples.every((top) => top !== null && Math.abs(top - anchor.top) <= 1)).toBe(true);
  expect((await getThumb(list)).top).toBe(held.top);
  expect(mounted).toBeLessThan(await rows.count());
});

test('reveals new streamed parts once without replaying entrances when reopening busy sessions', async ({
  page,
}) => {
  const starts: string[] = [];
  await page.exposeFunction('recordStreamedEntrance', (key: string) => starts.push(key));
  await page.addInitScript(() => {
    document.addEventListener(
      'animationstart',
      (event) => {
        if (
          event.animationName !== 'streamed-assistant-item-in' ||
          !(event.target instanceof Element)
        )
          return;
        const key = event.target.closest<HTMLElement>('[data-assistant-render-key]')?.dataset
          .assistantRenderKey;
        if (!key) return;
        // SAFETY: Playwright installed this callback before navigation.
        void (window as Window & { recordStreamedEntrance?(key: string): Promise<void> })
          .recordStreamedEntrance!(key);
      },
      true
    );
  });
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter&secondBusySession=1');
  const list = page.locator('.interactive-list');
  const first = [
    'session-rapid-streaming-jitter',
    'message-rapid-assistant-streaming',
    'message-rapid-assistant-streaming-text-1',
  ] as const;
  const second = ['session-rapid-second', 'second-assistant', 'second-assistant-part-1'] as const;
  for (const [index, session] of [first, second, first].entries()) {
    const [sessionID, messageID, initialPartID] = session;
    if (index) {
      await page.getByLabel('Back to sessions').click();
      await expect(list).toHaveCount(0);
      await page.locator(`[data-session-id="${sessionID}"] .session-item-main`).click();
    }
    const row = list.locator(`[data-msg-id="${messageID}"]`);
    await expect(row).toContainText('Starting...');
    await waitForAnimationFrames(page, 4);
    const partID = `new-part-${index}`;
    await page.evaluate(
      (part) => {
        // SAFETY: The isolated E2E harness installs the production-event replay helper.
        const harness = (
          window as Window & {
            __varroE2E?: { replayServerEvent(event: ServerEvent): void };
          }
        ).__varroE2E!;
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: {
            part: {
              id: part.partID,
              sessionID: part.sessionID,
              messageID: part.messageID,
              type: 'text',
              text: `Fresh content: ${part.partID}`,
            },
          },
        });
      },
      { sessionID, messageID, partID }
    );
    await expect(row).toContainText(partID);
    await expect.poll(() => starts.filter((key) => key === `part:${partID}`).length).toBe(1);
    expect(starts).not.toContain(`part:${initialPartID}`);
  }
  expect(starts.filter((key) => key === 'part:new-part-0')).toHaveLength(1);
});

// Headless Chromium hides native scrollbars by default, making thumb drags inert.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test('narrow chat reveals the scrollbar near the right edge without moving messages', async ({
  page,
}) => {
  await page.setViewportSize({ width: 475, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.getByRole('log', { name: 'Chat messages' });
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const color = () =>
    list.evaluate((el) => getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor);
  const hidden = 'rgba(0, 0, 0, 0)';
  const visible = await color();
  expect(visible).not.toBe(hidden);
  await setAutoHideScrollbar(page, true);
  await expect.poll(color).toBe(hidden);
  const thumb = await getThumb(list);
  const geometry = () => list.evaluate((el) => [el.clientWidth, el.scrollTop, el.scrollHeight]);
  const initial = await geometry();
  await page.mouse.move(thumb.x - 80, thumb.y);
  expect(await color()).toBe(hidden);
  await page.mouse.move(thumb.x - 48, thumb.y);
  expect(await color()).toBe(visible);
  expect(await geometry()).toEqual(initial);
  await page.mouse.move(thumb.x, thumb.y);
  expect(await color()).toBe(visible);
  await page.mouse.down();
  await page.mouse.move(thumb.x - 85, thumb.y - 60, { steps: 5 });
  expect(await color()).toBe(visible);
  await page.mouse.up();
  await expect.poll(async () => (await getThumb(list)).top).toBeLessThan(thumb.top);
  await expect.poll(color).toBe(hidden);
  await page.mouse.move(thumb.x - 35, thumb.y);
  expect(await color()).toBe(visible);
  await page.mouse.move(thumb.x - 35, 760);
  expect(await color()).toBe(hidden);

  await setAutoHideScrollbar(page, false);
  await expect.poll(color).toBe(visible);
  await setAutoHideScrollbar(page, true);
  await expect.poll(color).toBe(hidden);
  await page.setViewportSize({ width: 960, height: 800 });
  await expect.poll(color).toBe(visible);
  await page.setViewportSize({ width: 475, height: 800 });
  await expect.poll(color).toBe(hidden);
  await list.press('End');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  expect(await color()).toBe(hidden);
  for (const theme of ['light', 'high-contrast', 'high-contrast-light']) {
    await postWebviewMessage(page, { type: 'theme/update', payload: { theme } });
    await expect(page.locator('body')).toHaveAttribute('data-vscode-theme-kind', theme);
    await page.mouse.move(440, 300);
    expect(await color()).not.toBe(hidden);
    await page.mouse.move(200, 300);
    expect(await color()).toBe(hidden);
  }
});

test('a held thumb keeps its position when toggling diffs during an edit burst', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto(
    '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
  );
  const list = page.locator('.interactive-list');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 12);
  const thumb = await getThumb(list);
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  try {
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    await page.mouse.move(thumb.x, thumb.y - 40, { steps: 4 });
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(90);
    await waitForAnimationFrames(page, 12);
    const anchor = await getVisibleMessageAnchor(list);
    const result = await runDiffEditBurst(list, true);
    await testInfo.attach('held-diff-edit-frames', {
      body: JSON.stringify(result),
      contentType: 'application/json',
    });
    const { updates, frames } = result;
    expect(updates).toHaveLength(15);
    expect(updates.at(-1)!.at - updates[0]!.at).toBeLessThan(1000);
    expect(frames[0]!.previews).toBeGreaterThan(0);
    expect(frames.some((frame) => frame.previews === 0)).toBe(true);
    expect(frames.at(-1)!.previews).toBeGreaterThan(0);
    const moved = frames.filter(
      (frame) =>
        !frame.held ||
        frame.duplicate ||
        Math.abs(frame.top - anchor.scrollTop) > 1 ||
        !frame.rows.some((row) => row.id === anchor.id && Math.abs(row.top - anchor.top) <= 1.5)
    );
    expect(moved.slice(0, 2), JSON.stringify(anchor)).toEqual([]);
  } finally {
    await page.mouse.up();
  }
  await expect(list).not.toHaveAttribute('data-pointer-scroll-owned', '');
  await waitForAnimationFrames(page, 30);
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(90);
  await scrollToBottom(list);
  await expect(
    list.locator('[data-msg-id="message-diff-preview-burst"] .file-change-inline-diffs')
  ).toContainText(['burst-2', 'burst-5', 'burst-8', 'burst-11']);
});

test('a single thumb move just off the bottom takes effect without a second move', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.clock.install();
  await page.goto(
    '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewTurns=110&diffPreviewCompleted=1'
  );
  const list = page.locator('.interactive-list');
  await expect(list.locator('.file-change-inline-diffs').first()).toBeAttached();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 40);
  await list.hover({ position: { x: 3, y: 100 } });
  await page.mouse.wheel(0, -21);
  await waitForAnimationFrames(page, 10);
  const thumb = await getThumb(list);
  expect(thumb.remainingTravel).toBeGreaterThan(0);
  expect(thumb.remainingTravel).toBeLessThan(1);
  // Isolate the grab from the busy indicator's periodic layout. Chromium can
  // drop a lone thumb move even in a plain scroller when unrelated text changes.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  try {
    // Move before another paint, then hold still. A layout during pointerdown can
    // swallow this first step even when it doesn't change the scroll range.
    await page.mouse.move(thumb.x, thumb.y - 12);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeLessThan(thumb.top);
    await page.clock.resume();
    await waitForAnimationFrames(page, 10);
    const held = await getThumb(list);
    expect(held.scrollHeight).toBe(thumb.scrollHeight);
    expect(Math.abs(held.y - (thumb.y - 12))).toBeLessThanOrEqual(2);
  } finally {
    await page.mouse.up();
  }
});

test('the first thumb move works while a dismissed survey still reserves space', async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 740 });
  await page.goto('/e2e/harness/index.html?scenario=linked-tool-question&history=1');
  const list = page.locator('.interactive-list');
  const prompt = list.locator('.question-prompt');
  await expect(prompt).toBeInViewport();
  await waitForAnimationFrames(page, 32);
  await prompt.getByRole('button', { name: 'Skip' }).click();
  await expect(prompt).toHaveCount(0);
  const reserve = list.locator('.append-scroll-bottom-reserve');
  await expect(reserve).toBeVisible();
  await list.hover({ position: { x: 4, y: 100 } });
  await page.mouse.wheel(0, -21);
  await expect.poll(() => getListDistanceFromBottom(page)).toBe(21);
  await waitForAnimationFrames(page, 10);
  const thumb = await getThumb(list);
  await page.mouse.move(thumb.x, thumb.y);
  await waitForAnimationFrames(page, 3);
  // A stationary grab must leave the full range available for an immediate re-grab.
  await page.mouse.down();
  await page.mouse.up();
  await expect(reserve).toBeVisible();
  expect(await getThumb(list)).toEqual(thumb);
  await page.mouse.down();
  try {
    await page.mouse.move(thumb.x, thumb.y - 12);
    await waitForAnimationFrames(page, 10);
    const held = await getThumb(list);
    expect(held.scrollHeight).toBe(thumb.scrollHeight);
    expect(Math.abs(held.y - (thumb.y - 12))).toBeLessThanOrEqual(2);
    await expect(reserve).toHaveCount(0);
  } finally {
    await page.mouse.up();
  }
  await waitForAnimationFrames(page, 10);
  const released = await getThumb(list);
  expect(released.scrollHeight).toBe(thumb.scrollHeight);
  expect(Math.abs(released.y - (thumb.y - 12))).toBeLessThanOrEqual(2);
});

test('a slow upward thumb drag never reverses a paragraph as cold rows mount', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto(
    '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
  );
  const list = page.locator('.interactive-list');
  await expect(list.locator('.file-change-inline-diffs').first()).toBeAttached();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 15);
  const thumb = await getThumb(list);
  let destination: Awaited<ReturnType<typeof getVisibleMessageAnchor>>;
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  try {
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    const samples = await list.evaluateHandle((element) => {
      const result = { checks: 0, backward: 0, empty: 0, maxRows: 0 };
      let previous = new Map<Element, number>();
      function sample() {
        if (!element.hasAttribute('data-pointer-scroll-owned')) return;
        const { top, bottom } = element.getBoundingClientRect();
        const current = new Map<Element, number>();
        const rows = element.querySelectorAll('[data-msg-id]');
        result.maxRows = Math.max(result.maxRows, rows.length);
        for (const row of rows) {
          for (const p of row.querySelectorAll('p')) {
            const rect = p.getBoundingClientRect();
            if (!rect.height || rect.bottom <= top || rect.top >= bottom) continue;
            current.set(p, rect.top);
            const old = previous.get(p);
            if (old === undefined || old === rect.top) continue;
            result.checks++;
            result.backward = Math.max(result.backward, old - rect.top);
          }
        }
        if (!current.size) result.empty++;
        previous = current;
        requestAnimationFrame(sample);
      }
      sample();
      return result;
    });
    // Let Chromium paint the grabbed thumb before the first 1 px move. Even a fixed-height
    // track can snap back to the grab position for a frame if both inputs share a paint.
    await waitForAnimationFrames(page, 2);
    for (let step = 1; step <= 45; step++) {
      await page.mouse.move(thumb.x, thumb.y - step);
      await waitForAnimationFrames(page, 1);
    }
    await waitForAnimationFrames(page, 5);
    const result = await samples.jsonValue();
    expect(result.checks).toBeGreaterThan(20);
    expect(result.maxRows).toBeLessThan(60);
    expect(result.empty).toBe(0);
    expect(result.backward).toBeLessThanOrEqual(2);
    destination = await getVisibleMessageAnchor(list);
    expect(destination.scrollTop).toBeLessThan(thumb.top - 600);
  } finally {
    await page.mouse.up();
  }
  await waitForAnimationFrames(page, 5);
  const released = await getVisibleMessageAnchor(list, destination.id);
  expect(released.scrollTop).toBe(destination.scrollTop);
  expect(released.top).toBeCloseTo(destination.top, 0);
  await list.hover();
  await page.mouse.wheel(0, -60);
  await expect
    .poll(async () => (await getVisibleMessageAnchor(list, destination.id)).top)
    .toBeCloseTo(destination.top + 60, 0);
});

test('hiding diff previews under a held thumb never leaves an empty viewport', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto(
    '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1&diffPreviewCompleted=1'
  );
  const list = page.locator('.interactive-list');
  const previews = list.locator('.file-change-inline-diffs');
  await expect(previews.first()).toBeAttached();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 15);
  const thumb = await getThumb(list);
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  try {
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    const samples = await list.evaluateHandle((element) => {
      const visible: boolean[] = [];
      function sample() {
        if (!element.hasAttribute('data-pointer-scroll-owned')) return;
        const view = element.getBoundingClientRect();
        visible.push(
          [...element.querySelectorAll('[data-msg-id] p')].some((row) => {
            const rect = row.getBoundingClientRect();
            return rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom;
          })
        );
        requestAnimationFrame(sample);
      }
      sample();
      return visible;
    });
    const toggle = (showFileDiffs: boolean) =>
      postWebviewMessage(page, {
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
    await toggle(false);
    await expect(previews).toHaveCount(0);
    await waitForAnimationFrames(page, 6);
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    expect(await list.evaluate((element) => element.scrollTop)).toBe(thumb.top);
    await toggle(true);
    await expect(previews.first()).toBeAttached();
    await expect(list.locator('[data-msg-id][style*="min-height"]')).toHaveCount(0);
    await toggle(false);
    await expect(previews).toHaveCount(0);
    const bounds = await list.boundingBox();
    if (!bounds) throw new Error('Missing transcript viewport');
    await page.mouse.move(thumb.x, bounds.y, { steps: 30 });
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
    await waitForAnimationFrames(page, 6);
    expect(await samples.jsonValue()).not.toContain(false);
  } finally {
    await page.mouse.up();
  }
});

test('dragging down through a cold height correction never reverses painted content', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto('/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayPrefix=1');
  const list = page.locator('.interactive-list');
  await appendAssistantText(page, 'cold-tail', 100);
  const tail = list.getByText('Hidden growth paragraph 99.', { exact: true });
  await expect(tail).toBeVisible();
  await waitForAnimationFrames(page, 40);
  await list.hover();
  await page.mouse.wheel(0, -100_000);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
  const thumb = await getThumb(list);
  const bounds = await list.boundingBox();
  if (!bounds) throw new Error('Missing transcript viewport');
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  try {
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    // Model a cold prefix that was overestimated by more than a viewport. Leave the
    // last paragraphs intact so the same painted line can be tracked across the clamp.
    await tail.evaluate((element) => {
      const block = element.closest('[data-assistant-render-key]');
      if (!block) throw new Error('Missing measured text block');
      for (const paragraph of Array.from(block.querySelectorAll('p')).slice(0, 35)) {
        paragraph.style.display = 'none';
      }
    });
    await waitForAnimationFrames(page, 3);
    expect(await list.evaluate((element) => element.scrollHeight)).toBe(thumb.scrollHeight);
    const samples = await tail.evaluateHandle((element) => {
      const viewport = element.closest('.interactive-list');
      const offsets: number[] = [];
      const sample = () => {
        offsets.push(element.getBoundingClientRect().top);
        if (viewport?.hasAttribute('data-pointer-scroll-owned')) requestAnimationFrame(sample);
      };
      sample();
      return offsets;
    });
    // The last part of the drag is still real thumb travel, even when the
    // shortened content would already have reached its old numeric bottom.
    const nearEnd = thumb.y + thumb.remainingTravel * 0.9;
    await page.mouse.move(thumb.x, nearEnd, { steps: 40 });
    await waitForAnimationFrames(page, 3);
    const held = await getThumb(list);
    expect.soft(held.scrollHeight).toBe(thumb.scrollHeight);
    expect.soft(Math.abs(held.y - nearEnd)).toBeLessThanOrEqual(2);
    await page.mouse.move(thumb.x, thumb.y + thumb.remainingTravel, { steps: 5 });
    await waitForAnimationFrames(page, 5);
    const offsets = await samples.jsonValue();
    const bottom = bounds.y + bounds.height;
    expect(offsets[0]).toBeGreaterThan(bottom);
    expect(offsets.at(-1)).toBeLessThan(bottom);
    expect(offsets.at(-1)).toBeGreaterThan(bounds.y);
    let previous = Infinity;
    for (const top of offsets) {
      expect(top - previous).toBeLessThanOrEqual(2);
      previous = top;
    }
  } finally {
    await page.mouse.up();
  }
  await expect(list).not.toHaveAttribute('data-pointer-scroll-owned', '');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await expect(tail).toBeInViewport();
  // Re-grab immediately. A stale follow target used to recreate the entire
  // old range as empty space after the next release and stream update.
  const next = await getThumb(list);
  expect(next.scrollHeight).toBeLessThan(thumb.scrollHeight - bounds.height);
  await page.mouse.move(next.x, next.y);
  await page.mouse.down();
  try {
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    await page.mouse.move(next.x, next.y - 120, { steps: 8 });
    await waitForAnimationFrames(page, 3);
    expect(Math.abs((await getThumb(list)).y - (next.y - 120))).toBeLessThanOrEqual(2);
    await page.mouse.move(next.x, next.y + 3, { steps: 4 });
    await waitForAnimationFrames(page, 3);
    await expect(tail).toBeInViewport();
  } finally {
    await page.mouse.up();
  }
  await appendAssistantText(page, 'after-correction', 6);
  const latest = list.getByText('Hidden growth paragraph 5.', { exact: true }).last();
  await expect(latest).toBeInViewport();
  await waitForAnimationFrames(page, 60);
  await expect(latest).toBeInViewport();
  await expect(list.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
});

for (const destination of ['top', 'bottom'] as const) {
  test(`releasing a thumb at the ${destination} drops obsolete range reserve before the next drag`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 504, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayPrefix=1&activeTrayCompletedPrefix=1&activeTrayCount=4'
    );
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await appendAssistantText(page, 'range-correction', 100);
    await expect(list).toContainText('Hidden growth paragraph 99.');
    await waitForAnimationFrames(page, 40);
    const viewport = await list.boundingBox();
    if (!viewport) throw new Error('Missing transcript viewport');
    await page.mouse.move(viewport.x + 100, viewport.y + 100);
    await page.mouse.wheel(0, -100_000);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
    await page.mouse.wheel(0, 500);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
    await waitForAnimationFrames(page, 10);
    const thumb = await getThumb(list);
    const bounds = await list.boundingBox();
    if (!bounds) throw new Error('Missing transcript viewport');
    const heldScrollHeight = thumb.scrollHeight;
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    // Stand in for a measured virtual-prefix correction: shorten existing flow while the thumb
    // owns the old physical range. This is an isolated fixture, not a source-session mutation.
    await list.getByText('Hidden growth paragraph 99.', { exact: true }).evaluate((element) => {
      const block = element.closest<HTMLElement>('[data-assistant-render-key]');
      if (!block) throw new Error('Missing measured text block');
      block.style.height = '20px';
      block.style.overflow = 'hidden';
    });
    // The held thumb keeps its range while the content shrinks underneath it.
    await waitForAnimationFrames(page, 2);
    expect(await list.evaluate((element) => element.scrollHeight)).toBeGreaterThanOrEqual(
      heldScrollHeight - 1
    );
    await page.mouse.move(
      thumb.x,
      destination === 'top' ? bounds.y - 40 : bounds.y + bounds.height + 40,
      { steps: 12 }
    );
    if (destination === 'top')
      await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
    // Exhaust deferred resize/reconciliation work while the old range is still pointer-owned.
    // Releasing immediately can accidentally pass because a queued frame cleans up afterward.
    await waitForAnimationFrames(page, 60);
    if (destination === 'top')
      expect(await list.evaluate((element) => element.scrollHeight)).toBeGreaterThanOrEqual(
        heldScrollHeight - 1
      );
    else {
      const paintedFrames = await list.evaluate(async (element) => {
        const frames = [];
        for (let frame = 0; frame < 60; frame++) {
          const view = element.getBoundingClientRect();
          frames.push(
            [...element.querySelectorAll('[data-msg-id]')].some((row) => {
              const rect = row.getBoundingClientRect();
              return rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom;
            })
          );
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        return frames;
      });
      expect(paintedFrames.every(Boolean)).toBe(true);
    }
    await page.mouse.up();
    if (destination === 'top')
      await expect(list.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
    else
      expect(
        await list.evaluate(
          (element) =>
            (element.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect()
              .height ?? 0) < element.clientHeight
        )
      ).toBe(true);
    if (destination === 'top') expect(await list.evaluate((element) => element.scrollTop)).toBe(0);

    const nextThumb = await getThumb(list);
    await page.mouse.move(nextThumb.x, nextThumb.y);
    await page.mouse.down();
    await page.mouse.move(nextThumb.x, bounds.y + bounds.height + 40, { steps: 12 });
    await waitForAnimationFrames(page, 3);
    await page.mouse.up();
    await expect
      .poll(() =>
        list.evaluate((element) => {
          const view = element.getBoundingClientRect();
          return [...element.querySelectorAll('[data-msg-id]')].some((row) => {
            const rect = row.getBoundingClientRect();
            return rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom;
          });
        })
      )
      .toBe(true);
  });
}

test('streaming yields to a held scrollbar, stays at the top, and follows a drag back to bottom', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const thumb = await getThumb(list);
  const bounds = await list.boundingBox();
  if (!bounds) throw new Error('Missing transcript viewport');
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  const heldAnchor = await getVisibleMessageAnchor(list);
  await appendDeltaToRapidStreaming(
    page,
    `\n\nHeld-thumb output: ${'Streaming text. '.repeat(80)}`
  );
  // Keep holding beyond the input-intent timeout while paced output grows below the viewport.
  const heldSamples = await sampleMessageTopAcrossFrames(list, heldAnchor.id, 45);
  expect(
    heldSamples.every((top) => top !== null && Math.abs(top - heldAnchor.top) <= 1),
    JSON.stringify({ heldAnchor, heldSamples })
  ).toBe(true);

  await page.mouse.move(thumb.x, bounds.y + 2, { steps: 12 });
  await expect
    .poll(() => getScrollMetrics(page, '.interactive-list').then((m) => m.scrollTop))
    .toBe(0);
  await page.mouse.up();
  const topAnchor = await getVisibleMessageAnchor(list);
  for (let index = 0; index < 6; index += 1) {
    await appendDeltaToRapidStreaming(
      page,
      `\n\nDetached output ${index}: ${'More text. '.repeat(20)}`
    );
    const samples = await sampleMessageTopAcrossFrames(list, topAnchor.id, 4);
    expect(
      samples.every((top) => top !== null && Math.abs(top - topAnchor.top) <= 1),
      JSON.stringify({ topAnchor, samples })
    ).toBe(true);
    expect((await getScrollMetrics(page, '.interactive-list')).scrollTop).toBe(0);
  }

  // Let the paced detached output finish before measuring the thumb's new range.
  await waitForAnimationFrames(page, 30);
  const topThumb = await getThumb(list);
  await page.mouse.move(topThumb.x, topThumb.y);
  await page.mouse.down();
  await page.mouse.move(topThumb.x, bounds.y + bounds.height + 40, { steps: 12 });
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await page.mouse.up();
  await appendDeltaToRapidStreaming(page, `\n\nResumed output: ${'Follow new text. '.repeat(30)}`);
  await expect(list).toContainText('Resumed output:');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
});

for (const phase of ['bottom-event', 'retained', 'held-pointer'] as const) {
  test(`scrollbar dragging releases the ${phase} activity-collapse anchor`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 504, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayReasoning=1&activeTrayPrefix=1&activeTrayCompletedPrefix=1&activeTrayCount=2'
    );
    const list = page.locator('.interactive-list');
    const items = page.locator('.assistant-active-activity-item');
    await expect(items).toHaveCount(1);
    await page.waitForTimeout(2_100);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await page.evaluate(() => {
      // SAFETY: The isolated fixture installs this typed message store and event transport.
      const harness = (
        window as typeof window & {
          __varroE2E: {
            getSessionMessages(id: string): MessageEntry[];
            replayServerEvent(event: ServerEvent): void;
          };
        }
      ).__varroE2E;
      for (const part of harness.getSessionMessages('session-tool-cards').flatMap((m) => m.parts)) {
        if (part.type !== 'reasoning' || part.time.end !== undefined) continue;
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: {
            part: {
              ...part,
              time: { ...part.time, end: Date.now() },
            },
          },
        });
      }
    });
    await expect(items).toHaveCount(0);
    await expect(page.locator('.append-scroll-bottom-reserve')).toBeVisible();
    await waitForAnimationFrames(page, 40);

    const thumb = await list.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const height = element.clientHeight;
      const thumbHeight = Math.max(18, (height * height) / element.scrollHeight);
      const travel = height - thumbHeight;
      return {
        x: rect.right - 3,
        y:
          rect.top +
          (element.scrollTop / (element.scrollHeight - height)) * travel +
          thumbHeight / 2,
        top: element.scrollTop,
      };
    });
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    if (phase === 'bottom-event') {
      // Reproduce a layout-driven bottom event after the pointer releases the exit
      // anchor, before native dragging moves away. It must not reclaim ownership.
      await scrollToBottom(list);
    }
    // Pointer ownership must survive the short keyboard/input-intent timeout.
    if (phase === 'held-pointer') await page.waitForTimeout(650);
    await page.mouse.move(thumb.x, thumb.y - 100, { steps: 12 });
    // Custom Chromium scrollbars deliver the final drag movement on the next frame.
    await waitForAnimationFrames(page, 2);
    await page.mouse.up();

    const samples = await list.evaluate(async (element) => {
      const summary = element.querySelector('.assistant-activity-summary');
      if (!summary) throw new Error('Missing retained activity summary');
      const frames = [];
      for (let frame = 0; frame < 60; frame++) {
        frames.push({ top: element.scrollTop, summaryTop: summary.getBoundingClientRect().top });
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      return frames;
    });
    await testInfo.attach('scrollbar-frames', {
      body: JSON.stringify({ thumb, samples }),
      contentType: 'application/json',
    });
    expect(samples[0]!.top).toBeLessThan(thumb.top - 100);
    expect(
      Math.max(...samples.map((sample) => Math.abs(sample.summaryTop - samples[0]!.summaryTop)))
    ).toBeLessThanOrEqual(1);
    await expect(items).toHaveCount(0);

    const appendText = (paragraphs: number) =>
      page.evaluate((count) => {
        // SAFETY: The isolated fixture owns this event transport; no recorded tools execute.
        const harness = (
          window as typeof window & {
            __varroE2E: { replayServerEvent(event: ServerEvent): void };
          }
        ).__varroE2E;
        harness.replayServerEvent({
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'scrollbar-continuation',
              sessionID: 'session-tool-cards',
              messageID: 'message-tool-cards-assistant',
              type: 'text',
              text: Array.from(
                { length: count },
                (_, index) => `Continuation paragraph ${index}.`
              ).join('\n\n'),
            },
          },
        });
      }, paragraphs);
    await appendText(20);
    await expect(list).toContainText('Continuation paragraph 19.');
    const summaryTop = await list
      .locator('.assistant-activity-summary')
      .first()
      .evaluate((element) => element.getBoundingClientRect().top);
    expect(Math.abs(summaryTop - samples[0]!.summaryTop)).toBeLessThanOrEqual(1);
    await page.getByRole('button', { name: 'Scroll to latest message', exact: true }).click();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await appendText(30);
    await expect(list).toContainText('Continuation paragraph 29.');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  });
}

// Issue #35: later activity completions must not arm a bottom anchor under a held scrollbar thumb.
// Tools now group directly, and following text releases the previous summary owner. Establish a
// genuinely detached reading position before growth, then keep completing tools during the drag.
for (const completion of ['one tool groups', 'remaining tools complete'] as const) {
  test(`held scrollbar drag keeps its position when ${completion}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 504, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayPrefix=1&activeTrayCompletedPrefix=1&activeTrayCount=4'
    );
    const list = page.locator('.interactive-list');
    await expect(page.locator('.assistant-active-activity-item')).toHaveCount(1);
    await page.waitForTimeout(2_100);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);

    await completeRunningTools(page, ['tool-active-0']);
    await expect(page.locator('[data-activity-part-id="tool-active-0"]')).toHaveCount(0);
    const bounds = await list.boundingBox();
    if (!bounds) throw new Error('Missing transcript viewport');
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 100);
    await page.mouse.wheel(0, -500);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(400);
    await appendAssistantText(page, 'scrollbar-hidden-growth', 40);
    await expect(list).toContainText('Hidden growth paragraph 39.');
    await waitForAnimationFrames(page, 10);
    // Precondition: detached reading leaves new content below the viewport.
    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      400
    );

    const thumb = await getThumb(list);
    await startScrollSampling(page);
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    // The first churn event arrives after 250 ms, beyond the 240 ms input-intent window.
    // Let its tray mount before moving the thumb. Later completions continue during the drag.
    await startToolChurn(page);
    await expect(list.locator('[data-activity-part-id^="tool-churn-"]').first()).toBeVisible();
    await completeRunningTools(
      page,
      completion === 'one tool groups'
        ? ['tool-active-1']
        : ['tool-active-1', 'tool-active-2', 'tool-active-3']
    );
    await waitForAnimationFrames(page, 2);
    const dragPx = Math.max(24, Math.round(thumb.remainingTravel * 0.5));
    for (let step = 2; step <= dragPx; step += 2) {
      await page.mouse.move(thumb.x, thumb.y + step);
      await waitForAnimationFrames(page, 1);
    }
    await waitForAnimationFrames(page, 30);
    const heldFrames = await takeScrollSamples(page);
    const held = heldFrames.map((frame) => frame.top);
    // The thumb's destination; a reversed frame may have been sampled last.
    const dragTop = Math.max(...held);
    await page.mouse.up();

    await startScrollSampling(page);
    await appendAssistantText(page, 'scrollbar-post-release', 6);
    await waitForAnimationFrames(page, 60);
    const releasedFrames = await takeScrollSamples(page);
    const released = releasedFrames.map((frame) => frame.top);
    await stopToolChurn(page);

    await testInfo.attach('scrollbar-drag-frames', {
      body: JSON.stringify({ thumb, dragTop, held, released, heldFrames, releasedFrames }),
      contentType: 'application/json',
    });
    // The drag moved the transcript downward, and no frame reversed that user-owned movement.
    expect(dragTop).toBeGreaterThan(thumb.top + 150);
    const positions = held.filter((top, index) => top !== held[index - 1]);
    expect
      .soft(largestReversal(held), `Held scroll positions: ${positions.join(', ')}`)
      .toBeLessThanOrEqual(2);
    // A detached collapse must reserve lost range before native thumb mapping can observe it.
    expect
      .soft(Math.min(...heldFrames.map((frame) => frame.height)))
      .toBeGreaterThanOrEqual(thumb.scrollHeight - 1);
    // Release must not return to the position where the drag started.
    expect(Math.min(...released)).toBeGreaterThanOrEqual(dragTop - 2);
  });
}

async function completeRunningTools(page: Page, partIds: string[]) {
  await page.evaluate((ids) => {
    // SAFETY: The isolated fixture installs this typed message store and event transport.
    const harness = (
      window as typeof window & {
        __varroE2E: {
          getSessionMessages(id: string): MessageEntry[];
          replayServerEvent(event: ServerEvent): void;
        };
      }
    ).__varroE2E;
    for (const part of harness.getSessionMessages('session-tool-cards').flatMap((m) => m.parts)) {
      if (part.type !== 'tool' || part.state.status !== 'running' || !ids.includes(part.id)) {
        continue;
      }
      harness.replayServerEvent({
        type: 'message.part.updated',
        properties: {
          part: {
            ...part,
            state: {
              ...part.state,
              status: 'completed' as const,
              title: 'Read source',
              output: 'Done',
              metadata: {},
              time: { start: Date.now() - 3_000, end: Date.now() },
            },
          },
        },
      });
    }
  }, partIds);
}

async function startToolChurn(page: Page) {
  await page.evaluate(() => {
    // SAFETY: The isolated fixture owns this event transport; no recorded tools execute.
    const churn = window as typeof window & {
      __varroE2E: { replayServerEvent(event: ServerEvent): void };
      varroToolChurnTimer?: number;
    };
    const toolPart = (index: number, status: 'running' | 'completed') => ({
      id: `tool-churn-${index}`,
      sessionID: 'session-tool-cards',
      messageID: 'message-tool-cards-assistant',
      type: 'tool' as const,
      callID: `tool-churn-call-${index}`,
      tool: 'grep',
      state:
        status === 'running'
          ? {
              status,
              input: { pattern: `churn-${index}`, path: 'src/webview' },
              title: `Search churn ${index}`,
              time: { start: Date.now() },
            }
          : {
              status,
              input: { pattern: `churn-${index}`, path: 'src/webview' },
              output: 'Done',
              title: `Search churn ${index}`,
              metadata: {},
              time: { start: Date.now() - 250, end: Date.now() },
            },
    });
    let index = 0;
    churn.varroToolChurnTimer = window.setInterval(() => {
      if (index > 0) {
        // SAFETY: toolPart builds a completed tool part with every field the fixture transport reads.
        churn.__varroE2E.replayServerEvent({
          type: 'message.part.updated',
          properties: { part: toolPart(index - 1, 'completed') },
        } as ServerEvent);
      }
      // SAFETY: toolPart builds a running tool part with every field the fixture transport reads.
      churn.__varroE2E.replayServerEvent({
        type: 'message.part.updated',
        properties: { part: toolPart(index, 'running') },
      } as ServerEvent);
      index += 1;
    }, 250);
  });
}

async function stopToolChurn(page: Page) {
  await page.evaluate(() => {
    // SAFETY: startToolChurn stores its interval id on this optional window slot.
    const churn = window as typeof window & { varroToolChurnTimer?: number };
    window.clearInterval(churn.varroToolChurnTimer);
  });
}

async function appendAssistantText(page: Page, partId: string, paragraphs: number) {
  await page.evaluate(
    ({ id, count }) => {
      // SAFETY: The isolated fixture owns this event transport; no recorded tools execute.
      const harness = (
        window as typeof window & {
          __varroE2E: { replayServerEvent(event: ServerEvent): void };
        }
      ).__varroE2E;
      harness.replayServerEvent({
        type: 'message.part.updated',
        properties: {
          part: {
            id,
            sessionID: 'session-tool-cards',
            messageID: 'message-tool-cards-assistant',
            type: 'text',
            text: Array.from(
              { length: count },
              (_, index) => `Hidden growth paragraph ${index}.`
            ).join('\n\n'),
          },
        },
      });
    },
    { id: partId, count: paragraphs }
  );
}

async function getThumb(list: Locator) {
  return list.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const height = element.clientHeight;
    const range = element.scrollHeight - height;
    const thumbHeight = Math.max(18, (height * height) / element.scrollHeight);
    const travel = height - thumbHeight;
    const thumbTop = (element.scrollTop / range) * travel;
    return {
      x: rect.right - 3,
      y: rect.top + thumbTop + thumbHeight / 2,
      top: element.scrollTop,
      scrollHeight: element.scrollHeight,
      travel,
      remainingTravel: travel - thumbTop,
    };
  });
}

async function startScrollSampling(page: Page) {
  await page.evaluate(() => {
    // SAFETY: This test owns the optional sample buffer slot on the fixture window.
    const sampler = window as typeof window & { varroScrollSamples?: ScrollSample[] };
    const list = document.querySelector('.interactive-list');
    if (!list) throw new Error('Missing message list');
    const samples: ScrollSample[] = [];
    sampler.varroScrollSamples = samples;
    const sample = () => {
      if (sampler.varroScrollSamples !== samples) return;
      samples.push({ top: list.scrollTop, height: list.scrollHeight });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

async function takeScrollSamples(page: Page) {
  return page.evaluate(() => {
    // SAFETY: startScrollSampling owns this optional sample buffer slot on the fixture window.
    const sampler = window as typeof window & { varroScrollSamples?: ScrollSample[] };
    const samples = sampler.varroScrollSamples ?? [];
    sampler.varroScrollSamples = undefined;
    return samples;
  });
}

function largestReversal(samples: number[]) {
  let highest = Number.NEGATIVE_INFINITY;
  let reversal = 0;
  for (const top of samples) {
    highest = Math.max(highest, top);
    reversal = Math.max(reversal, highest - top);
  }
  return reversal;
}
