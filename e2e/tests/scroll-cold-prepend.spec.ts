import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import {
  getListDistanceFromBottom,
  getScrollMetrics,
  getVisibleMessageAnchor,
  waitForAnimationFrames,
} from './helpers';

// Headless Chromium otherwise hides the native scrollbar and makes thumb input inert.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

// Check the computed paint rule here. The native compositor runs check the actual frames.
for (const [userAgent, idle, held] of [
  ['X11; Linux x86_64', 'scroll', 'local, scroll'],
  ['Macintosh; Intel Mac OS X 10_15_7', 'local, scroll', 'local, scroll'],
  ['Windows NT 10.0; Win64; x64', 'scroll', 'scroll'],
] as const) {
  test.describe(`native scrolling on ${userAgent}`, () => {
    test.use({ userAgent });

    test('applies the repaint policy only to virtualized history', async ({ page }) => {
      const list = page.locator('.interactive-list');
      await page.goto('/e2e/harness/index.html?scenario=message-rendering');
      await expect(list).toHaveCSS('background-attachment', 'scroll');
      await openColdHistory(page);
      try {
        await expect(list).toHaveCSS('background-attachment', held);
        if (held === 'local, scroll') {
          // The local layer must stay bounded even as the virtual track grows.
          await expect(list).toHaveCSS('background-size', /^1px 1px(?:,|$)/);
          await expect(list).toHaveCSS('background-repeat', /^no-repeat(?:,|$)/);
        }
      } finally {
        await page.mouse.up();
      }
      await expect(list).toHaveCSS('background-attachment', idle);
    });
  });
}

type ColdPrependWork = {
  initial: string[];
  visibleIds: string[];
  recreated: string[];
  recreatedVisible: string[];
  constructed: string[];
  mounted: string[];
};

async function openColdHistory(page: Page, messagePageSize = 60, listHeight?: number) {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto(
    `/e2e/harness/index.html?scenario=cold-large-history&windowed=1&messagePageSize=${messagePageSize}&deferHistory=1`
  );
  const list = page.locator('.interactive-list');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  if (listHeight) {
    const height = await list.evaluate((element) => element.clientHeight);
    await page.setViewportSize({ width: 486, height: 794 + listHeight - height });
    await expect.poll(() => list.evaluate((element) => element.clientHeight)).toBe(listHeight);
    await waitForAnimationFrames(page, 8);
  }
  // The virtual track can reach bottom while hydration still hides the native thumb.
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  const thumb = await list.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const track = element.clientHeight;
    const height = Math.max(20, (track * track) / element.scrollHeight);
    return {
      x: rect.right - 6,
      y:
        rect.top +
        ((track - height) * element.scrollTop) / (element.scrollHeight - track) +
        height / 2,
      top: rect.top,
      bottom: rect.bottom,
    };
  });
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
  await page.mouse.move(thumb.x, thumb.top - 30, { steps: 12 });
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(page.locator('.message-history-banner')).toHaveClass(/is-loading/);
  await waitForAnimationFrames(page, 4);
  return { list, thumb };
}

for (const short of [false, true]) {
  test(`fast held prepend stops adding rows at coverage, short=${short}`, async ({ page }) => {
    // Leave 37 cold rows on the last page. Seven 82/95 px rows cover this
    // viewport; shorter rows must keep expanding past the same first batches.
    const { list, thumb } = await openColdHistory(page, 483, 605);
    const head = 'message-cold-large-user-0';
    const styles = Array.from({ length: 37 }, (_, i) => {
      const role = i % 2 ? 'assistant' : 'user';
      const id = `message-cold-large-${role}-${Math.floor(i / 2)}`;
      const height = short ? 48 : i % 2 ? 95 : 82;
      return `[data-msg-id="${id}"] { block-size: ${height}px !important; overflow: hidden; }`;
    });
    await page.addStyleTag({ content: styles.join('\n') });
    const probe = await list.evaluateHandle((element, id) => {
      const added = new Set<Node>();
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node instanceof HTMLElement && node.dataset.msgId) added.add(node);
          }
        }
      });
      observer.observe(element, { childList: true, subtree: true });
      const samples: number[] = [];
      let raf = 0;
      function check() {
        if (element.querySelector(`[data-msg-id="${id}"]`)) {
          const rows = element.querySelectorAll(
            '[data-msg-id]:not(.interactive-item-virtual-placeholder)'
          );
          const view = element.getBoundingClientRect();
          let edge = rows[0]!.getBoundingClientRect().top;
          for (const row of rows) {
            const box = row.getBoundingClientRect();
            if (box.top <= edge + 1) edge = Math.max(edge, box.bottom);
          }
          samples.push(view.bottom - edge);
        }
        raf = requestAnimationFrame(check);
      }
      check();
      return () => {
        cancelAnimationFrame(raf);
        observer.disconnect();
        return { samples, mounts: added.size, top: element.scrollTop };
      };
    }, head);
    try {
      await releaseHistory(page);
      await expect(list).toHaveAttribute('data-pointer-scroll-owned', '');
      const { samples, mounts, top } = await probe.evaluate((stop) => stop());
      expect(top).toBe(0);
      expect(samples.length).toBeGreaterThan(1);
      expect(Math.max(...samples)).toBeLessThanOrEqual(1);
      if (short) {
        expect(mounts).toBeGreaterThan(7);
        expect(mounts).toBeLessThanOrEqual(14);
        await page.mouse.move(thumb.x, thumb.top + 90, { steps: 4 });
        await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
        await waitForAnimationFrames(page, 4);
      } else {
        expect(mounts).toBe(7);
      }
      const anchor = await getVisibleMessageAnchor(list);
      if (!short) expect(anchor.id).toBe(head);
      await page.mouse.up();
      await expect(list).not.toHaveAttribute('data-pointer-scroll-owned', '');
      await waitForAnimationFrames(page, 5);
      const released = await getVisibleMessageAnchor(list);
      expect(released.id).toBe(anchor.id);
      expect(Math.abs(released.top - anchor.top)).toBeLessThanOrEqual(1);
      if (!short) {
        await expect.poll(() => list.locator('[data-msg-id]').count()).toBeGreaterThan(mounts);
        await page.setViewportSize({ ...page.viewportSize()!, width: 430 });
        const resized = await sampleHeldPosition(list, head, 24);
        expect(resized.every((s) => s.top === 0 && s.covered && s.anchor === anchor.top)).toBe(
          true
        );
      }
    } finally {
      await probe.dispose();
      await page.mouse.up();
    }
  });
}

async function releaseHistory(page: Page) {
  await page.evaluate(() => {
    // SAFETY: This helper is installed only by the isolated E2E harness.
    const harness = (
      window as Window & {
        __varroE2E?: { releaseNextHistoryRequest(): boolean };
      }
    ).__varroE2E;
    if (!harness?.releaseNextHistoryRequest()) throw new Error('Missing deferred history page');
  });
  // The banner disappears when the last page arrives.
  await expect(page.locator('.message-history-banner.is-loading')).toHaveCount(0);
  await waitForAnimationFrames(page, 4);
}

test('loads ahead of an upward wheel and keeps the new reading position during delivery', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=cold-large-history&windowed=1&deferHistory=1');
  const list = page.locator('.interactive-list');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await list.hover();
  const loading = page.locator('.message-history-banner.is-loading');
  for (let step = 0; step < 120 && !(await loading.count()); step++) {
    await page.mouse.wheel(0, -240);
    await waitForAnimationFrames(page, 2);
  }
  await expect(loading).toHaveCount(1);
  const before = await getVisibleMessageAnchor(list);
  for (let step = 0; step < 4; step++) await page.mouse.wheel(0, -48);
  await waitForAnimationFrames(page, 3);
  const moved = await getVisibleMessageAnchor(list);
  expect(moved.scrollTop).toBeGreaterThan(0);
  expect(moved.scrollTop).toBeLessThan(before.scrollTop);
  await releaseHistory(page);
  const after = await getVisibleMessageAnchor(list, moved.id);
  expect(Math.abs(after.top - moved.top)).toBeLessThanOrEqual(1);
  expect(after.scrollTop).toBeGreaterThan(moved.scrollTop);
});

test('wheel prepend keeps the visible rows without mounting the distant page head', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 794 });
  await page.goto('/e2e/harness/index.html?scenario=cold-large-history&windowed=1&deferHistory=1');
  const list = page.locator('.interactive-list');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await list.hover();
  await page.mouse.wheel(0, -100_000);
  await expect(page.locator('.message-history-banner')).toHaveClass(/is-loading/);
  await waitForAnimationFrames(page, 4);
  const anchor = await getVisibleMessageAnchor(list);
  const probe = await list.evaluateHandle((element, id) => {
    const row = element.querySelector(`[data-msg-id="${id}"]`)!;
    const top = row.getBoundingClientRect().top;
    const mounted = new Set<string>();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && node.dataset.msgId) mounted.add(node.dataset.msgId);
        }
      }
    });
    observer.observe(element, { childList: true, subtree: true });
    let drift = 0;
    let frame = 0;
    function sample() {
      drift = Math.max(drift, Math.abs(row.getBoundingClientRect().top - top));
      frame = requestAnimationFrame(sample);
    }
    sample();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      return { mounted: [...mounted], drift, retained: row.isConnected };
    };
  }, anchor.id);
  await releaseHistory(page);
  const work = await probe.evaluate((stop) => stop());
  await probe.dispose();
  expect(work.retained).toBe(true);
  expect(work.drift).toBeLessThanOrEqual(1);
  // The newly loaded page spans turns 60-159. Only its tail is near the reader.
  expect(work.mounted).toContain('message-cold-large-assistant-159');
  expect(work.mounted).not.toContain('message-cold-large-user-60');
});

for (const append of [false, true]) {
  test(`keeps mounting waiting rows while the next history request stays pending, append=${append}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 900 });
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards-large-transcript&compactSteps=1&windowed=1&messagePageSize=200&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await list.hover();

    const probe = await list.evaluateHandle((element, appendMessage) => {
      const track = element.querySelector('.interactive-list-track')!;
      const seen = new WeakSet(track.querySelectorAll('[data-msg-id]'));
      const frames: Array<{
        load: number;
        loading: boolean;
        added: number;
        missing: number;
        gap: number;
        duplicates: number;
        prompts: Record<string, number>;
      }> = [];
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
      let load = 0;
      let continued = false;
      let raf = 0;
      const sample = () => {
        collect(observer.takeRecords());
        const view = element.getBoundingClientRect();
        const rows = [...track.querySelectorAll<HTMLElement>('[data-msg-id]')];
        const loading = !!element.querySelector('.message-history-banner.is-loading');
        if (loading && !frames.at(-1)?.loading) {
          load += 1;
          // A message at the bottom changes the list too, but it is not the requested page.
          if (load === 2 && appendMessage) {
            // SAFETY: The E2E fixture supplies the server event transport.
            const { __varroE2E } = window as Window & {
              __varroE2E?: { replayServerEvent(event: ServerEvent): void };
            };
            __varroE2E?.replayServerEvent({
              type: 'message.updated',
              properties: {
                info: {
                  id: 'message-tool-cards-user-appended',
                  sessionID: 'session-tool-cards-large-transcript',
                  role: 'user',
                  time: { created: Date.now() },
                },
              },
            });
          }
        }
        const spacer = track.querySelector('.virtual-spacer-top')?.getBoundingClientRect();
        const above = view.top - rows[0]!.getBoundingClientRect().top;
        frames.push({
          load,
          loading,
          added,
          // The ordinary buffer is 1,440 px, or everything above the reader when there is less.
          missing: Math.max(0, Math.min(1440, above + (spacer?.height ?? 0)) - above),
          gap: spacer ? Math.max(0, spacer.bottom - view.top) : 0,
          duplicates: rows.length - new Set(rows.map((row) => row.dataset.msgId)).size,
          prompts: Object.fromEntries(
            rows
              .filter((row) => row.dataset.msgId!.includes('-user-'))
              .map((row) => [row.dataset.msgId!, row.getBoundingClientRect()] as const)
              .filter(([, rect]) => rect.top >= view.top && rect.bottom <= view.bottom)
              .map(([id, rect]) => [id, rect.top - view.top])
          ),
        });
        added = 0;
        // Fling to within reach of the next page in the first frame after this one, while its rows
        // still wait. A wheel step from the test process can arrive after they are all mounted.
        if (load === 1 && !loading && !continued) {
          continued = true;
          setTimeout(() => {
            const top = 2 * element.clientHeight;
            const deltaY = top - element.scrollTop;
            element.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
            element.scrollTop = top;
          });
        }
        raf = requestAnimationFrame(sample);
      };
      sample();
      return {
        frames,
        stop: () => {
          cancelAnimationFrame(raf);
          observer.disconnect();
        },
      };
    }, append);
    const latest = () =>
      probe.evaluate(({ frames }) => ({ ...frames.at(-1)!, count: frames.length }));
    const releaseNext = () =>
      page.evaluate(() => {
        // SAFETY: The windowed E2E fixture supplies the deferred history transport.
        const { __varroE2E } = window as Window & {
          __varroE2E?: { releaseNextHistoryRequest(): boolean };
        };
        return !!__varroE2E?.releaseNextHistoryRequest();
      });
    const pendingRequests = () =>
      page.evaluate(() => {
        // SAFETY: Read-only state of the same deferred transport.
        const { __varroE2E } = window as Window & {
          __varroE2E?: { pendingHistoryRequestCount(): number };
        };
        return __varroE2E?.pendingHistoryRequestCount() ?? 0;
      });

    for (let step = 0; step < 300 && (await latest()).load < 1; step++) {
      await page.mouse.wheel(0, -240);
    }
    await page.mouse.wheel(0, -20_000);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
    await expect.poll(pendingRequests).toBe(1);
    expect(await releaseNext()).toBe(true);
    // The probe starts the second request. Leave it open.
    await expect.poll(async () => (await latest()).load).toBe(2);
    await waitForAnimationFrames(page, 90);
    const held = await latest();
    expect(held).toMatchObject({ load: 2, loading: true });
    expect(await pendingRequests()).toBe(1);

    expect(await releaseNext()).toBe(true);
    await expect.poll(async () => (await latest()).loading).toBe(false);
    await waitForAnimationFrames(page, 60);
    const frames = await probe.evaluate(({ frames: all, stop }) => {
      stop();
      return all;
    });
    await probe.dispose();

    const start = frames.findIndex((frame) => frame.load === 2);
    const pending = frames.slice(start, held.count);
    const details = JSON.stringify(
      frames
        .slice(Math.max(0, start - 1))
        .map(({ loading, added, missing, gap }) => [loading, added, Math.round(missing), gap])
    );
    // Without rows still waiting at the second request, the rest of this test proves nothing.
    expect(frames[start - 1]!.missing, details).toBeGreaterThan(500);
    expect(pending.at(-1)!.missing, details).toBeLessThanOrEqual(1);
    expect(pending.filter((frame) => frame.added > 0).length, details).toBeGreaterThan(3);
    // Neither the second request nor its page may mount the waiting rows in one frame.
    const loaded = frames.slice(start);
    expect(Math.max(...loaded.map((frame) => frame.added)), details).toBeLessThanOrEqual(6);
    expect(loaded.at(-1)!.missing, details).toBeLessThanOrEqual(1);
    expect(Math.max(...loaded.map((frame) => frame.gap)), details).toBeLessThanOrEqual(1);
    expect(Math.max(...loaded.map((frame) => frame.duplicates))).toBe(0);
    // The wheel has stopped here, so every visible prompt stays put, also when the page arrives.
    const resting = frames.slice(held.count - 30);
    for (let index = 1; index < resting.length; index += 1) {
      const previous = resting[index - 1]!.prompts;
      const shared = Object.entries(resting[index]!.prompts).filter(([id]) => id in previous);
      expect(shared.length).toBeGreaterThan(0);
      for (const [id, top] of shared) {
        expect(Math.abs(top - previous[id]!), `${id} ${details}`).toBeLessThanOrEqual(1);
      }
    }

    if (append) {
      await list.evaluate((element) => (element.scrollTop = element.scrollHeight));
      await expect(list.locator('[data-msg-id="message-tool-cards-user-appended"]')).toHaveCount(1);
    }
  });
}

test('cold prepend does not reconstruct an obsolete viewport under the held thumb', async ({
  page,
}, testInfo) => {
  const { list } = await openColdHistory(page);
  try {
    await list.evaluate((element) => {
      const initial = new Map(
        [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].map((row) => [
          row.dataset.msgId!,
          row,
        ])
      );
      const nodes = new Map(initial);
      const view = element.getBoundingClientRect();
      const visibleIds = [...initial]
        .filter(([, row]) => {
          const rect = row.getBoundingClientRect();
          return rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom;
        })
        .map(([id]) => id);
      const recreated: string[] = [];
      const constructed: string[] = [];
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const added of record.addedNodes) {
            if (!(added instanceof HTMLElement)) continue;
            const rows = [
              ...(added.matches('[data-msg-id]') ? [added] : []),
              ...added.querySelectorAll<HTMLElement>('[data-msg-id]'),
            ];
            for (const row of rows) {
              const id = row.dataset.msgId!;
              if (nodes.get(id) === row) continue;
              if (initial.has(id)) recreated.push(id);
              nodes.set(id, row);
              constructed.push(id);
            }
          }
        }
      });
      observer.observe(element, { subtree: true, childList: true });
      // SAFETY: Test-owned probe holds DOM identity only until this page is disposed.
      (window as Window & { coldPrependRows?: () => ColdPrependWork }).coldPrependRows = () => {
        observer.disconnect();
        const mounted = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')];
        return {
          initial: [...initial.keys()],
          visibleIds,
          recreated,
          recreatedVisible: recreated.filter((id) => visibleIds.includes(id)),
          constructed,
          mounted: mounted.map((row) => row.dataset.msgId!),
        };
      };
    });
    await releaseHistory(page);
    const counts = await page.evaluate(() => {
      // SAFETY: Installed above before publishing the deferred history page.
      return (
        window as Window & {
          coldPrependRows?: () => ColdPrependWork;
        }
      ).coldPrependRows!();
    });
    await testInfo.attach('cold-prepend-work', {
      body: JSON.stringify(counts),
      contentType: 'application/json',
    });
    expect(counts.initial.length).toBeGreaterThan(9);
    expect(counts.visibleIds.length).toBeGreaterThan(1);
    expect(counts.recreatedVisible).toEqual([]);
    // Guard the stall's redundant construction work, not a machine-dependent frame deadline.
    expect(counts.constructed.length).toBeLessThan(30);
    expect(counts.mounted.length).toBeLessThan(60);
  } finally {
    await page.mouse.up();
  }
});

test('a held-thumb prepend at the top keeps its painted rows through release and resize', async ({
  page,
}, testInfo) => {
  // Leave six messages on the final page so the old top row stays mounted in overscan.
  const { list } = await openColdHistory(page, 514);
  const before = await getVisibleMessageAnchor(list);
  try {
    await releaseHistory(page);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
  } finally {
    await page.mouse.up();
  }
  await expect(list).not.toHaveAttribute('data-pointer-scroll-owned', '');
  await waitForAnimationFrames(page, 4);
  const anchor = await getVisibleMessageAnchor(list);
  expect(anchor.id).toBe('message-cold-large-user-0');
  expect(before.id).not.toBe(anchor.id);
  await expect(list.locator(`[data-msg-id="${before.id}"]`)).toBeAttached();

  const probe = await list.evaluateHandle((element, id) => {
    const width = element.clientWidth;
    const sample = async () => {
      const frames = [];
      for (let i = 0; i < 40; i++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const row = element.querySelector(`[data-msg-id="${CSS.escape(id)}"]`);
        frames.push({
          top: element.scrollTop,
          width: element.clientWidth,
          anchor: row
            ? row.getBoundingClientRect().top - element.getBoundingClientRect().top
            : null,
        });
      }
      return frames;
    };
    return { width, frames: sample() };
  }, anchor.id);
  await page.setViewportSize({ width: 430, height: 794 });
  const { width, frames } = await probe.evaluate(async (state) => ({
    width: state.width,
    frames: await state.frames,
  }));
  await probe.dispose();
  await testInfo.attach('cold-prepend-release-resize', {
    body: JSON.stringify({ before, anchor, width, frames }),
    contentType: 'application/json',
  });
  expect(frames.some((s) => s.width < width - 40)).toBe(true);
  expect(
    frames.filter((s) => s.top > 1 || s.anchor === null || Math.abs(s.anchor - anchor.top) > 1)
  ).toEqual([]);
});

async function sampleHeldPosition(list: Locator, messageId: string, count: number) {
  return list.evaluate(
    async (element, { messageId: targetId, count: frames }) => {
      const samples = [];
      for (let frame = 0; frame < frames; frame++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const view = element.getBoundingClientRect();
        const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(targetId)}"]`);
        samples.push({
          top: element.scrollTop,
          anchor: row ? row.getBoundingClientRect().top - view.top : null,
          covered: [
            ...element.querySelectorAll('[data-msg-id]:not(.interactive-item-virtual-placeholder)'),
          ].some((candidate) => {
            const rect = candidate.getBoundingClientRect();
            return rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom;
          }),
        });
      }
      return samples;
    },
    { messageId, count }
  );
}

test('cold history alignment yields to the held thumb through continued movement and release', async ({
  page,
}, testInfo) => {
  const { list, thumb } = await openColdHistory(page);
  try {
    await list.evaluate((element) => {
      const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
      const writes: Array<{ top: number; held: boolean }> = [];
      Object.defineProperty(element, 'scrollTop', {
        configurable: true,
        get() {
          return descriptor.get!.call(this);
        },
        set(value: number) {
          writes.push({ top: value, held: element.hasAttribute('data-pointer-scroll-owned') });
          descriptor.set!.call(this, value);
        },
      });
      // SAFETY: Test-owned probe is read before the isolated page is disposed.
      (window as Window & { readColdThumbWrites?: () => typeof writes }).readColdThumbWrites = () =>
        writes;
    });
    await releaseHistory(page);
    // The pointer remains above the track. Native scrolling owns numeric zero even after
    // prepending changes which message is painted there; an old history marker must not win.
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
    const anchor = await getVisibleMessageAnchor(list);
    const aligned = await sampleHeldPosition(list, anchor.id, 65);
    await testInfo.attach('cold-prepend-alignment', {
      body: JSON.stringify({ anchor, aligned }),
      contentType: 'application/json',
    });
    expect(aligned.every((s) => s.anchor !== null && Math.abs(s.anchor - anchor.top) <= 1)).toBe(
      true
    );
    expect(aligned.every((s) => s.covered)).toBe(true);
    expect(new Set(aligned.map((s) => s.top)).size).toBe(1);
    await page.mouse.move(thumb.x, thumb.top + (thumb.bottom - thumb.top) * 0.4, { steps: 12 });
    await waitForAnimationFrames(page, 3);
    const destination = await getScrollMetrics(page, '.interactive-list');
    expect(destination.scrollTop).toBeGreaterThan(aligned[0]!.top + 100);
    const moved = await getVisibleMessageAnchor(list);
    const held = await sampleHeldPosition(list, moved.id, 65);
    await testInfo.attach('cold-prepend-continued-hold', {
      body: JSON.stringify({ destination, moved, held }),
      contentType: 'application/json',
    });
    expect(
      held.every(
        (s) =>
          s.top === destination.scrollTop &&
          s.anchor !== null &&
          Math.abs(s.anchor - moved.top) <= 1 &&
          s.covered
      )
    ).toBe(true);
    await page.mouse.up();
    const released = await sampleHeldPosition(list, moved.id, 12);
    const writes = await page.evaluate(() => {
      // SAFETY: Installed above before continued native input.
      return (
        window as Window & { readColdThumbWrites?: () => Array<{ top: number; held: boolean }> }
      ).readColdThumbWrites!();
    });
    expect(
      released.every(
        (s) =>
          Math.abs(s.top - destination.scrollTop) <= 1 &&
          s.anchor !== null &&
          Math.abs(s.anchor - moved.top) <= 1 &&
          s.covered
      )
    ).toBe(true);
    await testInfo.attach('cold-prepend-thumb', {
      body: JSON.stringify({ anchor, aligned, destination, moved, held, released, writes }),
      contentType: 'application/json',
    });
    expect(writes.filter((write) => write.held)).toEqual([]);
  } finally {
    await page.mouse.up();
  }
});
