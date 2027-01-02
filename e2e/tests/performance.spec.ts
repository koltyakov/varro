/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E callbacks install deterministic browser timing fixtures with the asserted global shape. */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  getE2EState,
  getVisibleMessageAnchor,
  scrollToBottom,
  waitForAnimationFrame,
} from './helpers';

async function getRenderedMessageRowCount(page: Page) {
  return getE2EState(page, () => document.querySelectorAll('[data-msg-id]').length);
}

async function mountHugeSection(page: Page, section: number) {
  const list = page.locator('.interactive-list');
  const heading = page.getByRole('heading', { name: `Huge section ${section}`, exact: true });
  // Cold rows have provisional heights. Ratios of the changing total can skip the target
  // completely, so walk beyond the mounted boundary toward its stable message index.
  for (let step = 0; step < 80 && (await heading.count()) === 0; step += 1) {
    await list.evaluate((element, target) => {
      const rows = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].filter((row) =>
        /^message-huge-(?:user|assistant)-\d+$/.test(row.dataset.msgId ?? '')
      );
      const first = rows[0];
      const last = rows.at(-1);
      if (!first || !last) throw new Error('Huge-content transcript has no mounted rows');
      const viewport = element.getBoundingClientRect();
      const before = target < Number(first.dataset.msgId!.split('-').at(-1));
      const delta = before
        ? first.getBoundingClientRect().top - viewport.top - element.clientHeight
        : last.getBoundingClientRect().bottom - viewport.bottom + element.clientHeight;
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: Math.sign(delta), bubbles: true }));
      element.scrollTop += delta;
      element.dispatchEvent(new Event('scroll'));
    }, section);
    await waitForAnimationFrame(page);
  }
  await expect(heading).toBeAttached();
}

test('persistent status pulses visibly alternate between held states', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=status-filters');

  const result = await page
    .locator('.session-item-indicator.is-attention')
    .evaluate(async (element) => {
      const animation = element
        .getAnimations()
        .find(
          (candidate) =>
            candidate instanceof CSSAnimation && candidate.animationName === 'status-pulse'
        );
      if (!(animation?.effect instanceof KeyframeEffect)) {
        throw new Error('status-pulse keyframes are unavailable');
      }

      // Chromium can report a running animation while its start time is still pending.
      let timer: number | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () => reject(new Error('Timed out waiting for status-pulse to start')),
          2_000
        );
      });
      try {
        await Promise.race([animation.ready, timeout]);
      } finally {
        window.clearTimeout(timer);
      }

      const startTime = Number(animation.currentTime);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const advanced = Number(animation.currentTime) > startTime;
      animation.pause();

      const sample = (time: number) => {
        animation.currentTime = time;
        const style = getComputedStyle(element);
        return Number(style.opacity);
      };

      return {
        advanced,
        bright: sample(200),
        dim: sample(1200),
      };
    });

  expect(result.advanced).toBe(true);
  expect(result.bright).toBe(1);
  expect(result.dim).toBe(0.4);
});

test('large transcripts keep rendered rows bounded while scrolling', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');

  await expect(page.locator('.chat-header-title-text').first()).toHaveText('Large transcript');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();

  await expect.poll(() => getRenderedMessageRowCount(page)).toBeLessThan(90);

  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight / 2;
    element.dispatchEvent(new Event('scroll'));
  });
  await waitForAnimationFrame(page);
  await expect.poll(() => getRenderedMessageRowCount(page)).toBeLessThan(90);

  await scrollToBottom(list);
  await waitForAnimationFrame(page);
  await expect.poll(() => getRenderedMessageRowCount(page)).toBeLessThan(90);

  await list.evaluate((element) => {
    element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 40);
    element.dispatchEvent(new Event('scroll'));
  });
  await waitForAnimationFrame(page);
  await expect.poll(() => getRenderedMessageRowCount(page)).toBeLessThan(90);

  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
});

test('burst scrolling avoids synchronous mounted-row geometry scans', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
    element.scrollTop = element.scrollHeight / 2;
    element.dispatchEvent(new Event('scroll'));
  });
  await waitForAnimationFrame(page);

  const rowRectReads = await list.evaluate((element) => {
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    let reads = 0;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute('data-msg-id')) reads += 1;
      return originalGetBoundingClientRect.call(this);
    };

    try {
      const initialTop = element.scrollTop;
      for (let step = 1; step <= 40; step += 1) {
        element.scrollTop = initialTop + step * 5;
        element.dispatchEvent(new Event('scroll'));
      }
      return reads;
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    }
  });

  expect(rowRectReads).toBeLessThan(100);
});

test('return to latest crosses a long history without traversing every intermediate row', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect.poll(() => getRenderedMessageRowCount(page)).toBeLessThan(90);
  await expect(list).toBeVisible();
  await list.press('Home');
  await expect
    .poll(() =>
      list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
    )
    .toBeGreaterThan(10_000);

  await page.getByRole('button', { name: 'Scroll to latest message', exact: true }).click();
  await expect
    .poll(
      () =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop),
      { timeout: 3000 }
    )
    .toBeLessThanOrEqual(2);
  await expect(page.locator('[data-msg-id="message-large-assistant-239"]')).toBeInViewport();
  await expect.poll(() => getRenderedMessageRowCount(page)).toBeLessThan(90);
});

test('appending a message does not remount the full transcript', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect.poll(() => getRenderedMessageRowCount(page)).toBeLessThan(90);

  const stats = await page.locator('.interactive-list').evaluate(async (element) => {
    // Playwright serializes this callback, so the helper must remain inside its browser scope.
    const countRows = (node: Node) => {
      if (!(node instanceof Element)) return 0;
      return (
        (node.matches('[data-msg-id]') ? 1 : 0) + node.querySelectorAll('[data-msg-id]').length
      );
    };
    let mountedRows = element.querySelectorAll('[data-msg-id]').length;
    let peakMountedRows = mountedRows;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) mountedRows -= countRows(node);
        for (const node of record.addedNodes) {
          mountedRows += countRows(node);
          peakMountedRows = Math.max(peakMountedRows, mountedRows);
        }
      }
    });
    observer.observe(element, { childList: true, subtree: true });

    window.postMessage(
      {
        type: 'server/event',
        payload: {
          type: 'message.updated',
          properties: {
            info: {
              id: 'message-large-assistant-appended',
              sessionID: 'session-large-transcript',
              role: 'assistant',
              time: { created: Date.now() },
              parentID: 'message-large-user-239',
              modelID: 'model-test',
              providerID: 'provider-test',
              mode: 'primary',
              path: { cwd: '/workspace', root: '/workspace' },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          },
        },
      },
      '*'
    );

    for (let frame = 0; frame < 6; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    observer.disconnect();
    return {
      peakMountedRows,
      finalMountedRows: element.querySelectorAll('[data-msg-id]').length,
    };
  });

  expect(stats.peakMountedRows).toBeLessThan(90);
  expect(stats.finalMountedRows).toBeLessThan(90);
});

async function expectStableAnchorWhileNarrowing(page: Page, rowStyles?: string) {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  if (rowStyles) await page.addStyleTag({ content: rowStyles });
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect.poll(() => getRenderedMessageRowCount(page)).toBeLessThan(90);

  const list = page.locator('.interactive-list');
  const shell = page.locator('.chat-main-column-shell');
  await shell.evaluate(async (element) => {
    element.style.maxWidth = 'none';
    element.style.width = '900px';
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  await list.evaluate((element) => {
    // Scroll coordinates only place the fixture; same-row viewport geometry is the jump oracle.
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
    element.scrollTop = Math.floor(element.scrollHeight / 2);
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(300);
  await waitForAnimationFrame(page);
  const initialAnchor = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const selector = 'p, h1, h2, h3, h4, h5, h6, pre, table, li';
    const candidates = [
      ...[...element.querySelectorAll<HTMLElement>('[data-assistant-render-key]')].flatMap(
        (renderItem) =>
          [...renderItem.querySelectorAll<HTMLElement>(selector)].map((anchor) => ({
            anchor,
            renderItem,
          }))
      ),
      ...[...element.querySelectorAll<HTMLElement>('.user-message-card')].map((anchor) => ({
        anchor,
        renderItem: null,
      })),
    ]
      .filter(({ anchor }) => {
        const rect = anchor.getBoundingClientRect();
        return rect.top >= bounds.top + 8 && rect.bottom <= bounds.bottom - 8 && rect.height > 8;
      })
      .toSorted(
        (left, right) =>
          left.anchor.getBoundingClientRect().top - right.anchor.getBoundingClientRect().top
      );
    const selected = candidates[0];
    const row = selected?.anchor.closest<HTMLElement>('[data-msg-id]');
    if (!selected || !row?.dataset.msgId) return null;
    const sameTag = selected.renderItem
      ? [...selected.renderItem.querySelectorAll<HTMLElement>(selected.anchor.tagName)]
      : [];
    return {
      id: row.dataset.msgId,
      renderKey: selected.renderItem?.dataset.assistantRenderKey ?? null,
      tag: selected.anchor.tagName,
      ordinal: selected.renderItem ? sameTag.indexOf(selected.anchor) : 0,
      text: (selected.anchor.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
      top: selected.anchor.getBoundingClientRect().top - bounds.top,
      width: bounds.width,
    };
  });
  expect(initialAnchor).not.toBeNull();

  await page.evaluate(() => {
    const listElement = document.querySelector('.interactive-list');
    if (!listElement) return;
    listElement.setAttribute(
      'data-max-resize-rows',
      String(listElement.querySelectorAll('[data-msg-id]').length)
    );
    listElement.setAttribute('data-added-resize-rows', '0');
    listElement.setAttribute('data-removed-resize-rows', '0');
    const observer = new MutationObserver((records) => {
      let addedRows = 0;
      let removedRows = 0;
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          addedRows += node.matches('[data-msg-id]') ? 1 : 0;
          addedRows += node.querySelectorAll('[data-msg-id]').length;
        }
        for (const node of record.removedNodes) {
          if (!(node instanceof Element)) continue;
          removedRows += node.matches('[data-msg-id]') ? 1 : 0;
          removedRows += node.querySelectorAll('[data-msg-id]').length;
        }
      }
      listElement.setAttribute(
        'data-added-resize-rows',
        String(Number(listElement.getAttribute('data-added-resize-rows') || 0) + addedRows)
      );
      listElement.setAttribute(
        'data-removed-resize-rows',
        String(Number(listElement.getAttribute('data-removed-resize-rows') || 0) + removedRows)
      );
      listElement.setAttribute(
        'data-max-resize-rows',
        String(
          Math.max(
            Number(listElement.getAttribute('data-max-resize-rows') || 0),
            listElement.querySelectorAll('[data-msg-id]').length,
            addedRows
          )
        )
      );
    });
    observer.observe(listElement, { childList: true, subtree: true });
    (listElement as Element & { resizeRowObserver?: MutationObserver }).resizeRowObserver =
      observer;
  });

  const resizeSamples = await shell.evaluate(async (element, anchorIdentity) => {
    const listElement = document.querySelector<HTMLElement>('.interactive-list')!;
    const sample = (stage: string) => {
      const row = listElement.querySelector<HTMLElement>(
        `[data-msg-id="${CSS.escape(anchorIdentity.id)}"]`
      );
      const renderItem = anchorIdentity.renderKey
        ? row?.querySelector<HTMLElement>(
            `[data-assistant-render-key="${CSS.escape(anchorIdentity.renderKey)}"]`
          )
        : null;
      const matches = renderItem
        ? [...renderItem.querySelectorAll<HTMLElement>(anchorIdentity.tag)].filter(
            (candidate) =>
              (candidate.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) ===
              anchorIdentity.text
          )
        : [];
      const anchor = anchorIdentity.renderKey
        ? (matches[0] ??
          renderItem?.querySelectorAll<HTMLElement>(anchorIdentity.tag)[anchorIdentity.ordinal] ??
          null)
        : (row?.querySelector<HTMLElement>('.user-message-card') ?? null);
      const rows = [...listElement.querySelectorAll<HTMLElement>('[data-msg-id]')];
      const anchorIndex = rows.indexOf(row!);
      const previousRow = anchorIndex > 0 ? rows[anchorIndex - 1] : null;
      return {
        stage,
        width: listElement.getBoundingClientRect().width,
        scrollTop: listElement.scrollTop,
        topPad: Number.parseFloat(
          listElement.querySelector<HTMLElement>('.virtual-spacer-top')?.style.height || '0'
        ),
        top: anchor?.isConnected
          ? anchor.getBoundingClientRect().top - listElement.getBoundingClientRect().top
          : null,
        height: anchor?.isConnected ? anchor.getBoundingClientRect().height : null,
        previousId: previousRow?.dataset.msgId ?? null,
        previousTop: previousRow
          ? previousRow.getBoundingClientRect().top - listElement.getBoundingClientRect().top
          : null,
        previousHeight: previousRow?.getBoundingClientRect().height ?? null,
      };
    };
    const samples = [sample('before')];
    for (let frame = 1; frame <= 40; frame += 1) {
      element.style.width = `${900 - frame * 12}px`;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      samples.push(sample(`resize-${frame}`));
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 180));
    for (let frame = 1; frame <= 3; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      samples.push(sample(`settled-${frame}`));
    }
    return samples;
  }, initialAnchor!);

  const resizeStats = await list.evaluate((element) => {
    const result = {
      maxRenderedRows: Number(element.getAttribute('data-max-resize-rows') || 0),
      addedRows: Number(element.getAttribute('data-added-resize-rows') || 0),
      removedRows: Number(element.getAttribute('data-removed-resize-rows') || 0),
    };
    (element as Element & { resizeRowObserver?: MutationObserver }).resizeRowObserver?.disconnect();
    return result;
  });
  expect(resizeStats.maxRenderedRows).toBeLessThan(90);
  expect(resizeStats.addedRows).toBeLessThan(90);
  expect(resizeStats.removedRows).toBeLessThan(90);
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  const finalVisibleRows = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    }).length;
  });
  expect(finalVisibleRows).toBeGreaterThan(0);
  expect(await getRenderedMessageRowCount(page)).toBeLessThan(90);

  const mountedSamples = resizeSamples.filter(
    (sample): sample is typeof sample & { top: number } => sample.top !== null
  );
  const geometry = {
    anchorId: initialAnchor!.id,
    initialTop: initialAnchor!.top,
    initialWidth: initialAnchor!.width,
    finalTop: resizeSamples.at(-1)?.top ?? null,
    finalWidth: resizeSamples.at(-1)?.width ?? null,
    maxDelta: Math.max(
      ...mountedSamples.map((sample) => Math.abs(sample.top - initialAnchor!.top))
    ),
    samples: resizeSamples,
  };
  expect(mountedSamples, JSON.stringify(geometry)).toHaveLength(resizeSamples.length);
  expect(geometry.finalWidth!, JSON.stringify(geometry)).toBeLessThan(geometry.initialWidth - 400);
  expect(geometry.maxDelta, JSON.stringify(geometry)).toBeLessThanOrEqual(3);
}

test('large transcripts keep rendered rows bounded while narrowing a detached chat', async ({
  page,
}) => {
  await expectStableAnchorWhileNarrowing(page);
});

// Every prompt rewraps at one width, so the corrected position unmounts a row whose new height is
// not published yet. Fixed heights reproduce this with any platform font.
for (const responseHeight of [139, 140]) {
  test(`narrowing keeps the anchor when a rewrapped row unmounts, ${responseHeight}px responses`, async ({
    page,
  }) => {
    await expectStableAnchorWhileNarrowing(
      page,
      `.chat-main-column-shell { container-type: inline-size; }
      .interactive-list [data-msg-id] { box-sizing: border-box; overflow: hidden; }
      .interactive-list .interactive-request { height: 59px; }
      .interactive-list .interactive-response { height: ${responseHeight}px; }
      @container (max-width: 708px) {
        .interactive-list .interactive-response { height: ${responseHeight + 21}px; }
      }
      @container (max-width: 552px) { .interactive-list .interactive-request { height: 80px; } }`
    );
  });
}

test('widening past a tall response keeps the detached viewport filled during reflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 430, height: 808 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  // The overscanned response shrinks by more than a viewport and both overscan bands.
  await page.addStyleTag({
    content: `
      .interactive-list [data-msg-id] { box-sizing: border-box; height: 100px; overflow: hidden; }
      .interactive-list [data-msg-id="message-large-assistant-230"] { height: 13000px; }
      .interactive-list [data-msg-id="message-large-assistant-232"] { height: 550px; }
      @media (min-width: 550px) {
        .interactive-list [data-msg-id="message-large-assistant-230"] { height: 8000px; }
      }`,
  });
  const list = page.locator('.interactive-list');
  await scrollToBottom(list);
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1000, bubbles: true }));
    element.scrollTop = element.scrollHeight - 1450;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(300);
  const tall = list.locator('[data-msg-id="message-large-assistant-230"]');
  await expect(tall).toHaveCSS('height', '13000px');
  // Leave the prompt for the shorter response pinned above its answer.
  await list.hover();
  await page.mouse.wheel(0, -376);
  const prompt = 'message-large-user-232';
  await expect(page.locator('[data-sticky-msg-id]')).toHaveAttribute('data-sticky-msg-id', prompt);
  const anchor = await getVisibleMessageAnchor(list);
  expect(anchor.id).toBe('message-large-assistant-232');
  const samples = list.evaluate(async (element, before) => {
    const result = [];
    for (let frame = 0; frame < 20; frame++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (element.scrollTop > before.scrollTop - 4000) continue;
      const bounds = element.getBoundingClientRect();
      const rows = [...element.querySelectorAll('[data-msg-id]')];
      const covered = rows.reduce((total, row) => {
        const rect = row.getBoundingClientRect();
        return (
          total + Math.max(0, Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top))
        );
      }, 0);
      result.push({
        mounted: rows.length,
        uncovered: bounds.height - covered,
        top:
          (element.querySelector(`[data-msg-id="${before.id}"]`)?.getBoundingClientRect().top ??
            NaN) - bounds.top,
        sticky: document.querySelector('[data-sticky-msg-id]')?.getAttribute('data-sticky-msg-id'),
      });
    }
    return result;
  }, anchor);
  await page.setViewportSize({ width: 720, height: 808 });
  const frames = await samples;
  expect(frames.length).toBeGreaterThan(0);
  expect([...new Set(frames.map((f) => f.sticky))]).toEqual([prompt]);
  expect(
    Math.max(...frames.map((f) => Math.abs(f.top - anchor.top))),
    JSON.stringify(frames)
  ).toBeLessThanOrEqual(1);
  expect(Math.max(...frames.map((f) => f.uncovered)), JSON.stringify(frames)).toBeLessThanOrEqual(
    1
  );
});

test('viewport narrowing preserves the first visible row through host-shaped reflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 808 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  const list = page.locator('.interactive-list');
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
    element.scrollTop = Math.floor(element.scrollHeight / 2);
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(300);
  const target = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const card = [...element.querySelectorAll<HTMLElement>('.user-message-card')].find(
      (candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom;
      }
    );
    const row = card?.closest<HTMLElement>('[data-msg-id]');
    if (!row?.dataset.msgId) return null;
    return {
      id: row.dataset.msgId,
      top: card!.getBoundingClientRect().top - element.getBoundingClientRect().top,
    };
  });
  expect(target).not.toBeNull();
  const listBounds = await list.boundingBox();
  await page.mouse.move(listBounds!.x + 20, listBounds!.y + listBounds!.height / 2);
  await page.mouse.wheel(0, target!.top - 9);
  await expect
    .poll(() =>
      list.evaluate((element, anchorId) => {
        const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(anchorId)}"]`);
        const card = row?.querySelector<HTMLElement>('.user-message-card');
        return card
          ? Math.abs(card.getBoundingClientRect().top - element.getBoundingClientRect().top - 9)
          : Number.POSITIVE_INFINITY;
      }, target!.id)
    )
    .toBeLessThanOrEqual(3);
  const anchor = await list.evaluate((element, anchorId) => {
    const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(anchorId)}"]`);
    const card = row?.querySelector<HTMLElement>('.user-message-card');
    return card
      ? {
          id: anchorId,
          top: card.getBoundingClientRect().top - element.getBoundingClientRect().top,
        }
      : null;
  }, target!.id);
  expect(anchor).not.toBeNull();

  // Attribute later movement to host reflow, not an unfinished wheel/virtualization handoff.
  const preResizeTops = await list.evaluate(async (element, anchorId) => {
    const values = [];
    for (let frame = 0; frame < 3; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(anchorId)}"]`);
      const card = row?.querySelector<HTMLElement>('.user-message-card');
      values.push(
        card ? card.getBoundingClientRect().top - element.getBoundingClientRect().top : null
      );
    }
    return values;
  }, anchor!.id);
  expect(
    Math.max(
      ...preResizeTops.map((top) => Math.abs((top ?? Number.POSITIVE_INFINITY) - anchor!.top))
    ),
    JSON.stringify(preResizeTops)
  ).toBeLessThanOrEqual(3);

  const samplesPromise = list.evaluate(async (element, anchorId) => {
    const readTop = () => {
      const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(anchorId)}"]`);
      const card = row?.querySelector<HTMLElement>('.user-message-card');
      return card && row
        ? {
            top: card.getBoundingClientRect().top - element.getBoundingClientRect().top,
            rowTop: row.getBoundingClientRect().top - element.getBoundingClientRect().top,
            scrollTop: element.scrollTop,
          }
        : null;
    };
    const values = [];
    for (let frame = 0; frame < 12; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      values.push(readTop());
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 180));
    values.push(readTop());
    return values;
  }, anchor!.id);
  await page.setViewportSize({ width: 360, height: 786 });
  const samples = await samplesPromise;

  expect(
    samples.every((top) => top !== null),
    JSON.stringify(samples)
  ).toBe(true);
  // The first test RAF can run before ResizeObserver corrects geometry in the same
  // pre-paint turn. Every callback after that handoff represents corrected frames.
  expect(
    Math.max(...samples.slice(1).map((sample) => Math.abs(sample!.top - anchor!.top))),
    JSON.stringify(samples)
  ).toBeLessThanOrEqual(3);
  expect(await getRenderedMessageRowCount(page)).toBeLessThan(90);
});

test('repeated width changes do not accumulate drift as rows remount above a prompt', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  const list = page.locator('.interactive-list');
  await list.hover();
  await page.mouse.wheel(0, -2500);
  const prompt = list.locator('[data-msg-id="message-large-user-228"] .user-message-card');
  await expect(prompt).toBeAttached();
  await page.waitForTimeout(300);
  await prompt.evaluate((card) => {
    const container = card.closest('.interactive-list')!;
    container.scrollTop +=
      card.getBoundingClientRect().top - container.getBoundingClientRect().top - 19;
  });
  await page.waitForTimeout(300);
  const top = () => prompt.evaluate((card) => card.getBoundingClientRect().top);
  const initial = await top();
  const offsets = [];
  for (const width of [430, 720, 360, 486, 430, 720, 360, 486]) {
    await page.setViewportSize({ width, height: 800 });
    // Include the final range publication after the resize debounce.
    await page.waitForTimeout(200);
    offsets.push((await top()) - initial);
  }
  expect(Math.max(...offsets.map(Math.abs)), JSON.stringify(offsets)).toBeLessThanOrEqual(1);
});

test('viewport narrowing preserves the first fully visible row after a clipped wrapping row', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 808 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript&wrappingBoundary=1');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  const list = page.locator('.interactive-list');
  const shell = page.locator('.chat-main-column-shell');
  await shell.evaluate(async (element) => {
    element.style.maxWidth = 'none';
    element.style.width = '486px';
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
    element.scrollTop = Math.floor(element.scrollHeight / 2);
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(300);
  const target = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const userRow = [...element.querySelectorAll<HTMLElement>('.interactive-request')].find(
      (row) => {
        const rect = row.getBoundingClientRect();
        return rect.top > bounds.top + 20 && rect.bottom < bounds.bottom - 100;
      }
    );
    const assistantRow = userRow?.nextElementSibling as HTMLElement | null;
    if (!userRow?.dataset.msgId || !assistantRow?.dataset.msgId) return null;
    return {
      userId: userRow.dataset.msgId,
      assistantId: assistantRow.dataset.msgId,
      userTop: userRow.getBoundingClientRect().top - bounds.top,
    };
  });
  expect(target).not.toBeNull();

  const listBounds = await list.boundingBox();
  await page.mouse.move(listBounds!.x + 20, listBounds!.y + listBounds!.height / 2);
  await page.mouse.wheel(0, target!.userTop + 7);
  await expect
    .poll(() =>
      list.evaluate((element, userId) => {
        const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(userId)}"]`);
        return row
          ? row.getBoundingClientRect().top - element.getBoundingClientRect().top
          : Number.POSITIVE_INFINITY;
      }, target!.userId)
    )
    .toBeGreaterThanOrEqual(-9);
  await expect
    .poll(() =>
      list.evaluate((element, userId) => {
        const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(userId)}"]`);
        return row
          ? row.getBoundingClientRect().top - element.getBoundingClientRect().top
          : Number.POSITIVE_INFINITY;
      }, target!.userId)
    )
    .toBeLessThanOrEqual(-5);

  const before = await list.evaluate((element, ids) => {
    const bounds = element.getBoundingClientRect();
    const user = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(ids.userId)}"]`)!;
    const assistant = element.querySelector<HTMLElement>(
      `[data-msg-id="${CSS.escape(ids.assistantId)}"]`
    )!;
    return {
      userTop: user.getBoundingClientRect().top - bounds.top,
      userHeight: user.getBoundingClientRect().height,
      assistantTop: assistant.getBoundingClientRect().top - bounds.top,
      width: element.clientWidth,
    };
  }, target!);
  const samplesPromise = list.evaluate(async (element, assistantId) => {
    const values: Array<{ top: number | null; width: number }> = [];
    for (let frame = 0; frame < 16; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(assistantId)}"]`);
      values.push({
        top: row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null,
        width: element.clientWidth,
      });
    }
    return values;
  }, target!.assistantId);

  await shell.evaluate((element) => {
    element.style.width = '360px';
  });
  const samples = await samplesPromise;
  const after = await list.evaluate((element, ids) => {
    const bounds = element.getBoundingClientRect();
    const user = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(ids.userId)}"]`)!;
    return {
      userTop: user.getBoundingClientRect().top - bounds.top,
      userHeight: user.getBoundingClientRect().height,
    };
  }, target!);
  const diagnostic = { before, after, samples };
  const firstResizedSample = samples.findIndex((sample) => sample.width < before.width - 1);
  const correctedSamples = samples.slice(firstResizedSample + 1);

  expect(after.userHeight, JSON.stringify(diagnostic)).toBeGreaterThan(before.userHeight);
  expect(firstResizedSample, JSON.stringify(diagnostic)).toBeGreaterThanOrEqual(0);
  expect(correctedSamples.length, JSON.stringify(diagnostic)).toBeGreaterThan(0);
  expect(
    samples.every((sample) => sample.top !== null),
    JSON.stringify(diagnostic)
  ).toBe(true);
  expect(
    // The sampler can begin before the width mutation. Exclude the first callback that observes the
    // new width because it can force layout before ResizeObserver corrects the same pre-paint update.
    Math.max(...correctedSamples.map((sample) => Math.abs(sample.top! - before.assistantTop))),
    JSON.stringify(diagnostic)
  ).toBeLessThanOrEqual(3);
  expect(await getRenderedMessageRowCount(page)).toBeLessThan(90);
});

test('narrowing after PageDown preserves a short response below a clipped prompt', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 808 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript&wrappingBoundary=1');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  const list = page.locator('.interactive-list');
  const shell = page.locator('.chat-main-column-shell');
  await shell.evaluate((element) => {
    element.style.maxWidth = 'none';
    element.style.width = '486px';
  });
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
    element.scrollTop = Math.floor(element.scrollHeight / 2);
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(300);
  const target = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const user = [...element.querySelectorAll<HTMLElement>('.interactive-request')].find(
      (row) => row.getBoundingClientRect().top > bounds.bottom
    );
    const assistant = user?.nextElementSibling as HTMLElement | null;
    if (!user || !assistant?.dataset.msgId) throw new Error('Missing PageDown target');
    element.scrollTop += user.getBoundingClientRect().top - bounds.top + 46 - element.clientHeight;
    element.dispatchEvent(new Event('scroll'));
    return assistant.dataset.msgId;
  });
  await page.waitForTimeout(300);
  await list.focus();
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(150);
  const sample = () =>
    list.evaluate((element, id) => {
      const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"]`);
      const paragraph = row?.querySelector('p');
      const bounds = element.getBoundingClientRect();
      const userBounds = row?.previousElementSibling?.getBoundingClientRect();
      return {
        top: paragraph ? paragraph.getBoundingClientRect().top - bounds.top : null,
        userTop: userBounds ? userBounds.top - bounds.top : null,
        userHeight: userBounds?.height,
        scrollTop: element.scrollTop,
      };
    }, target);
  const before = await sample();
  expect(before.top).not.toBeNull();
  expect(before.userTop).toBeLessThan(0);
  expect(before.userTop).toBeCloseTo(-46, 0);
  const samples = [];
  await shell.evaluate((element) => {
    // Cross a wrapping boundary with both macOS and Linux font metrics.
    element.style.width = '360px';
  });
  for (let frame = 0; frame < 16; frame++) {
    await waitForAnimationFrame(page);
    samples.push(await sample());
  }
  expect(samples.at(-1)?.userHeight, JSON.stringify({ before, samples })).toBeGreaterThan(
    before.userHeight!
  );
  expect(
    Math.max(...samples.map((entry) => Math.abs(entry.top! - before.top!))),
    JSON.stringify({ before, samples })
  ).toBeLessThanOrEqual(3);
});

for (const mainThreadWheel of [false, true]) {
  test(`viewport narrowing preserves an inner block in a viewport-tall markdown item${mainThreadWheel ? ' after main-thread wheel delivery' : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 808 });
    await page.goto('/e2e/harness/index.html?scenario=huge-content-transcript');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

    const list = page.locator('.interactive-list');
    await mountHugeSection(page, 45);
    await list.evaluate((element) => {
      const target = [...element.querySelectorAll<HTMLElement>('h2')]
        .find((candidate) => candidate.innerText === 'Huge section 45')
        ?.closest<HTMLElement>('[data-msg-id]');
      if (!target) throw new Error('Tall Markdown target row is not mounted');
      element.scrollTop +=
        target.getBoundingClientRect().top - element.getBoundingClientRect().top + 700;
      element.dispatchEvent(new Event('scroll'));
    });

    const listBounds = await list.boundingBox();
    if (mainThreadWheel) {
      // Require native wheel delivery before scrolling, rather than allowing the compositor to
      // move first. The handler deliberately leaves the browser's default scroll action enabled.
      await list.evaluate((element) => {
        element.addEventListener('wheel', () => {}, { passive: false });
      });
    }
    await page.mouse.move(listBounds!.x + 30, listBounds!.y + listBounds!.height / 2);
    await page.mouse.wheel(0, 32);
    await page.waitForTimeout(80);

    const anchor = await list.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const item = [...element.querySelectorAll<HTMLElement>('.rendered-markdown li')].find(
        (candidate) => {
          const rect = candidate.getBoundingClientRect();
          // Match the product's inset: it holds the first block at least 8 px into the view.
          return rect.top >= bounds.top + 8 && rect.bottom < bounds.bottom;
        }
      );
      if (!item) return null;
      return {
        text: item.innerText,
        top: item.getBoundingClientRect().top - bounds.top,
      };
    });
    expect(anchor).not.toBeNull();

    const samples: Array<{ connected: boolean; top: number | null }> = [];
    await page.setViewportSize({ width: 359, height: 808 });
    for (let frame = 0; frame < 8; frame += 1) {
      await waitForAnimationFrame(page);
      samples.push(
        await list.evaluate((element, text) => {
          const item = [...element.querySelectorAll<HTMLElement>('.rendered-markdown li')].find(
            (candidate) => candidate.innerText === text
          );
          return {
            connected: !!item?.isConnected,
            top: item
              ? item.getBoundingClientRect().top - element.getBoundingClientRect().top
              : null,
          };
        }, anchor!.text)
      );
    }

    expect(
      samples.every((sample) => sample.connected),
      JSON.stringify(samples)
    ).toBe(true);
    expect(
      Math.max(...samples.map((sample) => Math.abs(sample.top! - anchor!.top))),
      JSON.stringify({ anchor, samples })
    ).toBeLessThanOrEqual(3);
  });
}

test('cold scrollbar positioning preserves an inner block during width reflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 808 });
  await page.goto('/e2e/harness/index.html?scenario=huge-content-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  const list = page.locator('.interactive-list');
  await mountHugeSection(page, 45);
  await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    element.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        buttons: 1,
        clientX: bounds.right - 1,
        clientY: bounds.top + bounds.height / 2,
        pointerType: 'mouse',
        isPrimary: true,
      })
    );
    const preceding = element.querySelector<HTMLElement>(
      '[data-msg-id="message-huge-assistant-45"]'
    );
    if (!preceding) throw new Error('Preceding tall Markdown row is not mounted');
    element.scrollTop +=
      preceding.getBoundingClientRect().bottom - element.getBoundingClientRect().top + 100;
    element.dispatchEvent(new Event('scroll'));
  });
  await waitForAnimationFrame(page);
  await expect(page.getByRole('heading', { name: 'Huge section 46' })).toBeAttached();
  await list.evaluate((element) => {
    const target = [...element.querySelectorAll<HTMLElement>('h2')]
      .find((candidate) => candidate.innerText === 'Huge section 46')
      ?.closest<HTMLElement>('[data-msg-id]');
    if (!target) throw new Error('Tall Markdown target row is not mounted');
    element.scrollTop +=
      target.getBoundingClientRect().top - element.getBoundingClientRect().top + 1_300;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(80);
  await list.evaluate(() => {
    document.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        pointerType: 'mouse',
        isPrimary: true,
      })
    );
  });

  const anchor = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const item = [...element.querySelectorAll<HTMLElement>('.rendered-markdown p')].find(
      (candidate) => {
        const rect = candidate.getBoundingClientRect();
        return (
          candidate.innerText.startsWith('Mixed paragraph') &&
          rect.top >= bounds.top + 20 &&
          rect.bottom < bounds.bottom
        );
      }
    );
    return item
      ? {
          text: item.innerText,
          top: item.getBoundingClientRect().top - bounds.top,
          scrollTop: element.scrollTop,
        }
      : null;
  });
  expect(anchor).not.toBeNull();

  const samples: Array<{ connected: boolean; top: number | null; scrollTop: number }> = [];
  await page.setViewportSize({ width: 720, height: 808 });
  for (let frame = 0; frame < 12; frame += 1) {
    await waitForAnimationFrame(page);
    samples.push(
      await list.evaluate((element, text) => {
        const item = [...element.querySelectorAll<HTMLElement>('.rendered-markdown p')].find(
          (candidate) => candidate.innerText === text
        );
        return {
          connected: !!item?.isConnected,
          top: item ? item.getBoundingClientRect().top - element.getBoundingClientRect().top : null,
          scrollTop: element.scrollTop,
        };
      }, anchor!.text)
    );
  }

  expect(
    samples.every((sample) => sample.connected),
    JSON.stringify({ anchor, samples })
  ).toBe(true);
  expect(
    Math.max(...samples.slice(1).map((sample) => Math.abs(sample.top! - anchor!.top))),
    JSON.stringify({ anchor, samples })
  ).toBeLessThanOrEqual(3);
  expect(
    Math.abs(samples.at(-1)!.scrollTop - anchor!.scrollTop),
    JSON.stringify({ anchor, samples })
  ).toBeGreaterThan(100);
});

test('width reflow after PageDown preserves a painted block in a tall response', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 808 });
  await page.goto('/e2e/harness/index.html?scenario=huge-content-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  const list = page.locator('.interactive-list');
  await mountHugeSection(page, 45);
  await list.evaluate((element) => {
    const target = element.querySelector<HTMLElement>('[data-msg-id="message-huge-assistant-45"]')!;
    element.scrollTop +=
      target.getBoundingClientRect().top - element.getBoundingClientRect().top + 700;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(300);
  await list.focus();
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(300);

  const anchor = await list.evaluate((element) => {
    const viewport = element.getBoundingClientRect();
    const candidates = element.querySelectorAll<HTMLElement>('.rendered-markdown :is(p, li, pre)');
    // Match the resize anchor's inset so a barely visible preceding block can rewrap.
    const item = [...candidates].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      const owner = candidate.closest<HTMLElement>('[data-assistant-render-key]');
      return (
        owner &&
        owner.getBoundingClientRect().height > element.clientHeight &&
        rect.top >= viewport.top + 8 &&
        rect.bottom <= viewport.bottom - 8
      );
    });
    return item
      ? { text: item.innerText, tagName: item.tagName, top: item.getBoundingClientRect().top }
      : null;
  });
  expect(anchor).not.toBeNull();

  const sample = () =>
    list.evaluate((element, target) => {
      const item = [
        ...element.querySelectorAll<HTMLElement>(`.rendered-markdown ${target.tagName}`),
      ].find((candidate) => candidate.innerText === target.text);
      return item?.getBoundingClientRect().top ?? null;
    }, anchor!);
  const samples = [];
  for (const width of [360, 720]) {
    await page.setViewportSize({ width, height: 808 });
    for (let frame = 0; frame < 12; frame += 1) {
      await waitForAnimationFrame(page);
      samples.push({ width, top: await sample() });
    }
  }

  expect(
    samples.every((entry) => entry.top !== null),
    JSON.stringify({ anchor, samples })
  ).toBe(true);
  expect(
    Math.max(...samples.slice(1).map((entry) => Math.abs(entry.top! - anchor!.top))),
    JSON.stringify({ anchor, samples })
  ).toBeLessThanOrEqual(3);
});

test('width reflow preserves the PageDown destination after crossing tall responses', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 808 });
  await page.goto('/e2e/harness/index.html?scenario=huge-content-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  const list = page.locator('.interactive-list');
  await mountHugeSection(page, 45);
  await list.evaluate((element) => {
    const target = [...element.querySelectorAll<HTMLElement>('h2')]
      .find((candidate) => candidate.innerText === 'Huge section 45')
      ?.closest<HTMLElement>('[data-msg-id]');
    if (!target) throw new Error('Source tall response is not mounted');
    const viewport = element.getBoundingClientRect();
    element.scrollTop += target.getBoundingClientRect().bottom - viewport.bottom + 100;
    element.dispatchEvent(new Event('scroll'));
  });
  await list.focus();
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(300);

  const anchor = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const item = [...element.querySelectorAll<HTMLElement>('.rendered-markdown p')].find(
      (candidate) => {
        const rect = candidate.getBoundingClientRect();
        return (
          candidate.innerText.startsWith('Mixed paragraph') &&
          rect.top >= bounds.top &&
          rect.bottom <= bounds.bottom
        );
      }
    );
    return item
      ? {
          text: item.innerText,
          top: item.getBoundingClientRect().top - bounds.top,
        }
      : null;
  });
  expect(anchor).not.toBeNull();

  const samples = [];
  for (const width of [360, 720]) {
    await page.setViewportSize({ width, height: 808 });
    for (let frame = 0; frame < 12; frame += 1) {
      await waitForAnimationFrame(page);
      samples.push({
        width,
        top: await list.evaluate((element, text) => {
          const item = [...element.querySelectorAll<HTMLElement>('.rendered-markdown p')].find(
            (candidate) => candidate.innerText === text
          );
          return item
            ? item.getBoundingClientRect().top - element.getBoundingClientRect().top
            : null;
        }, anchor!.text),
      });
    }
  }

  expect(
    samples.every((entry) => entry.top !== null),
    JSON.stringify({ anchor, samples })
  ).toBe(true);
  expect(
    Math.max(...samples.slice(1).map((entry) => Math.abs(entry.top! - anchor!.top))),
    JSON.stringify({ anchor, samples })
  ).toBeLessThanOrEqual(3);
});

test('viewport narrowing replaces a stale tall-row anchor after sticky navigation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 808 });
  await page.goto('/e2e/harness/index.html?scenario=huge-content-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  const list = page.locator('.interactive-list');
  const source = page.locator('[data-msg-id="message-huge-user-45"] .user-message-card');
  const sticky = page.locator('.latest-user-message-sticky');
  await mountHugeSection(page, 45);
  await list.evaluate((element) => {
    const response = element.querySelector<HTMLElement>(
      '[data-msg-id="message-huge-assistant-45"]'
    );
    if (!response) throw new Error('Tall response is not mounted');
    element.scrollTop +=
      response.getBoundingClientRect().top - element.getBoundingClientRect().top + 1_200;
    element.dispatchEvent(new Event('scroll'));
  });
  const listBounds = await list.boundingBox();
  await page.mouse.move(listBounds!.x + 30, listBounds!.y + listBounds!.height / 2);
  await page.mouse.wheel(0, 32);
  await expect(sticky).toContainText('Review huge-content section 45.');

  await sticky.click();
  await expect(source).toBeVisible();
  await expect
    .poll(() =>
      source.evaluate(
        (element) =>
          element.getBoundingClientRect().top -
          document.querySelector('.interactive-list')!.getBoundingClientRect().top
      )
    )
    .toBeLessThanOrEqual(50);
  const anchorTop = await source.evaluate(
    (element) =>
      element.getBoundingClientRect().top -
      document.querySelector('.interactive-list')!.getBoundingClientRect().top
  );

  const samplesPromise = list.evaluate(async (element, messageId) => {
    const readTop = () => {
      const card = element.querySelector<HTMLElement>(
        `[data-msg-id="${CSS.escape(messageId)}"] .user-message-card`
      );
      return card ? card.getBoundingClientRect().top - element.getBoundingClientRect().top : null;
    };
    const values = [];
    for (let frame = 0; frame < 12; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      values.push(readTop());
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 180));
    values.push(readTop());
    return values;
  }, 'message-huge-user-45');
  await page.setViewportSize({ width: 360, height: 786 });
  const samples = await samplesPromise;

  expect(
    samples.every((top) => top !== null),
    JSON.stringify(samples)
  ).toBe(true);
  expect(
    Math.max(...samples.slice(1).map((top) => Math.abs(top! - anchorTop))),
    JSON.stringify({ anchorTop, samples })
  ).toBeLessThanOrEqual(3);
});

test('width resizing preserves bottom follow and respects user detachment', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  const shell = page.locator('.chat-main-column-shell');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

  await scrollToBottom(list);
  await shell.evaluate(async (element) => {
    element.style.maxWidth = 'none';
    for (let frame = 0; frame <= 40; frame += 1) {
      element.style.width = `${900 - frame * 10.5}px`;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  });
  await page.waitForTimeout(120);
  await expect
    .poll(() =>
      list.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)
    )
    .toBeLessThanOrEqual(3);

  await shell.evaluate(async (element) => {
    const messageList = document.querySelector<HTMLElement>('.interactive-list')!;
    for (let frame = 0; frame <= 40; frame += 1) {
      element.style.width = `${480 + frame * 10.5}px`;
      if (frame === 10) {
        messageList.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }));
        messageList.scrollTop = Math.max(0, messageList.scrollTop - 300);
        messageList.dispatchEvent(new Event('scroll'));
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  });
  await page.waitForTimeout(120);

  const detachedDistance = await list.evaluate(
    (element) => element.scrollHeight - element.scrollTop - element.clientHeight
  );
  expect(detachedDistance).toBeGreaterThan(100);
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  expect(await getRenderedMessageRowCount(page)).toBeLessThan(90);
});
