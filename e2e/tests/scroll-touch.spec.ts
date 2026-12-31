import { expect, test } from '@playwright/test';
import type { CDPSession, Locator } from '@playwright/test';
import {
  getListDistanceFromBottom,
  getScrollMetrics,
  getVisibleMessageAnchor,
  sampleMessageTopAcrossFrames,
  waitForAnimationFrames,
} from './helpers';
import { appendDeltaToRapidStreaming, runDiffEditBurst } from './scroll-helpers';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

/** A quick swipe that lets go at speed. 1 pulls older messages into view, -1 newer ones. */
async function fling(cdp: CDPSession, direction: 1 | -1, step = 100) {
  const start = Date.now() / 1000 - 0.09;
  for (let i = 0; i <= 4; i++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: i === 0 ? 'touchStart' : 'touchMove',
      timestamp: start + i * 0.015,
      touchPoints: [{ x: 185, y: 340 + direction * (i - 2) * step }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    timestamp: start + 0.075,
    touchPoints: [],
  });
}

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

  for (const moving of [false, true]) {
    test(`adds an older page a few rows per frame ${moving ? 'while the finger keeps pulling' : 'under a resting finger'}`, async ({
      page,
    }) => {
      await page.goto(
        '/e2e/harness/index.html?scenario=tool-cards-large-transcript&compactSteps=1&windowed=1&messagePageSize=200&deferHistory=1'
      );
      const list = page.locator('.interactive-list');
      await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      const cdp = await page.context().newCDPSession(page);
      const touch = (type: 'touchStart' | 'touchMove', y: number) =>
        cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x: 185, y }] });
      await touch('touchStart', 145);
      await touch('touchMove', 270);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(40);
      await list.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(list.locator('.message-history-banner')).toHaveClass(/is-loading/);
      await waitForAnimationFrames(page, 4);
      // Steps can join a tool group on the older page. A prompt keeps its own row.
      const prompt = await list.evaluate((element) => {
        const top = element.getBoundingClientRect().top;
        return [...element.querySelectorAll<HTMLElement>('[data-msg-id*="-user-"]')].find(
          (row) => row.getBoundingClientRect().top >= top
        )?.dataset.msgId;
      });
      const anchor = await getVisibleMessageAnchor(list, prompt);
      const probe = await list.evaluateHandle((element, id) => {
        const track = element.querySelector('.interactive-list-track')!;
        const seen = new WeakSet(track.querySelectorAll('[data-msg-id]'));
        const frames: Array<{ added: number; top: number | null; gap: number }> = [];
        let added = 0;
        const collect = (records: MutationRecord[]) => {
          for (const { addedNodes } of records) {
            for (const node of addedNodes) {
              if (!(node instanceof HTMLElement) || !node.dataset.msgId || seen.has(node)) continue;
              seen.add(node);
              added += 1;
            }
          }
        };
        const observer = new MutationObserver(collect);
        observer.observe(track, { childList: true });
        let raf = 0;
        const sample = () => {
          collect(observer.takeRecords());
          const view = element.getBoundingClientRect();
          const row = element.querySelector(`[data-msg-id="${id}"]`);
          // Only a loading banner may be above the first row. A spacer there would be blank.
          const spacer = track.querySelector('.virtual-spacer-top')?.getBoundingClientRect();
          frames.push({
            added,
            top: row ? row.getBoundingClientRect().top - view.top : null,
            gap: spacer ? Math.max(0, spacer.bottom - view.top) : 0,
          });
          added = 0;
          raf = requestAnimationFrame(sample);
        };
        sample();
        // SAFETY: The windowed E2E fixture supplies the deferred history transport.
        const { __varroE2E } = window as Window & {
          __varroE2E?: { releaseNextHistoryRequest(): boolean };
        };
        if (!__varroE2E?.releaseNextHistoryRequest()) throw new Error('No pending tool history');
        return () => {
          cancelAnimationFrame(raf);
          observer.disconnect();
          const first = track.querySelector('[data-msg-id]')!.getBoundingClientRect();
          return { frames, buffer: element.getBoundingClientRect().top - first.top };
        };
      }, anchor.id);
      if (moving) {
        for (let y = 280; y <= 500; y += 20) await touch('touchMove', y);
      }
      await waitForAnimationFrames(page, 30);
      const { frames, buffer } = await probe.evaluate((finish) => finish());
      await probe.dispose();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();

      const details = JSON.stringify(frames);
      const batches = frames.filter((frame) => frame.added > 0);
      // A page is 200 messages. All its rows near the reader used to be built in one task.
      expect(batches.length, details).toBeGreaterThan(3);
      expect(Math.max(...batches.map((frame) => frame.added)), details).toBeLessThanOrEqual(6);
      // The whole ordinary buffer still ends up above the reader.
      expect(buffer).toBeGreaterThanOrEqual(1440);
      expect(Math.max(...frames.map((frame) => frame.gap)), details).toBeLessThanOrEqual(1);
      const tops = frames.map((frame) => frame.top);
      expect(tops.includes(null), details).toBe(false);
      for (let index = 1; index < tops.length; index += 1) {
        const moved = tops[index]! - tops[index - 1]!;
        // The row follows the finger down, and never springs back or jumps ahead of it.
        expect(moved, details).toBeGreaterThanOrEqual(-1);
        if (!moving) expect(moved, details).toBeLessThanOrEqual(1);
      }
      const travelled = tops.at(-1)! - anchor.top;
      // Rows mounted by the scroll itself can add a few pixels in the direction of the finger.
      if (moving) expect(Math.abs(travelled - 230), details).toBeLessThanOrEqual(12);
      else expect(Math.abs(travelled), details).toBeLessThanOrEqual(1);
    });
  }

  test('releases a pan when the original touch target unmounts', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    // The list can reach its opening position while hidden, when the shell still gets touches.
    await expect(list).toBeVisible();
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
    await expect(list).toHaveCSS('background-attachment', 'local, scroll');
    await expect(list).toHaveCSS('background-size', /^1px 1px/);
    await expect(list).toHaveCSS('background-repeat', /^no-repeat/);
    const tail = await list.locator('[data-msg-id]').last().elementHandle();
    const mounts = await observeCompactToolMounts(list);
    await fling(cdp, 1);
    await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(1600);
    await expect(list).toHaveCSS('background-attachment', 'local, scroll');
    await fling(cdp, -1);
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

  test('keeps the momentum of a fling while an older page holds up drawing', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards-large-transcript&windowed=1&messagePageSize=60&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove', y: number, timestamp?: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, timestamp, touchPoints: [{ x: 185, y }] });
    await touch('touchStart', 145);
    await touch('touchMove', 270);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(40);
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(list.locator('.message-history-banner')).toHaveClass(/is-loading/);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitForAnimationFrames(page, 30);

    // The reader turns back while the page is on its way. It arrives late in the fling, when the
    // touch itself is long over, and brings work that takes longer than the idle limit.
    const recording = list.evaluate(async (element) => {
      // SAFETY: The windowed E2E fixture supplies the deferred history transport.
      const { __varroE2E } = window as Window & {
        __varroE2E?: { releaseNextHistoryRequest(): boolean };
      };
      const nextFrame = () => new Promise(requestAnimationFrame);
      const read = () => {
        const origin = element.getBoundingClientRect().top;
        return new Map(
          [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].map((row) => [
            row.dataset.msgId!,
            row.getBoundingClientRect().top - origin,
          ])
        );
      };
      while (element.hasAttribute('data-pointer-scroll-owned') || element.scrollTop < 60)
        await nextFrame();
      const released = performance.now();
      while (performance.now() < released + 300) await nextFrame();
      let blocked = false;
      const observer = new MutationObserver(() => {
        if (blocked) return;
        blocked = true;
        const end = performance.now() + 400;
        while (performance.now() < end);
      });
      observer.observe(element, { attributeFilter: ['data-first-loaded-message-id'] });
      const head = element.dataset.firstLoadedMessageId;
      if (!__varroE2E?.releaseNextHistoryRequest()) throw new Error('No pending tool history');
      const moved: number[] = [];
      let before = read();
      let prepended = -1;
      for (let frame = 0; frame < 90; frame++) {
        await nextFrame();
        const rows = read();
        const id = [...rows.keys()].find((key) => before.has(key));
        moved.push(id ? rows.get(id)! - before.get(id)! : Number.NaN);
        if (prepended < 0 && element.dataset.firstLoadedMessageId !== head) prepended = frame;
        before = rows;
      }
      observer.disconnect();
      return { moved, prepended, blocked };
    });
    await fling(cdp, -1);
    const { moved, prepended, blocked } = await recording;
    const steps = JSON.stringify({ prepended, blocked, moved: moved.map(Math.round) });
    expect(blocked, steps).toBe(true);
    expect(prepended, steps).toBeGreaterThanOrEqual(0);
    // Content moves up for as long as the fling lasts, and never back.
    expect(Math.min(...moved), steps).toBeLessThan(-40);
    expect(Math.max(...moved), steps).toBeLessThan(2);
    await cdp.detach();
  });

  for (const turnsBack of [false, true]) {
    test(`${turnsBack ? 'does not load' : 'loads'} older messages once a ${turnsBack ? 'finger turned back' : 'fling has come to rest'}`, async ({
      page,
    }) => {
      await page.goto(
        '/e2e/harness/index.html?scenario=tool-cards-large-transcript&windowed=1&messagePageSize=60&deferHistory=1'
      );
      const list = page.locator('.interactive-list');
      await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      const cdp = await page.context().newCDPSession(page);
      const loading = list.locator('.message-history-banner.is-loading');
      const top = () => list.evaluate((element) => element.scrollTop);
      const before = await top();
      await fling(cdp, 1, 50);
      await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
      await expect.poll(top).toBeLessThan(before - 400);
      // The rest of this fling stays within the loaded messages.
      await expect(loading).toHaveCount(0);
      if (turnsBack) {
        const touch = (type: 'touchStart' | 'touchMove', y: number) =>
          cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x: 185, y }] });
        await touch('touchStart', 340);
        for (let y = 330; y >= 240; y -= 10) await touch('touchMove', y);
        await waitForAnimationFrames(page, 12);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await waitForAnimationFrames(page, 60);
        expect(await getListDistanceFromBottom(page)).toBeGreaterThan(100);
        await expect(loading).toHaveCount(0);
        await cdp.detach();
        return;
      }
      await expect(loading).toHaveCount(1);
      // Long before the first loaded message, where a fling ends for good.
      expect(await top()).toBeGreaterThan(1500);
      // A slow glide can miss some frames before its last pixels.
      let settled = -1;
      while (settled !== (await top())) {
        settled = await top();
        await waitForAnimationFrames(page, 20);
      }
      const anchor = await getVisibleMessageAnchor(list);
      const samples = sampleMessageTopAcrossFrames(list, anchor.id, 40);
      await page.evaluate(() => {
        // SAFETY: The windowed E2E fixture supplies the deferred history transport.
        (
          window as Window & { __varroE2E?: { releaseNextHistoryRequest(): boolean } }
        ).__varroE2E!.releaseNextHistoryRequest();
      });
      const moved = (await samples).map((y) => (y === null ? null : Math.round(y - anchor.top)));
      expect(
        moved.every((y) => y !== null && Math.abs(y) <= 1),
        JSON.stringify(moved)
      ).toBe(true);
      await expect.poll(top).toBeGreaterThan(anchor.scrollTop + 1000);
      await cdp.detach();
    });
  }

  test('keeps the momentum of a fling while activity changes the layout', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&expandedActivity=1'
    );
    const list = page.locator('.interactive-list');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await waitForAnimationFrames(page, 12);
    const cdp = await page.context().newCDPSession(page);
    const start = Date.now() / 1000 - 0.09;
    for (let i = 0; i <= 4; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: i === 0 ? 'touchStart' : 'touchMove',
        timestamp: start + i * 0.015,
        touchPoints: [{ x: 185, y: 140 + i * 100 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      timestamp: start + 0.075,
      touchPoints: [],
    });
    await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
    // The finger is gone, so no input event follows. Every update still has to yield to the fling.
    const { frames } = await runDiffEditBurst(list, false);
    const moved = frames.slice(1).map((frame, i) => {
      const before = new Map(frames[i]!.rows.map((row) => [row.id, row.top]));
      const row = frame.rows.find(({ id }) => before.has(id));
      return row ? row.top - before.get(row.id)! : 0;
    });
    const last = moved.findLastIndex((step) => step > 2);
    // A fling lasts for a time, not for a number of frames. Slow frames can outlast it.
    const elapsed = (frame: (typeof frames)[number]) => frame.at - frames[0]!.at;
    expect(elapsed(frames[last + 1]!)).toBeGreaterThan(
      Math.min(600, elapsed(frames.at(-1)!) * 0.85)
    );
    let still = 0;
    const longest = moved.slice(0, last).reduce((most, step) => {
      still = step > 0.5 ? 0 : still + 1;
      return Math.max(most, still);
    }, 0);
    expect(longest, JSON.stringify(moved.map(Math.round))).toBeLessThanOrEqual(2);
    expect(Math.min(...moved)).toBeGreaterThan(-2);
    await cdp.detach();
  });

  // What renders late, such as a diagram, gets another height after its row was measured. An image
  // that turns out to be missing gives up the space that was reserved for it.
  const large = 'large-transcript';
  const short = 'mixed-small-transcript';
  const waiting = 'large-transcript&windowed=1&messagePageSize=12&deferHistory=1';
  for (const { chat, what, change, moving } of [
    ...(['an earlier message', 'the message being read'] as const).flatMap((where) =>
      [64, -40].flatMap((by) =>
        [true, false].map((pans) => ({ chat: large, what: where, change: by, moving: pans }))
      )
    ),
    { chat: large, what: 'an image at the top', change: -100, moving: true },
    { chat: large, what: 'an image at the top', change: -100, moving: false },
    { chat: short, what: 'the message being read', change: -40, moving: true },
    { chat: short, what: 'the message being read', change: -40, moving: false },
    { chat: waiting, what: 'the message being read', change: -40, moving: true },
    { chat: waiting, what: 'the message being read', change: -40, moving: false },
  ]) {
    test(`keeps the text under a ${moving ? 'slow' : 'resting'} finger when ${what} changes by ${change}px in ${chat}`, async ({
      page,
    }) => {
      await page.goto(`/e2e/harness/index.html?scenario=${chat}`);
      const list = page.locator('.interactive-list');
      await expect(list.locator('.rendered-markdown p').first()).toBeAttached();
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await waitForAnimationFrames(page, 8);
      const bounds = await list.boundingBox();
      if (!bounds) throw new Error('Missing transcript viewport');
      const cdp = await page.context().newCDPSession(page);
      const x = bounds.x + bounds.width / 2;
      let offset = 0;
      const touch = async (type: 'touchStart' | 'touchMove', by = 0) => {
        offset += by;
        await cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: [{ x, y: bounds.y + 100 + offset }],
        });
        await waitForAnimationFrames(page, 1);
      };
      await touch('touchStart');
      for (let step = 0; step < 12; step++) await touch('touchMove', 10);
      await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
      if (chat === waiting)
        await expect(list.locator('.message-history-banner')).toHaveClass(/is-loading/);
      await list.evaluate((element, target) => {
        const view = element.getBoundingClientRect();
        const rows = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].filter(
          (row) => row.offsetHeight > 0
        );
        const index = rows.findIndex((row) => row.getBoundingClientRect().bottom > view.top + 60);
        const late = document.createElement('p');
        late.id = 'late-content';
        late.style.height = '100px';
        if (target === 'an image at the top') {
          late.append(document.createElement('span'));
          late.firstElementChild!.setAttribute('data-local-image', '');
          [...element.querySelectorAll('.rendered-markdown h2 + p')]
            .find((text) => text.getBoundingClientRect().top > view.top + 8)!
            .before(late);
        } else rows[target === 'an earlier message' ? index - 1 : index]!.prepend(late);
      }, what);
      await waitForAnimationFrames(page, 20);
      // With the lower half of the image at the edge, nothing above it shows.
      const pull =
        what === 'an image at the top'
          ? await list.evaluate(
              (element) =>
                element.getBoundingClientRect().top -
                50 -
                element.querySelector('#late-content')!.getBoundingClientRect().top
            )
          : 10;
      for (let step = 0; step < 10; step++) await touch('touchMove', pull / 10);
      await waitForAnimationFrames(page, 20);
      const text = await list.evaluateHandle((element) => {
        const view = element.getBoundingClientRect();
        return [...element.querySelectorAll('[data-msg-id] :is(p, li, pre)')].find(
          (item) => item.getBoundingClientRect().top > view.top + view.height * 0.5
        )!;
      });
      const top = () => text.evaluate((item) => item.getBoundingClientRect().top);
      const start = await top();
      await waitForAnimationFrames(page, 3);
      expect(await top()).toBe(start);
      const off: number[] = [];
      for (let step = 1; step <= 30; step++) {
        if (step === 15) {
          await list.evaluate(
            (element, { by, pans }) => {
              const late = element.querySelector<HTMLElement>('#late-content')!;
              const render = () => {
                late.style.height = `${100 + by}px`;
                if (by === -100) late.style.display = 'none';
              };
              // The scroll event comes before the resize observer hears of the change.
              if (pans) element.addEventListener('scroll', render, { capture: true, once: true });
              else render();
            },
            { by: change, pans: moving }
          );
        }
        if (moving) await touch('touchMove', 1);
        await waitForAnimationFrames(page, 2);
        off.push(Math.round((await top()) - start - (moving ? step : 0)));
      }
      expect(Math.max(...off.map(Math.abs)), off.join()).toBeLessThanOrEqual(3);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
    });
  }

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

test('the remaining finger can pan after the first finger lifts', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const cdp = await page.context().newCDPSession(page);
  const first = { x: 165, y: 180, id: 1 };
  const second = { x: 200, y: 240, id: 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first, second] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [first] });
  for (let step = 1; step <= 7; step++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ ...second, y: second.y + step * 30 }],
    });
    await waitForAnimationFrames(page, 2);
  }
  await waitForAnimationFrames(page, 20);
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(100);
  await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
  await waitForAnimationFrames(page, 10);
  expect(await getListDistanceFromBottom(page)).toBeGreaterThan(100);
  await cdp.detach();
});

test('streaming follow keeps moving under a stationary finger with a missed press', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await page.evaluate(() => {
    window.addEventListener('pointerdown', (event) => event.stopImmediatePropagation(), {
      capture: true,
      once: true,
    });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: 165, y: 180 }],
  });
  const before = (await getScrollMetrics(page, '.interactive-list')).scrollTop;
  await appendDeltaToRapidStreaming(page, `\n\nDuring hold: ${'More output. '.repeat(80)}`);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(before);
  await waitForAnimationFrames(page, 2);
  expect(await list.getAttribute('data-pointer-scroll-owned')).toBeNull();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
});

for (const press of ['lost', 'not primary'] as const) {
  test(`a finger scrolls away from the end when its press is ${press}`, async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await page.evaluate((lost) => {
      window.addEventListener(
        'pointerdown',
        (event) => {
          if (!event.isTrusted) return;
          event.stopImmediatePropagation();
          if (lost) return;
          const { pointerId, pointerType, button, clientX, clientY } = event;
          event.target?.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              isPrimary: false,
              pointerId,
              pointerType,
              button,
              clientX,
              clientY,
            })
          );
        },
        true
      );
    }, press === 'lost');
    const bounds = await list.boundingBox();
    if (!bounds) throw new Error('Missing transcript viewport');
    const cdp = await page.context().newCDPSession(page);
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + 60;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let step = 1; step <= 8; step++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: y + step * 25 }],
      });
      await waitForAnimationFrames(page, 2);
    }
    await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
    await waitForAnimationFrames(page, 20);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(list).not.toHaveAttribute('data-pointer-scroll-owned');
    await appendDeltaToRapidStreaming(page, `\n\nAfter touch: ${'More output. '.repeat(80)}`);
    await waitForAnimationFrames(page, 30);
    expect(await getListDistanceFromBottom(page)).toBeGreaterThan(100);
    await cdp.detach();
  });
}

for (const speed of ['slow', 'quick'] as const) {
  test(`a ${speed} finger that the page never hears of scrolls away from streaming output`, async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    // Android can pan the transcript and send the page neither pointer nor touch events.
    await page.evaluate(() => {
      for (const type of [
        'pointerdown',
        'pointermove',
        'pointerup',
        'pointercancel',
        'touchstart',
        'touchmove',
        'touchend',
        'touchcancel',
      ])
        window.addEventListener(type, (event) => event.stopImmediatePropagation(), true);
    });
    const bounds = await list.boundingBox();
    if (!bounds) throw new Error('Missing transcript viewport');
    const cdp = await page.context().newCDPSession(page);
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + 60;
    const travel = speed === 'slow' ? 100 : 200;
    // Rows above can be measured meanwhile, which changes `scrollTop` but not where the text is.
    const textTop = () =>
      list
        .locator('[data-msg-id="message-rapid-assistant-streaming"]')
        .evaluate((row) => row.getBoundingClientRect().top);
    const steps = speed === 'slow' ? 50 : 10;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    const tops: number[] = [];
    let output = Promise.resolve();
    for (let step = 1; step <= steps; step++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: y + (step * travel) / steps }],
      });
      if (step % 5 === 0)
        output = appendDeltaToRapidStreaming(page, `\n\nUnder the finger ${step}: more output.`);
      await waitForAnimationFrames(page, 1);
      tops.push(await textTop());
    }
    await output;
    await waitForAnimationFrames(page, 5);
    tops.push(await textTop());
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    // Following can still move the text until the browser starts to pan, after the first few pixels.
    const start = Math.min(...tops);
    const moved = tops.slice(tops.lastIndexOf(start));
    expect(moved.at(-1)! - start, JSON.stringify(tops)).toBeGreaterThan(travel - 40);
    for (let index = 1; index < moved.length; index += 1)
      expect(moved[index], JSON.stringify(tops)).toBeGreaterThanOrEqual(moved[index - 1]! - 1);
    await waitForAnimationFrames(page, 20);
    const rest = await textTop();
    await appendDeltaToRapidStreaming(page, `\n\nAfter touch: ${'More output. '.repeat(80)}`);
    await waitForAnimationFrames(page, 40);
    expect(Math.abs((await textTop()) - rest)).toBeLessThanOrEqual(1);
    await page.getByRole('button', { name: 'Scroll to latest message' }).click();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await cdp.detach();
  });
}
