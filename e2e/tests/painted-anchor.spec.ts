import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { createBurstCapture } from '../../scripts/ai-streaming-burst-fixture.mjs';
import type { ServerEvent } from '../../src/shared/protocol';
import { installPlaybackCapture, selectConversationTurn, waitForAnimationFrames } from './helpers';

// A locator would silently follow a replacement node. Keep the original text node and
// measure only a short prefix so the rest of the paragraph can rewrap during a resize.
async function checkPaint(marker: Locator, change: (check: () => Promise<void>) => Promise<void>) {
  // The image decoder resolves its Wasm via import.meta.url, so it needs Node's ESM loader.
  // Do not make this an .mts spec instead: Playwright cannot load a fixture module through both
  // require and import, and the other specs require theirs.
  const { captureTextMask } = await import('../../scripts/ai-text-mask.mjs');
  const page = marker.page();
  await expect(marker).toBeInViewport({ ratio: 1 });
  await waitForAnimationFrames(page, 4);
  const probe = await marker.evaluateHandle((element) => {
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
    if (!text?.textContent?.trim()) throw new Error('Missing text marker');
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, Math.min(text.textContent.trimEnd().length, 12));
    const initial = range.toString();
    const list = element.closest<HTMLElement>('.interactive-list')!;
    const frames: { top: number; same: boolean; exposed: boolean }[] = [];
    function sample() {
      const rect = range.getBoundingClientRect();
      const view = list.getBoundingClientRect();
      frames.push({
        top: rect.top,
        same:
          element.isConnected &&
          element.contains(text) &&
          range.startContainer === text &&
          range.toString() === initial,
        exposed:
          rect.top >= view.top &&
          rect.bottom <= view.bottom &&
          element.contains(
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          ),
      });
      return {
        x: Math.floor(rect.left) - 2,
        y: Math.floor(rect.top) - 2,
        width: Math.ceil(rect.width) + 4,
        height: Math.ceil(rect.height) + 4,
      };
    }
    let raf = 0;
    function tick() {
      sample();
      raf = requestAnimationFrame(tick);
    }
    tick();
    return {
      sample,
      frames,
      stop: () => cancelAnimationFrame(raf),
    };
  });
  const screenshot = async () =>
    page.screenshot({
      clip: await probe.evaluate((p) => p.sample()),
      scale: 'css',
      caret: 'initial',
    });
  try {
    const before = await screenshot();
    const compare = await captureTextMask(before);
    const check = async () => {
      const after = await screenshot();
      const score = await compare(after);
      if (score < 0.65) {
        await test.info().attach('reference', { body: before, contentType: 'image/png' });
        await test.info().attach('observed', { body: after, contentType: 'image/png' });
      }
      expect(score, 'Glyph overlap with the original text').toBeGreaterThanOrEqual(0.65);
    };
    await change(check);
    for (let i = 0; i < 3; i++) {
      await waitForAnimationFrames(page, i ? 4 : 1);
      await check();
    }
    const frames = await probe.evaluate((p) => p.frames);
    expect(
      frames.every((f) => f.same && f.exposed),
      JSON.stringify(frames)
    ).toBe(true);
    expect(
      Math.max(...frames.map((f) => Math.abs(f.top - frames[0]!.top))),
      JSON.stringify(frames)
    ).toBeLessThanOrEqual(2);
  } finally {
    await probe.evaluate((p) => p.stop());
    await probe.dispose();
  }
}

test.use({ viewport: { width: 486, height: 800 } });

test('retains painted prose when an older page arrives', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=cold-large-history&windowed=1&deferHistory=1');
  const list = page.locator('.interactive-list');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await list.evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(page.locator('.message-history-banner')).toHaveClass(/is-loading/);
  const head = await list.getAttribute('data-first-loaded-message-id');
  expect(head).toBeTruthy();
  const marker = list
    .locator('[data-msg-id="message-cold-large-assistant-160"] .rendered-markdown p')
    .first();
  await checkPaint(marker, async () => {
    const released = await page.evaluate(() => {
      // SAFETY: The isolated harness owns the paused history response.
      const harness = (
        window as typeof window & { __varroE2E: { releaseNextHistoryRequest(): boolean } }
      ).__varroE2E;
      return harness.releaseNextHistoryRequest();
    });
    expect(released).toBe(true);
    await expect(list).not.toHaveAttribute('data-first-loaded-message-id', head!);
  });
});

test('retains the painted Explored label while expanding', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=tool-cards-large-transcript');
  const summary = page.locator('.assistant-activity-summary').last();
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
  await checkPaint(
    summary.locator('.assistant-activity-summary-main:visible').first(),
    async () => {
      await summary.click();
      await expect(summary).toHaveAttribute('aria-expanded', 'true');
    }
  );
});

async function openReader(page: Page) {
  await page.setViewportSize({ width: 1100, height: 800 });
  const { session, initialMessages, initialStatus, events } = createBurstCapture('text-bursts');
  await installPlaybackCapture(page, { session, initialMessages, status: initialStatus });
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await selectConversationTurn(page, 56);
  const marker = page
    .locator('[data-msg-id="burst-history-assistant-55"] .rendered-markdown p')
    .first();
  await expect(marker).toContainText('Synthetic history 55.');
  return { marker, events };
}

test('keeps a painted paragraph in place through width reflow', async ({ page }) => {
  const { marker } = await openReader(page);
  const original = await marker.evaluate((el) => el.clientHeight);
  await checkPaint(marker, async () => {
    await page.setViewportSize({ width: 365, height: 800 });
    await expect.poll(() => marker.evaluate((el) => el.clientHeight)).toBeGreaterThan(original);
  });
});

test('keeps painted history while the answer streams below it', async ({ page }) => {
  const { marker, events } = await openReader(page);
  const replay = async (updates: typeof events) =>
    page.evaluate(async (batch) => {
      // SAFETY: Only the isolated playback harness receives these generated events.
      const harness = (
        window as typeof window & { __varroE2E: { replayServerEvent(event: ServerEvent): void } }
      ).__varroE2E;
      for (const { event } of batch) {
        harness.replayServerEvent(event);
        await new Promise(requestAnimationFrame);
      }
    }, updates);
  await checkPaint(marker, async (check) => {
    await replay(events.slice(0, 6));
    await expect(page.locator('[data-msg-id="burst-current-assistant"]')).toContainText(
      'TEXT-WAVE-0-4'
    );
    await check();
    await replay(events.slice(6, 11));
    await expect(page.locator('[data-msg-id="burst-current-assistant"]')).toContainText(
      'TEXT-WAVE-0-9'
    );
  });
});
