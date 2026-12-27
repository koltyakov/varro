/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: This regression test accesses only the controlled E2E harness and mounted DOM. */
import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { MessageEntry, Part } from '../../src/webview/types';

// Regression contract for AI agents: preserve the busy turn, explicit live completion events,
// one visible reasoning preview plus queued siblings, instant removal, and every-frame
// same-anchor checks. Active rows leave without animation; these cases exercise the production
// lifecycle without bypassing retention or widening drift tolerance.
const exitCases: Array<{
  name: string;
  count: number;
  gap: number;
  early: boolean;
  stagger: boolean;
  virtual?: boolean;
  detached?: boolean;
  detachDuring?: boolean;
  keyDuring?: boolean;
}> = [
  { name: 'three simultaneous', count: 3, gap: 9, early: false, stagger: false },
  { name: 'three amplified', count: 3, gap: 27, early: false, stagger: false },
  { name: 'virtual three', count: 3, gap: 9, early: false, stagger: false, virtual: true },
  { name: 'virtual eight', count: 8, gap: 9, early: false, stagger: false, virtual: true },
  { name: 'detached before exit', count: 3, gap: 9, early: false, stagger: false, detached: true },
  { name: 'wheel during exit', count: 3, gap: 9, early: false, stagger: false, detachDuring: true },
  {
    name: 'downward key during exit',
    count: 3,
    gap: 9,
    early: false,
    stagger: false,
    keyDuring: true,
  },
  { name: 'one', count: 1, gap: 9, early: false, stagger: false },
  { name: 'two', count: 2, gap: 9, early: false, stagger: false },
  { name: 'eight queued', count: 8, gap: 9, early: false, stagger: false },
  { name: 'three retained', count: 3, gap: 9, early: true, stagger: false },
  { name: 'middle then first then last', count: 3, gap: 9, early: false, stagger: true },
];
for (const scenario of exitCases) {
  const { gap, count, early, stagger } = scenario;
  test(`busy reasoning exits preserve the transcript: ${scenario.name}`, async ({ page }) => {
    await page.setViewportSize({ width: 504, height: 800 });
    const sessionId = scenario.virtual
      ? 'session-tool-cards-large-transcript'
      : 'session-tool-cards';
    const targetMessageId = scenario.virtual
      ? 'message-tool-cards-assistant-69'
      : 'message-tool-cards-assistant';
    await page.goto(
      scenario.virtual
        ? `/e2e/harness/index.html?scenario=tool-cards-large-transcript&activeTray=1&activeTrayReasoning=1&activeTrayIndex=69&activeTrayCount=${count}`
        : `/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayReasoning=1&activeTrayPrefix=1&activeTrayCount=${count}`
    );
    if (scenario.virtual) {
      await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
      expect(await page.locator('[data-msg-id]').count()).toBeLessThan(80);
    }
    if (gap !== 9) {
      // Artificial stress changes only fixture spacing, amplifying the same geometry loss.
      await page.addStyleTag({
        content: `.assistant-message-flow { --assistant-bordered-block-gap: ${gap}px; }`,
      });
    }
    const items = page.locator('.assistant-active-activity-item');
    await expect(items).toHaveCount(1);
    await items.last().evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    // Establish the already-visible branch; do not remove minimum retention in production.
    if (!early) await page.waitForTimeout(2_100);
    // Tray entrance completion can precede the final bottom-follow easing frames.
    // Settle before capturing the exit anchor, while the early case still retains its previews.
    await expect
      .poll(() =>
        page
          .locator('.interactive-list')
          .evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop)
      )
      .toBeLessThanOrEqual(1);
    const geometry = await page.locator('.interactive-list').evaluate((list) => {
      const viewport = list.querySelector<HTMLElement>('.assistant-active-activity-items')!;
      return {
        bottomDistance: list.scrollHeight - list.clientHeight - list.scrollTop,
        clipped: viewport.scrollHeight - viewport.clientHeight,
      };
    });
    expect(geometry.bottomDistance).toBeLessThanOrEqual(2);
    expect(geometry.clipped).toBeLessThanOrEqual(1);
    if (scenario.detached) {
      const bounds = await page.locator('.interactive-list').boundingBox();
      if (!bounds) throw new Error('Transcript viewport is missing');
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 100);
      await page.mouse.wheel(0, -180);
      await expect
        .poll(() =>
          page
            .locator('.interactive-list')
            .evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
        )
        .toBeGreaterThan(100);
      await page.waitForTimeout(150);
    }
    const sampling = page
      .locator('.interactive-list')
      .evaluate(
        async (list, options) => {
          const containerTop = list.getBoundingClientRect().top;
          const ownerRow = list.querySelector<HTMLElement>(
            `[data-msg-id="${CSS.escape(options.targetMessageId)}"]`
          );
          const summary = ownerRow?.querySelector<HTMLElement>('.assistant-activity-summary');
          if (!summary) throw new Error('Active tray summary is missing');
          const messageId = summary.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId;
          if (!messageId) throw new Error('Summary message identity is missing');
          if (ownerRow?.querySelectorAll('.assistant-activity-summary').length !== 1)
            throw new Error('This fixture requires exactly one logical activity group');
          const before = summary.getBoundingClientRect().top - containerTop;
          const samples: Array<{
            top: number | null;
            expectedTop: number | null;
            active: number;
            thinking: boolean;
            scrollTop: number;
            scrollHeight: number;
            append: number;
            exit: number;
          }> = [];
          const harness = (
            window as typeof window & {
              __varroE2E: {
                getSessionMessages: (id: string) => MessageEntry[];
                updateMessagePart: (part: Part) => void;
              };
            }
          ).__varroE2E;
          const running = harness
            .getSessionMessages(options.sessionId)
            .flatMap((message) => message.parts)
            .filter(
              (part): part is Extract<Part, { type: 'reasoning' }> =>
                part.type === 'reasoning' && part.time.end === undefined
            );
          if (running.length !== options.count)
            throw new Error('Expected running reasoning is missing');
          // Start sampling in the same browser evaluation that delivers the production events.
          // Updating mock persistence alone waits for polling and can sample before the bug occurs.
          const completionOrder = options.stagger
            ? [running[1]!, running[0]!, running[2]!]
            : running;
          const pendingCompletions = completionOrder.map((part, index) => ({
            part,
            at: options.stagger ? index * 180 : 0,
          }));
          const complete = (part: Extract<Part, { type: 'reasoning' }>) => {
            const completed: Part = {
              ...part,
              time: { ...part.time, end: Date.now() },
            };
            harness.updateMessagePart(completed);
            window.postMessage(
              {
                type: 'server/event',
                payload: { type: 'message.part.updated', properties: { part: completed } },
              },
              '*'
            );
          };
          const start = performance.now();
          // Hydrated queued siblings get their own minimum preview after a slot is freed.
          const sampleDuration = options.count > 3 ? 12_000 : 4_500;
          while (performance.now() - start < sampleDuration) {
            while (pendingCompletions[0] && pendingCompletions[0].at <= performance.now() - start) {
              complete(pendingCompletions.shift()!.part);
            }
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            const current = list.querySelector<HTMLElement>(
              `[data-msg-id="${CSS.escape(messageId)}"] .assistant-activity-summary`
            );
            samples.push({
              top: current ? current.getBoundingClientRect().top - containerTop : null,
              expectedTop:
                list.dataset.exitTestAnchor === 'moving'
                  ? null
                  : list.dataset.exitTestAnchor
                    ? Number(list.dataset.exitTestAnchor)
                    : before,
              active: list.querySelectorAll('.assistant-active-activity-item').length,
              thinking: !!list.querySelector(
                '.interactive-loading-row:not(.is-reserved):not(.trailing-assistant-summary-row)'
              ),
              scrollTop: list.scrollTop,
              scrollHeight: list.scrollHeight,
              append:
                list.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect()
                  .height ?? 0,
              exit:
                list.querySelector('.activity-exit-bottom-reserve')?.getBoundingClientRect()
                  .height ?? 0,
            });
          }
          return { before, messageId, samples };
        },
        { count, stagger, sessionId, targetMessageId }
      )
      .then(async (result) => {
        await test.info().attach('frame-geometry', {
          body: JSON.stringify(result, null, 2),
          contentType: 'application/json',
        });
        return result;
      });
    if (scenario.detachDuring || scenario.keyDuring) {
      // The row leaves at once, so the gesture lands while its reserve still holds the viewport.
      await page.waitForFunction(
        () =>
          !document.querySelector('.assistant-active-activity-item') &&
          (document.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect()
            .height ?? 0) > 0
      );
      const list = page.locator('.interactive-list');
      await list.evaluate((element) => {
        element.dataset.exitTestAnchor = 'moving';
      });
      const bounds = await list.boundingBox();
      if (!bounds) throw new Error('Transcript viewport is missing');
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 100);
      if (scenario.keyDuring) {
        const beforeKey = await list.evaluate((element) => element.scrollTop);
        await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + 100);
        await list.evaluate((element, messageId) => {
          // Observe the key's destination after the application handler, before an exit frame
          // can clamp it. Waiting for the animation to settle would hide an early reversal.
          document.addEventListener(
            'keydown',
            () => {
              const summary = element.querySelector(
                `[data-msg-id="${messageId}"] .assistant-activity-summary`
              )!;
              element.dataset.exitTestAnchor = String(
                summary.getBoundingClientRect().top - element.getBoundingClientRect().top
              );
            },
            { once: true }
          );
        }, targetMessageId);
        await page.keyboard.press('ArrowDown');
        // The viewport already rests on the real bottom, so the key has nowhere further to go.
        await page.waitForTimeout(200);
        expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThanOrEqual(
          beforeKey - 1
        );
      } else await page.mouse.wheel(0, -180);
      const distance = () =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
      if (!scenario.keyDuring) await expect.poll(distance).toBeGreaterThan(100);
      await page.waitForTimeout(100);
      // The new anchor is established by genuine native movement. Later animation/timer cleanup
      // must preserve this destination, not restore the pre-gesture bottom target.
      if (!scenario.keyDuring)
        await list.evaluate((element, messageId) => {
          const summary = element.querySelector(
            `[data-msg-id="${messageId}"] .assistant-activity-summary`
          )!;
          element.dataset.exitTestAnchor = String(
            summary.getBoundingClientRect().top - element.getBoundingClientRect().top
          );
        }, targetMessageId);
    }
    const result = await sampling;
    if (scenario.detachDuring || scenario.keyDuring) {
      if (scenario.detachDuring)
        expect(
          result.samples.filter(
            (sample) => sample.expectedTop !== null && sample.expectedTop !== result.before
          ).length
        ).toBeGreaterThan(10);
      expect(result.samples.at(-1)?.exit).toBe(0);
      if (scenario.detachDuring) expect(result.samples.at(-1)?.append).toBe(0);
      else expect(result.samples.at(-1)?.append).toBeGreaterThan(0);
    }
    expect(result.samples.every((sample) => sample.active <= 1)).toBe(true);
    expect(result.samples.at(-1)?.active).toBe(0);
    expect(result.samples.at(-1)?.thinking).toBe(true);
    expect(result.samples.at(-1)?.exit).toBe(0);
    if (scenario.detached) {
      expect(result.samples.every((sample) => sample.append === 0 && sample.exit === 0)).toBe(true);
      expect(result.samples.at(-1)?.scrollTop).toBeCloseTo(result.samples[0]!.scrollTop, 0);
    } else if (!scenario.detachDuring) expect(result.samples.at(-1)?.append).toBeGreaterThan(0);
    const maxDrift = Math.max(
      ...result.samples.map((sample) =>
        sample.expectedTop === null
          ? 0
          : sample.top === null
            ? Infinity
            : Math.abs(sample.top - sample.expectedTop)
      )
    );
    expect(
      maxDrift,
      'The same logical summary must remain fixed through exit and Thinking handoff'
    ).toBeLessThanOrEqual(1);
    if (scenario.name === 'three simultaneous') {
      const list = page.locator('.interactive-list');
      // Thinking fills part of the departed tray, so the reserve must not overshoot the bottom.
      await expect
        .poll(() =>
          list.evaluate(
            (element) => element.scrollHeight - element.clientHeight - element.scrollTop
          )
        )
        .toBeLessThanOrEqual(1);
      const appendReserve = page.locator('.append-scroll-bottom-reserve');
      const originalReserve = await appendReserve.evaluate(
        (element) => element.getBoundingClientRect().height
      );
      const replacementBudget =
        originalReserve +
        (await page
          .locator('.interactive-loading-row')
          .evaluate((element) => element.getBoundingClientRect().height));
      const continuation = await list.evaluate(
        async (element, { sessionID, messageID }) => {
          const appendText = (text: string) => {
            const part: Part = {
              id: 'activity-replacement-text',
              sessionID,
              messageID,
              type: 'text',
              text,
            };
            const harness = (
              window as typeof window & { __varroE2E: { updateMessagePart: (part: Part) => void } }
            ).__varroE2E;
            harness.updateMessagePart(part);
            window.postMessage(
              {
                type: 'server/event',
                payload: { type: 'message.part.updated', properties: { part } },
              },
              '*'
            );
          };
          // A fixed frame count can land on either side of Thinking's 600 ms delay.
          // Start with the text event and sample through the return and bottom follow.
          const samples = [];
          let returnFrame = -1;
          let settledFrames = 0;
          const started = performance.now();
          appendText('A short continuation.');
          for (let frame = 0; performance.now() - started < 10_000; frame += 1) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            const row = element.querySelector<HTMLElement>(`[data-msg-id="${messageID}"]`)!;
            const summary = row.querySelector<HTMLElement>('.assistant-activity-summary')!;
            const loading = element.querySelector<HTMLElement>(
              '.interactive-loading-row:not(.trailing-assistant-summary-row)'
            );
            const sample = {
              frame,
              elapsedMs: performance.now() - started,
              top: summary.getBoundingClientRect().top - element.getBoundingClientRect().top,
              scrollTop: element.scrollTop,
              scrollHeight: element.scrollHeight,
              viewport: element.clientHeight,
              rowHeight: row.getBoundingClientRect().height,
              loadingHeight: loading?.getBoundingClientRect().height ?? 0,
              loadingReserved: loading?.classList.contains('is-reserved'),
              append:
                element.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect()
                  .height ?? 0,
              text:
                row.querySelector('[data-assistant-render-key="part:activity-replacement-text"]')
                  ?.textContent ?? '',
            };
            samples.push(sample);
            if (sample.text && sample.loadingReserved === false && sample.loadingHeight > 0) {
              if (returnFrame < 0) returnFrame = frame;
              const distance = sample.scrollHeight - sample.viewport - sample.scrollTop;
              settledFrames = Math.abs(distance) <= 1 ? settledFrames + 1 : 0;
            } else {
              settledFrames = 0;
            }
            if (settledFrames === 3) {
              appendText(
                Array.from({ length: 24 }, (_, i) => `Replacement paragraph ${i + 1}.`).join('\n\n')
              );
              break;
            }
          }
          return { samples, returnFrame, settledFrames };
        },
        { sessionID: sessionId, messageID: targetMessageId }
      );
      const continuationGeometryPath = test.info().outputPath('continuation-geometry.json');
      await writeFile(
        continuationGeometryPath,
        JSON.stringify(
          {
            before: result.before,
            originalReserve,
            replacementBudget,
            ...continuation,
          },
          null,
          2
        )
      );
      await test.info().attach('continuation-geometry', {
        path: continuationGeometryPath,
        contentType: 'application/json',
      });
      expect(
        continuation.returnFrame,
        'Thinking must return after the short continuation'
      ).toBeGreaterThan(0);
      const handoff = continuation.samples.slice(0, continuation.returnFrame);
      const lastHidden = handoff.at(-1)!;
      const follow = continuation.samples.slice(continuation.returnFrame);
      const returned = follow[0]!;
      expect(lastHidden.text).toContain('A short continuation.');
      expect(lastHidden.loadingReserved).toBe(true);
      expect(lastHidden.loadingHeight).toBe(0);
      expect(returned.elapsedMs).toBeGreaterThanOrEqual(599);
      // The hidden Thinking slot can transfer into the spacer without growing the total reserve.
      expect(
        Math.max(
          ...continuation.samples.map(
            (sample) => sample.append + (sample.loadingReserved ? sample.loadingHeight : 0)
          )
        )
      ).toBeLessThanOrEqual(replacementBudget + 1);
      expect(lastHidden.append).toBeLessThanOrEqual(originalReserve);
      expect(
        Math.abs(lastHidden.scrollHeight - lastHidden.viewport - lastHidden.scrollTop)
      ).toBeLessThanOrEqual(1);
      expect(
        Math.max(...handoff.map((sample) => Math.abs(sample.top - result.before)))
      ).toBeLessThanOrEqual(1);

      // Only the portion of the returning row that exceeds the remaining spacer adds height.
      const travel = Math.max(0, returned.loadingHeight - lastHidden.append);
      let previous = lastHidden;
      for (const sample of follow) {
        const scrolled = sample.scrollTop - lastHidden.scrollTop;
        expect(sample.scrollTop).toBeGreaterThanOrEqual(previous.scrollTop);
        expect(scrolled).toBeLessThanOrEqual(travel + 1);
        expect(Math.abs(result.before - sample.top - scrolled)).toBeLessThanOrEqual(1);
        previous = sample;
      }
      expect(continuation.settledFrames, 'Bottom follow must settle after Thinking returns').toBe(
        3
      );
      expect(Math.abs(previous.scrollTop - lastHidden.scrollTop - travel)).toBeLessThanOrEqual(1);
      expect(Math.abs(result.before - previous.top - travel)).toBeLessThanOrEqual(1);

      await expect(list).toContainText('Replacement paragraph 24.');
      await expect(appendReserve).toHaveCount(0);
      await expect
        .poll(() =>
          list.evaluate(
            (element) => element.scrollHeight - element.clientHeight - element.scrollTop
          )
        )
        .toBeLessThanOrEqual(2);
      expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(
        previous.scrollTop
      );
    }
  });
}

test('summary anchoring does not accumulate reserve for already-reachable layout growth', async ({
  page,
}) => {
  await page.setViewportSize({ width: 495, height: 1269 });
  await page.goto(
    '/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayReasoning=1&activeTrayPrefix=1&activeTrayCompletedPrefix=1&activeTrayCount=3'
  );
  await expect(page.locator('.assistant-active-activity-item')).toHaveCount(1);
  await page.waitForTimeout(2100);
  await page.evaluate(() => {
    const harness = (
      window as typeof window & {
        __varroE2E: {
          getSessionMessages: (id: string) => MessageEntry[];
          updateMessagePart: (part: Part) => void;
        };
      }
    ).__varroE2E;
    const running = harness
      .getSessionMessages('session-tool-cards')
      .flatMap((message) => message.parts)
      .filter(
        (part): part is Extract<Part, { type: 'reasoning' }> =>
          part.type === 'reasoning' && part.time.end === undefined
      );
    if (running.length !== 3) throw new Error('Expected three running reasoning parts');
    for (const part of running) {
      const completed: Part = { ...part, time: { ...part.time, end: Date.now() } };
      harness.updateMessagePart(completed);
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part: completed } },
        },
        '*'
      );
    }
  });
  await expect(page.locator('.assistant-active-activity-item')).toHaveCount(0);
  await expect(page.locator('.activity-exit-bottom-reserve')).toHaveCount(0);
  await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(1);
  const result = await page.locator('.interactive-list').evaluate(async (container) => {
    const summary = container.querySelector<HTMLElement>('.assistant-activity-summary');
    if (!summary) throw new Error('Surviving summary missing');
    const reserve = () =>
      container.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect().height ?? 0;
    const top = () => summary.getBoundingClientRect().top - container.getBoundingClientRect().top;
    const before = { reserve: reserve(), top: top(), viewport: container.clientHeight };
    const samples = [];
    // Synthetic geometry-only changes model late layout corrections above the retained
    // summary. They add real flow height, so its new scroll target is already reachable.
    for (let step = 1; step <= 20; step++) {
      summary.style.marginTop = `${step * 80}px`;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      samples.push({ reserve: reserve(), top: top() });
    }
    return { before, samples };
  });
  await test.info().attach('reachable-summary-growth', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  });
  expect(
    Math.max(...result.samples.map((sample) => sample.reserve)),
    'Real content growth must not be counted again as empty space'
  ).toBeLessThanOrEqual(result.before.reserve + 2);
  for (const sample of result.samples)
    expect(Math.abs(sample.top - result.before.top)).toBeLessThanOrEqual(2);
});

test('activity exit tolerates persistent summary drift without observer feedback', async ({
  page,
}) => {
  await page.setViewportSize({ width: 495, height: 1269 });
  await page.goto(
    '/e2e/harness/index.html?scenario=tool-cards&activeTray=1&activeTrayReasoning=1&activeTrayPrefix=1&activeTrayCompletedPrefix=1&activeTrayCount=3'
  );
  const items = page.locator('.assistant-active-activity-item');
  await expect(items).toHaveCount(1);
  await items.last().evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  await page.waitForTimeout(2_100);

  const list = page.locator('.interactive-list');
  const result = await list.evaluate(async (container) => {
    const summary = container.querySelector<HTMLElement>('.assistant-activity-summary');
    const tray = container.querySelector('.assistant-active-activity-tray');
    if (!summary || !tray) throw new Error('Active summary and tray are required');
    const messageId = summary.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId;
    if (!messageId) throw new Error('Summary identity is missing');
    const summarySelector = `[data-msg-id="${CSS.escape(messageId)}"] .assistant-activity-summary`;
    const top = () =>
      container.querySelector(summarySelector)!.getBoundingClientRect().top -
      container.getBoundingClientRect().top;
    const before = {
      top: top(),
      scrollTop: container.scrollTop,
      bottomDistance: container.scrollHeight - container.clientHeight - container.scrollTop,
      // The prefix summary survives, but the tray and its preceding flow gap disappear.
      reserveBudget:
        tray.getBoundingClientRect().height +
        (Number.parseFloat(getComputedStyle(tray.parentElement!).rowGap) || 0) +
        2,
    };
    const samples: Array<{
      top: number;
      scrollTop: number;
      active: number;
      append: number;
      exit: number;
    }> = [];
    let guardTrips = 0;
    let maxDeliveries = 0;
    let injectedDrift: number | null = null;
    let timerFired = false;
    const NativeMutationObserver = window.MutationObserver;
    // Keep native delivery semantics. Only a runaway reserve-only microtask chain is cut off,
    // and the test explicitly fails if that safety guard was needed to let frames/timers run.
    window.MutationObserver = class extends NativeMutationObserver {
      constructor(callback: MutationCallback) {
        let deliveries = 0;
        let resetPending = false;
        super((records, observer) => {
          if (
            records.length > 0 &&
            records.every(
              (record) =>
                record.type === 'attributes' &&
                record.attributeName === 'style' &&
                record.target instanceof HTMLElement &&
                record.target.classList.contains('append-scroll-bottom-reserve')
            )
          ) {
            if (!resetPending) {
              resetPending = true;
              setTimeout(() => {
                deliveries = 0;
                resetPending = false;
              }, 0);
            }
            maxDeliveries = Math.max(maxDeliveries, ++deliveries);
            if (deliveries > 100) {
              guardTrips += 1;
              observer.disconnect();
              return;
            }
          }
          callback(records, observer);
        });
      }
    };
    // Exit ownership captures the summary before is-exiting is published. A real CSS offset
    // then leaves a positive 1px delta while that owner still holds its fixed scroll target.
    const driftObserver = new NativeMutationObserver(() => {
      if (!container.querySelector('.assistant-active-activity-item.is-exiting')) return;
      const current = container.querySelector<HTMLElement>(summarySelector)!;
      current.style.translate = `0 ${before.top + 1 - top()}px`;
      injectedDrift = top() - before.top;
      driftObserver.disconnect();
    });
    driftObserver.observe(container, {
      attributes: true,
      attributeFilter: ['class'],
      subtree: true,
    });
    const timer = setTimeout(() => {
      timerFired = true;
    }, 250);
    try {
      const harness = (
        window as typeof window & {
          __varroE2E: {
            getSessionMessages: (id: string) => MessageEntry[];
            updateMessagePart: (part: Part) => void;
          };
        }
      ).__varroE2E;
      const running = harness
        .getSessionMessages('session-tool-cards')
        .flatMap((message) => message.parts)
        .filter(
          (part): part is Extract<Part, { type: 'reasoning' }> =>
            part.type === 'reasoning' && part.time.end === undefined
        );
      if (running.length !== 3) throw new Error('Expected three running reasoning parts');
      for (const part of running) {
        const completed: Part = {
          ...part,
          time: { ...part.time, end: Date.now() },
        };
        harness.updateMessagePart(completed);
        window.postMessage(
          {
            type: 'server/event',
            payload: { type: 'message.part.updated', properties: { part: completed } },
          },
          '*'
        );
      }
      const start = performance.now();
      while (performance.now() - start < 4_500) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        samples.push({
          top: top(),
          scrollTop: container.scrollTop,
          active: container.querySelectorAll('.assistant-active-activity-item').length,
          append:
            container.querySelector('.append-scroll-bottom-reserve')?.getBoundingClientRect()
              .height ?? 0,
          exit:
            container.querySelector('.activity-exit-bottom-reserve')?.getBoundingClientRect()
              .height ?? 0,
        });
      }
      return { before, messageId, injectedDrift, guardTrips, maxDeliveries, timerFired, samples };
    } finally {
      clearTimeout(timer);
      driftObserver.disconnect();
      window.MutationObserver = NativeMutationObserver;
    }
  });
  await test.info().attach('observer-feedback-geometry', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  });
  expect(result.before.bottomDistance).toBeLessThanOrEqual(2);
  expect(result.injectedDrift, 'The fixture must introduce a positive 1px exit-anchor delta').toBe(
    1
  );
  expect(
    result.guardTrips,
    `Activity exit must not feed back on its own reserve style (${result.maxDeliveries} deliveries without yielding)`
  ).toBe(0);
  expect(result.timerFired).toBe(true);
  expect(result.samples.length).toBeGreaterThan(30);
  expect(
    Math.max(...result.samples.map((sample) => sample.append + sample.exit))
  ).toBeLessThanOrEqual(result.before.reserveBudget);
  for (const sample of result.samples) {
    expect(Math.abs(sample.scrollTop - result.before.scrollTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(sample.top - result.before.top)).toBeLessThanOrEqual(1);
  }
  expect(result.samples.at(-1)?.active).toBe(0);
  expect(result.samples.at(-1)?.exit).toBe(0);

  // Direct input must release the remaining append reserve and the held summary owner.
  const bounds = await list.boundingBox();
  if (!bounds) throw new Error('Transcript viewport is missing');
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 100);
  await page.mouse.wheel(0, -360);
  await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
  await expect(page.locator('.activity-exit-bottom-reserve')).toHaveCount(0);
  await expect
    .poll(() =>
      list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
    )
    .toBeGreaterThan(100);
});
