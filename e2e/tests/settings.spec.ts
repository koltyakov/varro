import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  getE2EState,
  getVisibleMessageAnchor,
  sampleMessageTopAcrossFrames,
  selectConversationTurn,
} from './helpers';

test('thinking and reasoning stay out of slash suggestions but work when typed', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=plan-ready&expandedActivity=1');

  const thinkingBoxes = page.locator('.chat-thinking-box');
  await expect(thinkingBoxes).toBeVisible();

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  const menu = page.locator('.composer-completion-menu');
  await composer.fill('/');
  await expect(menu).toBeVisible();
  await expect(menu).not.toContainText(/\/(thinking|reasoning)\b/);

  await composer.fill('/thinking');
  await expect(menu).toBeHidden();
  await page.keyboard.press('Enter');

  await expect(thinkingBoxes).toHaveCount(0);

  await composer.fill('/reasoning');
  await expect(menu).toBeHidden();
  await page.keyboard.press('Enter');

  await expect(thinkingBoxes).toBeVisible();
});

test('thinking visibility preserves a detached virtualized anchor', async ({ page }) => {
  await page.goto(
    '/e2e/harness/index.html?scenario=heterogeneous-large-transcript&expandedActivity=1'
  );
  const list = page.locator('.interactive-list');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect
    .poll(() =>
      list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
    )
    .toBeLessThanOrEqual(1);
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop = element.scrollHeight * 0.5;
    element.dispatchEvent(new Event('scroll'));
  });
  // Capture the reading anchor after the newly mounted rows finish measuring.
  await expect
    .poll(() =>
      list.evaluate(async (element) => {
        const top = element.scrollTop;
        const height = element.scrollHeight;
        for (let frame = 0; frame < 4; frame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          if (element.scrollTop !== top || element.scrollHeight !== height) return false;
        }
        return true;
      })
    )
    .toBe(true);
  const anchor = await list.evaluate((element) => {
    const viewport = element.getBoundingClientRect();
    const candidates = Array.from(
      element.querySelectorAll<HTMLElement>(
        '[data-assistant-render-key] .rendered-markdown :is(p, li, pre, table, blockquote, h1, h2, h3, h4, h5, h6)'
      )
    ).filter((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return rect.top >= viewport.top + 8 && rect.bottom <= viewport.bottom - 8;
    });
    const selected = candidates.toSorted(
      (left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top
    )[0]!;
    const renderItem = selected.closest<HTMLElement>('[data-assistant-render-key]')!;
    const sameTag = Array.from(renderItem.querySelectorAll<HTMLElement>(selected.tagName));
    return {
      renderKey: renderItem.dataset.assistantRenderKey!,
      tag: selected.tagName.toLowerCase(),
      ordinal: sameTag.indexOf(selected),
      top: selected.getBoundingClientRect().top,
    };
  });
  const anchorElement = page
    .locator(`[data-assistant-render-key="${anchor.renderKey}"] ${anchor.tag}`)
    .nth(anchor.ordinal);
  const shell = page.locator('.chat-main-column-shell');
  for (const width of [900, 600, 1000, 700]) {
    await shell.evaluate((element, nextWidth) => {
      element.style.maxWidth = 'none';
      element.style.width = `${nextWidth}px`;
    }, width);
    // Each reflow must preserve the original anchor before the next resize starts.
    await expect
      .poll(() =>
        anchorElement.evaluate(async (element, top) => {
          let maxDrift = 0;
          for (let frame = 0; frame < 4; frame += 1) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            maxDrift = Math.max(maxDrift, Math.abs(element.getBoundingClientRect().top - top));
          }
          return maxDrift;
        }, anchor.top)
      )
      .toBeLessThan(1.5);
  }
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();

  for (const expectedThinkingCount of [0, 1]) {
    await composer.fill('/thinking');
    await page.keyboard.press('Enter');
    if (expectedThinkingCount === 0) {
      await expect(page.locator('.chat-thinking-box')).toHaveCount(0);
    } else {
      await expect.poll(() => page.locator('.chat-thinking-box').count()).toBeGreaterThan(0);
    }
    const samples = await anchorElement.evaluate(async (element) => {
      const values: number[] = [];
      for (let frame = 0; frame < 12; frame += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        values.push(element.getBoundingClientRect().top);
      }
      return values;
    });
    for (const top of samples) {
      expect(Math.abs(top - anchor.top)).toBeLessThan(1.5);
    }
  }
});

async function warmThinkingHistory(page: Page, thinkingLastAnswer = false) {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(
    '/e2e/harness/index.html?scenario=heterogeneous-large-transcript&expandedActivity=1&thinkingUnmountAnchor=1' +
      (thinkingLastAnswer ? '&thinkingLastAnswer=1' : '')
  );

  const list = page.locator('.interactive-list');
  // Warm exact heights above the destination. Unvisited virtual rows have provisional heights,
  // so hiding their reasoning alone cannot establish a large measured invalidation.
  for (const turn of [1, 11, 21, 31, 41, 51, 61, 71, 81, 91]) {
    await selectConversationTurn(page, turn);
    await expect(page.locator('.chat-thinking-box').first()).toBeVisible();
    await list.evaluate(async () => {
      for (let frame = 0; frame < 4; frame += 1) await new Promise(requestAnimationFrame);
    });
  }
}

const arrivalCases = [
  ...Array.from({ length: 7 }, (_, delay) => ({ delay, turn: 102, action: 'hold' as const })),
  ...Array.from({ length: 7 }, (_, delay) => ({ delay, turn: 120, action: 'last turn' as const })),
  { delay: 10, turn: 120, action: 'nearby jump' },
  { delay: 0, turn: 120, action: 'last answer' },
  { delay: 0, turn: 120, action: 'wheel up' },
  { delay: 0, turn: 102, action: 'wheel' },
  { delay: 0, turn: 102, action: 'jump' },
  { delay: 0, turn: 102, action: 'show again' },
] as const;
for (const { delay, action, turn } of arrivalCases) {
  test(`hiding thinking ${delay} frames after turn arrival: ${action}`, async ({ page }) => {
    await warmThinkingHistory(page, action === 'last answer');
    if (action === 'nearby jump') {
      await selectConversationTurn(page, 119);
      await expect(
        page.locator('[data-msg-id="message-heterogeneous-user-119"] .user-message-card')
      ).toBeAttached();
    }
    const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
    await composer.fill('/thinking');
    const wheel = action === 'wheel up' ? -90 : action === 'wheel' ? 90 : 0;
    // Arm before the click. Round trips through Playwright can outlast navigation settlement.
    const probe = await composer.evaluateHandle(
      (input, { frames, action: nextAction, destinationTurn, deltaY }) => {
        const list = document.querySelector<HTMLElement>('.interactive-list')!;
        const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const arrival = new Promise<void>((resolve) => {
          const select = (event: MouseEvent) => {
            if (
              !(event.target instanceof Element) ||
              !event.target.closest(`[aria-label^="Go to turn ${destinationTurn}:"]`)
            )
              return;
            document.removeEventListener('click', select, true);
            resolve();
          };
          document.addEventListener('click', select, true);
        });
        const sample = async () => {
          await arrival;
          const top = (card: Element) =>
            card.getBoundingClientRect().top - list.getBoundingClientRect().top;
          for (let i = 0; i < 32; i++) {
            const card = list.querySelector(
              `[data-msg-id="message-heterogeneous-user-${destinationTurn - 1}"] .user-message-card`
            );
            const arrived =
              card &&
              (destinationTurn === 120
                ? top(card) > 10 &&
                  top(card) < list.clientHeight &&
                  list.scrollHeight - list.scrollTop - list.clientHeight <= 1
                : Math.abs(top(card) - 8) <= 1);
            if (!arrived) {
              await frame();
              continue;
            }
            let marker = card;
            if (nextAction === 'last answer') {
              const response = list.querySelector(
                '[data-msg-id="message-heterogeneous-assistant-119-a"]'
              );
              const answer = response?.querySelector('h2');
              const thinking = response?.querySelector('.chat-thinking-box');
              if (
                !answer ||
                !thinking ||
                top(thinking) >= top(answer) ||
                top(answer) >= list.clientHeight
              )
                throw new Error('Expected visible Markdown below the final Thinking box');
              marker = answer;
            }
            const before = top(marker);
            const height = list.scrollHeight;
            const samples: Array<number | null> = [];
            const enter = () => {
              input.focus({ preventScroll: true });
              input.dispatchEvent(
                new KeyboardEvent('keydown', {
                  key: 'Enter',
                  code: 'Enter',
                  bubbles: true,
                  cancelable: true,
                })
              );
            };
            let removed = 0;
            for (let j = 0; j < frames + 16; j++) {
              if (j === frames) enter();
              await frame();
              samples.push(card.isConnected && marker.isConnected ? top(marker) : null);
              if (j !== frames) continue;
              removed = height - list.scrollHeight;
              if (deltaY) {
                // A synthetic wheel has no default scroll. Apply its native movement separately.
                list.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
                list.scrollTop += deltaY;
              } else if (nextAction === 'jump') {
                document
                  .querySelector<HTMLButtonElement>('[aria-label^="Go to turn 101:"]')!
                  .click();
              } else if (nextAction === 'show again') {
                input.focus({ preventScroll: true });
                input.textContent = '/thinking';
                input.dispatchEvent(
                  new InputEvent('input', {
                    bubbles: true,
                    inputType: 'insertText',
                    data: '/thinking',
                  })
                );
                enter();
              }
            }
            const destination = list.querySelector(
              '[data-msg-id="message-heterogeneous-user-100"] .user-message-card'
            );
            return {
              before,
              samples,
              removed,
              scroll: list.scrollTop,
              destination: destination && top(destination),
              preference: localStorage.getItem('varro.showThinking'),
            };
          }
          throw new Error(`Turn ${destinationTurn} never reached its destination`);
        };
        return { result: sample() };
      },
      { frames: delay, action, destinationTurn: turn, deltaY: wheel }
    );
    await selectConversationTurn(page, turn);
    const result = await probe.evaluate((p) => p.result);
    await probe.dispose();
    expect(result.removed, JSON.stringify(result)).toBeGreaterThan(2_000);
    expect(result.preference).toBe(action === 'show again' ? 'true' : 'false');
    if (action === 'jump') {
      expect(result.destination, JSON.stringify(result)).toBeCloseTo(8, 0);
      return;
    }
    expect(
      result.samples.every((y, i) => {
        const target = result.before - (i > delay ? wheel : 0);
        return y !== null && Math.abs(y - target) <= 1.5;
      }),
      JSON.stringify(result)
    ).toBe(true);
  });
}

test('thinking visibility keeps a distant user-card anchor mounted across large invalidation', async ({
  page,
}) => {
  await warmThinkingHistory(page);
  const list = page.locator('.interactive-list');
  const anchor = page.locator('[data-msg-id="message-heterogeneous-user-101"] .user-message-card');
  await selectConversationTurn(page, 102);
  await expect(anchor).toBeInViewport();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );

  const before = await anchor.evaluate((element) => {
    const transcript = element.closest<HTMLElement>('.interactive-list')!;
    return {
      top: element.getBoundingClientRect().top - transcript.getBoundingClientRect().top,
      scrollTop: transcript.scrollTop,
      scrollHeight: transcript.scrollHeight,
      mountedRows: transcript.querySelectorAll('[data-msg-id]').length,
    };
  });
  await anchor.evaluate((element) => {
    const transcript = element.closest<HTMLElement>('.interactive-list')!;
    const samples: Array<number | null> = [];
    const sample = () => {
      samples.push(
        element.isConnected
          ? element.getBoundingClientRect().top - transcript.getBoundingClientRect().top
          : null
      );
      document.documentElement.dataset.thinkingAnchorSamples = JSON.stringify(samples);
      if (samples.length < 16) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('/thinking');
  await page.keyboard.press('Enter');
  await expect.poll(() => page.locator('.chat-thinking-box').count()).toBe(0);
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(document.documentElement.dataset.thinkingAnchorSamples ?? '[]').length
      )
    )
    .toBe(16);

  const samplePayload = await page.evaluate(
    () => document.documentElement.dataset.thinkingAnchorSamples ?? '[]'
  );
  const samples: Array<number | null> = JSON.parse(samplePayload);
  const after = await list.evaluate((element) => ({
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    mountedRows: element.querySelectorAll('[data-msg-id]').length,
  }));
  expect(before.scrollHeight - after.scrollHeight).toBeGreaterThan(2_000);
  expect(before.mountedRows).toBeLessThan(50);
  expect(after.mountedRows).toBeLessThan(50);
  for (const top of samples) {
    expect(top, JSON.stringify({ before, after, samples })).not.toBeNull();
  }
  expect(
    Math.max(...samples.map((top) => Math.abs(top! - before.top))),
    JSON.stringify({ before, after, samples })
  ).toBeLessThan(6);
  expect(
    Math.abs(samples.at(-1)! - before.top),
    JSON.stringify({ before, after, samples })
  ).toBeLessThan(1.5);
});

test('Thinking invalidation keeps one painted anchor through every measurement frame', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(
    '/e2e/harness/index.html?scenario=heterogeneous-large-transcript&expandedActivity=1&tallThinkingAnchor=1'
  );
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await selectConversationTurn(page, 61);
  const list = page.locator('.interactive-list');
  const bounds = await list.boundingBox();
  await page.mouse.move(bounds!.x + bounds!.width - 20, bounds!.y + bounds!.height / 2);
  await page.mouse.wheel(0, 420);
  for (const width of [486, 360, 720, 486]) {
    await page.setViewportSize({ width, height: 900 });
    await list.evaluate(async () => {
      for (let frame = 0; frame < 24; frame += 1) await new Promise(requestAnimationFrame);
    });
  }
  const composer = page.getByRole('textbox', { name: 'Message composer' });
  for (let toggle = 0; toggle < 2; toggle += 1) {
    await composer.fill('/thinking');
    const anchor = await list.evaluate((element) => {
      const viewport = element.getBoundingClientRect();
      const candidates = [
        ...element.querySelectorAll<HTMLElement>(
          '[data-assistant-render-key] :is(p,li,pre,table), .user-message-card'
        ),
      ]
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          return (
            !node.closest('.chat-thinking-box') &&
            rect.top >= viewport.top + 8 &&
            rect.bottom <= viewport.bottom - 8 &&
            rect.height > 8
          );
        })
        .toSorted((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      const node = candidates[0]!;
      const row = node.closest<HTMLElement>('[data-msg-id]')!;
      const item = node.closest<HTMLElement>('[data-assistant-render-key]');
      return {
        messageId: row.dataset.msgId!,
        renderKey: item?.dataset.assistantRenderKey,
        tag: node.tagName,
        ordinal: item ? [...item.querySelectorAll(node.tagName)].indexOf(node) : 0,
        top: node.getBoundingClientRect().top,
      };
    });
    const node = anchor.renderKey
      ? page
          .locator(`[data-assistant-render-key="${anchor.renderKey}"] ${anchor.tag}`)
          .nth(anchor.ordinal)
      : page.locator(`[data-msg-id="${anchor.messageId}"] .user-message-card`);
    const sampling = node.evaluate(async (element, top) => {
      const frames = [];
      for (let frame = 0; frame < 48; frame += 1) {
        await new Promise(requestAnimationFrame);
        frames.push(element.isConnected ? element.getBoundingClientRect().top - top : null);
      }
      return frames;
    }, anchor.top);
    await page.keyboard.press('Enter');
    const frames = await sampling;
    expect(frames).not.toContain(null);
    expect(
      Math.max(...frames.map((delta) => Math.abs(delta!))),
      JSON.stringify({ anchor, frames })
    ).toBeLessThan(1.5);
  }
});

test('chat font changes preserve main typography proportions and a detached anchor', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=heterogeneous-large-transcript');
  const list = page.locator('.interactive-list');
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop = element.scrollHeight * 0.5;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  const anchor = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    // Match the reflow owner's fully painted anchor, not a clipped paragraph in the
    // first intersecting row whose wrapping can change above the actual destination.
    const blocks = [
      ...element.querySelectorAll<HTMLElement>(
        '[data-assistant-render-key] :is(p, li, pre, table, h1, h2, h3, h4, h5, h6)'
      ),
      ...element.querySelectorAll<HTMLElement>('.user-message-card'),
    ];
    const block = blocks
      .map((candidate) => ({ candidate, rect: candidate.getBoundingClientRect() }))
      .filter(
        ({ rect }) =>
          rect.top >= bounds.top + 8 && rect.bottom <= bounds.bottom - 8 && rect.height > 8
      )
      .toSorted((left, right) => left.rect.top - right.rect.top)[0]?.candidate;
    const row = block?.closest<HTMLElement>('[data-msg-id]');
    if (!block || !row?.dataset.msgId)
      throw new Error('Fully visible reflow anchor is not mounted');

    return {
      messageId: row.dataset.msgId,
      text: block.innerText,
      selector: block.classList.contains('user-message-card')
        ? '.user-message-card'
        : `.rendered-markdown ${block.tagName}`,
      top: block.getBoundingClientRect().top - bounds.top,
    };
  });
  const session = page.locator('.interactive-session');
  await session.evaluate((element) => {
    const probe = document.createElement('div');
    probe.dataset.typographyProbe = 'true';
    probe.style.position = 'fixed';
    probe.style.visibility = 'hidden';
    probe.innerHTML =
      '<div class="chat-tool-invocation-part"><button class="tool-invocation-header">Tool</button></div>';
    element.append(probe);
  });
  const markdown = page.locator('.rendered-markdown').first();
  const toolHeader = page.locator('[data-typography-probe] .tool-invocation-header');
  await expect(markdown).toBeAttached();
  await expect(toolHeader).toBeAttached();
  const isLinux = await page.evaluate(() => /Linux/.test(navigator.userAgent));

  const before = await page.evaluate(() => {
    const sessionStyle = getComputedStyle(document.querySelector('.interactive-session')!);
    const markdownStyle = getComputedStyle(document.querySelector('.rendered-markdown')!);
    const toolStyle = getComputedStyle(
      document.querySelector('[data-typography-probe] .tool-invocation-header')!
    );
    return {
      sessionFontSize: sessionStyle.fontSize,
      markdownFontSize: markdownStyle.fontSize,
      markdownLineHeight: markdownStyle.lineHeight,
      toolFontSize: toolStyle.fontSize,
      toolLineHeight: toolStyle.lineHeight,
    };
  });
  expect(before).toEqual({
    sessionFontSize: '13px',
    markdownFontSize: isLinux ? '13px' : '13.5px',
    markdownLineHeight: isLinux ? '21.45px' : '22.275px',
    toolFontSize: '12.5px',
    toolLineHeight: '15px',
  });

  const samples = await list.evaluate(async (element, target) => {
    // SAFETY: The E2E harness owns this protocol-shaped bootstrap snapshot.
    const initial = (
      window as Window & {
        __initialWebviewState?: {
          desktopSessionPaneSide?: 'left' | 'right';
          defaultPermissionMode?: 'default' | 'auto' | 'full';
          chatEditorFontSize?: number;
        };
      }
    ).__initialWebviewState;
    const readTop = () => {
      const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
        (candidate) => candidate.dataset.msgId === target.messageId
      );
      const block = [...(row?.querySelectorAll<HTMLElement>(target.selector) ?? [])].find(
        (candidate) => candidate.innerText === target.text
      );
      return block?.isConnected
        ? block.getBoundingClientRect().top - element.getBoundingClientRect().top
        : null;
    };
    const result: Array<number | null> = [];
    result.push(readTop());
    window.postMessage(
      {
        type: 'config/update',
        payload: {
          desktopSessionPaneSide: initial?.desktopSessionPaneSide ?? 'left',
          defaultPermissionMode: initial?.defaultPermissionMode ?? 'default',
          chatFontSize: 17,
          chatEditorFontSize: initial?.chatEditorFontSize ?? 12,
          chatFontFamily: 'monospace',
        },
      },
      '*'
    );
    for (let frame = 0; frame < 16; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      result.push(readTop());
    }
    return result;
  }, anchor);
  await expect(session).toHaveCSS('font-size', '17px');
  await expect(session).toHaveCSS('font-family', 'monospace');
  await expect(markdown).toHaveCSS('font-size', isLinux ? '17px' : '17.5px');
  await expect(markdown).toHaveCSS('line-height', isLinux ? '28.05px' : '28.875px');
  await expect(toolHeader).toHaveCSS('font-size', '12.5px');
  await expect(toolHeader).toHaveCSS('line-height', '15px');
  for (const top of samples) {
    expect(top).not.toBeNull();
    expect(Math.abs(top! - anchor.top), JSON.stringify({ anchor, samples })).toBeLessThan(1.5);
  }
});

test('hiding thinking during width reflow preserves visible markdown in the same assistant row', async ({
  page,
}) => {
  await page.goto(
    '/e2e/harness/index.html?scenario=heterogeneous-large-transcript&expandedActivity=1&tallThinkingAnchor=1'
  );
  const list = page.locator('.interactive-list');
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop = element.scrollHeight * 0.5;
    element.dispatchEvent(new Event('scroll'));
  });
  const row = page.locator('[data-msg-id="message-heterogeneous-assistant-60-a"]');
  await expect(row).toBeAttached();
  await row.evaluate((element) => {
    const transcript = element.closest<HTMLElement>('.interactive-list')!;
    transcript.scrollTop +=
      element.getBoundingClientRect().top - transcript.getBoundingClientRect().top + 100;
    transcript.dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  const anchor = row.locator('[data-assistant-render-key] .rendered-markdown li').nth(40);
  await expect(anchor).toBeAttached();
  await anchor.evaluate((element) => {
    const transcript = element.closest<HTMLElement>('.interactive-list')!;
    transcript.scrollTop +=
      element.getBoundingClientRect().top - transcript.getBoundingClientRect().top - 16;
    transcript.dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );

  await expect(anchor).toBeVisible();
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('/thinking');
  const widths = await page.locator('.chat-main-column-shell').evaluate(async (element) => {
    const before = element.getBoundingClientRect().width;
    element.style.maxWidth = 'none';
    element.style.width = `${before - 56}px`;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return { before, after: element.getBoundingClientRect().width };
  });
  expect(widths.before - widths.after).toBeGreaterThan(40);
  const before = await anchor.evaluate((element) => element.getBoundingClientRect().top);
  await page.keyboard.press('Enter');
  await expect(row.locator('.chat-thinking-box')).toHaveCount(0);

  const samples = await anchor.evaluate(async (element) => {
    const values: number[] = [];
    for (let frame = 0; frame < 12; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      values.push(element.getBoundingClientRect().top);
    }
    return values;
  });
  for (const top of samples) {
    expect(Math.abs(top - before), JSON.stringify({ before, samples })).toBeLessThan(1.5);
  }
});

test('hiding an expanded offscreen activity group preserves the bottom viewport', async ({
  page,
}) => {
  await page.goto(
    '/e2e/harness/index.html?scenario=thinking-expanded-virtualized-anchor&expandedActivity=1'
  );
  const list = page.locator('.interactive-list');
  const summary = page.locator('.assistant-activity-summary', { hasText: '9 thoughts' });
  for (let step = 0; step <= 20 && (await summary.count()) === 0; step += 1) {
    await list.evaluate((element, ratio) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop = (element.scrollHeight - element.clientHeight) * ratio;
      element.dispatchEvent(new Event('scroll'));
    }, step / 20);
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    );
  }
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  await summary.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await expect.poll(() => page.locator('.chat-thinking-box').count()).toBe(9);
  await list.evaluate(async (element) => {
    const target = element.scrollHeight - element.clientHeight - 120;
    while (element.scrollTop < target - 1) {
      const movement = Math.min(100, target - element.scrollTop);
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: movement, bubbles: true }));
      element.scrollTop += movement;
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );

  const anchor = await getVisibleMessageAnchor(list);
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('/thinking');
  await page.keyboard.press('Enter');
  await expect(page.locator('.chat-thinking-box')).toHaveCount(0);

  const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 12);
  for (const top of samples) {
    expect(top).not.toBeNull();
    expect(Math.abs(top! - anchor.top), JSON.stringify({ anchor, samples })).toBeLessThan(1.5);
  }
});

test('hiding thinking after a real expansion preserves a mid-transcript anchor', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=thinking-expanded-virtualized-anchor');
  const list = page.locator('.interactive-list');
  const summary = page.locator('.assistant-activity-summary', { hasText: '9 thoughts' });
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
  await summary.click();
  await expect.poll(() => page.locator('.chat-thinking-box').count()).toBe(9);
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: 920, bubbles: true }));
    element.scrollTop = 920;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  const anchor = await getVisibleMessageAnchor(list);
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();

  await composer.fill('/thinking');
  await page.keyboard.press('Enter');
  await expect(page.locator('.chat-thinking-box')).toHaveCount(0);

  const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 12);
  for (const top of samples) {
    expect(top).not.toBeNull();
    expect(Math.abs(top! - anchor.top), JSON.stringify({ anchor, samples })).toBeLessThan(1.5);
  }
});

test('thinking preference persists across reload', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=plan-ready&expandedActivity=1');

  await expect(page.locator('.chat-thinking-box')).toBeVisible();

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.click();
  await composer.fill('/thinking');
  await page.keyboard.press('Enter');

  await expect(page.locator('.chat-thinking-box')).toHaveCount(0);

  await expect
    .poll(() =>
      getE2EState(page, () => ({
        showThinking: localStorage.getItem('varro.showThinking'),
      }))
    )
    .toEqual({ showThinking: 'false' });

  await page.reload();

  await expect(page.locator('.chat-thinking-box')).toHaveCount(0);

  await composer.click();
  await composer.fill('/thinking');
  await page.keyboard.press('Enter');

  await expect(page.locator('.chat-thinking-box')).toBeVisible();
});

test('sticky prompt ignores a legacy disabled preference', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('varro.showStickyUserPrompt', 'false');
  });
  await page.goto('/e2e/harness/index.html?scenario=sticky-preview');

  const list = page.locator('.interactive-list');
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight / 2;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(page.locator('.latest-user-message-sticky')).toBeVisible();
});
