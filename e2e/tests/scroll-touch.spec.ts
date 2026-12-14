import { expect, test } from '@playwright/test';
import type { Locator } from '@playwright/test';
import {
  getListDistanceFromBottom,
  getScrollMetrics,
  getVisibleMessageAnchor,
  sampleMessageTopAcrossFrames,
  waitForAnimationFrames,
} from './helpers';
import { appendDeltaToRapidStreaming } from './scroll-helpers';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

function observeCompactToolMounts(list: Locator) {
  return list.locator('.interactive-list-track').evaluateHandle((track) => {
    // Count even rows removed in the same task, but not moves of an existing element.
    const initial = track.querySelectorAll('[data-msg-id]');
    const seen = new WeakSet(initial);
    const mounted: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement) || !node.dataset.msgId || seen.has(node)) continue;
          seen.add(node);
          mounted.push(node.dataset.msgId);
        }
      }
    });
    observer.observe(track, { childList: true });
    return () => {
      observer.disconnect();
      // The original assistant owns Explored and the last step owns the turn summary.
      const nonOwners = mounted.filter((id) => /-step-\d+$/.test(id) && !id.endsWith('-step-20'));
      return { initial: initial.length, mounted, nonOwners };
    };
  });
}

test.describe('Android virtual history', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Mobile Safari/537.36',
  });

  for (const compact of [false, true]) {
    test(`keeps the same ${compact ? 'compact ' : ''}tool history visible when an older page arrives under a finger`, async ({
      page,
    }) => {
      await page.goto(
        `/e2e/harness/index.html?scenario=tool-cards-large-transcript&compactSteps=${Number(compact)}&windowed=1&messagePageSize=60&deferHistory=1`
      );
      const list = page.locator('.interactive-list');
      await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      const cdp = await page.context().newCDPSession(page);
      const swipe = (type: 'touchStart' | 'touchMove', y: number) =>
        cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x: 185, y }] });
      await swipe('touchStart', 145);
      await swipe('touchMove', 270);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(40);
      await list.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(list.locator('.message-history-banner')).toHaveClass(/is-loading/);
      await waitForAnimationFrames(page, 4);
      const anchor = await getVisibleMessageAnchor(list);
      const mounts = compact ? await observeCompactToolMounts(list) : null;
      const positions = await list.evaluateHandle((element, id) => {
        // SAFETY: The windowed E2E fixture supplies the deferred history transport.
        const { __varroE2E } = window as Window & {
          __varroE2E?: { releaseNextHistoryRequest(): boolean };
        };
        if (!__varroE2E?.releaseNextHistoryRequest()) throw new Error('No pending tool history');
        const samples: Array<number | null> = [];
        let frame = 0;
        const sample = () => {
          const row = element.querySelector(`[data-msg-id="${id}"]`);
          samples.push(
            row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null
          );
          frame = requestAnimationFrame(sample);
        };
        sample();
        return () => {
          cancelAnimationFrame(frame);
          return samples;
        };
      }, anchor.id);
      await expect(list.locator('.message-history-banner')).not.toHaveClass(/is-loading/);
      await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
      await waitForAnimationFrames(page, 5);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(list.locator('.interactive-item-virtual-placeholder')).toHaveCount(0);
      await waitForAnimationFrames(page, 8);
      const samples = await positions.evaluate((finish) => finish());
      if (mounts) {
        const { mounted, nonOwners } = await mounts.evaluate((finish) => finish());
        expect(mounted).toContain('message-tool-cards-assistant-55');
        expect(mounted).toContain('message-tool-cards-assistant-55-step-20');
        expect(nonOwners).toEqual([]);
      }
      expect(
        samples.every((y) => y !== null && Math.abs(y - anchor.top) <= 1),
        JSON.stringify({ anchor, samples })
      ).toBe(true);
      await cdp.detach();
    });
  }

  test('releases a pan when the original touch target unmounts', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    // Reproduce a sticky preview leaving the DOM under the finger without depending
    // on which prompt happens to be sticky at this width.
    const point = await list.evaluate((element) => {
      const target = document.createElement('span');
      target.style.cssText = 'position:fixed;z-index:1000;inset:150px 100px auto;height:40px';
      element.append(target);
      target.addEventListener('pointercancel', () => target.remove(), { once: true });
      target.addEventListener('touchend', () => {
        if (!target.isConnected) element.dataset.detachedEnd = '';
      });
      const rect = target.getBoundingClientRect();
      return { x: rect.left + 10, y: rect.top + 10 };
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ ...point, y: point.y + 120 }],
    });
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(list).toHaveAttribute('data-detached-end', '');
    await expect(list).not.toHaveAttribute('data-pointer-scroll-owned', '', { timeout: 1000 });
    await expect(list.locator('.interactive-list-track')).toHaveCSS('max-height', 'none');
    await cdp.detach();
  });

  test('reuses tool rows when a native fling reverses after release', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=tool-cards-large-transcript&compactSteps=1');
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    const cdp = await page.context().newCDPSession(page);
    const fling = async (direction: 1 | -1) => {
      const start = Date.now() / 1000 - 0.09;
      for (let i = 0; i <= 4; i++) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: i === 0 ? 'touchStart' : 'touchMove',
          timestamp: start + i * 0.015,
          touchPoints: [{ x: 185, y: 340 + direction * (i - 2) * 100 }],
        });
      }
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        timestamp: start + 0.075,
        touchPoints: [],
      });
    };
    await expect(list).toHaveCSS('background-attachment', 'local, scroll');
    await expect(list).toHaveCSS('background-size', /^1px 1px/);
    await expect(list).toHaveCSS('background-repeat', /^no-repeat/);
    const tail = await list.locator('[data-msg-id]').last().elementHandle();
    const mounts = await observeCompactToolMounts(list);
    await fling(1);
    await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(1600);
    await expect(list).toHaveCSS('background-attachment', 'local, scroll');
    await fling(-1);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    expect(await tail?.evaluate((row) => row.isConnected)).toBe(true);
    const { initial, mounted, nonOwners } = await mounts.evaluate((finish) => finish());
    expect(nonOwners).toEqual([]);
    expect(mounted.length).toBeGreaterThan(0);
    // Count the whole trip, including initial overscan, against the 154 visible fixture rows.
    expect(initial + mounted.length).toBeLessThan(100);
    expect(new Set(mounted).size).toBe(mounted.length);
    await cdp.detach();
  });

  test('drags in both directions without repainting the scroll background or scanning the track', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    const bounds = await list.boundingBox();
    if (!bounds) throw new Error('Missing transcript viewport');
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove', offset: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + offset }],
      });
    const bottom = await getVisibleMessageAnchor(list);
    await touch('touchStart', 100);
    await touch('touchMove', 230);
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    await expect
      .poll(async () => (await getVisibleMessageAnchor(list, bottom.id)).top)
      .toBeGreaterThan(bottom.top + 50);
    await waitForAnimationFrames(page, 3);
    const before = await list.evaluate((element) => {
      const original = window.getComputedStyle;
      const rows = new Set<Element>();
      window.getComputedStyle = (node, pseudo) => {
        if (node.hasAttribute('data-msg-id')) rows.add(node);
        return original(node, pseudo);
      };
      document.addEventListener(
        'touchend',
        () => {
          window.getComputedStyle = original;
          element.dataset.styleReads = String(rows.size);
        },
        { capture: true, once: true }
      );
      return {
        mounted: element.querySelectorAll('[data-msg-id]').length,
        background: getComputedStyle(element).backgroundAttachment,
      };
    });
    const anchor = await getVisibleMessageAnchor(list);
    const position = async () => (await getVisibleMessageAnchor(list, anchor.id)).top;
    await touch('touchMove', 300);
    await expect.poll(position).toBeGreaterThan(anchor.top + 30);
    const turn = await position();
    await touch('touchMove', 190);
    await expect.poll(position).toBeLessThan(turn - 40);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
    expect(before.mounted).toBeGreaterThan(5);
    expect.soft(before.background).not.toContain('local');
    const styleReads = await list.evaluate((element) => Number(element.dataset.styleReads));
    expect(styleReads).toBeLessThan(before.mounted);
    await cdp.detach();
  });
});

for (const gesture of ['tap', 'horizontal swipe'] as const) {
  test(`${gesture} keeps streaming follow enabled`, async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    const bounds = await list.boundingBox();
    if (!bounds) throw new Error('Missing transcript viewport');
    const cdp = await page.context().newCDPSession(page);
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + 100;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y }],
    });
    if (gesture === 'horizontal swipe') {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + 80, y }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
    const before = (await getScrollMetrics(page, '.interactive-list')).scrollTop;
    await appendDeltaToRapidStreaming(page, `\n\nAfter gesture: ${'More output. '.repeat(80)}`);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(before);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await cdp.detach();
  });
}

test('native touch scrolling releases streaming follow and preserves older content after release', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const bounds = await list.boundingBox();
  if (!bounds) throw new Error('Missing transcript viewport');
  await list.evaluate((element) => {
    element.addEventListener('pointercancel', () => element.setAttribute('data-native-pan', ''));
  });
  const cdp = await page.context().newCDPSession(page);
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + 60;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y }],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x, y: y + 60 }],
  });
  await expect(list).toHaveAttribute('data-native-pan', '');
  await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
  // A native pan can outlive the pointer input timeout while the finger is still down.
  await waitForAnimationFrames(page, 45);
  const before = (await getScrollMetrics(page, '.interactive-list')).scrollTop;
  await appendDeltaToRapidStreaming(page, `\n\nDuring touch: ${'More output. '.repeat(80)}`);
  for (let step = 1; step <= 6; step++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y + 60 + step * 25 }],
    });
    await waitForAnimationFrames(page, 2);
    expect((await getScrollMetrics(page, '.interactive-list')).scrollTop).toBeLessThan(before);
  }
  // Stop the finger before release so this check measures streaming, not native inertia.
  await waitForAnimationFrames(page, 20);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
  await waitForAnimationFrames(page, 10);
  const anchor = await getVisibleMessageAnchor(list);
  await appendDeltaToRapidStreaming(page, `\n\nAfter touch: ${'More output. '.repeat(80)}`);
  const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 45);
  expect(
    samples.every((top) => top !== null && Math.abs(top - anchor.top) <= 1),
    JSON.stringify({ anchor, samples })
  ).toBe(true);
  await page.getByRole('button', { name: 'Scroll to latest message' }).click();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await cdp.detach();
});
