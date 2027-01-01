import { expect, test } from '@playwright/test';
import { waitForAnimationFrames } from './helpers';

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

    await page.setViewportSize({ width: 360, height: 720 });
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
