import { expect, test, type Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import { getListDistanceFromBottom, waitForAnimationFrames } from './helpers';
import { appendDeltaToLastLargeAssistant } from './scroll-helpers';

test('refreshing a wheel destination does not measure every block of a long answer', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 720 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  const list = page.locator('.interactive-list');
  await expect(list).toBeVisible();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await appendDeltaToLastLargeAssistant(
    page,
    '\n\n| Step | Detail |\n| --- | --- |' +
      Array.from({ length: 100 }, (_, i) => `\n| ${i} | Step ${i} |`).join('') +
      Array.from({ length: 350 }, (_, i) => `\n\nParagraph ${i} of the long answer.`).join('')
  );
  await expect(list.locator('.markdown-table-scroll tbody tr')).toHaveCount(100);
  await expect(list.getByText('Paragraph 349 of the long answer.')).toBeAttached();
  await list.press('End');
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await waitForAnimationFrames(page, 5);
  const measureStep = () =>
    list.evaluate(async (el) => {
      const measure = Element.prototype.getBoundingClientRect;
      const blocks = new Set<Element>();
      Element.prototype.getBoundingClientRect = function () {
        if ((this.tagName === 'P' || this.tagName === 'TR') && el.contains(this)) blocks.add(this);
        return measure.call(this);
      };
      try {
        const start = el.scrollTop;
        el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -96 }));
        el.scrollTop -= 96;
        for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
        return { movement: start - el.scrollTop, measured: blocks.size };
      } finally {
        Element.prototype.getBoundingClientRect = measure;
      }
    });
  const inside = await measureStep();
  expect(inside.movement).toBe(96);
  expect(inside.measured).toBeGreaterThan(0);
  expect(inside.measured).toBeLessThan(50);

  // The same answer stays mounted when the reader moves up to the preceding turn.
  await list.evaluate((el) => {
    const answer = el.querySelector('[data-msg-id="message-large-assistant-239"]')!;
    const deltaY = answer.getBoundingClientRect().top - el.getBoundingClientRect().top - 300;
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY }));
    el.scrollTop += deltaY;
  });
  await waitForAnimationFrames(page, 8);
  await expect(list.getByText('Paragraph 349 of the long answer.')).toBeAttached();
  const above = await measureStep();
  expect(above.movement).toBeGreaterThan(0);
  expect(above.measured).toBeLessThan(50);
});

test('width round trip keeps the response anchored when a clipped prompt becomes fully visible', async ({
  page,
}) => {
  await page.setViewportSize({ width: 486, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript&wrappingBoundary=1');
  const list = page.locator('.interactive-list');
  await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(list).not.toHaveClass(/is-session-hydrating/);
  await list.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    el.dispatchEvent(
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
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
  });
  await waitForAnimationFrames(page, 5);
  // A small thumb step restores ordinary overscan after the cold jump.
  await list.evaluate((el) => {
    el.scrollTop += 40;
  });
  await waitForAnimationFrames(page, 5);
  const ids = await list.evaluate((el) => {
    const view = el.getBoundingClientRect();
    const card = [...el.querySelectorAll('.user-message-card')].find((candidate) => {
      const bounds = candidate.getBoundingClientRect();
      return bounds.top > view.top && bounds.bottom < view.bottom - 100;
    });
    const prompt = card?.closest<HTMLElement>('[data-msg-id]');
    const answer = prompt?.nextElementSibling;
    if (!card || !prompt || !(answer instanceof HTMLElement)) throw new Error('Missing turn');
    el.scrollTop += card.getBoundingClientRect().top - view.top + 9;
    return { prompt: prompt.dataset.msgId, answer: answer.dataset.msgId };
  });
  await waitForAnimationFrames(page, 5);
  await page.evaluate(() =>
    document.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        pointerType: 'mouse',
        isPrimary: true,
      })
    )
  );
  await waitForAnimationFrames(page, 10);
  const prompt = list.locator(`[data-msg-id="${ids.prompt}"] .user-message-card`);
  const heading = list.locator(`[data-msg-id="${ids.answer}"] h2`);
  const offset = (node: Element) =>
    node.getBoundingClientRect().top -
    node.closest('.interactive-list')!.getBoundingClientRect().top;
  const initial = await heading.evaluate(offset);
  expect(initial).toBeGreaterThan(8);
  expect(await prompt.evaluate(offset)).toBeLessThan(8);

  async function reflow(width: number, expected: number) {
    await page.setViewportSize({ width, height: 1000 });
    const samples = await heading.evaluate(async (node) => {
      const container = node.closest('.interactive-list')!;
      const positions = [];
      // Sample after ResizeObserver has corrected each frame, through the final range publication.
      const end = performance.now() + 250;
      do {
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
        positions.push(
          node.isConnected
            ? node.getBoundingClientRect().top - container.getBoundingClientRect().top
            : null
        );
      } while (performance.now() < end);
      return positions;
    });
    expect(
      samples.every((top) => top !== null && Math.abs(top - expected) <= 1),
      JSON.stringify({ width, expected, samples })
    ).toBe(true);
  }

  await reflow(720, initial);
  // The prompt now qualifies as a new anchor, but the reader hasn't moved.
  expect(await prompt.evaluate(offset)).toBeGreaterThanOrEqual(8);
  await reflow(486, initial);
  await reflow(360, initial);
  await list.press('ArrowDown');
  await waitForAnimationFrames(page, 5);
  const moved = await heading.evaluate(offset);
  expect(moved).toBeCloseTo(initial - 40, 0);
  await reflow(486, moved);
});

for (const input of ['wheel', 'native key'] as const) {
  test(`width change keeps the content a ${input} step revealed above a prompt`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 720 });
    await page.goto('/e2e/harness/index.html?scenario=large-transcript&wrappingBoundary=1');
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(list).not.toHaveClass(/is-session-hydrating/);

    // A busy page handles the input before the browser reports its movement. Dispatching the
    // event and then moving the list gives that order on every run, without slowing the page.
    const step = (delta: number) =>
      list.evaluate(
        (el, movement) => {
          if (movement.input === 'wheel') {
            el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: movement.delta }));
          } else {
            const view = el.getBoundingClientRect();
            const content = [...el.querySelectorAll<HTMLElement>('.rendered-markdown')].find(
              (node) => node.getBoundingClientRect().bottom > view.top
            )!;
            content.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'PageUp' }));
          }
          el.scrollTop += movement.delta;
        },
        { delta, input }
      );
    for (let index = 0; index < 4; index += 1) {
      await step(-300);
      await waitForAnimationFrames(page, 3);
    }

    const ids = await list.evaluate((el) => {
      const view = el.getBoundingClientRect();
      const card = [...el.querySelectorAll('.user-message-card')].find(
        (node) => node.getBoundingClientRect().top > view.top + 8
      );
      const prompt = card?.closest<HTMLElement>('[data-msg-id]');
      const answer = prompt?.previousElementSibling;
      if (!prompt || !(answer instanceof HTMLElement)) throw new Error('Missing turn');
      return { prompt: prompt.dataset.msgId, answer: answer.dataset.msgId };
    });
    const heading = list.locator(`[data-msg-id="${ids.answer}"] h2`);
    const card = list.locator(`[data-msg-id="${ids.prompt}"] .user-message-card`);
    const offset = (node: Element) =>
      node.getBoundingClientRect().top -
      node.closest('.interactive-list')!.getBoundingClientRect().top;
    // Start with the prompt first on screen, then reveal the answer above it in one step.
    await step(Math.round(await heading.evaluate(offset)) + 200);
    await waitForAnimationFrames(page, 5);
    expect(await heading.evaluate(offset)).toBeLessThan(-150);
    await step(-240);
    await waitForAnimationFrames(page, 5);
    const initial = await heading.evaluate(offset);
    expect(initial).toBeGreaterThanOrEqual(8);
    expect(initial).toBeLessThan(60);
    const promptTop = await card.evaluate(offset);

    // Narrow enough to add a line to the answer with both macOS and Linux font metrics.
    await page.setViewportSize({ width: 320, height: 720 });
    const samples = await heading.evaluate(async (node) => {
      const container = node.closest('.interactive-list')!;
      const positions: (number | null)[] = [];
      const end = performance.now() + 250;
      do {
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
        positions.push(
          node.isConnected
            ? node.getBoundingClientRect().top - container.getBoundingClientRect().top
            : null
        );
      } while (performance.now() < end);
      return positions;
    });
    expect(
      samples.every((top) => top !== null && Math.abs(top - initial) <= 1),
      JSON.stringify({ initial, samples })
    ).toBe(true);
    // The answer has to re-wrap above the prompt, or holding either one would look the same.
    expect((await card.evaluate(offset)) - promptTop).toBeGreaterThan(10);
  });
}

for (const edge of ['top', 'bottom'] as const) {
  test(`width change keeps the first visible table row when the table's ${edge} is out of view`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 720 });
    await page.goto(
      '/e2e/harness/index.html?scenario=large-transcript&wrappingBoundary=1&longTables=1'
    );
    const list = page.locator('.interactive-list');
    await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(list).not.toHaveClass(/is-session-hydrating/);
    const box = (await list.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const scroll = async (delta: number) => {
      await page.mouse.wheel(0, delta);
      await waitForAnimationFrames(page, 10);
    };
    for (let index = 0; index < 4; index += 1) await scroll(-420);
    // Either read the end of a table, or its start below a prompt that is cut off at the top.
    const distance = await list.evaluate((el, side) => {
      const view = el.getBoundingClientRect();
      if (side === 'top') {
        const table = [...el.querySelectorAll('.rendered-markdown table')].findLast(
          (node) => node.getBoundingClientRect().top < view.top
        )!;
        return table.getBoundingClientRect().bottom - view.top - 300;
      }
      const card = [...el.querySelectorAll('.user-message-card')].findLast(
        (node) => node.getBoundingClientRect().top < view.top + 200
      )!;
      return card.getBoundingClientRect().top - view.top + 30;
    }, edge);
    await scroll(Math.round(distance));

    const row = await list.evaluateHandle((el) => {
      const top = el.getBoundingClientRect().top + 8;
      return [...el.querySelectorAll<HTMLElement>('.rendered-markdown tr')].find(
        (node) => node.getBoundingClientRect().top >= top
      )!;
    });
    const offset = (node: Element) =>
      node.getBoundingClientRect().top -
      node.closest('.interactive-list')!.getBoundingClientRect().top;
    const state = await row.evaluate((node) => {
      const view = node.closest('.interactive-list')!.getBoundingClientRect();
      const table = node.closest('table')!.getBoundingClientRect();
      return { above: table.top < view.top, below: table.bottom > view.bottom };
    });
    expect(state).toEqual({ above: edge === 'top', below: edge === 'bottom' });
    const initial = await row.evaluate(offset);
    const height = await row.evaluate((node) => node.closest('table')!.offsetHeight);

    for (const width of [360, 486]) {
      await page.setViewportSize({ width, height: 720 });
      await waitForAnimationFrames(page, 20);
      if (width === 360) {
        // The rows have to re-wrap, or holding another block would look the same.
        expect(await row.evaluate((node) => node.closest('table')!.offsetHeight)).toBeGreaterThan(
          height + 100
        );
      }
      expect(Math.abs((await row.evaluate(offset)) - initial)).toBeLessThanOrEqual(1);
    }
  });
}

async function openLargeTranscript(page: Page, query = '') {
  await page.setViewportSize({ width: 486, height: 720 });
  await page.goto(`/e2e/harness/index.html?scenario=large-transcript&wrappingBoundary=1${query}`);
  const list = page.locator('.interactive-list');
  await expect(list.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(list).not.toHaveClass(/is-session-hydrating/);
  const box = (await list.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let index = 0; index < 4; index += 1) {
    await page.mouse.wheel(0, -420);
    await waitForAnimationFrames(page, 10);
  }
  return list;
}

function setPartText(page: Page, messageID: string, partID: string, text: string) {
  return page.evaluate(
    (part) => {
      // SAFETY: Only the isolated fixture's generated session and replay transport are used.
      const harness = (
        window as typeof window & { __varroE2E: { replayServerEvent(event: ServerEvent): void } }
      ).__varroE2E;
      harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
    },
    { id: partID, messageID, sessionID: 'session-large-transcript', type: 'text' as const, text }
  );
}

test('width change keeps a long prompt in place while it fills most of the view', async ({
  page,
}) => {
  const list = await openLargeTranscript(page);
  const id = await list.evaluate((el) => {
    const top = el.getBoundingClientRect().top + 20;
    return [...el.querySelectorAll<HTMLElement>('[data-msg-id^="message-large-user-"]')].find(
      (row) => row.getBoundingClientRect().top > top
    )!.dataset.msgId!;
  });
  const words = Array.from({ length: 150 }, (_, index) => `prompt${index}`).join(' ');
  await setPartText(page, id, `${id}-part-1`, words);
  const row = list.locator(`[data-msg-id="${id}"]`);
  await row.locator('.prompt-toggle').click();
  await waitForAnimationFrames(page, 20);
  const card = row.locator('.user-message-card');
  const offset = (node: Element) =>
    node.getBoundingClientRect().top -
    node.closest('.interactive-list')!.getBoundingClientRect().top;
  // Leave three quarters of the view to the prompt, and the start of its answer below it.
  const place = (node: Element) => {
    const view = node.closest('.interactive-list')!;
    const bounds = view.getBoundingClientRect();
    return Math.round(node.getBoundingClientRect().bottom - bounds.top - view.clientHeight * 0.75);
  };
  for (let index = 0; index < 4; index += 1) {
    await page.mouse.wheel(0, await card.evaluate(place));
    await waitForAnimationFrames(page, 10);
  }
  const initial = await card.evaluate(offset);
  expect(initial).toBeLessThan(-20);
  const height = await card.evaluate((node) => node.getBoundingClientRect().height);
  await page.setViewportSize({ width: 400, height: 720 });
  await waitForAnimationFrames(page, 20);
  expect(await card.evaluate((node) => node.getBoundingClientRect().height)).toBeGreaterThan(
    height + 50
  );
  expect(Math.abs((await card.evaluate(offset)) - initial)).toBeLessThanOrEqual(1);
});

test('a wheel step does not measure every row of a long table', async ({ page }) => {
  const list = await openLargeTranscript(page);
  const id = await list.evaluate((el) => {
    const top = el.getBoundingClientRect().top + 20;
    return [...el.querySelectorAll<HTMLElement>('[data-msg-id^="message-large-assistant-"]')].find(
      (row) => row.getBoundingClientRect().top > top
    )!.dataset.msgId!;
  });
  const rows = Array.from({ length: 1000 }, (_, index) => `| ${index} | Detail ${index} |`);
  await setPartText(
    page,
    id,
    `${id}-text-1`,
    ['| Step | Detail |', '| --- | --- |', ...rows].join('\n')
  );
  const row = list.locator(`[data-msg-id="${id}"] tr`).nth(500);
  await waitForAnimationFrames(page, 20);
  for (let index = 0; index < 4; index += 1) {
    await page.mouse.wheel(
      0,
      await row.evaluate((node) => Math.round(node.getBoundingClientRect().top - 300))
    );
    await waitForAnimationFrames(page, 10);
  }
  const reads = await list.evaluate(async (el) => {
    const measure = Element.prototype.getBoundingClientRect;
    let count = 0;
    Element.prototype.getBoundingClientRect = function () {
      if (this.tagName === 'TR') count += 1;
      return measure.call(this);
    };
    try {
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -12 }));
      el.scrollTop -= 12;
      for (let frame = 0; frame < 10; frame += 1) await new Promise(requestAnimationFrame);
      return count;
    } finally {
      Element.prototype.getBoundingClientRect = measure;
    }
  });
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(150);
});

test('width change keeps the first visible row of a table in a quote', async ({ page }) => {
  const list = await openLargeTranscript(page);
  const id = await list.evaluate((el) => {
    const top = el.getBoundingClientRect().top + 20;
    return [...el.querySelectorAll<HTMLElement>('[data-msg-id^="message-large-assistant-"]')].find(
      (row) => row.getBoundingClientRect().top > top
    )!.dataset.msgId!;
  });
  const rows = Array.from(
    { length: 40 },
    (_, index) => `> | ${index} | Table detail ${index} that wraps in a narrow sidebar view |`
  );
  const text = ['> | Step | Detail |', '> | --- | --- |', ...rows].join('\n');
  await setPartText(page, id, `${id}-text-1`, text);
  const row = list.locator(`[data-msg-id="${id}"] tr`).nth(20);
  await waitForAnimationFrames(page, 20);
  const offset = (node: Element) =>
    node.getBoundingClientRect().top -
    node.closest('.interactive-list')!.getBoundingClientRect().top;
  // The row above is cut off, so this one is the first that is fully visible.
  for (let index = 0; index < 4; index += 1) {
    await page.mouse.wheel(0, Math.round((await row.evaluate(offset)) - 24));
    await waitForAnimationFrames(page, 10);
  }
  const initial = await row.evaluate(offset);
  const height = await row.evaluate((node) => node.closest('table')!.clientHeight);
  await page.setViewportSize({ width: 380, height: 720 });
  await waitForAnimationFrames(page, 20);
  expect(await row.evaluate((node) => node.closest('table')!.clientHeight)).toBeGreaterThan(
    height + 50
  );
  expect(Math.abs((await row.evaluate(offset)) - initial)).toBeLessThanOrEqual(1);
});
