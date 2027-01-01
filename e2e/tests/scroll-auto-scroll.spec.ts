/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- Playwright serializes these browser callbacks, which deliberately inject partial harness and server-event payloads across the page boundary. */
import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  getListDistanceFromBottom,
  getScrollMetrics,
  getVisibleMessageAnchor,
  postWebviewMessage,
  sampleMessageTopAcrossFrames,
  scrollToBottom,
  waitForAnimationFrame,
  waitForAnimationFrames,
} from './helpers';
import { appendDeltaToLastLargeAssistant, appendDeltaToRapidStreaming } from './scroll-helpers';

test.describe('auto-scroll', () => {
  test.afterEach(async ({ page }, testInfo) => {
    if (
      testInfo.title !==
        'does not push a full transcript backward when send-time panels collapse' ||
      testInfo.status === testInfo.expectedStatus ||
      page.isClosed()
    )
      return;
    const geometry = await page.evaluate(() => {
      const list = document.querySelector<HTMLElement>('.interactive-list');
      const snapshot = (element: Element) => ({
        className: element.className,
        style: element.getAttribute('style'),
        rect: element.getBoundingClientRect().toJSON(),
        height: getComputedStyle(element).height,
      });
      return {
        top: list?.scrollTop,
        height: list?.scrollHeight,
        client: list?.clientHeight,
        reserves: [...document.querySelectorAll('.append-scroll-bottom-reserve')].map(snapshot),
        composer: [...document.querySelectorAll('.chat-input-container')].map(snapshot),
        rows: [...document.querySelectorAll<HTMLElement>('[data-msg-id]')].slice(-4).map((row) => ({
          id: row.dataset.msgId,
          ...snapshot(row),
        })),
      };
    });
    const path = testInfo.outputPath('send-collapse-geometry.json');
    await writeFile(path, JSON.stringify(geometry, null, 2));
    await testInfo.attach('send-collapse-geometry', { path, contentType: 'application/json' });
    await page.screenshot({ path: testInfo.outputPath('send-collapse.png') });
  });

  test('keeps a pending jump clickable when the final wheel step crosses its hide threshold', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    const list = page.locator('.interactive-list');
    const jump = page.getByRole('button', { name: 'Scroll to latest message' });
    const gap = () =>
      list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await list.hover();
    await page.mouse.wheel(0, -600);
    await jump.hover();
    await page.mouse.down();
    // The compositor can deliver an earlier wheel destination between press and release.
    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight - 193;
    });
    await waitForAnimationFrames(page, 3);
    expect(await gap()).toBeCloseTo(193, 0);
    await page.mouse.up();
    await expect.poll(gap, { timeout: 1500 }).toBeLessThanOrEqual(1);
    await expect(jump).toHaveCount(0);
    await appendDeltaToRapidStreaming(page, '\n\nStill following after the jump.');
    await expect(list).toContainText('Still following after the jump.');
    await expect.poll(gap).toBeLessThanOrEqual(1);
  });

  test('eases new streaming growth after a native wheel returns to the physical bottom', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    const list = page.locator('.interactive-list');
    const gap = () =>
      list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await list.hover();
    await page.mouse.wheel(0, -440);
    await expect.poll(gap).toBeGreaterThan(220);
    await appendDeltaToRapidStreaming(page, '\n\nOutside the viewport. '.repeat(25));
    await waitForAnimationFrames(page, 20);
    expect(await gap()).toBeGreaterThan(200);
    await page.mouse.wheel(0, 100_000);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    // Move through real follow lag. A wheel at the physical limit has no destination.
    await appendDeltaToRapidStreaming(page, '\n\nA line arriving during the return.');
    await expect.poll(gap, { intervals: [10] }).toBeGreaterThan(5);
    await page.mouse.wheel(0, 64);
    await expect.poll(gap, { intervals: [10] }).toBeLessThanOrEqual(1);

    const [eased] = await Promise.all([
      list.evaluate(async (element) => {
        const origin = element.scrollTop;
        let previous = origin;
        let movedWhileBehind = false;
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const top = element.scrollTop;
          const remaining = element.scrollHeight - element.clientHeight - top;
          if (top > previous && !movedWhileBehind && remaining <= 1) return false;
          if (top > previous && remaining > 1) movedWhileBehind = true;
          if (movedWhileBehind && top > origin && remaining <= 1) return true;
          previous = top;
        }
        return false;
      }),
      appendDeltaToRapidStreaming(page, '\n\nGrowth beyond the restored physical bottom.'),
    ]);
    expect(eased).toBe(true);
    await expect(list).toContainText('Growth beyond the restored physical bottom.');
    await expect.poll(gap).toBeLessThanOrEqual(1);
  });

  // At the 32 ms step cap these heights leave a fractional step that rounds to a 1 px DOM gap.
  for (const growth of [131, 138, 142]) {
    test(`finishes a paced follow whose last step rounds onto the final pixel after ${growth}px`, async ({
      page,
    }) => {
      await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
      const list = page.locator('.interactive-list');
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      await waitForAnimationFrames(page, 20);
      await setFollowFrameInterval(page, 40);
      // Enable the paced text lag bound without adding a line of text.
      await appendDeltaToRapidStreaming(page, ' x');
      await waitForAnimationFrames(page, 4);
      const result = await list.evaluate(async (element, height) => {
        const gap = () => element.scrollHeight - element.clientHeight - element.scrollTop;
        const start = { top: element.scrollTop, gap: gap() };
        const block = document.createElement('div');
        block.style.height = `${height}px`;
        element.querySelector('.interactive-list-track')!.appendChild(block);
        const frames: Array<{ top: number; gap: number }> = [];
        for (let frame = 0; frame < 40; frame++) {
          await new Promise(requestAnimationFrame);
          frames.push({ top: element.scrollTop, gap: gap() });
        }
        block.remove();
        return { start, frames };
      }, growth);
      expect(result.start.gap).toBe(0);
      expect(result.frames.filter((frame) => frame.gap > 1).length).toBeGreaterThan(3);
      expect(result.frames[0]!.top - result.start.top).toBeLessThan(growth / 2);
      expect(result.frames.at(-1)!.gap, JSON.stringify(result)).toBe(0);
    });
  }

  for (const prompt of ['overflowing', 'short']) {
    test(`follows across the overscan boundary (${prompt} prompt)`, async ({ page }) => {
      await page.setViewportSize({ width: 486, height: 808 });
      await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
      const list = page.locator('.interactive-list');
      const user = list.locator('[data-msg-id="message-rapid-user-streaming"]');
      const answer = list.locator('[data-msg-id="message-rapid-assistant-streaming"]');
      await expect(user).toBeVisible();
      if (prompt === 'overflowing') {
        await page.evaluate(() => {
          type Harness = { replayServerEvent(event: unknown): void };
          const harness = (window as typeof window & { __varroE2E: Harness }).__varroE2E;
          const part = {
            id: 'message-rapid-user-streaming-part-1',
            messageID: 'message-rapid-user-streaming',
            sessionID: 'session-rapid-streaming-jitter',
            type: 'text',
            text: 'Describe the weather. '.repeat(24),
          };
          harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
        });
      }
      await appendDeltaToRapidStreaming(page, '\n\nRetained paragraph.');
      const marker = answer.getByText('Retained paragraph.', { exact: true });
      await expect(marker).toBeVisible();
      await expect.poll(() => getListDistanceFromBottom(page)).toBe(0);
      // Start 14 px inside the 1,440 px overscan band. A 22 px line at 32 ms requests
      // 1,439.28 px: evicting there remounts the prompt when Chromium reports 1,439 px.
      await answer.evaluate((row) => {
        const viewport = row.closest('.interactive-list')!;
        const offset = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        row.querySelector('p')!.style.paddingTop = `${Math.round(offset) + 1426}px`;
      });
      await expect.poll(() => getListDistanceFromBottom(page)).toBe(0);
      await waitForAnimationFrames(page, 5);
      await expect(user).toHaveCount(1);
      await expect(user.locator('.prompt-toggle')).toHaveCount(prompt === 'overflowing' ? 1 : 0);
      // Give the first tick a full 32 ms even if layout runs late in a real frame.
      await setFollowFrameInterval(page, 32, 160);
      const frames = await marker.evaluate(async (paragraph) => {
        const viewport = paragraph.closest('.interactive-list')!;
        const row = paragraph.closest('[data-msg-id]')!;
        const origin =
          viewport.scrollTop +
          row.getBoundingClientRect().top -
          viewport.getBoundingClientRect().top;
        paragraph.style.paddingBottom = '22px';
        const samples = [];
        for (let i = 0; i < 24; i++) {
          await new Promise(requestAnimationFrame);
          // Sample after all follow callbacks, before the next scroll event can remount the prompt.
          await new Promise<void>((resolve) => {
            const observer = new ResizeObserver(() => {
              observer.disconnect();
              resolve();
            });
            observer.observe(viewport);
          });
          if (!paragraph.isConnected) throw new Error('Lost retained paragraph');
          samples.push({
            top: viewport.scrollTop - origin,
            y: paragraph.getBoundingClientRect().top,
          });
        }
        return samples;
      });
      const reversals = frames.filter(
        (frame, i) => i && (frame.top < frames[i - 1]!.top - 1.5 || frame.y > frames[i - 1]!.y)
      );
      expect(reversals, JSON.stringify(frames)).toEqual([]);
      expect(frames.map((frame) => frame.top)).toContain(1439);
      await expect(user).toHaveCount(0);
    });
  }

  for (const scenario of ['mixed-small-transcript', 'large-transcript', 'rapid-streaming-jitter']) {
    for (const detached of [false, true]) {
      test(`restores hidden bottom-follow instantly in ${scenario}, detached=${detached}`, async ({
        page,
      }) => {
        await page.goto(`/e2e/harness/index.html?scenario=${scenario}`);
        const list = page.locator('.interactive-list');
        await expect(list).toBeVisible();
        await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
        await waitForAnimationFrames(page, 20);
        if (detached) {
          await list.hover();
          await page.mouse.wheel(0, -500);
          await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(100);
          await waitForAnimationFrames(page, 20);
        }

        const result = await list.evaluate(async (element) => {
          const beforeTop = element.scrollTop;
          Object.defineProperty(document, 'hidden', { configurable: true, value: true });
          document.dispatchEvent(new Event('visibilitychange'));
          // Add settled layout while frames are unavailable, then restore in the same task.
          const growth = document.createElement('div');
          growth.style.height = '2400px';
          element.querySelector('.interactive-list-track')!.appendChild(growth);
          const beforeRestoreDistance =
            element.scrollHeight - element.clientHeight - element.scrollTop;
          Object.defineProperty(document, 'hidden', { configurable: true, value: false });
          document.dispatchEvent(new Event('visibilitychange'));
          const restoredTop = element.scrollTop;
          const distances = [element.scrollHeight - element.clientHeight - element.scrollTop];
          const tops = [restoredTop];
          for (let frame = 0; frame < 8; frame += 1) {
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => setTimeout(resolve, 0))
            );
            distances.push(element.scrollHeight - element.clientHeight - element.scrollTop);
            tops.push(element.scrollTop);
          }
          Reflect.deleteProperty(document, 'hidden');
          growth.remove();
          return { beforeTop, beforeRestoreDistance, distances, tops };
        });
        expect(result.beforeRestoreDistance).toBeGreaterThan(2000);
        if (detached) {
          expect(
            result.tops.every((top) => Math.abs(top - result.beforeTop) <= 1),
            JSON.stringify(result)
          ).toBe(true);
        } else {
          expect(
            result.distances.every((distance) => Math.abs(distance) <= 1),
            JSON.stringify(result)
          ).toBe(true);
        }
      });
    }
  }

  for (const scenario of ['mixed-small-transcript', 'large-transcript']) {
    test(`jumps past history before smoothly revealing a sent card in ${scenario}`, async ({
      page,
    }) => {
      await page.goto(`/e2e/harness/index.html?scenario=${scenario}`);
      const list = page.locator('.interactive-list');
      const composer = page.getByRole('textbox', { name: 'Message composer' });
      await expect(composer).toBeVisible();
      await composer.fill(
        Array.from({ length: 8 }, (_, index) => `Detached send follow-up line ${index + 1}.`).join(
          '\n'
        )
      );
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
      await waitForAnimationFrames(page, 20);
      const before = await list.evaluate((element) => {
        const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].findLast(
          (candidate) => candidate.getBoundingClientRect().height > 0
        )!;
        return {
          id: row.dataset.msgId!,
          top: row.getBoundingClientRect().top - element.getBoundingClientRect().top,
        };
      });
      await list.hover();
      await page.mouse.wheel(0, -900);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(200);
      await waitForAnimationFrames(page, 10);
      await page.evaluate((previousId) => {
        const harness = window as Window & {
          __sendToExtension?: (message: unknown) => void | Promise<void>;
          detachedSendSamples?: Array<{ previousTop: number | null; cardTop: number }>;
        };
        const originalSend = harness.__sendToExtension;
        harness.__sendToExtension = (message) => {
          const request = message as { type?: string; payload?: { path?: string } };
          // Hold the isolated send so acknowledgement/assistant growth cannot mask its entrance.
          if (
            request.type === 'api/request' &&
            /\/prompt_async(?:\?|$)/.test(request.payload?.path ?? '')
          ) {
            return;
          }
          return originalSend?.(message);
        };
        const container = document.querySelector<HTMLElement>('.interactive-list')!;
        const samples: Array<{ previousTop: number | null; cardTop: number }> = [];
        const observer = new MutationObserver(() => {
          const card = [...container.querySelectorAll<HTMLElement>('.user-message-card')].find(
            (candidate) => candidate.textContent?.includes('Detached send follow-up line 1.')
          );
          if (!card) return;
          observer.disconnect();
          const sample = () => {
            const previous = container.querySelector<HTMLElement>(`[data-msg-id="${previousId}"]`);
            const top = container.getBoundingClientRect().top;
            samples.push({
              previousTop: previous ? previous.getBoundingClientRect().top - top : null,
              cardTop: card.getBoundingClientRect().top - top,
            });
            if (samples.length < 30) requestAnimationFrame(sample);
            else harness.detachedSendSamples = samples;
          };
          sample();
        });
        observer.observe(container, { childList: true, subtree: true });
      }, before.id);
      await page.getByLabel('Send (Enter)').click();
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as Window & { detachedSendSamples?: unknown }).detachedSendSamples
          )
        )
        .not.toBeUndefined();
      const samples = await page.evaluate(
        () =>
          (
            window as Window & {
              detachedSendSamples?: Array<{ previousTop: number | null; cardTop: number }>;
            }
          ).detachedSendSamples!
      );
      // The old bottom is already in view when the optimistic card mounts.
      expect(samples[0]!.previousTop).not.toBeNull();
      expect(Math.abs(samples[0]!.previousTop! - before.top), JSON.stringify(samples)).toBeLessThan(
        4
      );
      expect(samples[0]!.cardTop - samples.at(-1)!.cardTop).toBeGreaterThan(10);
      expect(new Set(samples.map((sample) => Math.round(sample.cardTop))).size).toBeGreaterThan(2);
      for (let index = 1; index < samples.length; index += 1) {
        const movement = samples[index - 1]!.cardTop - samples[index]!.cardTop;
        expect(movement, JSON.stringify(samples)).toBeGreaterThanOrEqual(-1);
        expect(movement, JSON.stringify(samples)).toBeLessThan(45);
      }
    });
  }

  for (const scenario of ['mixed-small-transcript', 'large-transcript']) {
    for (const resize of ['host', 'container']) {
      test(`keeps the bottom aligned without easing on ${resize} narrowing in ${scenario}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: 1600, height: 900 });
        await page.goto(`/e2e/harness/index.html?scenario=${scenario}`);
        const list = page.locator('.interactive-list');
        await expect(list).toBeVisible();
        await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
        await waitForAnimationFrames(page, 20);

        const before = await getScrollMetrics(page, '.interactive-list');
        await list.evaluate((element) => {
          const samples: Array<{ width: number; distance: number }> = [];
          (window as typeof window & { narrowingSamples?: typeof samples }).narrowingSamples =
            samples;
          const observer = new ResizeObserver(() => {
            samples.push({
              width: element.clientWidth,
              distance: element.scrollHeight - element.clientHeight - element.scrollTop,
            });
          });
          observer.observe(element);
          observer.observe(element.querySelector('.interactive-list-track')!);
        });
        if (resize === 'host') {
          await page.setViewportSize({ width: 480, height: 900 });
        } else {
          await list.evaluate((element) => {
            element.style.maxWidth = '480px';
          });
        }
        const frames = await list.evaluate(async (element) => {
          const samples: number[] = [];
          for (let frame = 0; frame < 30; frame += 1) {
            // ResizeObserver corrects reflow after rAF, before paint. Read after that delivery.
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => setTimeout(resolve, 0))
            );
            samples.push(element.scrollHeight - element.clientHeight - element.scrollTop);
          }
          return samples;
        });
        const samples = await page.evaluate(
          () =>
            (
              window as typeof window & {
                narrowingSamples?: Array<{ width: number; distance: number }>;
              }
            ).narrowingSamples ?? []
        );
        expect(samples.some((sample) => sample.width <= 480)).toBe(true);
        expect((await getScrollMetrics(page, '.interactive-list')).scrollHeight).toBeGreaterThan(
          before.scrollHeight + 100
        );
        expect(
          samples.every((sample) => Math.abs(sample.distance) <= 1),
          JSON.stringify(samples)
        ).toBe(true);
        expect(
          frames.every((distance) => Math.abs(distance) <= 1),
          JSON.stringify(frames)
        ).toBe(true);
      });
    }
  }

  test('keeps following when widening clamps a recent PageDown destination', async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 808 });
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    const shell = page.locator('.chat-main-column-shell');
    await shell.evaluate((element) => {
      element.style.width = '360px';
    });
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    await waitForAnimationFrames(page, 12);
    await list.press('PageUp');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(300);
    await waitForAnimationFrames(page, 2);
    await list.press('PageDown');
    await waitForAnimationFrames(page, 2);
    const before = await getScrollMetrics(page, '.interactive-list');
    expect(before.distanceFromBottom).toBeLessThanOrEqual(1);
    const clampedTop = await shell.evaluate((element) => {
      // At 430px the prompts still wrap to two lines on Linux. Give them room for one.
      element.style.width = '640px';
      // Force layout and verify the browser clamp before ResizeObserver delivery.
      return element.querySelector('.interactive-list')!.scrollTop;
    });
    expect(clampedTop).toBeLessThan(before.scrollTop);
    await waitForAnimationFrames(page, 3);
    const after = await getScrollMetrics(page, '.interactive-list');
    expect(after.scrollHeight).toBeLessThan(before.scrollHeight);
    expect(after.distanceFromBottom).toBeLessThanOrEqual(1);
    await shell.evaluate((element) => {
      element.style.width = '360px';
    });
    await waitForAnimationFrames(page, 3);
    expect(await getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  });

  test('restores follow when PageUp and PageDown share a single scroll event', async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 808 });
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await list.focus();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
    await waitForAnimationFrames(page, 12);
    const gaps = await list.evaluate((element) =>
      ['PageUp', 'PageDown'].map((key) => {
        element.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        );
        return element.scrollHeight - element.clientHeight - element.scrollTop;
      })
    );
    expect(gaps[0]).toBeGreaterThan(300);
    expect(gaps[1]).toBeLessThanOrEqual(1);
    await waitForAnimationFrames(page, 3);
    await page.setViewportSize({ width: 360, height: 808 });
    // A single read can miss the gap when the final width measurements settle.
    const distances = await list.evaluate(async (element) => {
      const samples: number[] = [];
      for (let frame = 0; frame < 30; frame += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
        samples.push(element.scrollHeight - element.clientHeight - element.scrollTop);
      }
      return samples;
    });
    expect(Math.max(...distances.map(Math.abs)), JSON.stringify(distances)).toBeLessThanOrEqual(1);
  });

  for (const growth of ['new lines', 'wrapped text', 'attachment'] as const) {
    test(`keeps the bottom aligned immediately when the composer grows from ${growth}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 504, height: 900 });
      // Problems context is off by default; the attachment case attaches Problems.
      await page.goto(
        `/e2e/harness/index.html?scenario=large-transcript${growth === 'attachment' ? '&problems=1' : ''}`
      );
      const composer = page.getByRole('textbox', { name: 'Message composer' });
      await expect(composer).toBeVisible();
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
      await waitForAnimationFrames(page, 4);

      await page.evaluate(() => {
        const list = document.querySelector<HTMLElement>('.interactive-list')!;
        let previousHeight = list.clientHeight;
        const samples: Array<{ height: number; distance: number }> = [];
        (
          window as typeof window & { composerGrowthSamples?: typeof samples }
        ).composerGrowthSamples = samples;
        const observer = new ResizeObserver(() => {
          if (list.clientHeight < previousHeight) {
            samples.push({
              height: list.clientHeight,
              distance: list.scrollHeight - list.clientHeight - list.scrollTop,
            });
          }
          previousHeight = list.clientHeight;
        });
        observer.observe(list);
      });

      if (growth === 'attachment') {
        await postWebviewMessage(page, {
          type: 'command/attach-problems',
          payload: {
            diagnostics: [
              { path: '/workspace/example.ts', line: 1, severity: 'error', message: 'Example' },
            ],
          },
        });
        await expect(
          page.locator('.chat-attachments-container .chat-attachment-chip')
        ).toBeVisible();
      } else {
        await composer.fill(
          growth === 'new lines'
            ? Array.from({ length: 8 }, (_, index) => `Draft line ${index}`).join('\n')
            : 'A long draft that wraps as I type into the chat input. '.repeat(15)
        );
      }
      await waitForAnimationFrames(page, 4);
      const samples = await page.evaluate(
        () =>
          (window as typeof window & { composerGrowthSamples?: Array<{ distance: number }> })
            .composerGrowthSamples ?? []
      );
      expect(samples.length).toBeGreaterThan(0);
      expect(
        samples.every((sample) => Math.abs(sample.distance) < 1),
        JSON.stringify(samples)
      ).toBe(true);
    });
  }

  for (const variant of [
    { name: 'pinned' },
    { name: 'detached', detached: true },
    { name: 'detached short transcript', detached: true, short: true },
    { name: 'detached after a horizontal wheel', detached: true, horizontalWheel: true },
    { name: 'detached at 125% scale', detached: true, scale: 1.25 },
    { name: 'detached with layout forced while closing', detached: true, forceLayout: true },
  ]) {
    test(`keeps the transcript fixed when closing the active editor shrinks the composer, ${variant.name}`, async ({
      page: defaultPage,
      browser,
    }) => {
      const viewport = { width: 504, height: variant.short ? 400 : 900 };
      const scaledPage = variant.scale
        ? await browser.newPage({ viewport, deviceScaleFactor: variant.scale })
        : null;
      const page = scaledPage ?? defaultPage;
      try {
        await page.setViewportSize(viewport);
        await page.goto(
          `/e2e/harness/index.html?scenario=${variant.short ? 'plan-ready' : 'large-transcript'}`
        );
        await expect(page.getByRole('textbox', { name: 'Message composer' })).toBeVisible();
        expect(await page.evaluate(() => window.devicePixelRatio)).toBe(variant.scale ?? 1);
        await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
        const chip = page.locator('.chat-attachments-container .chat-attachment-chip');
        await setActiveEditorChip(page, true);
        await expect(chip).toBeVisible();
        await waitForAnimationFrames(page, 8);
        if (variant.short) {
          // Leave less overflow than the chip's height, so closing it ends the overflow.
          const overflow = await page
            .locator('.interactive-list')
            .evaluate((list) => list.scrollHeight - list.clientHeight);
          expect(overflow).toBeGreaterThan(60);
          await page.setViewportSize({ width: viewport.width, height: 400 + overflow - 20 });
          await expect
            .poll(() =>
              page
                .locator('.interactive-list')
                .evaluate((list) => list.scrollHeight - list.clientHeight)
            )
            .toBe(20);
          await waitForAnimationFrames(page, 8);
        }
        await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
        if (variant.detached) await detachNearBottom(page);
        if (variant.horizontalWheel) {
          // Input that moves nothing must not leave the detached position unprotected.
          await page.mouse.wheel(5, 0);
          await page.waitForTimeout(300);
        }

        await startComposerShrinkSampling(page);
        // Reopening consumes the reserve; repeated round trips must not accumulate blank space.
        for (const open of [false, true, false]) {
          if (!open && variant.forceLayout) {
            // A layout read in the same task clamps before the frame; its scroll event follows.
            await page.evaluate((message) => {
              window.dispatchEvent(
                new MessageEvent('message', {
                  data: message,
                  origin: location.origin,
                  source: window,
                })
              );
              return document.querySelector<HTMLElement>('.interactive-list')!.scrollHeight;
            }, activeEditorContext(false));
          } else {
            await setActiveEditorChip(page, open);
          }
          await expect(chip).toHaveCount(open ? 1 : 0);
          await waitForAnimationFrames(page, 8);
        }
        const { samples, errors } = await stopComposerShrinkSampling(page);
        expect(errors).toEqual([]);
        expect(
          samples.some(
            (sample) => sample.observed && sample.clientHeight > samples[0]!.clientHeight
          ),
          JSON.stringify(samples)
        ).toBe(true);
        expect(
          samples.every((sample) => Math.abs(sample.top - samples[0]!.top) <= 1),
          JSON.stringify(samples)
        ).toBe(true);
        const reserveHeight = () =>
          page
            .locator('.append-scroll-bottom-reserve')
            .evaluateAll((elements) =>
              elements.reduce((total, element) => total + element.getBoundingClientRect().height, 0)
            );
        expect(await reserveHeight()).toBeLessThanOrEqual(
          samples.at(-1)!.clientHeight - samples[0]!.clientHeight + 1
        );
        if (variant.short) {
          // Once the reader reaches the top of content that fits, the reserve is only blank range.
          await page.mouse.wheel(0, -200);
          await expect.poll(reserveHeight).toBe(0);
          await expect
            .poll(() =>
              page
                .locator('.interactive-list')
                .evaluate((list) => list.scrollHeight - list.clientHeight)
            )
            .toBe(0);
        }
      } finally {
        await scaledPage?.close();
      }
    });
  }

  test('does not undo unobserved reader movement when the composer shrinks in the same frame', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 504, height: 900 });
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    await expect(page.getByRole('textbox', { name: 'Message composer' })).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    await setActiveEditorChip(page, true);
    await expect(page.locator('.chat-attachments-container .chat-attachment-chip')).toBeVisible();
    await waitForAnimationFrames(page, 8);
    await detachNearBottom(page);

    const result = await page.evaluate(
      (closeMessage) =>
        new Promise<{
          observed: number;
          destination: number;
          final: number;
          errors: string[];
        }>((resolve) => {
          const list = document.querySelector<HTMLElement>('.interactive-list')!;
          const errors: string[] = [];
          const onError = (event: ErrorEvent) => errors.push(event.message);
          window.addEventListener('error', onError);
          requestAnimationFrame(() => {
            const observed = list.scrollTop;
            // Upward input moves the reader, then the chip leaves before any scroll event.
            list.dispatchEvent(
              new WheelEvent('wheel', { deltaY: -6, bubbles: true, cancelable: true })
            );
            list.scrollTop = observed - 6;
            const destination = list.scrollTop;
            window.dispatchEvent(
              new MessageEvent('message', {
                data: closeMessage,
                origin: location.origin,
                source: window,
              })
            );
            let frames = 0;
            const settle = () => {
              if (++frames < 8) requestAnimationFrame(settle);
              else {
                window.removeEventListener('error', onError);
                resolve({ observed, destination, final: list.scrollTop, errors });
              }
            };
            requestAnimationFrame(settle);
          });
        }),
      activeEditorContext(false)
    );
    await expect(page.locator('.chat-attachments-container .chat-attachment-chip')).toHaveCount(0);
    expect(result.errors).toEqual([]);
    // The browser may clamp further down, but must never restore the pre-movement position.
    expect(result.destination).toBeLessThan(result.observed - 5);
    expect(result.final, JSON.stringify(result)).toBeLessThanOrEqual(result.destination + 1);
  });

  test('keeps the transcript fixed when closing the active editor with bottom space already reserved', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 504, height: 900 });
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    await expect(page.getByRole('textbox', { name: 'Message composer' })).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    const clientHeight = () =>
      page.locator('.interactive-list').evaluate((list) => list.clientHeight);
    const contexts = [
      'first-extension-context.ts',
      'second-extension-context.ts',
      'third-extension-context.ts',
    ];
    await postWebviewMessage(page, activeEditorContext(true));
    await waitForAnimationFrames(page, 8);
    const oneRowHeight = await clientHeight();
    // At this width the active-editor chip and three contexts wrap onto a second strip row.
    await postWebviewMessage(page, activeEditorContext(true, contexts));
    await expect.poll(clientHeight).toBeLessThan(oneRowHeight);
    await waitForAnimationFrames(page, 8);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    await detachNearBottom(page);

    await startComposerShrinkSampling(page);
    // Dropping the wrapped contexts collapses a strip row and reserves space at the reader.
    // Let the shrink reach its resize observer pass before reading geometry.
    await postWebviewMessage(page, activeEditorContext(true));
    await waitForAnimationFrames(page, 8);
    expect(await clientHeight()).toBe(oneRowHeight);
    const reservedFirst = await getAppendReserveHeight(page);
    expect(reservedFirst).toBeGreaterThan(0);
    // Closing the editor removes the last strip row while that reserve is still in place.
    await setActiveEditorChip(page, false);
    await expect(page.locator('.chat-attachments-container .chat-attachment-chip')).toHaveCount(0);
    await waitForAnimationFrames(page, 8);
    const { samples, errors } = await stopComposerShrinkSampling(page);
    expect(errors).toEqual([]);
    expect(
      samples.every((sample) => Math.abs(sample.top - samples[0]!.top) <= 1),
      JSON.stringify(samples)
    ).toBe(true);
    const reserved = await getAppendReserveHeight(page);
    expect(reserved).toBeGreaterThan(reservedFirst);
    // Only the shortfall is kept: total growth minus the reader's original distance.
    expect(reserved).toBeLessThanOrEqual(
      samples.at(-1)!.clientHeight - samples[0]!.clientHeight + 1
    );
  });

  for (const correctHeight of [false, true]) {
    test(`keeps a detached reader fixed when clearing a multi-line draft${correctHeight ? ' as an earlier row changes height' : ''}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 504, height: 900 });
      await page.goto('/e2e/harness/index.html?scenario=large-transcript');
      const composer = page.getByRole('textbox', { name: 'Message composer' });
      await expect(composer).toBeVisible();
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
      await composer.fill(
        Array.from({ length: 5 }, (_, index) => `Draft line ${index}`).join('\n')
      );
      await waitForAnimationFrames(page, 8);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
      await detachNearBottom(page);

      if (correctHeight) {
        // The clamp mounts an earlier overscan row. Give it a different height
        // from the cached one so measurement corrects the scroll before resize delivery.
        await page.locator('.interactive-list').evaluate((list) => {
          for (const row of list.querySelectorAll('[data-msg-id]'))
            row.setAttribute('data-mounted', '');
        });
        await page.addStyleTag({
          content:
            '[data-msg-id^="message-large-assistant-"]:not([data-mounted]) { height: 151px !important; }',
        });
      }
      await startComposerShrinkSampling(page);
      // Clearing measures the composer in the same task, so layout clamps the reader and its
      // scroll event arrives before the resize observer.
      await composer.fill('');
      await waitForAnimationFrames(page, 8);
      const { samples, errors } = await stopComposerShrinkSampling(page);
      expect(errors).toEqual([]);
      expect(
        samples.some((sample) => sample.observed && sample.clientHeight > samples[0]!.clientHeight),
        JSON.stringify(samples)
      ).toBe(true);
      expect(
        samples.every((sample) => Math.abs(sample.top - samples[0]!.top) <= 1),
        JSON.stringify(samples)
      ).toBe(true);
      const reserved = await getAppendReserveHeight(page);
      expect(reserved).toBeGreaterThan(0);
      expect(reserved).toBeLessThanOrEqual(
        samples.at(-1)!.clientHeight - samples[0]!.clientHeight + 1
      );
      await expect(composer).toHaveText('');
    });
  }

  test('resumes following new content after returning to the bottom from a detached close', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 504, height: 900 });
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    await expect(page.getByRole('textbox', { name: 'Message composer' })).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    const chip = page.locator('.chat-attachments-container .chat-attachment-chip');
    await setActiveEditorChip(page, true);
    await expect(chip).toBeVisible();
    await waitForAnimationFrames(page, 8);
    await detachNearBottom(page);
    await setActiveEditorChip(page, false);
    await expect(chip).toHaveCount(0);
    await waitForAnimationFrames(page, 8);
    expect(await getAppendReserveHeight(page)).toBeGreaterThan(0);

    // A downward wheel at the bottom resumes follow.
    await page.mouse.wheel(0, 200);
    await waitForAnimationFrames(page, 8);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);

    // The first delta starts the turn, which shifts trailing chrome independently of the reserve.
    await appendDeltaToLastLargeAssistant(page, ' ');
    await waitForAnimationFrames(page, 30);
    const reserveBeforeStreaming = await getAppendReserveHeight(page);
    expect(reserveBeforeStreaming).toBeGreaterThan(0);

    await startComposerShrinkSampling(page);
    await appendDeltaToLastLargeAssistant(
      page,
      `\n\nResumed streaming chunk: ${'follow the new content '.repeat(40)}`
    );
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(1);
    await expect.poll(() => getAppendReserveHeight(page)).toBe(0);
    await waitForAnimationFrames(page, 8);
    const { samples, errors } = await stopComposerShrinkSampling(page);
    expect(errors).toEqual([]);
    // Following moves earlier content up; it must never move back down while the reserve is used.
    expect(
      samples.slice(1).filter((sample, index) => sample.top > samples[index]!.top + 1),
      JSON.stringify(samples)
    ).toEqual([]);
    expect(samples.at(-1)!.top).toBeLessThan(samples[0]!.top - 20);
  });

  test('starts at the bottom of the conversation', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);
  });

  test('keeps the previous answer still when a new prompt arrives before its text', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const answer = page
      .locator('[data-msg-id="message-large-assistant-239"] .rendered-markdown p')
      .last();
    await expect(answer).toBeInViewport();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await waitForAnimationFrames(page, 4);
    const sessionID = 'session-large-transcript';
    const id = 'message-next-user';
    const drift = await answer.evaluate(
      async (element, info) => {
        const top = element.getBoundingClientRect().top;
        const { replayServerEvent } = (
          window as typeof window & { __varroE2E: { replayServerEvent(event: unknown): void } }
        ).__varroE2E;
        replayServerEvent({ type: 'message.updated', properties: { info } });
        const offsets = [];
        for (let i = 0; i < 15; i++) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          offsets.push(element.getBoundingClientRect().top - top);
        }
        replayServerEvent({
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'next-text',
              messageID: info.id,
              sessionID: info.sessionID,
              type: 'text',
              text: 'Continue please',
            },
          },
        });
        return offsets;
      },
      {
        id,
        sessionID,
        role: 'user',
        agent: 'build',
        model: { providerID: 'test', modelID: 'test' },
        time: { created: Date.now() },
      }
    );
    await expect(page.locator(`[data-msg-id="${id}"]`)).toContainText('Continue please');
    expect(Math.max(...drift.map(Math.abs)), JSON.stringify(drift)).toBeLessThanOrEqual(1);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
  });

  test('keeps approved waiting tools from shifting the newest transcript backward', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 504, height: 900 });
    await page.goto('/e2e/harness/index.html?scenario=permission-tool-collapse');
    const list = page.locator('.interactive-list');
    const assistant = page.locator('[data-msg-id="message-permission-collapse-assistant"]');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(page.locator('.tool-call-wait-icon.tool-status-pending')).toHaveCount(8);
    await expect(page.locator('.permission-prompt-count')).toContainText('8');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);

    const assistantTop = await assistant.evaluate((element) => {
      const container = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
    });
    const metricsBefore = await getScrollMetrics(page, '.interactive-list');
    await page.getByRole('button', { name: 'Allow always' }).click();
    await page.getByRole('menuitem', { name: /Until server restart/ }).click();

    const samples = await list.evaluate(async (element) => {
      const result: Array<{ assistantTop: number | null; visibleToolCount: number }> = [];
      for (let frame = 0; frame < 45; frame += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const assistantRow = element.querySelector<HTMLElement>(
          '[data-msg-id="message-permission-collapse-assistant"]'
        );
        result.push({
          assistantTop: assistantRow
            ? assistantRow.getBoundingClientRect().top - element.getBoundingClientRect().top
            : null,
          visibleToolCount: element.querySelectorAll(
            '.tool-invocation-header, .assistant-active-activity-item'
          ).length,
        });
      }
      return result;
    });

    expect(
      samples.every(
        (sample) =>
          sample.assistantTop !== null && Math.abs(sample.assistantTop - assistantTop) < 1.5
      ),
      JSON.stringify({
        assistantTop,
        metricsBefore,
        metricsAfter: await getScrollMetrics(page, '.interactive-list'),
        reserveHeight: await page
          .locator('.append-scroll-bottom-reserve')
          .evaluate((element) => element.getBoundingClientRect().height),
        samples,
      })
    ).toBe(true);
    expect(
      samples.every((sample) => sample.visibleToolCount > 0),
      JSON.stringify(samples)
    ).toBe(true);
    await expect(page.locator('.permission-prompt')).toHaveCount(0);
    await expect(page.locator('.assistant-active-activity-item')).toHaveCount(1);
    await expect(page.locator('.append-scroll-bottom-reserve')).toBeVisible();
  });

  test('starts an active reasoning row without a full-shell jump', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('varro.showThinking', 'true'));
    await page.goto('/e2e/harness/index.html?scenario=large-transcript&activeReasoningEntrance=1');
    const previousMessage = page.locator('[data-msg-id="message-large-assistant-238"]');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await expect(page.locator('.interactive-loading-row .loading-indicator')).toBeVisible();
    await waitForAnimationFrames(page, 4);

    const previousTop = await previousMessage.evaluate((element) => {
      const container = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
    });
    await page.evaluate(() => {
      const container = document.querySelector<HTMLElement>('.interactive-list')!;
      const anchor = container.querySelector<HTMLElement>(
        '[data-msg-id="message-large-assistant-238"]'
      )!;
      const samples: Array<{
        top: number;
      }> = [];
      const sample = () => {
        samples.push({
          top: anchor.getBoundingClientRect().top - container.getBoundingClientRect().top,
        });
        if (samples.length < 16) requestAnimationFrame(sample);
        else {
          (
            window as typeof window & { reasoningEntranceSamples?: typeof samples }
          ).reasoningEntranceSamples = samples;
        }
      };
      const observer = new MutationObserver(() => {
        if (!container.querySelector('[data-activity-part-id="reasoning-bottom-follow"]')) {
          return;
        }
        observer.disconnect();
        sample();
      });
      observer.observe(container, { childList: true, subtree: true });
    });

    await page.evaluate(() => {
      const sessionID = 'session-large-transcript';
      const messageID = 'message-large-assistant-active';
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateMessagePart?: (part: Record<string, unknown>) => void };
      };
      const part = {
        id: 'reasoning-bottom-follow',
        sessionID,
        messageID,
        type: 'reasoning' as const,
        text: 'Planning offscreen message expansion',
        time: { start: Date.now() },
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(part);
      window.postMessage(
        { type: 'server/event', payload: { type: 'message.part.updated', properties: { part } } },
        '*'
      );
    });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as typeof window & { reasoningEntranceSamples?: unknown })
              .reasoningEntranceSamples
        )
      )
      .not.toBeUndefined();
    const samples = await page.evaluate(
      () =>
        (
          window as typeof window & {
            reasoningEntranceSamples?: Array<{
              top: number;
            }>;
          }
        ).reasoningEntranceSamples ?? []
    );
    expect(Math.abs(samples[0]!.top - previousTop)).toBeLessThanOrEqual(1);
    for (let index = 1; index < samples.length; index += 1) {
      const movement = samples[index - 1]!.top - samples[index]!.top;
      expect(movement, JSON.stringify({ previousTop, samples })).toBeGreaterThanOrEqual(-1);
      expect(movement, JSON.stringify({ previousTop, samples })).toBeLessThan(30);
    }
  });

  test('keeps the transcript fixed when Thinking becomes Worked', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript&activeReasoningEntrance=1');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);

    await page.evaluate(() => {
      const sessionID = 'session-large-transcript';
      const messageID = 'message-large-assistant-active';
      const harness = (
        window as Window & {
          __varroE2E?: { updateMessagePart?: (part: Record<string, unknown>) => void };
        }
      ).__varroE2E;
      const part = {
        id: 'text-bottom-follow-final',
        sessionID,
        messageID,
        type: 'text',
        text: 'Final response before completion.',
        time: { start: Date.now(), end: Date.now() },
      };
      harness?.updateMessagePart?.(part);
      window.postMessage(
        { type: 'server/event', payload: { type: 'message.part.updated', properties: { part } } },
        '*'
      );
    });
    await expect(
      page.getByText('Final response before completion.', { exact: true })
    ).toBeVisible();
    await expect(
      page.locator(
        '[data-msg-id="message-large-assistant-active"] .assistant-message-flow-item-streamed'
      )
    ).not.toHaveClass(/measured-entrance-active/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);

    await page.evaluate(() => {
      const sessionID = 'session-large-transcript';
      const messageID = 'message-large-assistant-active';
      const harnessWindow = window as Window & {
        completionSlotSamples?: Array<{ top: number; slotHeight: number }>;
        __varroE2E?: {
          getSessionMessages?: (sessionId: string) => Array<{ info: Record<string, unknown> }>;
          updateMessageInfo?: (info: Record<string, unknown>) => void;
          updateSessionStatus?: (sessionId: string, status: { type: string }) => void;
        };
      };
      const harness = harnessWindow.__varroE2E;
      const container = document.querySelector<HTMLElement>('.interactive-list')!;
      const anchor = container.querySelector<HTMLElement>(
        '[data-msg-id="message-large-assistant-238"]'
      )!;
      const samples: Array<{ top: number; slotHeight: number }> = [];
      const sample = () => {
        samples.push({
          top: anchor.getBoundingClientRect().top - container.getBoundingClientRect().top,
          slotHeight:
            container
              .querySelector<HTMLElement>('.interactive-loading-row')
              ?.getBoundingClientRect().height ?? 0,
        });
        if (samples.length < 12) requestAnimationFrame(sample);
        else harnessWindow.completionSlotSamples = samples;
      };
      sample();

      const current = harness
        ?.getSessionMessages?.(sessionID)
        .find((entry) => entry.info.id === messageID)?.info;
      if (!current) throw new Error('Active assistant message is missing');
      const info = {
        ...current,
        time: { ...(current.time as object), completed: Date.now() },
      };
      harness?.updateMessageInfo?.(info);
      harness?.updateSessionStatus?.(sessionID, { type: 'idle' });
      window.postMessage(
        { type: 'server/event', payload: { type: 'message.updated', properties: { info } } },
        '*'
      );
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'session.status',
            properties: { sessionID, status: { type: 'idle' } },
          },
        },
        '*'
      );
    });

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as Window & { completionSlotSamples?: unknown }).completionSlotSamples
        )
      )
      .not.toBeUndefined();
    const samples = await page.evaluate(
      () =>
        (
          window as Window & {
            completionSlotSamples?: Array<{ top: number; slotHeight: number }>;
          }
        ).completionSlotSamples ?? []
    );
    expect(
      samples.every((sample) => Math.abs(sample.top - samples[0]!.top) <= 1),
      JSON.stringify(samples)
    ).toBe(true);
    expect(new Set(samples.map((sample) => Math.round(sample.slotHeight))).size).toBe(1);
    await expect(
      page.locator('.trailing-assistant-summary-row').getByLabel('Worked for', { exact: true })
    ).toBeVisible();
  });

  test('keeps the transcript fixed until edit replacement then resumes bottom follow', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);

    const prompt = 'Review large transcript section 239 and keep the UI responsive.';
    await page
      .locator('[data-msg-id="message-large-user-239"]')
      .getByText(prompt, { exact: true })
      .click();
    const inlineComposer = page.locator(
      '.inline-edit-composer-slot [role="textbox"][aria-multiline="true"]'
    );
    await expect(inlineComposer).toBeVisible();
    await inlineComposer.fill('Corrected final prompt with bottom follow restored.');
    await waitForAnimationFrames(page, 6);

    await page.evaluate(() => {
      const harness = window as Window & {
        __sendToExtension?: (message: unknown) => void | Promise<void>;
        editReplacementSamples?: Array<{
          top: number;
          editing: boolean;
          reserveHeight: number;
          replacementVisible: boolean;
          summaryVisible: boolean;
        }>;
      };
      const originalSend = harness.__sendToExtension;
      let delayedDelete = false;
      let replacementMessageId: string | null = null;
      harness.__sendToExtension = async (message) => {
        const request = message as {
          type?: string;
          payload?: {
            method?: string;
            path?: string;
            body?: { messageID?: string };
          };
        };
        const isMessageDelete =
          request.type === 'api/request' &&
          request.payload?.method === 'DELETE' &&
          request.payload.path?.includes('/message/');
        if (!delayedDelete && isMessageDelete) {
          delayedDelete = true;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        if (
          request.type === 'api/request' &&
          request.payload?.method === 'POST' &&
          request.payload.path &&
          new URL(request.payload.path, 'http://varro.test').pathname.endsWith('/prompt_async')
        ) {
          replacementMessageId = request.payload.body?.messageID ?? null;
        }
        await originalSend?.(message);
        if (isMessageDelete) {
          const path = request.payload?.path
            ? new URL(request.payload.path, 'http://varro.test').pathname
            : '';
          const match = path.match(/^\/session\/([^/]+)\/message\/([^/]+)$/);
          if (!match) throw new Error('Edited-message delete path is invalid');
          window.postMessage(
            {
              type: 'server/event',
              payload: {
                type: 'message.removed',
                properties: {
                  sessionID: decodeURIComponent(match[1]!),
                  messageID: decodeURIComponent(match[2]!),
                },
              },
            },
            '*'
          );
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      };

      const container = document.querySelector<HTMLElement>('.interactive-list')!;
      const anchor = container.querySelector<HTMLElement>(
        '[data-msg-id="message-large-assistant-238"]'
      )!;
      const samples: Array<{
        top: number;
        editing: boolean;
        reserveHeight: number;
        replacementVisible: boolean;
        summaryVisible: boolean;
      }> = [];
      let replacementVisibleFrames = 0;
      const scheduleSample = () => {
        // Sample after all frame callbacks so pre-paint anchor corrections are included.
        requestAnimationFrame(() => setTimeout(sample, 0));
      };
      const sample = () => {
        const replacementVisible =
          replacementMessageId !== null &&
          [...container.querySelectorAll<HTMLElement>('[data-msg-id]')].some(
            (element) => element.dataset.msgId === replacementMessageId
          );
        const reserveHeight =
          container
            .querySelector<HTMLElement>('.append-scroll-bottom-reserve')
            ?.getBoundingClientRect().height ?? 0;
        samples.push({
          top: anchor.getBoundingClientRect().top - container.getBoundingClientRect().top,
          editing: container.classList.contains('editing-message'),
          reserveHeight,
          replacementVisible,
          summaryVisible: !!container.querySelector(
            '[data-msg-id="message-large-assistant-239"] .assistant-dialog-summary'
          ),
        });
        replacementVisibleFrames = replacementVisible ? replacementVisibleFrames + 1 : 0;
        if (samples.length < 120 && replacementVisibleFrames < 12) scheduleSample();
        else harness.editReplacementSamples = samples;
      };
      sample();
    });

    await inlineComposer.press('Enter');
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as Window & { editReplacementSamples?: unknown }).editReplacementSamples
        )
      )
      .not.toBeUndefined();
    const samples = await page.evaluate(
      () =>
        (
          window as Window & {
            editReplacementSamples?: Array<{
              top: number;
              editing: boolean;
              reserveHeight: number;
              replacementVisible: boolean;
              summaryVisible: boolean;
            }>;
          }
        ).editReplacementSamples ?? []
    );
    expect(
      samples
        .filter((sample) => sample.editing)
        .every((sample) => Math.abs(sample.top - samples[0]!.top) <= 1),
      JSON.stringify(samples)
    ).toBe(true);
    expect(samples[0]?.editing).toBe(true);
    expect(samples[0]?.summaryVisible).toBe(true);
    expect(
      samples.some((sample) => sample.editing && !sample.summaryVisible),
      JSON.stringify(samples)
    ).toBe(true);
    expect(
      samples.some((sample) => sample.replacementVisible),
      JSON.stringify(samples)
    ).toBe(true);
    expect(
      samples.every((sample) => sample.editing || sample.replacementVisible),
      JSON.stringify(samples)
    ).toBe(true);
    await expect(
      page.getByText('Corrected final prompt with bottom follow restored.', { exact: true })
    ).toBeVisible();
    await expect(page.locator('[data-msg-id="message-large-user-239"]')).toHaveCount(0);
    await expect(page.locator('.interactive-list')).not.toHaveClass(/editing-message/);
    await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
  });

  test('retains a native wheel destination while edit deletion is pending and permits cancellation after refusal', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    const original = list.locator('[data-msg-id="message-large-user-239"]');
    await original
      .getByText('Review large transcript section 239 and keep the UI responsive.')
      .click();
    const editor = page.locator('.inline-edit-composer-slot [role="textbox"]');
    await editor.fill('Rejected replacement');
    await page.evaluate(() => {
      const host = window as Window & {
        __sendToExtension: (message: unknown) => void;
        refuseEditDelete?: () => void;
      };
      const send = host.__sendToExtension;
      host.__sendToExtension = (message) => {
        const request = message as {
          type: string;
          payload?: { id: string; method: string; path: string };
        };
        if (
          request.type !== 'api/request' ||
          request.payload?.method !== 'DELETE' ||
          !request.payload.path.includes('/message/')
        )
          return send(message);
        const { id } = request.payload;
        host.refuseEditDelete = () =>
          window.postMessage(
            { type: 'api/response', payload: { id, error: 'Edit delete refused' } },
            '*'
          );
      };
    });
    await editor.press('Enter');
    await expect.poll(() => page.evaluate(() => 'refuseEditDelete' in window)).toBe(true);
    const box = await list.boundingBox();
    if (!box) throw new Error('Missing transcript');
    await page.mouse.move(box.x + 8, box.y + box.height / 2);
    const before = await list.evaluate((el) => el.scrollTop);
    await page.mouse.wheel(0, -160);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeLessThan(before - 100);
    await expect(list.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
    const marker = list.locator('[data-msg-id="message-large-assistant-238"] p').first();
    const tops = await marker.evaluate(async (el) => {
      const samples = [el.getBoundingClientRect().top];
      for (let i = 0; i < 12; i++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
        samples.push(el.getBoundingClientRect().top);
      }
      return samples;
    });
    expect(
      tops.every((y) => Math.abs(y - tops[0]!) <= 1),
      JSON.stringify(tops)
    ).toBe(true);
    await page.evaluate(() => {
      const refuse = (window as Window & { refuseEditDelete?: () => void }).refuseEditDelete;
      if (!refuse) throw new Error('Missing pending edit deletion');
      refuse();
    });
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(original).toContainText('Review large transcript section 239');
    await expect(list.getByText('Rejected replacement', { exact: true })).toHaveCount(0);
    await expect(list.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
  });

  test('does not move the transcript backward when streamed text moves reasoning into Explored', async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem('varro.showThinking', 'true'));
    await page.goto('/e2e/harness/index.html?scenario=large-transcript&activeReasoningEntrance=1');
    const anchor = page.locator('[data-msg-id="message-large-assistant-238"]');
    const activeReasoning = page.locator('[data-activity-part-id="reasoning-stream-to-text"]');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);

    await page.evaluate(() => {
      const part = {
        id: 'reasoning-stream-to-text',
        sessionID: 'session-large-transcript',
        messageID: 'message-large-assistant-active',
        type: 'reasoning' as const,
        text: 'Preparing the streamed response.',
        time: { start: Date.now() },
      };
      const harness = (
        window as typeof window & {
          __varroE2E?: {
            updateMessagePart?: (updatedPart: Record<string, unknown>) => void;
          };
        }
      ).__varroE2E;
      const textPart = {
        id: 'text-stream-after-reasoning',
        sessionID: part.sessionID,
        messageID: part.messageID,
        type: 'text' as const,
        text: '',
      };
      const laterCommand = {
        id: 'command-after-streamed-reasoning',
        sessionID: part.sessionID,
        messageID: part.messageID,
        type: 'tool',
        callID: 'command-after-streamed-reasoning-call',
        tool: 'bash',
        state: {
          status: 'running',
          input: { command: 'npm run test' },
          title: 'npm run test',
          time: { start: Date.now() + 1 },
        },
      };
      harness?.updateMessagePart?.(part);
      harness?.updateMessagePart?.(textPart);
      harness?.updateMessagePart?.(laterCommand);
      for (const updatedPart of [part, textPart, laterCommand]) {
        window.postMessage(
          {
            type: 'server/event',
            payload: { type: 'message.part.updated', properties: { part: updatedPart } },
          },
          '*'
        );
      }
    });

    await expect(activeReasoning).toBeVisible();
    const laterCommand = page.locator('[data-activity-part-id="command-after-streamed-reasoning"]');
    // Reasoning owns the single preview slot until its text handoff frees it.
    await expect(laterCommand).toHaveCount(0);
    await activeReasoning.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    await waitForAnimationFrames(page, 35);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    const beforeTop = await anchor.evaluate((element) => {
      const container = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
    });

    const samples = await anchor.evaluate(async (element) => {
      const container = element.closest<HTMLElement>('.interactive-list')!;
      const harness = (
        window as typeof window & {
          __varroE2E?: {
            getSessionMessages?: (
              sessionId: string
            ) => Array<{ parts: Array<Record<string, unknown>> }>;
            updateMessagePart?: (updatedPart: Record<string, unknown>) => void;
          };
        }
      ).__varroE2E;
      const reasoning = harness
        ?.getSessionMessages?.('session-large-transcript')
        .flatMap((message) => message.parts)
        .find((part) => part.id === 'reasoning-stream-to-text');
      if (!reasoning) throw new Error('Active reasoning fixture is missing');

      const textPart = {
        id: 'text-stream-after-reasoning',
        sessionID: 'session-large-transcript',
        messageID: 'message-large-assistant-active',
        type: 'text' as const,
        text: '',
      };
      harness?.updateMessagePart?.(textPart);
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part: textPart } },
        },
        '*'
      );
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'message.part.delta',
            properties: {
              sessionID: textPart.sessionID,
              messageID: textPart.messageID,
              partID: textPart.id,
              field: 'text',
              delta: 'Answer.',
            },
          },
        },
        '*'
      );
      const completedReasoning = {
        ...reasoning,
        time: { ...(reasoning.time as object), end: Date.now() },
      };
      harness?.updateMessagePart?.(completedReasoning);
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'message.part.updated',
            properties: { part: completedReasoning },
          },
        },
        '*'
      );

      const frameSamples: Array<{
        top: number;
        scrollTop: number;
        scrollHeight: number;
        activityReserve: number;
        appendReserve: number;
      }> = [];
      for (let frame = 0; frame < 90; frame += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        frameSamples.push({
          top: element.getBoundingClientRect().top - container.getBoundingClientRect().top,
          scrollTop: container.scrollTop,
          scrollHeight: container.scrollHeight,
          activityReserve:
            container.querySelector<HTMLElement>('.activity-exit-bottom-reserve')?.offsetHeight ??
            0,
          appendReserve:
            container.querySelector<HTMLElement>('.append-scroll-bottom-reserve')?.offsetHeight ??
            0,
        });
      }
      return frameSamples;
    });

    expect(
      samples.every(({ top }) => top - beforeTop <= 1.5),
      JSON.stringify({ beforeTop, samples })
    ).toBe(true);
    expect(
      samples.every(({ top }, index) => index === 0 || top - samples[index - 1]!.top <= 1.5),
      JSON.stringify(samples)
    ).toBe(true);
    await expect(activeReasoning).toHaveCount(0);
    await expect(laterCommand).toBeVisible();
    const explored = page
      .locator('[data-assistant-activity-group-key] .assistant-activity-summary')
      .filter({ hasText: 'Explored' })
      .first();
    await expect(explored).toContainText('Explored');
    await explored.click();
    const hiddenReasoning = page
      .locator('.assistant-activity-details')
      .last()
      .locator('.chat-thinking-box');
    await expect(hiddenReasoning).toBeVisible();
    await hiddenReasoning.locator('.thinking-header').click();
    await expect(hiddenReasoning.locator('.thinking-content')).toContainText(
      'Preparing the streamed response.'
    );
  });

  test('does not move a bottom-pinned turn backward when activity groups coalesce', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=tool-cards-large-transcript');
    const list = page.locator('.interactive-list');
    const anchor = page.locator('[data-msg-id="message-tool-cards-user-69"] .user-message-card');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await page.evaluate(() => {
      const sessionID = 'session-tool-cards-large-transcript';
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateSessionStatus?: (id: string, status: { type: 'busy' }) => void };
      };
      harnessWindow.__varroE2E?.updateSessionStatus?.(sessionID, { type: 'busy' });
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
        },
        '*'
      );
    });
    await list.click({ position: { x: 8, y: 8 } });
    await page.keyboard.press('End');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await expect(anchor).toBeVisible();

    const samples = await anchor.evaluate(async (element) => {
      const sessionID = 'session-tool-cards-large-transcript';
      const parentID = 'message-tool-cards-user-69';
      const messageInfo = (id: string, created: number) => ({
        id,
        sessionID,
        role: 'assistant' as const,
        parentID,
        time: { created },
        modelID: 'model-test',
        providerID: 'provider-test',
        mode: 'primary' as const,
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          updateMessageInfo?: (info: ReturnType<typeof messageInfo>) => void;
          updateMessagePart?: (part: Record<string, unknown>) => void;
        };
      };
      const firstInfo = messageInfo('message-cross-step-tools', Date.now());
      const reasoningPart = {
        id: 'message-coalescing-reasoning',
        sessionID,
        messageID: firstInfo.id,
        type: 'reasoning' as const,
        text: 'Planning the parallel inspection.',
        time: { start: Date.now() - 4, end: Date.now() - 3 },
      };
      const activityParts = Array.from({ length: 8 }, (_, index) => ({
        id: `message-cross-step-tool-${index}`,
        sessionID,
        messageID: firstInfo.id,
        type: 'tool' as const,
        callID: `message-cross-step-tool-${index}-call`,
        tool: index === 4 || index === 5 ? 'read' : 'grep',
        state:
          index === 4
            ? {
                status: 'running' as const,
                input: { filePath: `src/file-${index}.ts` },
                title: `Inspect ${index}`,
                time: { start: Date.now() - 2 },
              }
            : {
                status: 'completed' as const,
                input:
                  index === 5 ? { filePath: `src/file-${index}.ts` } : { pattern: `item-${index}` },
                output: 'Completed',
                title: `Inspect ${index}`,
                metadata: {},
                time: { start: Date.now() - 2, end: Date.now() - 1 },
              },
      }));
      harnessWindow.__varroE2E?.updateMessageInfo?.(firstInfo);
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.updated', properties: { info: firstInfo } },
        },
        '*'
      );
      for (const part of [reasoningPart, ...activityParts]) {
        harnessWindow.__varroE2E?.updateMessagePart?.(part);
        window.postMessage(
          {
            type: 'server/event',
            payload: { type: 'message.part.updated', properties: { part } },
          },
          '*'
        );
      }

      const container = element.closest<HTMLElement>('.interactive-list')!;
      const result: number[] = [];
      for (let frame = 0; frame < 120; frame += 1) {
        if (frame === 30) {
          const runningPart = activityParts[4]!;
          const completedPart = {
            ...runningPart,
            state: {
              status: 'completed' as const,
              input: runningPart.state.input,
              output: 'Completed',
              title: runningPart.state.title,
              metadata: {},
              time: { start: Date.now() - 2, end: Date.now() - 1 },
            },
          };
          harnessWindow.__varroE2E?.updateMessagePart?.(completedPart);
          window.postMessage(
            {
              type: 'server/event',
              payload: { type: 'message.part.updated', properties: { part: completedPart } },
            },
            '*'
          );
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        result.push(element.getBoundingClientRect().top - container.getBoundingClientRect().top);
      }
      return result;
    });

    expect(
      samples.every((top, index) => index === 0 || top - samples[index - 1]! <= 1.5),
      JSON.stringify(samples)
    ).toBe(true);
  });

  test('does not push a full transcript backward when send-time panels collapse', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);

    await postWebviewMessage(page, {
      type: 'server/event',
      payload: {
        type: 'todo.updated',
        properties: {
          sessionID: 'session-large-transcript',
          todos: [
            {
              content: 'Completed work from the previous turn',
              status: 'completed',
              priority: 'medium',
            },
          ],
        },
      },
    });
    await expect(page.getByRole('button', { name: /Todos/i })).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await waitForAnimationFrames(page, 6);

    await composer.fill(
      Array.from(
        { length: 8 },
        (_, index) => `Keep the full transcript stable while sending, line ${index + 1}.`
      ).join('\n')
    );
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await waitForAnimationFrames(page, 6);
    await page.evaluate(() => {
      const harness = window as Window & {
        __sendToExtension?: (message: unknown) => void | Promise<void>;
        sendTransitionSamples?: Array<{ previousTop: number; entering: boolean; time: number }>;
      };
      const originalSend = harness.__sendToExtension;
      harness.__sendToExtension = async (message) => {
        const request = message as { type?: string; payload?: { path?: string } };
        if (
          request.type === 'api/request' &&
          request.payload?.path &&
          new URL(request.payload.path, 'http://varro.test').pathname.endsWith('/prompt_async')
        ) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        await originalSend?.(message);
      };

      const container = document.querySelector<HTMLElement>('.interactive-list')!;
      const previousMessage = container.querySelector<HTMLElement>(
        '[data-msg-id="message-large-assistant-239"]'
      )!;
      const previousIds = new Set(
        [...container.querySelectorAll<HTMLElement>('[data-msg-id]')].map(
          (row) => row.dataset.msgId
        )
      );
      const samples: Array<{ previousTop: number; entering: boolean; time: number }> = [
        {
          previousTop:
            previousMessage.getBoundingClientRect().top - container.getBoundingClientRect().top,
          entering: false,
          time: 0,
        },
      ];
      const observer = new MutationObserver(() => {
        const appended = [...container.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
          (row) => !previousIds.has(row.dataset.msgId)
        );
        if (!appended) return;
        observer.disconnect();
        samples[0]!.time = performance.now();

        const sample = (time: number) => {
          samples.push({
            previousTop:
              previousMessage.getBoundingClientRect().top - container.getBoundingClientRect().top,
            entering: appended.classList.contains('measured-entrance-active'),
            time,
          });
          if (samples.length < 25) requestAnimationFrame(sample);
          else harness.sendTransitionSamples = samples;
        };
        requestAnimationFrame(sample);
      });
      observer.observe(container, { childList: true, subtree: true });
    });

    await page.getByLabel('Send (Enter)').click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as Window & { sendTransitionSamples?: unknown }).sendTransitionSamples
        )
      )
      .not.toBeUndefined();

    const samples = await page.evaluate(
      () =>
        (
          window as Window & {
            sendTransitionSamples?: Array<{ previousTop: number; entering: boolean; time: number }>;
          }
        ).sendTransitionSamples ?? []
    );
    const previousTops = samples.map((sample) => sample.previousTop);
    for (let index = 1; index < previousTops.length; index += 1) {
      expect(previousTops[index]!).toBeLessThanOrEqual(previousTops[index - 1]! + 1);
      // The transition has a constant speed, so a dropped frame doubles one step. This sampler runs
      // before the transition in each frame and sees the step of the frame before.
      const elapsed = Math.max(
        samples[index]!.time - samples[index - 1]!.time,
        index > 1 ? samples[index - 1]!.time - samples[index - 2]!.time : 0
      );
      const frames = Math.max(1, elapsed / (1000 / 60));
      expect(
        (previousTops[index - 1]! - previousTops[index]!) / frames,
        JSON.stringify({ index, samples })
      ).toBeLessThan(30);
    }
    expect(samples.every((sample) => !sample.entering)).toBe(true);
    await expect(page.locator('.chat-turn-user').last()).toContainText(
      'Keep the full transcript stable while sending, line 1.'
    );
    // Row rounding can leave one CSS pixel holding the painted position, but no visible gap.
    await expect
      .poll(() =>
        page
          .locator('.append-scroll-bottom-reserve')
          .evaluateAll((reserves) =>
            reserves.reduce((total, row) => total + row.getBoundingClientRect().height, 0)
          )
      )
      .toBeLessThanOrEqual(1);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);
  });

  for (const change of ['clear', 'complete'] as const) {
    test(`reserves todo space before an automatic ${change}`, async ({ page }, testInfo) => {
      await page.goto('/e2e/harness/index.html?scenario=large-transcript');
      const list = page.locator('.interactive-list');
      await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
      await postWebviewMessage(page, {
        type: 'server/event',
        payload: {
          type: 'todo.updated',
          properties: {
            sessionID: 'session-large-transcript',
            todos: Array.from({ length: 7 }, (_, index) => ({
              content: `Automatic work item ${index}`,
              status: index === 0 ? 'in_progress' : 'pending',
              priority: 'medium',
            })),
          },
        },
      });
      await expect(page.locator('.todo-block-list')).toBeVisible();
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
      await waitForAnimationFrames(page, 6);
      const samples = await list.evaluate(async (element, finishTodos) => {
        const marker = element.querySelector<HTMLElement>(
          '[data-msg-id="message-large-assistant-239"] .rendered-markdown'
        )!;
        const input = document.querySelector('.interactive-input-part')!;
        const result: Array<{
          source: string;
          top: number;
          scrollTop: number;
          height: number;
          client: number;
          connected: boolean;
        }> = [];
        const record = (source: string) =>
          result.push({
            source,
            top: marker.getBoundingClientRect().top,
            scrollTop: element.scrollTop,
            height: element.scrollHeight,
            client: element.clientHeight,
            connected: marker.isConnected,
          });
        record('before');
        const observer = new MutationObserver(() => record('mutation'));
        observer.observe(input, { childList: true, subtree: true });
        window.postMessage(
          {
            type: 'server/event',
            payload: {
              type: 'todo.updated',
              properties: {
                sessionID: 'session-large-transcript',
                todos: finishTodos
                  ? Array.from({ length: 7 }, (_, index) => ({
                      content: `Automatic work item ${index}`,
                      status: 'completed',
                      priority: 'medium',
                    }))
                  : [],
              },
            },
          },
          '*'
        );
        for (let frame = 0; frame < 60; frame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          record('frame');
        }
        observer.disconnect();
        return result;
      }, change === 'complete');
      await testInfo.attach('automatic-todo-collapse.json', {
        body: JSON.stringify(samples, null, 2),
        contentType: 'application/json',
      });
      await expect(page.locator('.todo-block-list')).toHaveCount(0);
      expect(samples.every((sample) => sample.connected)).toBe(true);
      expect(
        samples.filter((sample) => Math.abs(sample.top - samples[0]!.top) > 1.5),
        JSON.stringify({ before: samples[0], after: samples.at(-1) })
      ).toEqual([]);
    });
  }

  test('keeps the transcript anchored when the todo list collapses', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    const previousMessage = page.locator('[data-msg-id="message-large-assistant-239"]');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

    await postWebviewMessage(page, {
      type: 'server/event',
      payload: {
        type: 'todo.updated',
        properties: {
          sessionID: 'session-large-transcript',
          todos: Array.from({ length: 7 }, (_, index) => ({
            content: `Remaining work item ${index + 1}`,
            status: index === 0 ? 'in_progress' : 'pending',
            priority: 'medium',
          })),
        },
      },
    });

    const todoBlock = page.locator('.todo-block:not(.changed-files-block)');
    const todoToggle = page.getByRole('button', { name: /Todos/i });
    const getTodoListGeometry = () =>
      todoBlock.evaluate((block) => {
        const todoList = block.querySelector<HTMLElement>('.todo-block-list');
        if (!todoList) throw new Error('Expanded todo list is missing');
        return {
          rightInset: block.getBoundingClientRect().right - todoList.getBoundingClientRect().right,
          clientHeight: todoList.clientHeight,
          scrollHeight: todoList.scrollHeight,
        };
      });
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');
    const initialTodoGeometry = await getTodoListGeometry();
    expect(initialTodoGeometry.scrollHeight).toBeGreaterThan(initialTodoGeometry.clientHeight);
    expect(initialTodoGeometry.rightInset).toBeCloseTo(2, 1);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await waitForAnimationFrames(page, 6);

    const previousTop = await previousMessage.evaluate(
      (element) =>
        element.getBoundingClientRect().top -
        element.closest('.interactive-list')!.getBoundingClientRect().top
    );
    await todoToggle.click();

    const samples = await sampleMessageTopAcrossFrames(list, 'message-large-assistant-239', 12);
    expect(
      samples.every((sample) => sample !== null && Math.abs(sample - previousTop) <= 1),
      JSON.stringify({ previousTop, samples })
    ).toBe(true);
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
    const reserve = page.locator('.append-scroll-bottom-reserve');
    await expect(reserve).toBeVisible();
    const firstReserveHeight = await reserve.evaluate(
      (element) => element.getBoundingClientRect().height
    );

    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');
    const reopenedTodoGeometry = await getTodoListGeometry();
    expect(reopenedTodoGeometry.scrollHeight).toBeGreaterThan(reopenedTodoGeometry.clientHeight);
    expect(reopenedTodoGeometry.rightInset).toBeCloseTo(2, 1);
    const expansionSamples = await sampleMessageTopAcrossFrames(
      list,
      'message-large-assistant-239',
      12
    );
    expect(
      expansionSamples.every((sample) => sample !== null && Math.abs(sample - previousTop) <= 1)
    ).toBe(true);
    await expect(reserve).toHaveCount(0);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);

    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(reserve).toBeVisible();
    const secondReserveHeight = await reserve.evaluate(
      (element) => element.getBoundingClientRect().height
    );
    expect(Math.abs(secondReserveHeight - firstReserveHeight)).toBeLessThanOrEqual(1);

    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(reserve).toHaveCount(0);
    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(reserve).toBeVisible();
    const thirdReserveHeight = await reserve.evaluate(
      (element) => element.getBoundingClientRect().height
    );
    expect(Math.abs(thirdReserveHeight - firstReserveHeight)).toBeLessThanOrEqual(1);

    const detachedAnchor = await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 300);
      const containerRect = element.getBoundingClientRect();
      const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
      });
      if (!row?.dataset.msgId) throw new Error('Detached todo anchor is missing');
      const anchor = {
        id: row.dataset.msgId,
        top: row.getBoundingClientRect().top - containerRect.top,
      };
      element.dispatchEvent(new Event('scroll'));
      return anchor;
    });
    await expect(reserve).toHaveCount(0);
    const detachedSamples = await sampleMessageTopAcrossFrames(list, detachedAnchor.id, 3);
    expect(
      detachedSamples.every((top) => top !== null && Math.abs(top - detachedAnchor.top) <= 1),
      JSON.stringify({ detachedAnchor, detachedSamples })
    ).toBe(true);
  });

  test('reuses free transcript space when the todo list collapses', async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=restored-session');
    await expect(page.locator('[data-msg-id="message-restored-assistant"]')).toBeVisible();

    await postWebviewMessage(page, {
      type: 'server/event',
      payload: {
        type: 'todo.updated',
        properties: {
          sessionID: 'session-restored',
          todos: Array.from({ length: 4 }, (_, index) => ({
            content: `Remaining work item ${index + 1}`,
            status: index === 0 ? 'in_progress' : 'pending',
            priority: 'medium',
          })),
        },
      },
    });

    const todoToggle = page.getByRole('button', { name: /Todos/i });
    const list = page.locator('.interactive-list');
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');
    const expandedOverflow = await list.evaluate(async (element) => {
      const track = element.querySelector<HTMLElement>('.interactive-list-track');
      if (!track) throw new Error('Message track is missing');
      track.style.minHeight = `${element.clientHeight + 30}px`;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      element.scrollTop = element.scrollHeight;
      element.dispatchEvent(new Event('scroll'));
      return element.scrollHeight - element.clientHeight;
    });
    expect(expandedOverflow).toBeGreaterThan(5);
    expect(expandedOverflow).toBeLessThan(60);

    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
    await waitForAnimationFrames(page, 3);
    await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);

    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');
    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
    await waitForAnimationFrames(page, 3);
    await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
  });

  test('manual scroll up disengages auto-scroll', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await waitForAnimationFrame(page);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 300);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrame(page);

    const metrics = await getScrollMetrics(page, '.interactive-list');
    expect(metrics.distanceFromBottom).toBeGreaterThan(190);
  });

  test('small upward wheel from bottom does not snap back', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    const anchor = await getVisibleMessageAnchor(list);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -48, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 48);
      element.dispatchEvent(new Event('scroll'));
    });

    await page.waitForTimeout(260);
    const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 3);
    expect(
      samples.every((top) => top !== null && Math.abs(top - anchor.top - 48) < 3),
      JSON.stringify({ anchor, samples })
    ).toBe(true);
    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      30
    );
  });

  test('scrolls upward through a large transcript without virtualized content jumps', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    for (let index = 0; index < 60; index += 1) {
      const anchor = await getVisibleMessageAnchor(list);
      if (anchor.scrollTop < 180) break;

      await list.evaluate((element) => {
        const target = Math.max(0, element.scrollTop - 180);
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -180, bubbles: true }));
        element.scrollTop = target;
        element.dispatchEvent(new Event('scroll'));
      });
      const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 3);
      expect(
        samples.every((top) => top !== null),
        JSON.stringify({ index, anchor, samples })
      ).toBe(true);
      const settledTop = samples.at(-1)!;
      expect(Math.abs(settledTop! - anchor.top - 180), `wheel step ${index}`).toBeLessThan(4);
      for (const top of samples.slice(1)) {
        expect(Math.abs(top! - settledTop!), `settling step ${index}`).toBeLessThan(1.5);
      }
    }
  });

  test('mouse wheel upward from mid transcript never jumps backward', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await expect(page.locator('[data-msg-id="message-large-assistant-239"]')).toBeInViewport();
    await waitForAnimationFrames(page, 12);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
      element.scrollTop = Math.floor(element.scrollHeight / 2);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 3);

    const box = await list.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);

    for (let index = 0; index < 18; index += 1) {
      const anchor = await getVisibleMessageAnchor(list);
      if (anchor.scrollTop < 180) break;
      await page.mouse.wheel(0, -180);
      const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 3);
      expect(
        samples.every((top) => top !== null),
        JSON.stringify({ index, anchor, samples })
      ).toBe(true);
      const settledTop = samples.at(-1)!;
      expect(Math.abs(settledTop! - anchor.top - 180), `wheel step ${index}`).toBeLessThan(4);
      for (const top of samples.slice(1)) {
        expect(Math.abs(top! - settledTop!), `settling step ${index}`).toBeLessThan(1.5);
      }
    }
  });

  test('heterogeneous long chat scrolls upward without screen-sized jumps', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=heterogeneous-large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    const box = await list.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);

    for (let index = 0; index < 35; index += 1) {
      await waitForAnimationFrames(page, 2);
      const before = await getVisibleMessageAnchor(list);
      if (before.scrollTop < 180) break;

      await page.mouse.wheel(0, -180);
      const tops = await sampleMessageTopAcrossFrames(list, before.id, 4);
      expect(
        tops.every((top) => top !== null),
        JSON.stringify({ index, before, tops })
      ).toBe(true);
      const settledTop = tops.at(-1)!;
      expect(Math.abs(settledTop! - before.top - 180), `wheel step ${index}`).toBeLessThan(4);
      for (const top of tops.slice(1)) {
        expect(Math.abs(top! - settledTop!), `settling step ${index}`).toBeLessThan(1.5);
      }
    }
  });

  test('restores the same compact tool row after measured reflow settles', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=tool-cards-large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect
      .poll(() => list.evaluate((element) => element.querySelectorAll('[data-msg-id]').length))
      .toBeLessThan(60);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) * 0.7);
      element.dispatchEvent(new Event('scroll'));
    });

    await waitForAnimationFrames(page, 2);
    const beforeReflow = await getVisibleMessageAnchor(list);
    await page.addStyleTag({
      content: `
        .tool-invocation-header,
        .file-read-card-header,
        .file-change-card-header,
        .thinking-header {
          padding-block: 9px !important;
        }
      `,
    });
    const reflowSamples = await sampleMessageTopAcrossFrames(list, beforeReflow.id, 8);
    expect(
      reflowSamples.every((top) => top !== null),
      JSON.stringify(reflowSamples)
    ).toBe(true);
    // The first RAF callback can precede the coalesced measurement correction in the same
    // pre-paint turn; the settled frames must restore the original visible position.
    for (const top of reflowSamples.slice(1)) {
      expect(Math.abs(top! - beforeReflow.top)).toBeLessThan(1.5);
    }

    for (let step = 0; step < 20; step += 1) {
      await list.evaluate((element) => {
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -180, bubbles: true }));
        element.scrollTop = Math.max(0, element.scrollTop - 180);
        element.dispatchEvent(new Event('scroll'));
      });
      const anchor = await getVisibleMessageAnchor(list);
      const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 6);
      for (const top of samples) {
        expect(top).not.toBeNull();
        expect(Math.abs(top! - anchor.top)).toBeLessThan(1.5);
      }
    }
  });

  test('keeps a detached anchor stable when an offscreen active tool joins Explored', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=tool-cards-large-transcript&activeTray=1');
    const list = page.locator('.interactive-list');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect
      .poll(() => list.evaluate((element) => element.querySelectorAll('[data-msg-id]').length))
      .toBeLessThan(60);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) * 0.7);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 2);
    const anchor = await getVisibleMessageAnchor(list);

    await page.evaluate(() => {
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          getSessionMessages?: (id: string) => Array<{ parts: Array<Record<string, unknown>> }>;
          updateMessagePart?: (part: Record<string, unknown>) => void;
        };
      };
      const part = harnessWindow.__varroE2E
        ?.getSessionMessages?.('session-tool-cards-large-transcript')
        .flatMap((message) => message.parts)
        .find((candidate) => candidate.id === 'message-tool-cards-assistant-20-tool');
      if (!part) throw new Error('Virtualized active tool fixture is missing');
      const previousState = part.state as Record<string, unknown>;
      part.state = {
        status: 'completed',
        input: previousState.input,
        output: 'Found matches',
        title: 'Search virtualized activity',
        metadata: {},
        time: { start: Date.now() - 1_000, end: Date.now() },
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(part);
    });

    // Cover the full active hold, exit animation, and grouped settle window.
    const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 200);
    expect(
      samples.every((top) => top !== null),
      JSON.stringify({ anchor, samples })
    ).toBe(true);
    expect(
      samples.every((top) => Math.abs(top! - anchor.top) < 1.5),
      JSON.stringify({ anchor, samples })
    ).toBe(true);
  });

  test('keeps trailing active-tool space until streamed content replaces it', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards-large-transcript&activeTray=1&activeTrayIndex=69'
    );
    const activeItem = page.locator(
      '[data-activity-part-id="message-tool-cards-assistant-69-tool"]'
    );
    const loadingRow = page.locator('.interactive-loading-row');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(activeItem).toBeVisible();
    await activeItem.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await page.waitForTimeout(1_250);
    // Establish the exact bottom before capturing a subpixel-stability baseline. Live events
    // otherwise finish the initial one-pixel follow offset before the exit has even started.
    await page.locator('.interactive-list').evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 4);
    const anchor = await getVisibleMessageAnchor(page.locator('.interactive-list'));
    const exploredTop = await page
      .locator('.assistant-activity-summary')
      .last()
      .evaluate((summary) => {
        const container = summary.closest<HTMLElement>('.interactive-list');
        if (!container) throw new Error('Activity summary container is missing');
        return summary.getBoundingClientRect().top - container.getBoundingClientRect().top;
      });

    const { exitSamples, exploredSamples, sawExit, remainingItems } = await page
      .locator('.interactive-list')
      .evaluate(async (element, anchorId) => {
        const harnessWindow = window as typeof window & {
          __varroE2E?: {
            getSessionMessages?: (id: string) => Array<{ parts: Array<Record<string, unknown>> }>;
            updateMessagePart?: (part: Record<string, unknown>) => void;
          };
        };
        const part = harnessWindow.__varroE2E
          ?.getSessionMessages?.('session-tool-cards-large-transcript')
          .flatMap((message) => message.parts)
          .find((candidate) => candidate.id === 'message-tool-cards-assistant-69-tool');
        if (!part) throw new Error('Trailing active tool fixture is missing');
        const previousState = part.state as Record<string, unknown>;
        part.state = {
          status: 'completed',
          input: previousState.input,
          output: 'Found matches',
          title: 'Search virtualized activity',
          metadata: {},
          time: { start: Date.now() - 1_000, end: Date.now() },
        };
        harnessWindow.__varroE2E?.updateMessagePart?.(part);
        // Persistence updates alone wait for polling. Deliver the event and sample in the same
        // browser turn so retention, exit, and the reserve handoff cannot escape the assertions.
        window.postMessage(
          { type: 'server/event', payload: { type: 'message.part.updated', properties: { part } } },
          '*'
        );
        const rowTops: Array<number | null> = [];
        const summaryTops: Array<number | null> = [];
        let observedExit = false;
        const started = performance.now();
        while (performance.now() - started < 3_000) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const row = element.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(anchorId)}"]`);
          const summary = element.querySelector<HTMLElement>(
            '[data-msg-id="message-tool-cards-assistant-69"] .assistant-activity-summary'
          );
          const top = element.getBoundingClientRect().top;
          rowTops.push(row ? row.getBoundingClientRect().top - top : null);
          summaryTops.push(summary ? summary.getBoundingClientRect().top - top : null);
          observedExit ||= !!element.querySelector('.assistant-active-activity-item.is-exiting');
        }
        return {
          exitSamples: rowTops,
          exploredSamples: summaryTops,
          sawExit: observedExit,
          remainingItems: element.querySelectorAll('.assistant-active-activity-item').length,
        };
      }, anchor.id);
    expect(sawExit).toBe(false);
    expect(remainingItems).toBe(0);
    expect(
      exitSamples.every((top) => top !== null && Math.abs(top - anchor.top) <= 1.5),
      JSON.stringify({ anchor, exitSamples })
    ).toBe(true);
    expect(
      exploredSamples.every((top) => top !== null && Math.abs(top - exploredTop) <= 0.1),
      JSON.stringify({ exploredTop, exploredSamples })
    ).toBe(true);
    await expect(activeItem).toHaveCount(0, { timeout: 5_000 });
    await expect(page.locator('.activity-exit-bottom-reserve')).toHaveCount(0);
    const appendReserve = page.locator('.append-scroll-bottom-reserve');
    await expect(appendReserve).toBeVisible();
    expect(
      await appendReserve.evaluate((element) => element.getBoundingClientRect().height)
    ).toBeGreaterThan(5);

    const settledGap = await page
      .locator('.assistant-activity-summary')
      .last()
      .evaluate(
        (summary, loading) => {
          const summaryBox = summary.getBoundingClientRect();
          const loadingBox = (loading as HTMLElement)
            .querySelector<HTMLElement>('.loading-verb')!
            .getBoundingClientRect();
          return loadingBox.top - summaryBox.bottom;
        },
        await loadingRow.elementHandle()
      );
    expect(settledGap).toBeGreaterThanOrEqual(10);
    expect(settledGap).toBeLessThanOrEqual(14.5);

    await page.evaluate(() => {
      const part = {
        id: 'message-tool-cards-assistant-69-text-streaming',
        sessionID: 'session-tool-cards-large-transcript',
        messageID: 'message-tool-cards-assistant-69',
        type: 'text' as const,
        text: '',
      };
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateMessagePart?: (updatedPart: unknown) => void };
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(part);
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part } },
        },
        '*'
      );
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'message.part.delta',
            properties: {
              sessionID: part.sessionID,
              messageID: part.messageID,
              partID: part.id,
              field: 'text',
              delta: Array.from(
                { length: 12 },
                (_, index) => `Streamed replacement line ${index + 1}.`
              ).join('\n\n'),
            },
          },
        },
        '*'
      );
    });

    await expect(appendReserve).toHaveCount(0);
  });

  test('resumes bottom follow after the trailing activity settle window', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards-large-transcript&activeTray=1&activeTrayIndex=69'
    );
    const activeItem = page.locator(
      '[data-activity-part-id="message-tool-cards-assistant-69-tool"]'
    );
    await expect(activeItem).toBeVisible();
    await activeItem.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    await page.waitForTimeout(1_250);

    await page.evaluate(() => {
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          getSessionMessages?: (id: string) => Array<{ parts: Array<Record<string, unknown>> }>;
          updateMessagePart?: (part: Record<string, unknown>) => void;
        };
      };
      const part = harnessWindow.__varroE2E
        ?.getSessionMessages?.('session-tool-cards-large-transcript')
        .flatMap((message) => message.parts)
        .find((candidate) => candidate.id === 'message-tool-cards-assistant-69-tool');
      if (!part) throw new Error('Trailing active tool fixture is missing');
      const previousState = part.state as Record<string, unknown>;
      part.state = {
        status: 'completed',
        input: previousState.input,
        output: 'Found matches',
        title: 'Search virtualized activity',
        metadata: {},
        time: { start: Date.now() - 1_000, end: Date.now() },
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(part);
      window.postMessage(
        { type: 'server/event', payload: { type: 'message.part.updated', properties: { part } } },
        '*'
      );
    });

    await expect(activeItem).toHaveCount(0, { timeout: 5_000 });
    await waitForAnimationFrames(page, 40);
    await page.evaluate(() => {
      const part = {
        id: 'message-tool-cards-assistant-69-committed-text',
        sessionID: 'session-tool-cards-large-transcript',
        messageID: 'message-tool-cards-assistant-69',
        type: 'text' as const,
        text: Array.from(
          { length: 24 },
          (_, index) => `Committed follow-up line ${index + 1} expands after activity settles.`
        ).join('\n\n'),
      };
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateMessagePart?: (updatedPart: unknown) => void };
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(part);
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part } },
        },
        '*'
      );
    });

    await expect(
      page.getByText('Committed follow-up line 24 expands after activity settles.')
    ).toBeVisible();
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
  });

  for (const promptLines of [10, 30]) {
    test(`keeps first-turn Explored fixed across mixed multi-activity exits (${promptLines} lines)`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(60_000);
      await page.setViewportSize({ width: 504, height: 800 });
      await page.goto('/e2e/harness/index.html?scenario=blank');
      await page.evaluate(() => {
        const harnessWindow = window as typeof window & {
          __sendToExtension?: (message: unknown) => void | Promise<void>;
          __varroE2E?: {
            getSessionMessages?: (sessionId: string) => Array<{
              info: Record<string, unknown>;
              parts: Array<Record<string, unknown>>;
            }>;
            updateMessageInfo?: (info: Record<string, unknown>) => void;
            updateMessagePart?: (part: Record<string, unknown>) => void;
            updateSessionStatus?: (sessionId: string, status: { type: 'busy' | 'idle' }) => void;
          };
          firstTurnActivityFixture?: {
            sessionId: string;
            info: Record<string, unknown>;
            running: Array<Record<string, unknown>>;
          };
        };
        const originalSend = harnessWindow.__sendToExtension;
        harnessWindow.__sendToExtension = async (message) => {
          const request = message as {
            type?: string;
            payload?: { path?: string; body?: Record<string, unknown> };
          };
          const path = request.payload?.path
            ? new URL(request.payload.path, 'http://varro.test').pathname
            : '';
          const match = path.match(/^\/session\/([^/]+)\/prompt_async$/);
          if (request.type !== 'api/request' || !match) {
            await originalSend?.(message);
            return;
          }

          const sessionId = decodeURIComponent(match[1]!);
          await originalSend?.(message);
          const assistant = harnessWindow.__varroE2E
            ?.getSessionMessages?.(sessionId)
            .findLast((entry) => entry.info.role === 'assistant');
          if (!assistant) throw new Error('Persisted first-turn assistant is missing');
          const info: Record<string, unknown> = {
            ...assistant.info,
            time: { created: Date.now() },
          };
          delete info.finish;
          const completed = {
            id: 'message-first-turn-activity-read',
            sessionID: sessionId,
            messageID: String(info.id),
            type: 'tool',
            callID: 'message-first-turn-activity-read-call',
            tool: 'read',
            state: {
              status: 'completed',
              input: { filePath: 'src/webview/components/MessageList.tsx' },
              output: 'source',
              title: 'Read MessageList',
              metadata: {},
              time: { start: Date.now() - 2, end: Date.now() - 1 },
            },
          };
          const running = Array.from({ length: 3 }, (_, index) => ({
            id: `message-first-turn-activity-command-${index}`,
            sessionID: sessionId,
            messageID: String(info.id),
            type: 'tool',
            callID: `message-first-turn-activity-command-${index}-call`,
            tool: 'bash',
            state: {
              status: 'running',
              input: { command: `npm run test:${index}` },
              title: `npm run test:${index}`,
              time: { start: Date.now() + index },
            },
          }));
          harnessWindow.firstTurnActivityFixture = { sessionId, info, running };
          harnessWindow.__varroE2E?.updateSessionStatus?.(sessionId, { type: 'busy' });
          harnessWindow.__varroE2E?.updateMessageInfo?.(info);
          harnessWindow.__varroE2E?.updateMessagePart?.(completed);
          for (const part of running) harnessWindow.__varroE2E?.updateMessagePart?.(part);
          for (const payload of [
            {
              type: 'session.status',
              properties: { sessionID: sessionId, status: { type: 'busy' } },
            },
            { type: 'message.updated', properties: { info } },
            { type: 'message.part.updated', properties: { part: completed } },
            ...running.map((part) => ({
              type: 'message.part.updated',
              properties: { part },
            })),
          ]) {
            window.postMessage({ type: 'server/event', payload }, '*');
          }
        };
      });

      const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
      await composer.fill(
        Array.from(
          { length: promptLines },
          // Keep the 10-line fixture below the overflow boundary, including the echoed response.
          (_, index) => `Keep Explored fixed after completion, line ${index + 1}.`
        ).join('\n')
      );
      await page.getByLabel('Send (Enter)').click();

      const list = page.locator('.interactive-list');
      const summary = page.locator('.assistant-activity-summary').last();
      const activeItems = page.locator(
        '[data-activity-part-id^="message-first-turn-activity-command-"]'
      );
      await expect(summary).toContainText('Explored: 1 file');
      await expect(activeItems).toHaveCount(1);
      await activeItems.last().evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
      });
      // A zero bottom gap can precede the mock response's progressive text reveal.
      // Wait for that text above Explored before measuring unrelated activity exits.
      const assistantText = await page.evaluate(() => {
        const harnessWindow = window as typeof window & {
          firstTurnActivityFixture?: { info: { id?: string }; sessionId: string };
          __varroE2E?: {
            getSessionMessages?: (sessionId: string) => Array<{
              info: { id: string };
              parts: Array<{ type: string; text?: string }>;
            }>;
          };
        };
        const turn = harnessWindow.firstTurnActivityFixture;
        const assistant =
          turn &&
          harnessWindow.__varroE2E
            ?.getSessionMessages?.(turn.sessionId)
            .find((entry) => entry.info.id === turn.info.id);
        if (!assistant) throw new Error('First-turn response is missing');
        return {
          id: assistant.info.id,
          text: assistant.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join(''),
        };
      });
      await expect(
        page.locator(`[data-msg-id="${assistantText.id}"] .rendered-markdown`)
      ).toHaveText(assistantText.text);
      await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
      const before = await summary.evaluate((element) => {
        const container = element.closest<HTMLElement>('.interactive-list');
        if (!container) throw new Error('Explored container is missing');
        return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
      });
      const initialGeometry = await list.evaluate((element) => ({
        scrollTop: element.scrollTop,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        rows: Array.from(element.querySelectorAll<HTMLElement>('[data-msg-id]')).map((row) => ({
          id: row.dataset.msgId,
          height: row.getBoundingClientRect().height,
        })),
      }));
      expect(
        initialGeometry.scrollHeight > initialGeometry.clientHeight,
        JSON.stringify(initialGeometry)
      ).toBe(promptLines === 30);
      const completeAndSample = (indexes: number[]) =>
        list.evaluate(async (element, completedIndexes) => {
          const harnessWindow = window as typeof window & {
            __varroE2E?: { updateMessagePart?: (part: Record<string, unknown>) => void };
            firstTurnActivityFixture?: { running: Array<Record<string, unknown>> };
          };
          const fixture = harnessWindow.firstTurnActivityFixture;
          if (!fixture) throw new Error('First-turn activity fixture is missing');
          for (const index of completedIndexes) {
            const running = fixture.running[index];
            if (!running) throw new Error(`Running activity ${index} is missing`);
            const previousState = running.state as Record<string, unknown>;
            const completed = {
              ...running,
              state: {
                status: 'completed',
                input: previousState.input,
                output: 'Passed',
                title: previousState.title,
                metadata: {},
                time: { start: Date.now() - 1_000, end: Date.now() },
              },
            };
            fixture.running[index] = completed;
            harnessWindow.__varroE2E?.updateMessagePart?.(completed);
            window.postMessage(
              {
                type: 'server/event',
                payload: { type: 'message.part.updated', properties: { part: completed } },
              },
              '*'
            );
          }

          const tops: Array<number | null> = [];
          for (let frame = 0; frame < 150; frame += 1) {
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => setTimeout(resolve, 0))
            );
            const summaries = element.querySelectorAll<HTMLElement>('.assistant-activity-summary');
            const explored = summaries[summaries.length - 1];
            tops.push(
              explored
                ? explored.getBoundingClientRect().top - element.getBoundingClientRect().top
                : null
            );
          }
          return tops;
        }, indexes);

      const shuffledSamples = await completeAndSample([2]);
      expect(
        shuffledSamples.every((top) => top !== null && Math.abs(top - before) <= 1),
        JSON.stringify({ before, shuffledSamples })
      ).toBe(true);
      await expect(activeItems).toHaveCount(1);

      const groupedSamples = await completeAndSample([0, 1]);
      expect(
        groupedSamples.every((top) => top !== null && Math.abs(top - before) <= 1),
        JSON.stringify({ before, groupedSamples })
      ).toBe(true);
      await expect(activeItems).toHaveCount(0);

      await page.evaluate(() => {
        const harnessWindow = window as typeof window & {
          __varroE2E?: { updateMessagePart?: (part: Record<string, unknown>) => void };
          firstTurnActivityFixture?: {
            sessionId: string;
            info: Record<string, unknown>;
            running: Array<Record<string, unknown>>;
          };
        };
        const fixture = harnessWindow.firstTurnActivityFixture;
        if (!fixture) throw new Error('First-turn activity fixture is missing');
        const next = Array.from({ length: 3 }, (_, offset) => {
          const index = fixture.running.length + offset;
          return {
            id: `message-first-turn-activity-command-${index}`,
            sessionID: fixture.sessionId,
            messageID: String(fixture.info.id),
            type: 'tool',
            callID: `message-first-turn-activity-command-${index}-call`,
            tool: 'bash',
            state: {
              status: 'running',
              input: { command: `npm run test:${index}` },
              title: `npm run test:${index}`,
              time: { start: Date.now() + offset },
            },
          };
        });
        fixture.running.push(...next);
        for (const part of next) {
          harnessWindow.__varroE2E?.updateMessagePart?.(part);
          window.postMessage(
            {
              type: 'server/event',
              payload: { type: 'message.part.updated', properties: { part } },
            },
            '*'
          );
        }
      });

      await expect(activeItems).toHaveCount(1);
      await activeItems.last().evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
      });
      const allAtOnceSamples = await completeAndSample([3, 4, 5]);
      expect(
        allAtOnceSamples.every((top) => top !== null && Math.abs(top - before) <= 1),
        JSON.stringify({ before, allAtOnceSamples })
      ).toBe(true);
      await expect(activeItems).toHaveCount(0);

      const reserve = page.locator('.append-scroll-bottom-reserve');
      await testInfo.attach('first-turn-reserve-geometry', {
        body: JSON.stringify(
          await list.evaluate((element) => ({
            scrollTop: element.scrollTop,
            scrollHeight: element.scrollHeight,
            clientHeight: element.clientHeight,
            reserves: [...element.querySelectorAll<HTMLElement>('[class*="reserve"]')].map(
              (item) => ({
                className: item.className,
                height: item.getBoundingClientRect().height,
              })
            ),
          }))
        ),
        contentType: 'application/json',
      });
      if (promptLines === 30) await expect(reserve).toBeVisible();

      const samples = await list.evaluate(async (element) => {
        const harnessWindow = window as typeof window & {
          __varroE2E?: {
            updateMessageInfo?: (info: Record<string, unknown>) => void;
            updateSessionStatus?: (sessionId: string, status: { type: 'idle' }) => void;
          };
          firstTurnActivityFixture?: {
            sessionId: string;
            info: Record<string, unknown>;
          };
        };
        const fixture = harnessWindow.firstTurnActivityFixture;
        if (!fixture) throw new Error('First-turn activity fixture is missing');
        const completedInfo = {
          ...fixture.info,
          time: { created: Date.now() - 2_000, completed: Date.now() },
          finish: 'stop',
        };
        harnessWindow.__varroE2E?.updateMessageInfo?.(completedInfo);
        harnessWindow.__varroE2E?.updateSessionStatus?.(fixture.sessionId, { type: 'idle' });
        window.postMessage(
          {
            type: 'server/event',
            payload: { type: 'message.updated', properties: { info: completedInfo } },
          },
          '*'
        );
        window.postMessage(
          {
            type: 'server/event',
            payload: {
              type: 'session.status',
              properties: { sessionID: fixture.sessionId, status: { type: 'idle' } },
            },
          },
          '*'
        );

        const result: Array<{ top: number | null; reserveHeight: number }> = [];
        for (let frame = 0; frame < 30; frame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
          const summaries = element.querySelectorAll<HTMLElement>('.assistant-activity-summary');
          const explored = summaries[summaries.length - 1];
          result.push({
            top: explored
              ? explored.getBoundingClientRect().top - element.getBoundingClientRect().top
              : null,
            reserveHeight:
              element
                .querySelector<HTMLElement>('.append-scroll-bottom-reserve')
                ?.getBoundingClientRect().height ?? 0,
          });
        }
        return result;
      });

      expect(
        samples.every((sample) => sample.top !== null && Math.abs(sample.top - before) <= 1),
        JSON.stringify({ before, samples })
      ).toBe(true);
      if (promptLines === 30) {
        expect(
          samples.every((sample) => sample.reserveHeight > 0.5),
          JSON.stringify(samples)
        ).toBe(true);
      }
    });
  }

  test('uses trailing activity reserve for the next active tool', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards-large-transcript&activeTray=1&activeTrayIndex=69'
    );
    const list = page.locator('.interactive-list');
    const initialItem = page.locator(
      '[data-activity-part-id="message-tool-cards-assistant-69-tool"]'
    );
    await expect(initialItem).toBeVisible();
    await initialItem.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    await page.evaluate(() => {
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateMessagePart?: (updatedPart: unknown) => void };
      };
      for (let index = 1; index <= 2; index += 1) {
        const part = {
          id: `message-tool-cards-assistant-69-initial-tool-${index}`,
          sessionID: 'session-tool-cards-large-transcript',
          messageID: 'message-tool-cards-assistant-69',
          type: 'tool' as const,
          callID: `message-tool-cards-assistant-69-initial-tool-${index}-call`,
          tool: 'bash',
          state: {
            status: 'running' as const,
            input: { command: `npm run initial-check-${index}` },
            title: `npm run initial-check-${index}`,
            time: { start: Date.now() + index },
          },
        };
        harnessWindow.__varroE2E?.updateMessagePart?.(part);
        window.postMessage(
          {
            type: 'server/event',
            payload: { type: 'message.part.updated', properties: { part } },
          },
          '*'
        );
      }
    });
    const activeItems = page.locator('.assistant-active-activity-item');
    await expect(activeItems).toHaveCount(1);
    await page.waitForTimeout(1_250);

    await page.evaluate(() => {
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          getSessionMessages?: (id: string) => Array<{ parts: Array<Record<string, unknown>> }>;
          updateMessagePart?: (part: Record<string, unknown>) => void;
        };
      };
      const parts = harnessWindow.__varroE2E
        ?.getSessionMessages?.('session-tool-cards-large-transcript')
        .flatMap((message) => message.parts)
        .filter(
          (candidate) =>
            candidate.id === 'message-tool-cards-assistant-69-tool' ||
            String(candidate.id).startsWith('message-tool-cards-assistant-69-initial-tool-')
        );
      if (parts?.length !== 3) throw new Error('Trailing active tool fixtures are missing');
      for (const part of parts) {
        const previousState = part.state as Record<string, unknown>;
        part.state = {
          status: 'completed',
          input: previousState.input,
          output: 'Completed',
          title: previousState.title,
          metadata: {},
          time: { start: Date.now() - 1_000, end: Date.now() },
        };
        harnessWindow.__varroE2E?.updateMessagePart?.(part);
        window.postMessage(
          { type: 'server/event', payload: { type: 'message.part.updated', properties: { part } } },
          '*'
        );
      }
    });

    await expect(activeItems).toHaveCount(0, { timeout: 5_000 });
    const reserve = page.locator('.append-scroll-bottom-reserve');
    await expect(reserve).toBeVisible();
    await waitForAnimationFrames(page, 3);
    const summary = page.locator('.assistant-activity-summary').last();
    const loadingRow = page.locator('.interactive-loading-row');
    const before = await list.evaluate((element) => {
      const summaries = element.querySelectorAll<HTMLElement>('.assistant-activity-summary');
      const summaryElement = summaries[summaries.length - 1];
      const loading = element.querySelector<HTMLElement>('.interactive-loading-row');
      if (!summaryElement || !loading) throw new Error('Trailing activity geometry is missing');
      const containerTop = element.getBoundingClientRect().top;
      return {
        scrollTop: element.scrollTop,
        reserveHeight: Number.parseFloat(
          getComputedStyle(element.querySelector<HTMLElement>('.append-scroll-bottom-reserve')!)
            .height
        ),
        summaryTop: summaryElement.getBoundingClientRect().top - containerTop,
        loadingTop: loading.getBoundingClientRect().top - containerTop,
      };
    });

    await page.evaluate(() => {
      const part = {
        id: 'message-tool-cards-assistant-69-next-tool',
        sessionID: 'session-tool-cards-large-transcript',
        messageID: 'message-tool-cards-assistant-69',
        type: 'tool' as const,
        callID: 'message-tool-cards-assistant-69-next-tool-call',
        tool: 'bash',
        state: {
          status: 'running' as const,
          input: { command: 'npm run next-check' },
          title: 'npm run next-check',
          time: { start: Date.now() },
        },
      };
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateMessagePart?: (updatedPart: unknown) => void };
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(part);
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part } },
        },
        '*'
      );
    });

    const summarySamples = await summary.evaluate(async (element) => {
      const container = element.closest<HTMLElement>('.interactive-list')!;
      const tops: number[] = [];
      for (let frame = 0; frame < 40; frame += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        tops.push(element.getBoundingClientRect().top - container.getBoundingClientRect().top);
      }
      return tops;
    });
    const nextItem = page.locator(
      '[data-activity-part-id="message-tool-cards-assistant-69-next-tool"]'
    );
    await expect(nextItem).toBeVisible();
    expect(
      summarySamples.every((top) => Math.abs(top - before.summaryTop) <= 1.5),
      JSON.stringify({ before, summarySamples })
    ).toBe(true);
    expect(
      Math.abs((await list.evaluate((element) => element.scrollTop)) - before.scrollTop)
    ).toBeLessThan(1.5);
    const summaryBox = (await summary.boundingBox())!;
    const nextItemBox = (await nextItem.boundingBox())!;
    // The next tool also takes over the 24px Thinking row above the reserve.
    expect(before.reserveHeight + 24).toBeGreaterThanOrEqual(nextItemBox.height);
    expect(nextItemBox.y).toBeGreaterThanOrEqual(summaryBox.y + summaryBox.height - 1);
    const loadingTop = await loadingRow.evaluate((element) => {
      const container = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
    });
    expect(loadingTop).toBeGreaterThan(before.loadingTop);
  });

  test('keeps the transcript fixed when every active tool moves into Explored', async ({
    page,
  }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=tool-cards-large-transcript&activeTray=1&activeTrayIndex=69'
    );
    const list = page.locator('.interactive-list');
    const activeItems = page.locator('.assistant-active-activity-item');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

    await page.evaluate(() => {
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateMessagePart?: (updatedPart: unknown) => void };
      };
      for (let index = 1; index < 8; index += 1) {
        const part = {
          id: `message-tool-cards-assistant-69-tool-${index}`,
          sessionID: 'session-tool-cards-large-transcript',
          messageID: 'message-tool-cards-assistant-69',
          type: 'tool' as const,
          callID: `message-tool-cards-assistant-69-tool-${index}-call`,
          tool: index % 2 === 0 ? 'grep' : 'bash',
          state: {
            status: 'running' as const,
            input:
              index % 2 === 0
                ? { pattern: `activity-${index}`, path: 'src/webview' }
                : { command: `npm run check-${index}` },
            title: index % 2 === 0 ? `Search ${index}` : `Command ${index}`,
            time: { start: Date.now() - 1_000 + index },
          },
        };
        harnessWindow.__varroE2E?.updateMessagePart?.(part);
        window.postMessage(
          {
            type: 'server/event',
            payload: { type: 'message.part.updated', properties: { part } },
          },
          '*'
        );
      }
    });

    await expect(activeItems).toHaveCount(1);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await page.waitForTimeout(1_250);
    await scrollToBottom(list);
    await waitForAnimationFrames(page, 4);
    const anchor = await getVisibleMessageAnchor(list);

    await page.evaluate(() => {
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          getSessionMessages?: (id: string) => Array<{ parts: Array<Record<string, unknown>> }>;
          updateMessagePart?: (updatedPart: unknown) => void;
        };
      };
      const part = harnessWindow.__varroE2E
        ?.getSessionMessages?.('session-tool-cards-large-transcript')
        .flatMap((message) => message.parts)
        .find((candidate) => candidate.id === 'message-tool-cards-assistant-69-tool');
      if (!part) throw new Error('Leading active tool is missing');
      const previousState = part.state as Record<string, unknown>;
      const completed = {
        ...part,
        state: {
          status: 'completed' as const,
          input: previousState.input,
          output: 'Completed',
          title: previousState.title,
          metadata: {},
          time: { start: Date.now() - 1_000, end: Date.now() },
        },
      };
      harnessWindow.__varroE2E?.updateMessagePart?.(completed);
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part: completed } },
        },
        '*'
      );
    });

    const leadingExitSamples = await sampleMessageTopAcrossFrames(list, anchor.id, 150);
    expect(
      leadingExitSamples.every((top) => top !== null && Math.abs(top - anchor.top) <= 0.1),
      JSON.stringify({ anchor, leadingExitSamples })
    ).toBe(true);
    await expect(activeItems).toHaveCount(1);
    const collapseAnchor = await getVisibleMessageAnchor(list);
    const exploredTop = await page
      .locator('.assistant-activity-summary')
      .last()
      .evaluate((summary) => {
        const container = summary.closest<HTMLElement>('.interactive-list');
        if (!container) throw new Error('Activity summary container is missing');
        return summary.getBoundingClientRect().top - container.getBoundingClientRect().top;
      });

    await page.evaluate(() => {
      const sessionId = 'session-tool-cards-large-transcript';
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          updateSessionStatus?: (id: string, status: { type: 'idle' }) => void;
        };
      };
      harnessWindow.__varroE2E?.updateSessionStatus?.(sessionId, { type: 'idle' });
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'session.status',
            properties: { sessionID: sessionId, status: { type: 'idle' } },
          },
        },
        '*'
      );
    });

    const [samples, exploredSamples] = await Promise.all([
      sampleMessageTopAcrossFrames(list, collapseAnchor.id, 120),
      list.evaluate(async (element) => {
        const tops: Array<number | null> = [];
        for (let frame = 0; frame < 120; frame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const summaries = element.querySelectorAll<HTMLElement>('.assistant-activity-summary');
          const summary = summaries[summaries.length - 1];
          tops.push(
            summary
              ? summary.getBoundingClientRect().top - element.getBoundingClientRect().top
              : null
          );
        }
        return tops;
      }),
    ]);
    expect(
      samples.every((top) => top !== null && Math.abs(top - collapseAnchor.top) <= 0.1),
      JSON.stringify({ collapseAnchor, samples })
    ).toBe(true);
    expect(
      exploredSamples.every((top) => top !== null && Math.abs(top - exploredTop) <= 0.1),
      JSON.stringify({ exploredTop, exploredSamples })
    ).toBe(true);
    await expect(activeItems).toHaveCount(0);
    await expect(page.locator('.assistant-activity-summary').last()).toContainText('Explored');
    await expect(page.locator('.append-scroll-bottom-reserve')).toBeVisible();
  });

  test('reserves an empty follower row when an earlier message owns Explored', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=tool-cards-large-transcript');
    const list = page.locator('.interactive-list');
    const follower = page.locator('[data-msg-id="tool-follower-assistant"]');
    const activeItem = page.locator('[data-activity-part-id="tool-follower-running"]');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

    await page.evaluate(() => {
      const sessionID = 'session-tool-cards-large-transcript';
      const info = {
        id: 'tool-follower-assistant',
        sessionID,
        role: 'assistant' as const,
        parentID: 'message-tool-cards-user-69',
        time: { created: Date.now() },
        modelID: 'model-test',
        providerID: 'provider-test',
        mode: 'primary' as const,
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      };
      const part = {
        id: 'tool-follower-running',
        sessionID,
        messageID: info.id,
        type: 'tool' as const,
        callID: 'tool-follower-running-call',
        tool: 'bash',
        state: {
          status: 'running' as const,
          input: { command: 'npm run follower' },
          title: 'npm run follower',
          time: { start: Date.now() },
        },
      };
      const harnessWindow = window as typeof window & {
        __varroE2E?: {
          updateSessionStatus?: (id: string, status: { type: 'busy' }) => void;
        };
      };
      harnessWindow.__varroE2E?.updateSessionStatus?.(sessionID, { type: 'busy' });
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'session.status',
            properties: { sessionID, status: { type: 'busy' } },
          },
        },
        '*'
      );
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.updated', properties: { info } },
        },
        '*'
      );
      window.postMessage(
        {
          type: 'server/event',
          payload: { type: 'message.part.updated', properties: { part } },
        },
        '*'
      );
    });

    await expect(activeItem).toBeVisible();
    await activeItem.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);
    await expect(page.locator('.append-scroll-bottom-reserve')).toHaveCount(0);
    const sourceGeometry = await follower.evaluate((element) => {
      const tray = element.querySelector<HTMLElement>('.assistant-active-activity-tray');
      return {
        rowHeight: element.getBoundingClientRect().height,
        trayHeight: tray?.getBoundingClientRect().height ?? null,
        hasSummary: !!tray?.querySelector('.assistant-active-activity-summary'),
        flowItems: tray?.parentElement?.children.length ?? null,
      };
    });
    const anchor = await getVisibleMessageAnchor(list);
    const exploredTop = await page
      .locator('.assistant-activity-summary')
      .last()
      .evaluate((summary) => {
        const container = summary.closest<HTMLElement>('.interactive-list');
        if (!container) throw new Error('Activity summary container is missing');
        return summary.getBoundingClientRect().top - container.getBoundingClientRect().top;
      });

    await page.evaluate(() => {
      const sessionID = 'session-tool-cards-large-transcript';
      const harnessWindow = window as typeof window & {
        __varroE2E?: { updateSessionStatus?: (id: string, status: { type: 'idle' }) => void };
      };
      harnessWindow.__varroE2E?.updateSessionStatus?.(sessionID, { type: 'idle' });
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'session.status',
            properties: { sessionID, status: { type: 'idle' } },
          },
        },
        '*'
      );
    });

    const [samples, exploredSamples] = await Promise.all([
      sampleMessageTopAcrossFrames(list, anchor.id, 12),
      list.evaluate(async (element) => {
        const tops: Array<number | null> = [];
        for (let frame = 0; frame < 12; frame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const summaries = element.querySelectorAll<HTMLElement>('.assistant-activity-summary');
          const summary = summaries[summaries.length - 1];
          tops.push(
            summary
              ? summary.getBoundingClientRect().top - element.getBoundingClientRect().top
              : null
          );
        }
        return tops;
      }),
    ]);
    await expect(activeItem).toHaveCount(0);
    const reserveHeight = await page
      .locator('.append-scroll-bottom-reserve')
      .evaluate((element) => element.getBoundingClientRect().height);
    expect(
      samples.every((top) => top !== null && Math.abs(top - anchor.top) <= 1.5),
      JSON.stringify({ anchor, samples, reserveHeight, sourceGeometry })
    ).toBe(true);
    expect(
      exploredSamples.every((top) => top !== null && Math.abs(top - exploredTop) <= 0.1),
      JSON.stringify({ exploredTop, exploredSamples, reserveHeight, sourceGeometry })
    ).toBe(true);
    // The trailing summary takes part of the row's space, so the reserve covers only the rest.
    expect(reserveHeight).toBeGreaterThan(0);
    expect(reserveHeight).toBeLessThan(sourceGeometry.rowHeight);
    expect(
      (await getScrollMetrics(page, '.interactive-list')).distanceFromBottom
    ).toBeLessThanOrEqual(1);
  });

  test('keeps a bottom-pinned Explored summary fixed while it expands downward', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const samples: ReturnType<typeof read>[] = [];
      let first: Element | undefined;
      function read(phase: string) {
        const button = document.querySelector(
          '[data-msg-id="message-tool-cards-assistant-69"] .assistant-activity-summary'
        );
        const list = button?.closest<HTMLElement>('.interactive-list');
        if (!button || !list) return null;
        const box = button.getBoundingClientRect();
        const port = list.getBoundingClientRect();
        const visible = button.contains(
          document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        );
        if (visible) first ??= button;
        return {
          phase,
          visible,
          same: first === button,
          top: box.top - port.top,
          viewport: list.clientHeight,
          height: list.scrollHeight,
          scroll: list.scrollTop,
          below: list.scrollHeight - list.scrollTop - (box.bottom - port.top),
          expanded: button.getAttribute('aria-expanded'),
        };
      }
      const record = (phase: string) => samples.push(read(phase));
      const tick = () => {
        record('frame');
        requestAnimationFrame(tick);
      };
      document.addEventListener(
        'mousedown',
        (event) => {
          if (event.isTrusted && event.button === 0) record('press');
        },
        true
      );
      document.addEventListener(
        'click',
        (event) => {
          if (event.isTrusted) record('click');
        },
        true
      );
      Object.assign(window, { disclosureTrace: { samples, record } });
      requestAnimationFrame(tick);
    });
    await page.goto('/e2e/harness/index.html?scenario=tool-cards-large-transcript');
    const summary = page.locator('.assistant-activity-summary').last();
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(summary).toContainText('Explored');
    await expect(summary).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(2);

    // A locator click retried during reveal can scroll the summary to the bottom edge
    // before mousedown. Click its painted center without scrolling the transcript.
    await expect(summary).toBeVisible();
    const point = await summary.evaluate((element) => {
      const box = element.getBoundingClientRect();
      (
        window as typeof window & { disclosureTrace: { record(phase: string): void } }
      ).disclosureTrace.record('before');
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await page.mouse.click(point.x, point.y);
    await expect(summary).toHaveAttribute('aria-expanded', 'true');
    await waitForAnimationFrames(page, 12);
    const samples = await page.evaluate(() => {
      type Sample = { phase: string; visible: boolean; top: number; same: boolean };
      return (window as typeof window & { disclosureTrace: { samples: Array<Sample | null> } })
        .disclosureTrace.samples;
    });
    const press = samples.findIndex((s) => s?.phase === 'press');
    const first = samples.findIndex((s) => s?.visible);
    const trace = JSON.stringify(samples.slice(Math.max(0, first - 2)));
    expect(first, trace).toBeGreaterThanOrEqual(0);
    expect(press, trace).toBeGreaterThanOrEqual(first);
    expect
      .soft(
        samples.slice(first).every((s) => s?.visible),
        `Visibility: ${trace}`
      )
      .toBe(true);
    expect
      .soft(
        samples.slice(first).every((s) => s?.same),
        `Node identity: ${trace}`
      )
      .toBe(true);
    const stable = (start: number, end: number) =>
      samples.slice(start, end).every((s) => s && Math.abs(s.top - samples[start]!.top) <= 1.5);
    expect.soft(stable(first, press + 1), `Reveal to press: ${trace}`).toBe(true);
    expect(stable(press, samples.length), `Press to expansion: ${trace}`).toBe(true);
    const before = samples.findIndex((s) => s?.phase === 'before');
    expect(before, trace).toBeGreaterThanOrEqual(0);
    expect(stable(before, samples.length), `Before click through expansion: ${trace}`).toBe(true);
    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      10
    );
  });

  test('renders every file diff without paging them', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=diff-preview-large-transcript&multiFileDiff=1'
    );
    const finalRow = page.locator('[data-msg-id="message-diff-preview-assistant-59"]');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(finalRow.locator('.assistant-file-edit-pager')).toHaveCount(0);
    await expect(finalRow.locator('.diff-view-file')).toHaveCount(2);
    await expect(finalRow.locator('.diff-view-filename')).toHaveText([
      'report-59.ts',
      'report-59-details.ts',
    ]);
  });

  test('keeps visible rows stable after prepending heterogeneous history', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=assistant-heavy-history&windowed=1');
    const list = page.locator('.interactive-list');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
      element.scrollTop = 20;
      element.dispatchEvent(new Event('scroll'));
    });
    // Setup only: a prepend legitimately raises scrollTop. The wheel loop below owns the jump oracle.
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
    await waitForAnimationFrames(page, 4);

    const box = await list.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);

    for (let step = 0; step < 32; step += 1) {
      const before = await list.evaluate((element) => {
        const containerRect = element.getBoundingClientRect();
        const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
          (candidate) => {
            const rect = candidate.getBoundingClientRect();
            return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
          }
        );
        return {
          scrollTop: element.scrollTop,
          id: row?.dataset.msgId ?? '',
          top: row ? row.getBoundingClientRect().top - containerRect.top : 0,
        };
      });
      if (before.scrollTop <= 1) break;
      await page.mouse.wheel(0, -80);
      const tops = await sampleMessageTopAcrossFrames(list, before.id, 4);
      expect(
        tops.every((top) => top !== null),
        JSON.stringify({ step, before, tops })
      ).toBe(true);
      const settledTop = tops.at(-1)!;
      expect(Math.abs(settledTop! - before.top - 80), `wheel step ${step}`).toBeLessThan(6);
      for (const top of tops.slice(1)) {
        expect(Math.abs(top! - settledTop!), `settling step ${step}`).toBeLessThan(1.5);
      }
    }
  });

  // The provisional height is 160px. Shorter rows shrink the range as they mount.
  for (const [timing, rowHeight] of [
    ['tail', 60],
    ['tail', 160],
    ['viewport', 60],
    ['viewport', 160],
    ['delayed scroll event', 60],
    ['movement before wheel', 60],
    ['revealed', 60],
  ] as const) {
    test(`preserves the first wheel destination on cold open: ${timing} (${rowHeight}px rows)`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 486, height: 800 });
      type WheelProbe = Window & {
        coldWheel?: Promise<{ hidden: boolean; drift: number[]; heightLost: number }>;
      };
      // Start in the page: a round trip to Playwright can miss the entire hidden phase.
      await page.addInitScript(
        ({ phase, height }) => {
          const probe = window as WheelProbe;
          probe.coldWheel = (async () => {
            await new Promise((resolve) => addEventListener('DOMContentLoaded', resolve));
            const style = document.createElement('style');
            style.textContent = `.interactive-list [data-msg-id] { box-sizing: border-box; height: ${height}px; overflow: hidden; }`;
            document.head.append(style);
            const frame = () => new Promise(requestAnimationFrame);
            const deadline = performance.now() + 15_000;
            while (performance.now() < deadline) {
              await frame();
              const list = document.querySelector<HTMLElement>('.interactive-list');
              if (
                !list?.querySelector('.interactive-list-track.virtualized') ||
                list.scrollHeight - list.clientHeight - list.scrollTop > 1
              )
                continue;
              const visible = () => list.checkVisibility({ visibilityProperty: true });
              if (phase === 'revealed' && !visible()) continue;
              if (phase === 'viewport') await frame();
              const hidden = !visible();
              const viewport = list.getBoundingClientRect();
              const rows = [...list.querySelectorAll('[data-msg-id]')];
              if (phase !== 'revealed' && (phase === 'viewport') !== rows.length > 1)
                throw new Error(`Unexpected ${phase} mount count: ${rows.length}`);
              const anchor = rows.find((row) => {
                const bounds = row.getBoundingClientRect();
                return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
              });
              if (!anchor) throw new Error('No mounted row at the cold wheel destination');
              const oldTop = anchor.getBoundingClientRect().top;
              const oldHeight = list.scrollHeight;
              const oldScrollTop = list.scrollTop;
              const deltaY = -96;
              // Chromium can keep delivering an existing gesture while the new chat is covered.
              const wheel = new WheelEvent('wheel', {
                deltaY,
                bubbles: true,
                cancelable: phase === 'viewport',
              });
              // The native movement can already be visible to a passive listener.
              // Give it a different size so replaying the wheel delta cannot pass.
              const moved = phase === 'movement before wheel';
              const movement = moved ? -64 : deltaY;
              if (moved) list.scrollTop = oldScrollTop + movement;
              if (list.dispatchEvent(wheel) && !moved) list.scrollTop = oldScrollTop + movement;
              if (!moved && phase !== 'delayed scroll event')
                list.dispatchEvent(new Event('scroll'));
              const drift: number[] = [];
              for (let j = 0; j < 16; j++) {
                await frame();
                if (!anchor.isConnected) throw new Error('Cold wheel anchor unmounted');
                drift.push(anchor.getBoundingClientRect().top - oldTop + movement);
              }
              if (!visible()) throw new Error('Cold transcript was never revealed');
              return { hidden, drift, heightLost: oldHeight - list.scrollHeight };
            }
            throw new Error('Missing cold transcript at bottom');
          })();
        },
        { phase: timing, height: rowHeight }
      );
      await page.goto(
        '/e2e/harness/index.html?scenario=cold-large-history&windowed=1&deferHistory=1&omitReopenedLatestCursor=1'
      );
      const result = await page.evaluate(() => (window as WheelProbe).coldWheel!);
      expect(result.hidden).toBe(timing !== 'revealed');
      if (rowHeight === 60) expect(result.heightLost).toBeGreaterThan(0);
      else expect(result.heightLost).toBe(0);
      expect(Math.max(...result.drift.map(Math.abs)), JSON.stringify(result)).toBeLessThanOrEqual(
        2
      );
    });
  }

  // The row saved by the first wheel step sits near the bottom of the chat. Shorter rows can leave it
  // with a correction that the start of the list blocks until an older page makes room above.
  for (const [gesture, scenario, destination, shortPage] of [
    ['jumps to the start', 'assistant-heavy-history', 0, false],
    ['jumps near the start', 'assistant-heavy-history', 300, false],
    ['jumps near the start between prompts', 'cold-large-history', 300, false],
    ['overshoots the start of a short page', 'assistant-heavy-history', -900, true],
    ['takes one step', 'assistant-heavy-history', -96, false],
  ] as const) {
    test(`keeps the reading position when an older page arrives after the first wheel ${gesture}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 486, height: 800 });
      type OpeningProbe = Window & {
        __varroE2E?: { pendingHistoryRequestCount(): number; releaseNextHistoryRequest(): boolean };
        openingWheel?: Promise<{ drift: Array<number | null>; heightAdded: number }>;
      };
      // Start in the page: the opening is over before a round trip to Playwright.
      await page.addInitScript(
        ({ target, clipRows, pendingPages }) => {
          const probe = window as OpeningProbe;
          probe.openingWheel = (async () => {
            await new Promise((resolve) => addEventListener('DOMContentLoaded', resolve));
            if (clipRows) {
              const style = document.createElement('style');
              style.textContent =
                '.interactive-list [data-msg-id] { box-sizing: border-box; height: 24px; overflow: hidden; }';
              document.head.append(style);
            }
            // Sample after every callback of the frame, including the corrections of the list.
            const frame = () =>
              new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
            const deadline = performance.now() + 15_000;
            while (performance.now() < deadline) {
              await new Promise(requestAnimationFrame);
              const list = document.querySelector<HTMLElement>('.interactive-list');
              if (
                !list?.querySelector('.interactive-list-track.virtualized [data-msg-id]') ||
                list.scrollHeight - list.clientHeight - list.scrollTop > 1 ||
                probe.__varroE2E?.pendingHistoryRequestCount() !== pendingPages
              )
                continue;
              const scrollTop = target < 0 ? list.scrollTop + target : target;
              const deltaY = scrollTop - list.scrollTop;
              list.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
              list.scrollTop = scrollTop;
              list.dispatchEvent(new Event('scroll'));
              await frame();
              const viewport = list.getBoundingClientRect();
              const text = [
                // Rows only. The sticky prompt above them can change when the page arrives.
                ...list.querySelectorAll(
                  '[data-msg-id] .rendered-markdown p, [data-msg-id] .user-message-card'
                ),
              ].find((element) => {
                const bounds = element.getBoundingClientRect();
                return bounds.top >= viewport.top + 8 && bounds.top < viewport.bottom;
              });
              if (!text) throw new Error('No painted text at the wheel destination');
              const top = text.getBoundingClientRect().top;
              const height = list.scrollHeight;
              const drift: Array<number | null> = [];
              for (let index = 0; index < 40; index += 1) {
                if (index === 2) probe.__varroE2E?.releaseNextHistoryRequest();
                await frame();
                drift.push(text.isConnected ? text.getBoundingClientRect().top - top : null);
              }
              return { drift, heightAdded: list.scrollHeight - height };
            }
            throw new Error('Missing cold transcript at bottom with deferred history');
          })();
        },
        {
          target: destination,
          clipRows: shortPage,
          // A page with its own prompt leaves older history alone until the wheel needs it.
          pendingPages: scenario === 'cold-large-history' ? 0 : 1,
        }
      );
      await page.goto(
        `/e2e/harness/index.html?scenario=${scenario}&windowed=1&deferHistory=1&omitReopenedLatestCursor=1${shortPage ? '&messagePageSize=55' : ''}`
      );
      const result = await page.evaluate(() => (window as OpeningProbe).openingWheel!);
      expect(
        result.drift.every((offset) => offset !== null && Math.abs(offset) <= 2),
        JSON.stringify(result)
      ).toBe(true);
      // One step away from the bottom does not reach the page that arrives far above it.
      if (destination !== -96) expect(result.heightAdded).toBeGreaterThan(1_000);
    });
  }

  test('slowly scrolls a cold large session through every history page without jumps', async ({
    page,
  }) => {
    // Up to 4,800 frame waits take 160 seconds at 30 Hz, before the reopen checks.
    test.setTimeout(240_000);
    await page.exposeFunction('reportColdHistory', (progress: string) => {
      process.stdout.write(`Cold history: ${progress}\n`);
    });
    await page.setViewportSize({ width: 486, height: 800 });
    await page.addInitScript(() => {
      const originalAddEventListener = EventTarget.prototype.addEventListener;
      const listenerOptions: Array<{ passive: boolean; target: EventTarget }> = [];
      Object.defineProperty(window, 'varroWheelListenerOptions', {
        configurable: true,
        value: listenerOptions,
      });
      EventTarget.prototype.addEventListener = function (type, listener, options) {
        if (type === 'wheel') {
          listenerOptions.push({
            passive: typeof options === 'object' && options !== null && options.passive === true,
            target: this,
          });
        }
        return originalAddEventListener.call(this, type, listener, options);
      };
    });
    await page.goto(
      '/e2e/harness/index.html?scenario=cold-large-history&windowed=1&deferHistory=1&omitReopenedLatestCursor=1'
    );
    const list = page.locator('.interactive-list');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const harness = window as Window & {
            __varroE2E?: { pendingHistoryRequestCount?: () => number };
          };
          return harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0;
        })
      )
      .toBe(0);

    const result = await list.evaluate(async (element) => {
      const harness = window as typeof window & {
        reportColdHistory: (progress: string) => Promise<void>;
        __varroE2E?: {
          pendingHistoryRequestCount?: () => number;
          releaseNextHistoryRequest?: () => boolean;
          requests?: Array<{ path: string }>;
        };
      };
      let lastFrame: number | undefined;
      const intervals: number[] = [];
      const waitForFrame = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame((at) => {
            if (lastFrame !== undefined) intervals.push(at - lastFrame);
            lastFrame = at;
            setTimeout(resolve, 0);
          })
        );
      const getRequestCount = () =>
        (harness.__varroE2E?.requests ?? []).filter((request) =>
          request.path.includes('/session/session-cold-large-history/message')
        ).length;
      const getVisibleRow = () => {
        const containerRect = element.getBoundingClientRect();
        return [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find((row) => {
          const rect = row.getBoundingClientRect();
          return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
        });
      };
      const violations: Array<Record<string, unknown>> = [];
      // Track mutation peaks as well as painted frames. A pinned history gap must not briefly
      // materialize one placeholder MessageRow per skipped message between frame samples.
      const countRows = (node: Node) => {
        if (!(node instanceof Element)) return 0;
        return (
          (node.matches('[data-msg-id]') ? 1 : 0) + node.querySelectorAll('[data-msg-id]').length
        );
      };
      let mountedRows = element.querySelectorAll('[data-msg-id]').length;
      let peakMountedRows = mountedRows;
      let pinnedGapMounts = 0;
      const mountObserver = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.removedNodes) mountedRows -= countRows(node);
          for (const node of record.addedNodes) {
            mountedRows += countRows(node);
            peakMountedRows = Math.max(peakMountedRows, mountedRows);
            if (
              node instanceof Element &&
              (node.matches('.virtual-pinned-gap') || node.querySelector('.virtual-pinned-gap'))
            ) {
              pinnedGapMounts += 1;
            }
          }
        }
      });
      mountObserver.observe(element, { childList: true, subtree: true });
      let releasedPages = 0;
      let pendingSince: number | undefined;
      const releasePositions: number[] = [];
      let steps = 0;
      const started = performance.now();
      let lastProgress = started;
      const report = (reason: string) => {
        const now = performance.now();
        const progress = {
          reason,
          steps,
          elapsedMs: Math.round(now - started),
          idleMs: Math.round(now - lastProgress),
          releasedPages,
          requests: getRequestCount(),
          pending: harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0,
          scrollTop: element.scrollTop,
          scrollHeight: element.scrollHeight,
          meanFrameMs: Math.round(
            intervals.reduce((sum, ms) => sum + ms, 0) / Math.max(1, intervals.length)
          ),
          maxFrameMs: Math.round(Math.max(0, ...intervals)),
        };
        intervals.length = 0;
        return harness.reportColdHistory(JSON.stringify(progress));
      };

      const maxSteps = 1_200;
      while (steps < maxSteps) {
        steps += 1;
        const row = getVisibleRow();
        const messageId = row?.dataset.msgId;
        if (!row || !messageId) {
          violations.push({ step: steps, reason: 'no-visible-row' });
          break;
        }
        const containerTop = element.getBoundingClientRect().top;
        const rowTop = row.getBoundingClientRect().top - containerTop;
        const previousScrollTop = element.scrollTop;
        const beforeGeometry = {
          rowTop,
          rowHeight: row.getBoundingClientRect().height,
          scrollTop: previousScrollTop,
          scrollHeight: element.scrollHeight,
          trackTop:
            element.querySelector<HTMLElement>('.interactive-list-track')?.getBoundingClientRect()
              .top ?? null,
          bannerHeight:
            element.querySelector<HTMLElement>('.message-history-banner')?.getBoundingClientRect()
              .height ?? null,
          topSpacerHeight:
            element.querySelector<HTMLElement>('.virtual-spacer-top')?.getBoundingClientRect()
              .height ?? 0,
        };
        const movement = Math.min(96, previousScrollTop);
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -96, bubbles: true }));
        element.scrollTop = Math.max(0, previousScrollTop - movement);
        element.dispatchEvent(new Event('scroll'));

        if ((harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0) > 0) {
          pendingSince ??= performance.now();
          // This fixture defers successful history responses, not network failures.
          // A slow host can take longer than the bridge's 35s request deadline to
          // traverse a page. Bound the artificial delay so retries do not replace
          // the history owner in the middle of this painted-anchor scenario.
          if (element.scrollTop <= 1 || performance.now() - pendingSince >= 10_000) {
            if (harness.__varroE2E?.releaseNextHistoryRequest?.()) {
              releasedPages += 1;
              releasePositions.push(element.scrollTop);
              lastProgress = performance.now();
            }
            pendingSince = undefined;
          }
        } else {
          pendingSince = undefined;
        }

        const expectedTop = rowTop + movement;
        const frameTops: Array<number | null> = [];
        for (let frame = 0; frame < 4; frame += 1) {
          await waitForFrame();
          const currentRow = element.querySelector<HTMLElement>(
            `[data-msg-id="${CSS.escape(messageId)}"]`
          );
          const sampledMountedRows = element.querySelectorAll('[data-msg-id]').length;
          peakMountedRows = Math.max(peakMountedRows, sampledMountedRows);
          if (!currentRow) {
            frameTops.push(null);
            continue;
          }
          const currentTop =
            currentRow.getBoundingClientRect().top - element.getBoundingClientRect().top;
          frameTops.push(currentTop);
        }
        if (frameTops.some((top) => top === null || Math.abs(top - expectedTop) > 2.5)) {
          violations.push({
            step: steps,
            messageId,
            expectedTop,
            frameTops,
            scrollTop: element.scrollTop,
            scrollHeight: element.scrollHeight,
            mountedRows: element.querySelectorAll('[data-msg-id]').length,
            requestCount: getRequestCount(),
            beforeGeometry,
            bannerHeight:
              element.querySelector<HTMLElement>('.message-history-banner')?.getBoundingClientRect()
                .height ?? null,
            topSpacerHeight:
              element.querySelector<HTMLElement>('.virtual-spacer-top')?.getBoundingClientRect()
                .height ?? 0,
          });
        }
        if (violations.length > 0) break;

        const visibleRow = getVisibleRow();
        if (!visibleRow) {
          violations.push({ step: steps, reason: 'viewport-uncovered' });
          break;
        }
        const now = performance.now();
        if (element.scrollTop < previousScrollTop) lastProgress = now;
        // Allow the fixture's 10 s deferral. A stationary reader waiting at the
        // boundary is different from a long traversal that keeps making progress.
        if (now - lastProgress >= 15_000 || now - started >= 210_000) {
          violations.push({
            step: steps,
            reason: now - lastProgress >= 15_000 ? 'stalled' : 'traversal-deadline',
          });
          break;
        }
        if (
          element.scrollTop <= 1 &&
          releasedPages === 2 &&
          (harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0) === 0 &&
          !element.querySelector('.message-history-banner')
        ) {
          break;
        }
        if (steps === maxSteps) violations.push({ step: steps, reason: 'step-limit' });
        else if (steps % 50 === 0) await report('progress');
      }

      mountObserver.disconnect();
      await report(
        String(violations[0]?.reason ?? (violations.length ? 'anchor-drift' : 'finished'))
      );
      return {
        violations,
        releasePositions,
        peakMountedRows,
        pinnedGapMounts,
        releasedPages,
        requestCount: getRequestCount(),
        steps,
        finalScrollTop: element.scrollTop,
      };
    });

    expect(result.violations, JSON.stringify(result)).toEqual([]);
    expect(result.releasedPages).toBe(2);
    expect(result.requestCount).toBe(3);
    expect(result.finalScrollTop).toBeLessThan(2);
    expect(result.peakMountedRows).toBeLessThan(100);
    // Wheel prepends select the reader's range directly, even at the boundary.
    expect(result.pinnedGapMounts).toBe(0);

    await page.getByLabel('Back to sessions').click();
    await page.locator('.session-item').filter({ hasText: 'History switch target' }).click();
    await expect(
      page.getByText('The history switch target is ready.', { exact: true })
    ).toBeVisible();
    await page.getByLabel('Back to sessions').click();
    await page.locator('.session-item').filter({ hasText: 'Cold large paginated history' }).click();
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    // The reader left at the first message, so an ordinary return shows it again.
    await expect(page.locator('.chat-messages-loading')).toHaveCount(0);
    await expect(
      page.getByText(/^Review cold-session history section 0\./).first()
    ).toBeInViewport();
    await page.getByRole('button', { name: 'Scroll to latest message' }).click();
    await expect
      .poll(() =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
      )
      .toBeLessThanOrEqual(1);
    const wheelListenerOptions = await page.evaluate(() => {
      const instrumentedWindow = window as Window & {
        varroWheelListenerOptions?: Array<{ passive: boolean; target: EventTarget }>;
      };
      return (instrumentedWindow.varroWheelListenerOptions ?? [])
        .filter(
          (entry) =>
            entry.target instanceof HTMLElement &&
            entry.target.classList.contains('interactive-list')
        )
        .map(({ passive }) => ({ passive }));
    });
    expect(wheelListenerOptions.at(-1), JSON.stringify(wheelListenerOptions)).toEqual({
      passive: true,
    });
    const reopenedScrollTop = await list.evaluate((element) => element.scrollTop);
    const listBounds = await list.boundingBox();
    await page.mouse.move(listBounds!.x + 30, listBounds!.y + listBounds!.height / 2);
    const wheelCompleted = await Promise.race([
      page.mouse.wheel(0, -180).then(() => true),
      page.waitForTimeout(1_000).then(() => false),
    ]);
    expect(wheelCompleted).toBe(true);
    await expect
      .poll(() => list.evaluate((element) => element.scrollTop))
      .toBeLessThan(reopenedScrollTop - 1);
    await list.evaluate(async (element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -96, bubbles: true }));
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
    });

    await expect(page.getByText(/^Review cold-session history section 0\./).first()).toBeVisible();
    await expect(page.locator('.message-history-banner')).toHaveCount(0);
    const reopenedHistoryRequests = await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { requests?: Array<{ path: string }> };
      };
      return (harness.__varroE2E?.requests ?? [])
        .filter((request) => request.path.includes('/session/session-cold-large-history/message'))
        .map((request) => {
          const params = new URL(request.path, 'https://example.test').searchParams;
          return { before: params.get('before'), limit: params.get('limit') };
        });
    });
    expect(reopenedHistoryRequests).toEqual([
      { before: null, limit: '200' },
      { before: 'msg_cursor_0001', limit: '200' },
      { before: 'msg_cursor_0002', limit: '200' },
      { before: null, limit: '200' },
    ]);
  });

  test('preserves the same row through exact 200 plus 200 plus final pagination', async ({
    page,
  }) => {
    // Multiple large page reconciliations plus painted-frame checks can exceed
    // the default 30s budget on Windows, especially with retained failure traces.
    // After both prepends, traverse the entire transcript in 32 px steps, one per frame.
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 486, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=assistant-heavy-history&windowed=1&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    const historyBanner = page.locator('.message-history-banner');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const harness = window as Window & {
            __varroE2E?: { pendingHistoryRequestCount?: () => number };
          };
          return harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0;
        })
      )
      .toBe(1);

    const loadPageAtTop = async () => {
      await list.evaluate((element) => {
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
        element.scrollTop = 0;
        element.dispatchEvent(new Event('scroll'));
      });
      await expect(historyBanner).toHaveClass(/is-loading/);
      const anchor = await list.evaluate((element) => {
        const containerRect = element.getBoundingClientRect();
        const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
          (candidate) => {
            const rect = candidate.getBoundingClientRect();
            return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
          }
        );
        if (!row?.dataset.msgId) throw new Error('Paginated history anchor is missing');
        return {
          id: row.dataset.msgId,
          top: row.getBoundingClientRect().top - containerRect.top,
        };
      });
      const released = await page.evaluate(() => {
        const harness = window as Window & {
          __varroE2E?: { releaseNextHistoryRequest?: () => boolean };
        };
        return harness.__varroE2E?.releaseNextHistoryRequest?.() ?? false;
      });
      expect(released).toBe(true);
      const samples = await sampleMessageTopAcrossFrames(list, anchor.id);
      // The first test RAF callback can precede the history correction callback in the same
      // pre-paint turn. Every callback after that handoff must preserve the captured row.
      for (const top of samples.slice(1)) {
        expect(top).not.toBeNull();
        expect(Math.abs(top! - anchor.top), JSON.stringify({ anchor, samples })).toBeLessThan(1.5);
      }
      expect(await list.locator('[data-msg-id]').count()).toBeLessThan(80);
    };

    await loadPageAtTop();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const harness = window as Window & {
            __varroE2E?: { pendingHistoryRequestCount?: () => number };
          };
          return harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0;
        })
      )
      .toBe(1);
    await loadPageAtTop();
    await expect(historyBanner).toHaveCount(0);

    const stickyCollision = await list.evaluate(async (element) => {
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
      while (element.scrollTop < element.scrollHeight - element.clientHeight - 1) {
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: 32, bubbles: true }));
        element.scrollTop = Math.min(
          element.scrollHeight - element.clientHeight,
          element.scrollTop + 32
        );
        element.dispatchEvent(new Event('scroll'));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
        if (!overlay) continue;
        const overlayRect = overlay.getBoundingClientRect();
        const nextPrompt = [...element.querySelectorAll<HTMLElement>('.user-message-card')]
          .map((prompt) => ({ prompt, rect: prompt.getBoundingClientRect() }))
          .filter(({ rect }) => rect.top > element.getBoundingClientRect().top)
          .toSorted((left, right) => left.rect.top - right.rect.top)[0];
        if (nextPrompt && nextPrompt.rect.top < overlayRect.bottom - 1) {
          return {
            overlap: overlayRect.bottom - nextPrompt.rect.top,
            prompt: nextPrompt.prompt.textContent,
            scrollTop: element.scrollTop,
          };
        }
      }
      return null;
    });
    expect(stickyCollision).toBeNull();

    const historyRequests = await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { requests?: Array<{ path: string }> };
      };
      return (harness.__varroE2E?.requests ?? [])
        .filter((request) =>
          request.path.includes('/session/session-assistant-heavy-history/message')
        )
        .map((request) => {
          const params = new URL(request.path, 'https://example.test').searchParams;
          return { before: params.get('before'), limit: params.get('limit') };
        });
    });
    expect(historyRequests).toEqual([
      { before: null, limit: '200' },
      { before: 'msg_cursor_0001', limit: '200' },
      { before: 'msg_cursor_0002', limit: '200' },
    ]);
  });

  test('keeps the sticky fixed across the history-boundary state', async ({ page }) => {
    await page.setViewportSize({ width: 486, height: 800 });
    await page.goto('/e2e/harness/index.html?scenario=sticky-preview');
    const list = page.locator('.interactive-list');
    const sticky = page.locator('.latest-user-message-sticky');
    await scrollToBottom(list);
    await expect(sticky).toBeVisible();

    const positions = await list.evaluate((element) => {
      const overlay = document.querySelector<HTMLElement>('.latest-user-message-sticky-overlay');
      const track = element.querySelector<HTMLElement>('.interactive-list-track');
      if (!track) throw new Error('Message track is missing');
      if (!overlay) throw new Error('Boundary sticky is missing');
      const listTop = element.getBoundingClientRect().top;
      const top = () => overlay.getBoundingClientRect().top - listTop;
      const before = top();
      track.classList.add('history-boundary-visible');
      const atBoundary = top();
      track.classList.remove('history-boundary-visible');
      return {
        before,
        atBoundary,
        after: top(),
      };
    });
    expect(Math.abs(positions.atBoundary - positions.before)).toBeLessThan(1);
    expect(Math.abs(positions.after - positions.before)).toBeLessThan(1);
  });

  test('settles a compact anchor after provisional history heights collapse', async ({ page }) => {
    await page.setViewportSize({ width: 486, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=compact-pagination-anchor&windowed=1&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    const historyBanner = page.locator('.message-history-banner');
    const anchor = page.locator('[data-msg-id="message-compact-pagination-anchor"]');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(anchor).toBeAttached();

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop = 4;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(historyBanner).toHaveClass(/is-loading/);
    const anchorTop = await anchor.evaluate((element) => {
      const container = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
    });

    const released = await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { releaseNextHistoryRequest?: () => boolean };
      };
      return harness.__varroE2E?.releaseNextHistoryRequest?.() ?? false;
    });
    expect(released).toBe(true);

    const samples = await sampleMessageTopAcrossFrames(
      list,
      'message-compact-pagination-anchor',
      8
    );
    for (const top of samples) {
      expect(top).not.toBeNull();
      // Reparenting the compact summary can transfer one row-boundary pixel on each edge while
      // its stable activity identity remains anchored.
      expect(Math.abs(top! - anchorTop), JSON.stringify({ anchorTop, samples })).toBeLessThan(2.5);
    }
  });

  test('keeps the incident-equivalent paginated image row stable across delayed loading', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 486, height: 800 });

    let markImageRequestStarted!: () => void;
    const imageRequestStarted = new Promise<void>((resolve) => {
      markImageRequestStarted = resolve;
    });
    let releaseImageRequest!: () => void;
    const imageRequestRelease = new Promise<void>((resolve) => {
      releaseImageRequest = resolve;
    });
    let imageRequestCount = 0;
    await page.route('**/e2e/harness/incident-delayed-image.svg', async (route) => {
      imageRequestCount += 1;
      markImageRequestStarted();
      await imageRequestRelease;
      await route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#3b82f6"/><circle cx="320" cy="240" r="96" fill="#dbeafe"/></svg>',
      });
    });

    await page.goto(
      '/e2e/harness/index.html?scenario=incident-delayed-image-history&windowed=1&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    const historyBanner = page.locator('.message-history-banner');
    const imageRow = page.locator('[data-msg-id="message-incident-delayed-image-user"]');
    const imageFrame = imageRow.locator('.user-message-image-tile');
    const pendingHistoryRequestCount = () =>
      page.evaluate(() => {
        const harness = window as Window & {
          __varroE2E?: { pendingHistoryRequestCount?: () => number };
        };
        return harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0;
      });

    const fixtureMessageCount = await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { getSessionMessages?: (sessionId: string) => unknown[] };
      };
      return (
        harness.__varroE2E?.getSessionMessages?.('session-incident-delayed-image-history').length ??
        0
      );
    });
    expect(fixtureMessageCount).toBe(429);
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect(imageRow).toBeAttached({ timeout: 5_000 });
    await imageRequestStarted;
    const frameBeforeRelease = await imageFrame.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { width: box.width, height: box.height };
    });
    expect(frameBeforeRelease).toEqual({ width: 72, height: 72 });
    expect(
      await imageFrame
        .locator('.chat-image-img')
        .evaluate((image: HTMLImageElement) => image.naturalWidth)
    ).toBe(0);
    // Nothing older loads until the reader scrolls toward it.
    expect(await pendingHistoryRequestCount()).toBe(0);

    const loadDeferredHistoryPage = async () => {
      await list.evaluate((element) => {
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
        element.scrollTop = 0;
        element.dispatchEvent(new Event('scroll'));
      });
      await expect(historyBanner).toHaveClass(/is-loading/);
      await expect.poll(pendingHistoryRequestCount).toBe(1);
      const anchor = await list.evaluate((element) => {
        const containerRect = element.getBoundingClientRect();
        const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
          (candidate) => {
            const rect = candidate.getBoundingClientRect();
            return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
          }
        );
        if (!row?.dataset.msgId) throw new Error('Incident history anchor is missing');
        return {
          id: row.dataset.msgId,
          top: row.getBoundingClientRect().top - containerRect.top,
        };
      });
      const released = await page.evaluate(() => {
        const harness = window as Window & {
          __varroE2E?: { releaseNextHistoryRequest?: () => boolean };
        };
        return harness.__varroE2E?.releaseNextHistoryRequest?.() ?? false;
      });
      expect(released).toBe(true);

      const samples = await sampleMessageTopAcrossFrames(list, anchor.id);
      for (const top of samples) {
        expect(top).not.toBeNull();
        expect(Math.abs(top! - anchor.top)).toBeLessThan(1.5);
      }
      expect(await list.locator('[data-msg-id]').count()).toBeLessThan(80);
    };

    await loadDeferredHistoryPage();
    await expect(imageRow).toHaveCount(0);
    await expect.poll(pendingHistoryRequestCount).toBe(1);
    await loadDeferredHistoryPage();
    await expect(historyBanner).toHaveCount(0);
    await expect(imageRow).toHaveCount(0);

    const historyRequests = await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { requests?: Array<{ path: string }> };
      };
      return (harness.__varroE2E?.requests ?? [])
        .filter((request) =>
          request.path.includes('/session/session-incident-delayed-image-history/message')
        )
        .map((request) => {
          const params = new URL(request.path, 'https://example.test').searchParams;
          return { before: params.get('before'), limit: params.get('limit') };
        });
    });
    expect(historyRequests).toEqual([
      { before: null, limit: '200' },
      { before: 'msg_cursor_0001', limit: '200' },
      { before: 'msg_cursor_0002', limit: '200' },
    ]);

    const imageResponse = page.waitForResponse((response) =>
      response.url().endsWith('/e2e/harness/incident-delayed-image.svg')
    );
    releaseImageRequest();
    await imageResponse;

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: 2_000, bubbles: true }));
      element.scrollTop = element.scrollHeight;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(imageRow).toBeAttached();
    await waitForAnimationFrames(page, 4);
    const imageRowTop = await imageRow.evaluate((element) => {
      const scrollList = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
    });
    await imageFrame
      .locator('.chat-image-img')
      .evaluate((image: HTMLImageElement) => image.decode());
    const frameAfterRelease = await imageFrame.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { width: box.width, height: box.height };
    });
    expect(frameAfterRelease).toEqual(frameBeforeRelease);
    expect(
      await imageFrame
        .locator('.chat-image-img')
        .evaluate((image: HTMLImageElement) => image.naturalWidth)
    ).toBe(640);
    expect(imageRequestCount).toBeGreaterThan(0);

    const remountSamples = await sampleMessageTopAcrossFrames(
      list,
      'message-incident-delayed-image-user'
    );
    for (const top of remountSamples) {
      expect(top).not.toBeNull();
      expect(Math.abs(top! - imageRowTop)).toBeLessThan(1.5);
    }
    expect(await list.locator('[data-msg-id]').count()).toBeLessThan(80);
  });

  test('transfers deferred history ownership after native PageDown movement', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=assistant-heavy-history&windowed=1&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    const historyBanner = page.locator('.message-history-banner');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const harness = window as Window & {
            __varroE2E?: { pendingHistoryRequestCount?: () => number };
          };
          return harness.__varroE2E?.pendingHistoryRequestCount?.() ?? 0;
        })
      )
      .toBe(1);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
      element.tabIndex = 0;
      element.focus();
    });
    await expect(historyBanner).toHaveClass(/is-loading/);
    await page.keyboard.press('PageDown');
    // Setup only: prove PageDown moved before capturing the user-owned visible anchor.
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
    await list.evaluate(async (element) => {
      let previousTop = element.scrollTop;
      let stableFrames = 0;
      while (stableFrames < 3) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const nextTop = element.scrollTop;
        stableFrames = Math.abs(nextTop - previousTop) <= 0.5 ? stableFrames + 1 : 0;
        previousTop = nextTop;
      }
    });

    const anchor = await list.evaluate((element) => {
      const containerRect = element.getBoundingClientRect();
      const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
      });
      if (!row?.dataset.msgId) throw new Error('PageDown history anchor is missing');
      return {
        id: row.dataset.msgId,
        top: row.getBoundingClientRect().top - containerRect.top,
      };
    });
    await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { releaseNextHistoryRequest?: () => boolean };
      };
      if (!harness.__varroE2E?.releaseNextHistoryRequest?.()) {
        throw new Error('Deferred history page was not pending');
      }
    });

    const samples = await sampleMessageTopAcrossFrames(list, anchor.id);
    for (const top of samples) {
      expect(top).not.toBeNull();
      expect(Math.abs(top! - anchor.top)).toBeLessThan(1.5);
    }
  });

  test('yields post-prepend settling to continued native user movement', async ({ page }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=assistant-heavy-history&windowed=1&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    const historyBanner = page.locator('.message-history-banner');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(historyBanner).toHaveClass(/is-loading/);

    await list.evaluate((element) => {
      element.tabIndex = 0;
      element.focus();
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      const track = element.querySelector('.interactive-list-track')!;
      const initialIds = new Set(
        [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].map((row) => row.dataset.msgId)
      );
      const observer = new MutationObserver(() => {
        const hasPrependedRow = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].some(
          (row) => !initialIds.has(row.dataset.msgId)
        );
        if (!hasPrependedRow) return;
        observer.disconnect();
        let restoreFrameAttempts = 0;
        let restoreMicrotaskAttempts = 0;
        const moveAfterSynchronousRestore = () => {
          if (element.scrollTop <= 120) {
            restoreMicrotaskAttempts += 1;
            if (restoreMicrotaskAttempts < 10) {
              queueMicrotask(moveAfterSynchronousRestore);
              return;
            }
            restoreMicrotaskAttempts = 0;
            restoreFrameAttempts += 1;
            if (restoreFrameAttempts >= 60) {
              (
                window as Window & {
                  postPrependUserMovementError?: string;
                }
              ).postPrependUserMovementError = 'Post-prepend scroll restoration did not settle';
              return;
            }
            requestAnimationFrame(moveAfterSynchronousRestore);
            return;
          }
          const requestedTop = element.scrollTop - 120;
          element.scrollTop = requestedTop;
          element.dispatchEvent(new Event('scroll'));
          const bounds = element.getBoundingClientRect();
          const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
            (candidate) => {
              const rect = candidate.getBoundingClientRect();
              return rect.bottom > bounds.top && rect.top < bounds.bottom;
            }
          );
          if (!row?.dataset.msgId) throw new Error('Post-prepend user anchor is missing');
          (
            window as Window & {
              postPrependUserMovement?: { id: string; top: number; scrollTop: number };
            }
          ).postPrependUserMovement = {
            id: row.dataset.msgId,
            top: row.getBoundingClientRect().top - bounds.top,
            scrollTop: element.scrollTop,
          };
        };
        queueMicrotask(moveAfterSynchronousRestore);
      });
      observer.observe(track, { childList: true, subtree: true });
    });

    await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { releaseNextHistoryRequest?: () => boolean };
      };
      if (!harness.__varroE2E?.releaseNextHistoryRequest?.()) {
        throw new Error('Deferred history page was not pending');
      }
    });
    await expect
      .poll(async () => {
        const result = await page.evaluate(() => {
          const movementWindow = window as Window & {
            postPrependUserMovement?: { id: string; top: number; scrollTop: number };
            postPrependUserMovementError?: string;
          };
          return {
            movement: movementWindow.postPrependUserMovement ?? null,
            error: movementWindow.postPrependUserMovementError ?? null,
          };
        });
        if (result.error) return `error:${result.error}`;
        return result.movement ? 'ready' : 'pending';
      })
      .not.toBe('pending');
    const movementResult = await page.evaluate(() => {
      const movementWindow = window as Window & {
        postPrependUserMovement?: { id: string; top: number; scrollTop: number };
        postPrependUserMovementError?: string;
      };
      return {
        movement: movementWindow.postPrependUserMovement ?? null,
        error: movementWindow.postPrependUserMovementError ?? null,
      };
    });
    if (movementResult.error) throw new Error(movementResult.error);
    if (!movementResult.movement) throw new Error('Post-prepend user movement is missing');
    const userMovement = movementResult.movement;

    const samples = await sampleMessageTopAcrossFrames(list, userMovement.id, 6);
    // Provisional heights above the destination may reconcile scrollTop and the top spacer.
    // The same row's painted viewport position is the user-visible ownership invariant.
    for (const top of samples) {
      expect(top).not.toBeNull();
      expect(
        Math.abs(top! - userMovement.top),
        JSON.stringify({ userMovement, samples })
      ).toBeLessThan(1.5);
    }
  });

  test('does not restore a stale history anchor after the user scrolls during the request', async ({
    page,
  }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=assistant-heavy-history&windowed=1&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    const historyBanner = page.locator('.message-history-banner');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop = 20;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(historyBanner).toHaveClass(/is-loading/);

    const userOwnedAnchor = await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: 600, bubbles: true }));
      element.scrollTop = 620;
      element.dispatchEvent(new Event('scroll'));
      const containerRect = element.getBoundingClientRect();
      const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
      });
      if (!row?.dataset.msgId) throw new Error('User-owned history anchor is missing');
      return {
        id: row.dataset.msgId,
        top: row.getBoundingClientRect().top - containerRect.top,
      };
    });
    await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { releaseHistoryRequests?: () => void };
      };
      harness.__varroE2E?.releaseHistoryRequests?.();
    });

    await expect(historyBanner).not.toHaveClass(/is-loading/);
    await waitForAnimationFrames(page, 6);
    const samples = await sampleMessageTopAcrossFrames(list, userOwnedAnchor.id, 12);
    expect(
      samples.every((top) => top !== null && Math.abs(top - userOwnedAnchor.top) < 1.5),
      JSON.stringify({ userOwnedAnchor, samples })
    ).toBe(true);
  });

  test('keeps history anchored when an upward wheel cannot move past the top boundary', async ({
    page,
  }) => {
    await page.goto(
      '/e2e/harness/index.html?scenario=assistant-heavy-history&windowed=1&deferHistory=1'
    );
    const list = page.locator('.interactive-list');
    const historyBanner = page.locator('.message-history-banner');
    await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(historyBanner).toHaveClass(/is-loading/);

    const anchor = await list.evaluate((element) => {
      const containerRect = element.getBoundingClientRect();
      const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
      });
      if (!row?.dataset.msgId) throw new Error('Boundary history anchor is missing');
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      return {
        id: row.dataset.msgId,
        top: row.getBoundingClientRect().top - containerRect.top,
        scrollTop: element.scrollTop,
      };
    });
    // Boundary precondition only; post-load stability is asserted from the same row below.
    expect(anchor.scrollTop).toBe(0);

    await page.evaluate(() => {
      const harness = window as Window & {
        __varroE2E?: { releaseHistoryRequests?: () => void };
      };
      harness.__varroE2E?.releaseHistoryRequests?.();
    });
    await expect(historyBanner).not.toHaveClass(/is-loading/);
    await waitForAnimationFrames(page, 6);
    await expect
      .poll(() =>
        list.evaluate((element, anchorId) => {
          const row = [...element.querySelectorAll<HTMLElement>('[data-msg-id]')].find(
            (candidate) => candidate.dataset.msgId === anchorId
          );
          return row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null;
        }, anchor.id)
      )
      .toBeCloseTo(anchor.top, 0);
  });

  test('mixed small chat scrolls upward without random jumps', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=mixed-small-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    const box = await list.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);

    for (let index = 0; index < 18; index += 1) {
      const anchor = await getVisibleMessageAnchor(list);
      if (anchor.scrollTop < 160) break;
      await page.mouse.wheel(0, -160);
      const samples = await sampleMessageTopAcrossFrames(list, anchor.id, 3);
      expect(
        samples.every((top) => top !== null),
        JSON.stringify({ index, anchor, samples })
      ).toBe(true);
      const settledTop = samples.at(-1)!;
      expect(Math.abs(settledTop! - anchor.top - 160), `wheel step ${index}`).toBeLessThan(4);
      for (const top of samples.slice(1)) {
        expect(Math.abs(top! - settledTop!), `settling step ${index}`).toBeLessThan(1.5);
      }
    }
  });

  test('keeps a detached small-chat anchor stable when rows above grow and collapse', async ({
    page,
  }) => {
    await page.goto('/e2e/harness/index.html?scenario=mixed-small-transcript');
    const list = page.locator('.interactive-list');
    const track = page.locator('.interactive-list-track');
    const anchor = page.locator('[data-msg-id="message-small-user-12"]');
    const rowAbove = page.locator('[data-msg-id="message-small-assistant-2"]');
    await expect(track).not.toHaveClass(/virtualized/);

    await list.evaluate((element) => {
      const target = element.querySelector<HTMLElement>('[data-msg-id="message-small-user-12"]');
      if (!target) throw new Error('Small-chat anchor is missing');
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop +=
        target.getBoundingClientRect().top - element.getBoundingClientRect().top - 120;
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 3);

    const anchorTop = await anchor.evaluate((element) => {
      const scrollList = element.closest<HTMLElement>('.interactive-list')!;
      return element.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
    });
    await rowAbove.evaluate((element) => {
      element.style.paddingBottom = '280px';
    });
    await waitForAnimationFrames(page, 3);
    await expect
      .poll(() =>
        anchor.evaluate((element) => {
          const scrollList = element.closest<HTMLElement>('.interactive-list')!;
          return element.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
        })
      )
      .toBeCloseTo(anchorTop, 0);

    await rowAbove.evaluate((element) => {
      element.style.paddingBottom = '';
    });
    await waitForAnimationFrames(page, 3);
    await expect
      .poll(() =>
        anchor.evaluate((element) => {
          const scrollList = element.closest<HTMLElement>('.interactive-list')!;
          return element.getBoundingClientRect().top - scrollList.getBoundingClientRect().top;
        })
      )
      .toBeCloseTo(anchorTop, 0);
  });

  test('follows assistant response growth while pinned to the bottom', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    await scrollToBottom(list);
    await waitForAnimationFrame(page);

    for (let index = 0; index < 6; index += 1) {
      await appendDeltaToLastLargeAssistant(
        page,
        `\n\nStreaming bottom follow chunk ${index}: ${'keep following the bottom '.repeat(10)}`
      );
      await waitForAnimationFrame(page);
    }

    await expect(page.locator('.chat-turn-assistant').last()).toContainText(
      'Streaming bottom follow chunk 5'
    );
    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);
  });

  test('keeps follow disabled after manual scroll and re-enables at bottom', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 800);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 2);
    const detachedAnchor = await getVisibleMessageAnchor(list);

    await appendDeltaToLastLargeAssistant(
      page,
      `\n\nDetached streaming chunk: ${'do not steal scroll position '.repeat(18)}`
    );
    const detachedSamples = await sampleMessageTopAcrossFrames(list, detachedAnchor.id, 3);

    expect(
      detachedSamples.every((top) => top !== null && Math.abs(top - detachedAnchor.top) < 1.5),
      JSON.stringify({ detachedAnchor, detachedSamples })
    ).toBe(true);
    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      200
    );

    await scrollToBottom(list);
    await waitForAnimationFrames(page, 2);

    await appendDeltaToLastLargeAssistant(
      page,
      `\n\nReattached streaming chunk: ${'follow again '.repeat(24)}`
    );

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);
  });
});

test.describe('auto-scroll re-engage', () => {
  test('re-engages when user scrolls within 10px of bottom', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 800);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 3);

    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      200
    );

    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight - 8;
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 3);

    await appendDeltaToLastLargeAssistant(
      page,
      `\n\nRe-engage test chunk: ${'verify auto-scroll re-engages within 10px threshold '.repeat(12)}`
    );
    await waitForAnimationFrames(page, 4);

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);
  });

  test('scroll up during streaming disables follow without snap-back', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    for (let i = 0; i < 3; i += 1) {
      await appendDeltaToRapidStreaming(
        page,
        `\n\nPre-wheel chunk ${i}: ${'content before wheel '.repeat(8)}`
      );
      await waitForAnimationFrames(page, 2);
    }

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 200);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 3);
    const detachedAnchor = await getVisibleMessageAnchor(list);

    for (let i = 0; i < 3; i += 1) {
      await appendDeltaToRapidStreaming(
        page,
        `\n\nPost-wheel chunk ${i}: ${'content after wheel should not snap back '.repeat(10)}`
      );
      const samples = await sampleMessageTopAcrossFrames(list, detachedAnchor.id, 2);
      expect(
        samples.every((top) => top !== null && Math.abs(top - detachedAnchor.top) < 1.5),
        JSON.stringify({ i, detachedAnchor, samples })
      ).toBe(true);
    }
  });

  test('scrolling to bottom during streaming re-engages follow', async ({ page }) => {
    await page.goto('/e2e/harness/index.html?scenario=rapid-streaming-jitter');
    const list = page.locator('.interactive-list');
    await expect(list).toBeVisible();

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);

    await list.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 500);
      element.dispatchEvent(new Event('scroll'));
    });
    await waitForAnimationFrames(page, 3);

    expect((await getScrollMetrics(page, '.interactive-list')).distanceFromBottom).toBeGreaterThan(
      200
    );

    await appendDeltaToRapidStreaming(
      page,
      `\n\nDetached chunk: ${'should not follow '.repeat(10)}`
    );
    await waitForAnimationFrames(page, 3);

    await scrollToBottom(list);
    await waitForAnimationFrames(page, 3);

    for (let i = 0; i < 4; i += 1) {
      await appendDeltaToRapidStreaming(
        page,
        `\n\nRe-engage chunk ${i}: ${'follow after re-engage '.repeat(12)}`
      );
      await waitForAnimationFrames(page, 2);
    }

    await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThan(15);
  });
});

async function setFollowFrameInterval(page: Page, interval: number, first = interval) {
  await page.evaluate(
    ({ interval: stepMs, first: firstMs }) => {
      const request = window.requestAnimationFrame.bind(window);
      let lastFrame: number | null = null;
      let frameTime = 0;
      window.requestAnimationFrame = (callback) =>
        request((time) => {
          if (time !== lastFrame) {
            frameTime = lastFrame === null ? time + firstMs : frameTime + stepMs;
            lastFrame = time;
          }
          callback(frameTime);
        });
    },
    { interval, first }
  );
}

function activeEditorContext(open: boolean, extensionContexts: string[] = []) {
  return {
    type: 'context/update',
    payload: {
      extensionContexts: extensionContexts.map((label) => ({
        provider: 'varro.e2e',
        version: 1,
        label,
        placement: 'alongside-document',
        data: null,
      })),
      workspacePath: '/workspace/varro',
      activeFile: open
        ? {
            path: '/workspace/varro/comment-pr70.md',
            relativePath: 'comment-pr70.md',
            language: 'markdown',
          }
        : null,
      selection: null,
      diagnostics: [],
    },
  };
}

async function setActiveEditorChip(page: Page, open: boolean) {
  await postWebviewMessage(page, activeEditorContext(open));
}

/** Scrolls up with a native wheel to read just above the bottom, closer than a chip's height. */
async function detachNearBottom(page: Page) {
  const bounds = (await page.locator('.interactive-list').boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.wheel(0, -10);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeGreaterThan(5);
  await waitForAnimationFrames(page, 8);
  const distance = await getListDistanceFromBottom(page);
  expect(distance).toBeGreaterThan(5);
  expect(distance).toBeLessThan(20);
}

type ComposerShrinkSample = { top: number; clientHeight: number; observed: boolean };

/** Samples a visible row from a late ResizeObserver, which sees each frame's corrections before paint. */
async function startComposerShrinkSampling(page: Page) {
  await page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('.interactive-list')!;
    const bounds = list.getBoundingClientRect();
    const row = [...list.querySelectorAll<HTMLElement>('[data-msg-id]')].find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    });
    if (!row) throw new Error('No nonempty message row is fully visible in the transcript');
    const samples: ComposerShrinkSample[] = [];
    const errors: string[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.message);
    window.addEventListener('error', onError);
    const state = window as typeof window & {
      composerShrinkResult?: { samples: ComposerShrinkSample[]; errors: string[] };
      stopComposerShrinkSampling?: () => void;
    };
    state.composerShrinkResult = { samples, errors };
    const sample = (observed: boolean) =>
      samples.push({
        top: row.getBoundingClientRect().top,
        clientHeight: list.clientHeight,
        observed,
      });
    sample(false);
    // Created after the list's observer, so each callback sees that frame's corrections
    // before paint. Animation-frame callbacks run before layout and miss them.
    const observer = new ResizeObserver(() => sample(true));
    observer.observe(list);
    observer.observe(list.querySelector('.interactive-list-track')!);
    state.stopComposerShrinkSampling = () => {
      observer.disconnect();
      window.removeEventListener('error', onError);
      sample(false);
    };
  });
}

async function stopComposerShrinkSampling(page: Page) {
  return page.evaluate(() => {
    const state = window as typeof window & {
      composerShrinkResult?: { samples: ComposerShrinkSample[]; errors: string[] };
      stopComposerShrinkSampling?: () => void;
    };
    state.stopComposerShrinkSampling?.();
    return state.composerShrinkResult ?? { samples: [], errors: [] };
  });
}

async function getAppendReserveHeight(page: Page) {
  return page
    .locator('.append-scroll-bottom-reserve')
    .evaluateAll((elements) =>
      elements.reduce((total, element) => total + element.getBoundingClientRect().height, 0)
    );
}
